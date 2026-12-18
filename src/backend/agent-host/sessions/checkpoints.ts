// Each session's thread in the thread store, so that it opens without its agent: written as it
// changes, trimmed in memory to its recent turns, read back, and reported when the disk is full.

import type { Patch, ThreadEntry } from '@shared/thread'
import type { TurnUsage } from '@shared/turn-usage'
import { createHash } from 'node:crypto'
import { agentEntryBefore } from '../artifacts/entries'
import { isDiskFullError } from '../system/disk-full'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import {
  INLINE_MEDIA_LIMIT,
  LEFT_KINDS,
  mapRefs,
  opensTurn,
  PAGE_LIMIT,
  settled,
  splitLinks,
  storedSession,
  WINDOW_TURNS,
  type PositionedEntry,
  type StoredBlob,
  type StoredEntry,
  type StoredSession,
  type StoredThread,
  type ThreadHead,
  type ThreadPage,
  type ThreadWrite,
} from '../threads/model'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { isSyntheticOnlyConfig } from './option-values'
import { sanitizeEntries, sanitizePositioned } from './thread-entries'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

/** The longest a thread's write waits after writes that failed. */
const MAX_RETRY_MS = 5 * 60_000

/** Memory lets go of earlier entries in batches of at least this many, not one by one. */
const TRIM_BATCH = 200

/** How long memory keeps a thread it read back whole, for the edit, fork or handover that asked. */
const WHOLE_HOLD_MS = 10 * 60_000

const preparedImageRefCache = new WeakMap<object, { data: string; hash: string }>()

/**
 * Extracts inline images larger than `INLINE_MEDIA_LIMIT` before persisting entries, hashing each
 * payload to SHA-256 and replacing base64 data with a blob ref. Reuses hashes weakly per image
 * ref across checkpoint retries and shares a per-checkpoint `seenData` map across entries and
 * `setAside` without strongly retaining base64 strings.
 */
export function prepareEntryImagesForWrite(
  entries: readonly PositionedEntry[],
  blobs: StoredBlob[],
  options?: {
    seenData?: Map<string, string>
    decodeAndHash?: (base64: string) => { bytes: Buffer; hash: string }
    decode?: (base64: string) => Buffer
  },
): {
  entries: PositionedEntry[]
  downgrades: Map<string, Map<string, string>>
} {
  const existingHashes = new Set(blobs.map((b) => b.hash))
  const seenData = options?.seenData ?? new Map<string, string>()
  const decode = options?.decode ?? ((base64: string) => Buffer.from(base64, 'base64'))
  const decodeAndHash =
    options?.decodeAndHash ??
    ((base64: string) => {
      const bytes = decode(base64)
      return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
    })
  const downgrades = new Map<string, Map<string, string>>()
  let anyChanged = false
  const outEntries = entries.map((item) => {
    let entryDowngrades: Map<string, string> | null = null
    const mapped = mapRefs(item.entry as unknown as Record<string, unknown>, (ref) => {
      if (
        ref.kind !== 'image' ||
        typeof ref.data !== 'string' ||
        ref.data.length <= INLINE_MEDIA_LIMIT
      ) {
        return ref
      }
      const cachedRef = preparedImageRefCache.get(ref)
      let hash: string | undefined =
        cachedRef && cachedRef.data === ref.data ? cachedRef.hash : seenData.get(ref.data)
      if (hash !== undefined) {
        if (!cachedRef || cachedRef.data !== ref.data) {
          preparedImageRefCache.set(ref, { data: ref.data, hash })
        }
        seenData.set(ref.data, hash)
        if (!existingHashes.has(hash)) {
          existingHashes.add(hash)
          blobs.push({ hash, mime: String(ref.mimeType), data: decode(ref.data) })
        }
      } else {
        const computed = decodeAndHash(ref.data)
        hash = computed.hash
        preparedImageRefCache.set(ref, { data: ref.data, hash })
        seenData.set(ref.data, hash)
        if (!existingHashes.has(hash)) {
          existingHashes.add(hash)
          blobs.push({ hash, mime: String(ref.mimeType), data: computed.bytes })
        }
      }
      entryDowngrades ??= new Map()
      entryDowngrades.set(ref.data, hash)
      const moved: Record<string, unknown> = { ...ref, blob: hash }
      delete moved.data
      return moved
    }) as unknown as ThreadEntry
    if (mapped !== item.entry) {
      anyChanged = true
      if (entryDowngrades) downgrades.set(item.entry.id, entryDowngrades)
      return { pos: item.pos, entry: mapped }
    }
    return item
  })
  return { entries: anyChanged ? outEntries : [...entries], downgrades }
}

/** 仅按精确匹配的字符串将单个条目内已落盘的大图片 base64 降级为 blob 引用。 */
function downgradeEntryImages(
  entry: ThreadEntry,
  savedDataToHash: ReadonlyMap<string, string>,
): ThreadEntry {
  return mapRefs(entry as unknown as Record<string, unknown>, (ref) => {
    if (ref.kind !== 'image' || typeof ref.data !== 'string') return ref
    const hash = savedDataToHash.get(ref.data)
    if (!hash) return ref
    const moved: Record<string, unknown> = { ...ref, blob: hash }
    delete moved.data
    return moved
  }) as unknown as ThreadEntry
}

/** SQLite 落盘成功后，原地降级 live.thread.byId 中对应条目的大图片引用以释放堆内存。 */
function downgradeLiveEntryImages(
  byId: Record<string, ThreadEntry>,
  downgrades: ReadonlyMap<string, ReadonlyMap<string, string>>,
): void {
  for (const [entryId, savedDataToHash] of downgrades) {
    const current = byId[entryId]
    if (!current) continue
    const downgraded = downgradeEntryImages(current, savedDataToHash)
    if (downgraded !== current) byId[entryId] = downgraded
  }
}

/** SQLite 落盘成功后，同步降级 live.setAside 中对应条目的大图片引用。 */
function downgradeSetAsideImages(
  setAside: PositionedEntry[],
  downgrades: ReadonlyMap<string, ReadonlyMap<string, string>>,
): void {
  for (let i = 0; i < setAside.length; i++) {
    const item = setAside[i]!
    const savedDataToHash = downgrades.get(item.entry.id)
    if (!savedDataToHash) continue
    const downgraded = downgradeEntryImages(item.entry, savedDataToHash)
    if (downgraded !== item.entry) setAside[i] = { pos: item.pos, entry: downgraded }
  }
}

export class SessionCheckpoints {
  /** Sessions whose thread was read whole since the host started, so it holds no #156 links. */
  private readonly linkless = new Set<string>()
  /** Storage write sources currently failing due to ENOSPC / disk full. */
  private readonly fullSources = new Set<string>()
  /** Timestamp of the last host-level disk-full attention notification, for cooldown throttling. */
  private diskFullAttentionAt = 0

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentInbox'
      | 'agents'
      | 'diagnostics'
      | 'events'
      | 'onThreadHistoryChanged'
      | 'threads'
      | 'usage'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'models' | 'pages' | 'switching' | 'viewers'>,
  ) {}

  hasChanges(live: Live): boolean {
    return (
      live.rewrite ||
      live.sessionDirty ||
      live.dirty.size > 0 ||
      live.blobs.size > 0 ||
      live.cutAt !== null ||
      live.setAsideDirty
    )
  }

  scheduleCheckpoint(live: Live): void {
    if (live.checkpointTimer || !this.deps.threads || this.core.stopped || live.replaying) return
    if (!live.saved || live.partial || (live.emptyReplay && live.thread.order.length === 0)) return
    if (!this.hasChanges(live)) return
    const wait = Math.max(this.core.timings.checkpointMs, live.retryAt - this.core.now())
    live.checkpointTimer = setTimeout(() => {
      live.checkpointTimer = null
      this.checkpoint(live)
    }, wait)
  }

  /**
   * Writes what changed since the last checkpoint. The store answers in order, so a later read
   * sees it. After a write that failed, the next waits, longer after each failure, unless it is
   * the last before the session leaves memory (`final`).
   */
  checkpoint(live: Live, options: { afterShutdown?: boolean; final?: boolean } = {}): void {
    const afterShutdown = options.afterShutdown ?? false
    const final = options.final ?? afterShutdown
    if (live.checkpointTimer) {
      clearTimeout(live.checkpointTimer)
      live.checkpointTimer = null
    }
    const store = this.deps.threads
    if (
      !store ||
      (this.core.stopped && !afterShutdown) ||
      live.removing ||
      this.core.live.get(live.id) !== live ||
      !this.core.records.has(live.id) ||
      live.replaying ||
      live.partial ||
      (live.emptyReplay && live.thread.order.length === 0) ||
      !live.saved
    ) {
      return
    }
    if (!live.record.acpSessionId || !this.hasChanges(live)) return
    if (!final && live.inFlightWrites > 0) {
      // 上一笔写入尚未落盘时不再重复向 writer 排队，待其完成后合并写入最新脏集。
      live.checkpointPending = true
      return
    }
    if (!final && live.retryAt > this.core.now()) {
      this.scheduleCheckpoint(live)
      return
    }
    let replace = live.rewrite
    if (replace && !this.holdsWholeThread(live)) {
      // Replacing the stored thread with part of it would drop the rest.
      live.rewrite = false
      replace = false
      this.rewriteFrom(live, 0)
      live.setAsideDirty = true
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} holds only part of its thread; storing it again from position ${live.cutAt}`,
      )
    }
    if (replace || live.cutAt !== null) {
      this.deps.onThreadHistoryChanged?.(live.id)
    }
    const rawEntries: PositionedEntry[] = []
    for (const id of replace ? live.thread.order : live.dirty) {
      const entry = live.thread.byId[id]
      const pos = live.positions.get(id)
      if (entry && pos !== undefined) rawEntries.push({ pos, entry })
    }
    const blobs = [...live.blobs.values()]
    // Extract large inline image payloads before writing so multi-MB base64 strings avoid
    // cross-thread copying and can be downgraded to blob refs once persisted.
    const seenImageData = new Map<string, string>()
    const prepared = prepareEntryImagesForWrite(rawEntries, blobs, { seenData: seenImageData })
    const setAsidePrepared =
      replace || live.setAsideDirty
        ? prepareEntryImagesForWrite(live.setAside ?? [], blobs, { seenData: seenImageData })
        : null
    const inboxKeepBlobs = replace
      ? [...(this.deps.agentInbox?.blobHashesForSession(live.id) ?? [])]
      : []
    const change: ThreadWrite = {
      head: { agentId: live.record.agentId, acpSessionId: live.record.acpSessionId },
      entries: prepared.entries,
      ...(replace ||
      live.sessionDirty ||
      (final &&
        live.thread.session.config.length > 0 &&
        !isSyntheticOnlyConfig(live.thread.session.config))
        ? { session: storedSession(live.thread.session, live.lastCompletedRequest) }
        : {}),
      ...(replace ? { replace: true } : {}),
      ...(blobs.length > 0 ? { blobs } : {}),
      ...(inboxKeepBlobs.length > 0 ? { keepBlobs: inboxKeepBlobs } : {}),
      ...(!replace && live.cutAt !== null ? { cut: live.cutAt } : {}),
      ...(setAsidePrepared ? { setAside: setAsidePrepared.entries } : {}),
      ...(final ? { checkpoint: true } : {}),
    }
    live.dirty = new Set()
    live.sessionDirty = false
    live.rewrite = false
    live.blobs = new Map()
    live.cutAt = null
    live.setAsideDirty = false
    const write = ++live.writes
    live.inFlightWrites++
    live.checkpointPending = false
    const drainPending = (): void => {
      live.inFlightWrites = Math.max(0, live.inFlightWrites - 1)
      if (live.inFlightWrites === 0 && live.checkpointPending) {
        live.checkpointPending = false
        if (this.core.live.get(live.id) === live && !this.core.stopped && this.hasChanges(live)) {
          this.checkpoint(live)
        }
      }
    }
    const pending = store.write(live.id, change).then(
      () => {
        live.writeFailures = 0
        live.retryAt = 0
        this.noteDiskWriteSucceeded(`threads:${live.id}`, live.id)
        // 仅在 SQLite 落盘成功后，把内存中对应的 base64 大图片替换为 blob 引用释放堆内存（不发 patch、不标脏）。
        if (this.core.live.get(live.id) === live) {
          if (prepared.downgrades.size > 0) {
            downgradeLiveEntryImages(live.thread.byId, prepared.downgrades)
          }
          if (setAsidePrepared && setAsidePrepared.downgrades.size > 0 && live.setAside) {
            downgradeSetAsideImages(live.setAside, setAsidePrepared.downgrades)
          }
        }
        drainPending()
        if (this.core.live.get(live.id) === live) this.trim(live)
        return true
      },
      (error: unknown) => {
        this.writeFailed(live, change, write, error)
        drainPending()
        return false
      },
    )
    live.lastWrite = pending
  }

  /**
   * Resolves once what the session holds now is in the thread store, or cannot be written yet. A
   * checkpoint made while a write is in flight only marks itself pending, so a read of the store
   * after it would miss what changed since; this waits for the write that takes it.
   */
  async flushed(live: Live): Promise<void> {
    this.checkpoint(live)
    const inFlight = live.lastWrite
    await inFlight
    if (live.lastWrite !== inFlight) await live.lastWrite
  }

  /**
   * Once what memory holds is stored, lets the agent's messages, thoughts and tool calls before the
   * recent turns go, as a window read leaves them: the store keeps them, and they are read back
   * when something needs them. An entry still changing, or one a running task shows, stays.
   */
  private trim(live: Live): void {
    if (
      live.inFlightWrites > 0 ||
      live.replaying ||
      live.partial ||
      live.rewrite ||
      live.cutAt !== null ||
      live.setAsideDirty ||
      this.parts.switching.hasActiveTransition(live) ||
      live.wholeLoading ||
      live.wholeUntil > this.core.now() ||
      live.record.rewound ||
      live.closing ||
      live.removing
    ) {
      return
    }
    const { order, byId } = live.thread
    const held = this.parts.pages.indexAt(live, live.windowFrom)
    if (order.length - held < PAGE_LIMIT + TRIM_BATCH) return
    // The window opens at a turn, with PAGE_LIMIT entries and WINDOW_TURNS turns from it.
    let opens = -1
    let turns = 0
    for (let i = order.length - 1; i > held; i--) {
      if (!opensTurn(byId[order[i]!]!, byId[order[i - 1]!]!)) continue
      turns++
      if (order.length - i >= PAGE_LIMIT && turns >= WINDOW_TURNS) {
        opens = i
        break
      }
    }
    const from = opens > held ? live.positions.get(order[opens]!) : undefined
    if (from === undefined) return
    const shown = new Set<string>()
    for (const task of live.thread.session.background ?? []) {
      if (task.entryId) shown.add(task.entryId)
    }
    const going = new Set<string>()
    for (let i = held; i < opens; i++) {
      const id = order[i]!
      const entry = byId[id]!
      if (!LEFT_KINDS.includes(entry.kind) || live.dirty.has(id) || shown.has(id)) continue
      // A plan stays, for the revision of the next one.
      if (entry.kind === 'tool' && entry.planVersion !== undefined) continue
      if (settled(entry) !== entry) continue
      going.add(id)
    }
    if (going.size < TRIM_BATCH) return
    let kept = 0
    for (const id of order) {
      if (!going.has(id)) order[kept++] = id
    }
    order.length = kept
    for (const id of going) delete byId[id]
    live.windowFrom = from
  }

  /** How many entries of the thread the window left in the store. */
  leftOut(live: Live): number {
    return live.windowFrom > 0 ? live.positions.size - live.thread.order.length : 0
  }

  /** Puts an entry the window left in the store back in memory, in its place. */
  private holdAgain(live: Live, entry: ThreadEntry): void {
    const at = this.parts.pages.indexAt(live, live.positions.get(entry.id)!)
    live.thread.order.splice(at, 0, entry.id)
    live.thread.byId[entry.id] = entry
  }

  /**
   * An entry the window left in the store, added again, goes back in its place. Clients get it as
   * an update, since one that holds no page with it would put it at the end.
   */
  addBack(live: Live, entry: ThreadEntry): boolean {
    this.holdAgain(live, entry)
    live.dirty.add(entry.id)
    const changes: Record<string, unknown> = { ...entry }
    delete changes.id
    delete changes.kind
    live.queue.push({ op: 'entry.update', id: entry.id, changes } as Patch)
    return true
  }

  /**
   * A change to an entry the window left in the store waits while the entry is read back, then
   * goes as any other; one whose entry cannot be read back is dropped.
   */
  updateLate(live: Live, id: string, patch: Patch): void {
    const held = live.lateLoads.get(id)
    if (held) {
      held.push(patch)
      return
    }
    const patches = [patch]
    live.lateLoads.set(id, patches)
    void this.parts.pages.readStoredEntry(live.record, id, 'refs').then((entry) => {
      // A replay since started the thread over.
      if (live.lateLoads.get(id) !== patches) return
      live.lateLoads.delete(id)
      if (this.core.live.get(live.id) !== live) return
      if (entry && !(id in live.thread.byId) && live.positions.has(id)) this.holdAgain(live, entry)
      if (id in live.thread.byId) {
        this.core.emit(live, patches)
        return
      }
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id}: dropped ${patches.length} change(s) to entry ${id}, which could not be read back`,
      )
    })
  }

  /**
   * Reads back what the window left in the store, for what needs the whole thread, such as an
   * edit or a fork, and keeps it a while so no trim takes it before that work is done. What memory
   * holds wins over what was stored, as it may be newer.
   */
  ensureWhole(live: Live): Promise<void> {
    live.wholeUntil = this.core.now() + WHOLE_HOLD_MS
    if (this.leftOut(live) === 0) return Promise.resolve()
    live.wholeLoading ??= this.readWhole(live).finally(() => {
      live.wholeLoading = null
    })
    return live.wholeLoading
  }

  private async readWhole(live: Live): Promise<void> {
    await this.flushed(live)
    const stored = await this.readThread(live.record)
    if (this.core.live.get(live.id) !== live || this.leftOut(live) === 0) return
    const { order, byId } = live.thread
    for (const { pos, entry } of stored?.entries ?? []) {
      if (entry.id in byId || live.positions.get(entry.id) !== pos) continue
      byId[entry.id] = entry
      order.push(entry.id)
    }
    order.sort((a, b) => live.positions.get(a)! - live.positions.get(b)!)
    live.windowFrom = this.heldFrom(live)
    if (this.leftOut(live) > 0) {
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id}: ${this.leftOut(live)} earlier entries could not be read back`,
      )
      throw new HostError('unavailable', t('session.earlierUnreadable'))
    }
  }

  /** Whether memory holds every entry of the thread, as replacing the stored one needs. */
  private holdsWholeThread(live: Live): boolean {
    const { order } = live.thread
    return live.positions.size === order.length && order.every((id) => live.positions.has(id))
  }

  /** The lowest position from which memory holds every entry of the thread. */
  private heldFrom(live: Live): number {
    let from = 0
    for (const [id, pos] of live.positions) {
      if (!(id in live.thread.byId)) from = Math.max(from, pos + 1)
    }
    return from
  }

  /**
   * The next checkpoint drops the stored thread from this position on, or from the first memory
   * holds everything after, and writes again what memory holds there.
   */
  rewriteFrom(live: Live, pos: number): void {
    const from = Math.max(pos, this.heldFrom(live))
    const cut = Math.min(live.cutAt ?? from, from)
    live.cutAt = cut
    for (const [id, at] of live.positions) {
      if (at >= cut && id in live.thread.byId) live.dirty.add(id)
    }
  }

  /**
   * A write changes nothing when it fails, so the next one takes what it held again. A cut goes
   * again with what follows it, as does a write another went after, since that one's rows took
   * their turn from the rows before them; one that conflicted or replaced the thread goes whole.
   */
  private writeFailed(live: Live, change: ThreadWrite, write: number, error: unknown): void {
    const code = error instanceof ThreadStoreError ? error.code : null
    if (change.replace || code === 'conflict' || code === 'corrupt') {
      live.rewrite = true
    } else {
      for (const { entry } of change.entries) live.dirty.add(entry.id)
      if (change.session) live.sessionDirty = true
      if (change.setAside !== undefined) live.setAsideDirty = true
      let from = change.cut ?? Infinity
      if (write !== live.writes) {
        for (const { pos } of change.entries) from = Math.min(from, pos)
      }
      if (from !== Infinity) this.rewriteFrom(live, from)
    }
    // Kept for the next write, which takes only the bytes it is handed.
    for (const blob of change.blobs ?? []) {
      if (!live.blobs.has(blob.hash)) live.blobs.set(blob.hash, blob)
    }
    live.writeFailures++
    const wait = Math.min(this.core.timings.checkpointMs * 2 ** live.writeFailures, MAX_RETRY_MS)
    live.retryAt = this.core.now() + wait
    this.deps.diagnostics.log(
      'warn',
      `Could not store the thread of session ${live.id}; trying again in ${Math.round(wait / 1000)} s: ${(error as Error).message}`,
    )
    if (this.core.live.get(live.id) !== live) return
    if (code === 'full' || isDiskFullError(error)) {
      this.reportDiskFull(`threads:${live.id}`, live.id)
    }
    this.scheduleCheckpoint(live)
  }

  /** Whether any host state file or thread write is currently failing with ENOSPC / disk full. */
  get isDiskFull(): boolean {
    return this.fullSources.size > 0
  }

  /**
   * Surfaces the disk-full notice when any state file (sessions.json, agent-processes.json,
   * threads.db, etc.) fails with ENOSPC, deduplicated per session and throttled for attention alerts.
   */
  reportDiskFull(source: string, sessionId?: string): void {
    this.fullSources.add(source)
    if (this.core.stopped) return
    const title = t('notice.diskFull.title')
    const description = t('notice.diskFull.description')
    const targets = this.diskFullTargets(sessionId)
    const notified: Live[] = []
    for (const live of targets) {
      if (live.fullNoticed) continue
      live.fullNoticed = true
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.core.nextId(live),
            severity: 'error',
            title,
            description,
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      notified.push(live)
    }
    const now = this.core.now()
    const canAttend =
      this.diskFullAttentionAt === 0 ||
      now - this.diskFullAttentionAt >= this.core.timings.diskFullCooldownMs
    if (!canAttend) return
    if (notified.length > 0) {
      this.diskFullAttentionAt = now
      const primary = notified[0]!
      this.deps.events.attention(primary.id, 'error', this.core.titleOf(primary), title)
      return
    }
    // Even if every session is currently closed (e.g. just dropped after an agent crash), still
    // raise a throttled attention alert on a shown or recent session so ENOSPC is never silent.
    if (targets.length === 0) {
      const fallback = this.diskFullFallbackRecord(sessionId)
      if (fallback) {
        this.diskFullAttentionAt = now
        const label =
          fallback.customTitle ?? fallback.title ?? this.deps.agents.name(fallback.agentId)
        this.deps.events.attention(fallback.id, 'error', label, title)
      }
    }
  }

  private diskFullFallbackRecord(sessionId?: string): SessionRecord | null {
    if (sessionId) {
      const record = this.core.records.get(sessionId)
      return record && record.origin !== 'subagent' ? record : null
    }
    for (const id of this.parts.viewers.shownSessions()) {
      const record = this.core.records.get(id)
      if (record && record.origin !== 'subagent') return record
    }
    let latest: SessionRecord | null = null
    for (const record of this.core.records.values()) {
      if (record.origin === 'subagent') continue
      if (!latest || record.updatedAt > latest.updatedAt) latest = record
    }
    return latest
  }

  /** Clears a source from the active disk-full set; resets notice gates once all failing sources recover. */
  noteDiskWriteSucceeded(source: string, sessionId?: string): void {
    const hadFull = this.fullSources.delete(source)
    if (this.fullSources.size > 0) return
    if (!hadFull && sessionId) {
      const live = this.core.live.get(sessionId)
      if (live) live.fullNoticed = false
      return
    }
    if (!hadFull) return
    this.diskFullAttentionAt = 0
    for (const live of this.core.live.values()) live.fullNoticed = false
  }

  private diskFullTargets(sessionId?: string): Live[] {
    if (sessionId) {
      const live = this.core.live.get(sessionId)
      return live && !live.prepared && !live.closing ? [live] : []
    }
    const candidates = [...this.core.live.values()].filter(
      (live) => !live.prepared && !live.closing && live.record.origin !== 'subagent',
    )
    if (candidates.length === 0) return []
    const active = candidates.filter(
      (live) => this.parts.viewers.inFront(live.id) || (live.turn !== null && !live.turn.ended),
    )
    if (active.length > 0) return active
    candidates.sort((a, b) => b.record.updatedAt - a.record.updatedAt)
    return [candidates[0]!]
  }

  /** The stored thread's page, or null when there is none for the session's current ACP session. */
  async readPage(
    record: SessionRecord,
    read: (store: ThreadStore) => Promise<ThreadPage | null>,
  ): Promise<ThreadPage | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    let page: ThreadPage | null
    try {
      page = await read(store)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (!page || !this.isCurrent(record, page.head)) return null
    const split = splitLinks(page.entries)
    const entries = sanitizeEntries(split ?? page.entries)
    return {
      ...page,
      ...(entries !== page.entries ? { entries } : {}),
      session: {
        ...page.session,
        config: this.parts.models.mergeDetachedCatalogModels(
          record,
          this.deps.agents.restoreConfig(record.agentId, page.session.config, record),
        ),
      },
    }
  }

  /** 仅读取单条会话头与 StoredSession（走 reader 单行查表），避免为配置或存在性判断加载整段长会话。 */
  async readHead(record: SessionRecord): Promise<(ThreadHead & { session: StoredSession }) | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    if (typeof store.head !== 'function') {
      const full = await this.readThread(record)
      return full ? { ...full.head, session: full.session } : null
    }
    try {
      const stored = await store.head(record.id)
      return stored && this.isCurrent(record, stored) ? stored : null
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the thread head of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /** A session's stored entries of one kind, without loading the rest of its thread. */
  async readKind(
    record: SessionRecord,
    kind: ThreadEntry['kind'],
  ): Promise<{ head: ThreadHead; entries: PositionedEntry[] } | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    if (typeof store.byKind !== 'function') {
      const full = await this.readThread(record)
      return full
        ? { head: full.head, entries: full.entries.filter((item) => item.entry.kind === kind) }
        : null
    }
    try {
      const stored = await store.byKind(record.id, kind)
      return stored && this.isCurrent(record, stored.head) ? stored : null
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the ${kind} entries of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /** 仅按唯一索引读取单条条目（走 reader），用于精确校验某条目是否存在而无需加载整条会话。 */
  async readEntry(record: SessionRecord, entryId: string): Promise<StoredEntry | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    if (typeof store.entry !== 'function') {
      const full = await this.readThread(record)
      const hit = full?.entries.find((item) => item.entry.id === entryId)
      return full && hit ? { head: full.head, entry: hit.entry } : null
    }
    try {
      const stored = await store.entry(record.id, entryId)
      return stored && this.isCurrent(record, stored.head) ? stored : null
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read entry ${entryId} of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /** Notes that a session's thread was read whole, so later windows of it need no look for links. */
  noteReadWhole(sessionId: string): void {
    this.linkless.add(sessionId)
  }

  /**
   * The stored thread, sanitized; with `window`, only from where its recent turns start, unless an
   * edit's cut is still to be made again, which needs the entries after it.
   */
  async readThread(record: SessionRecord, window = false): Promise<StoredThread | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    let thread: StoredThread | null
    try {
      thread =
        window && typeof store.window === 'function' && !record.rewound
          ? await store.window(record.id, this.linkless.has(record.id))
          : await store.load(record.id)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (!thread || !this.isCurrent(record, thread.head)) return null
    const entries = sanitizePositioned(thread.entries)
    const setAside = sanitizePositioned(thread.setAside)
    const sanitized =
      entries === thread.entries && setAside === thread.setAside
        ? thread
        : { ...thread, entries, setAside }
    return await this.hydrateStoredThread(record.id, sanitized)
  }

  /**
   * Fills missing `turn_end.usage` on legacy stored entries using one prefix query against the
   * usage database; returns the input unchanged with zero I/O when all turns already carry usage.
   */
  private async hydrateTurnEntries(
    sessionId: string,
    entries: ThreadEntry[],
  ): Promise<ThreadEntry[]> {
    const reader = this.deps.usage?.sessionTurnUsage
    if (!reader) return entries
    const missingIds: string[] = []
    for (const entry of entries) {
      if (entry.kind === 'turn_end' && entry.usage === undefined) missingIds.push(entry.id)
    }
    if (missingIds.length === 0) return entries
    const byTurn = await reader(sessionId, missingIds).catch(
      () => ({}) as Record<string, TurnUsage>,
    )
    if (Object.keys(byTurn).length === 0) return entries
    let changed = false
    const next = entries.map((entry) => {
      if (entry.kind !== 'turn_end' || entry.usage !== undefined) return entry
      const usage = byTurn[entry.id]
      if (!usage) return entry
      changed = true
      return { ...entry, usage }
    })
    return changed ? next : entries
  }

  private async hydrateStoredThread<T extends StoredThread>(
    sessionId: string,
    thread: T,
  ): Promise<T> {
    const reader = this.deps.usage?.sessionTurnUsage
    if (!reader) return thread
    const missingIds: string[] = []
    for (const item of thread.entries) {
      if (item.entry.kind === 'turn_end' && item.entry.usage === undefined) {
        missingIds.push(item.entry.id)
      }
    }
    if (missingIds.length === 0) return thread
    const byTurn = await reader(sessionId, missingIds).catch(
      () => ({}) as Record<string, TurnUsage>,
    )
    if (Object.keys(byTurn).length === 0) return thread
    let changed = false
    const entries = thread.entries.map((item) => {
      if (item.entry.kind !== 'turn_end' || item.entry.usage !== undefined) return item
      const usage = byTurn[item.entry.id]
      if (!usage) return item
      changed = true
      return { ...item, entry: { ...item.entry, usage } }
    })
    return changed ? { ...thread, entries } : thread
  }

  async hydratePage(sessionId: string, page: ThreadPage | null): Promise<ThreadPage | null> {
    if (!page) return null
    const entries = await this.hydrateTurnEntries(sessionId, page.entries)
    return entries === page.entries ? page : { ...page, entries }
  }

  /** A thread stored for another ACP session is out of date: the agent's history replaces it. */
  isCurrent(record: SessionRecord, head: StoredThread['head']): boolean {
    return head.agentId === record.agentId && head.acpSessionId === record.acpSessionId
  }
}
