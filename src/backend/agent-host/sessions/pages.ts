// What a window reads of a thread: snapshots, pages, search, outputs, the outline and the requests
// to the model. It comes from memory while the session is live and from the thread store otherwise,
// or from both when the live session holds only its recent turns.

import type {
  ConversationHit,
  OutlineEntry,
  OutlineTitle,
  SearchIndexing,
  SessionFindMatch,
  SessionOutputs,
} from '@shared/agent-host'
import type {
  ModelRequestRaw,
  ModelRequestsOverview,
  ModelRequestsPage,
} from '@shared/model-requests'
import { firstLine, OUTLINE_TEXT, outlineText } from '@shared/outline'
import { longEnough, queryWords } from '@shared/search-fold'
import {
  harnessOf,
  stripLegacyBotContext,
  stripLegacyBotContextFromEntry,
  threadEntries,
  type AgentId,
  type DecisionEntry,
  type OlderPage,
  type PlanEntry,
  type SessionSnapshot,
  type ThreadEntry,
} from '@shared/thread'
import { mkdir } from 'node:fs/promises'
import { pathKey } from '../../../common/node/paths'
import { isManagedOmpModeOption } from '../acp/omp-access'
import {
  historyPage,
  threadTurns,
  type HistoryPage,
  type RenderedTurn,
} from '../turns/carried-context'
import { notFound } from '../errors'
import { t } from '../i18n'
import { HiddenLightExecutionError } from '../small-model/light-model'
import { logText } from '../localized-error'
import type { RequestsTarget } from '../model-requests/reader'
import { SUMMARY_RETRY_MS, writeTitles } from '../small-model/outline-titles'
import { fallbackTitle, sanitizedTitle } from '../small-model/session-titles'
import { modelOf } from '../session-updates'
import type { SessionRecord } from '../storage'
import { markPageDigested } from '../threads/digest'
import {
  imageBlobs,
  opensTurn,
  pageStart,
  settled,
  splitLinks,
  withImageBytes,
  type ImageMode,
  type OutlineRow,
  type StoredEntry,
  type StoredHistory,
  type StoredOutline,
  type ThreadPage,
} from '../threads/model'
import type { ThreadStore } from '../threads/store'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { dismissedReferenceKeys, githubReferenceKey, workDir } from './records'
import {
  isEmptyStoredThread,
  sanitizeEntries,
  storedContext,
  storedMetrics,
  storedSide,
} from './thread-entries'
import { isIgnoredCodexTitle } from './titles'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import type { PageWindowOptions, ThreadPageWindow } from '../threads/model'
import type { PageWindow } from '@shared/thread'
import { PAGE_LIMIT, PAGE_ENTRIES } from '../threads/model'

// The sessions a search of the conversations returns, the most recently changed first.
const SEARCH_SESSIONS = 100

// The messages a find in one session lists, the newest when it has more.
const FIND_MESSAGES = 500

export class SessionPages {
  /** 同会话并发 `sessions.outputs` 请求单飞去重表，避免短时间内重复穿透全表扫描。 */
  private readonly outputsInFlight = new Map<string, Promise<SessionOutputs>>()
  /** Sessions whose outline titles are being written, and when the last failed for others. */
  private readonly titling = new Set<string>()
  private readonly summaryFailedAt = new Map<string, number>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'artifactAccount'
      | 'diagnostics'
      | 'modelRequests'
      | 'platform'
      | 'projectHooks'
      | 'reportsDir'
      | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'botAccess'
      | 'botSessions'
      | 'checkpoints'
      | 'effects'
      | 'lightTasks'
      | 'prompts'
      | 'release'
      | 'summaries'
      | 'switching'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  /** Re-localizes Kettu-managed OMP mode labels on an unattached in-memory session when needed. */
  refreshLocalizedOmpConfig(live: Live): void {
    if (live.connection || harnessOf(live.record.agentId) !== 'omp') return
    const current = live.thread.session.config
    if (current.length === 0) return
    const restored = this.deps.agents.restoreConfig(live.record.agentId, current, live.record)
    const next = this.parts.switching.withPendingModel(live, restored)
    if (JSON.stringify(next) === JSON.stringify(current)) return
    this.core.update(live, { config: next })
  }

  /** Re-localizes cached Kettu-managed OMP mode options on unattached sessions after a locale change. */
  localeChanged(): void {
    for (const live of this.core.live.values()) {
      this.refreshLocalizedOmpConfig(live)
    }
    for (const sessionId of this.parts.viewers.watchedSessions()) {
      if (this.core.live.has(sessionId)) continue
      const record = this.core.records.get(sessionId)
      if (!record || harnessOf(record.agentId) !== 'omp') continue
      void this.parts.checkpoints
        .readHead(record)
        .catch(() => null)
        .then((stored) => {
          if (
            this.core.stopped ||
            !stored ||
            this.core.live.has(sessionId) ||
            !this.core.records.has(sessionId) ||
            !this.parts.viewers.isWatched(sessionId)
          ) {
            return
          }
          const restored = this.deps.agents.restoreConfig(
            record.agentId,
            stored.session.config,
            record,
          )
          if (!restored.some((option) => isManagedOmpModeOption(option))) return
          this.parts.viewers.patchDetached(sessionId, [
            { op: 'session.update', changes: { config: restored } },
          ])
        })
    }
  }

  /** `images`: `inline` for a client that reads only the bytes of the images the thread holds. */
  async snapshot(
    sessionId: string,
    from?: number,
    images: ImageMode = 'refs',
    digest = false,
  ): Promise<SessionSnapshot> {
    const live = this.core.live.get(sessionId)
    if (live) {
      this.parts.botAccess.reconcileBotTargetAccess(live)
      this.refreshLocalizedOmpConfig(live)
      if (this.reachesBack(live, from)) {
        const page = await this.readBack(live, (store) =>
          from === undefined
            ? store.page(sessionId, null, null, images, digest)
            : store.tail(sessionId, from, images, digest),
        )
        if (this.core.live.get(sessionId) !== live)
          return this.snapshot(sessionId, from, images, digest)
        return this.withBytes(live, images, () => {
          this.core.flushPatches(live)
          const entries = this.heldNow(live, page?.entries ?? [], true)
          const first = entries[0] ? live.positions.get(entries[0].id) : undefined
          const snapshot: SessionSnapshot = {
            session: live.thread.session,
            entries,
            seq: live.seq,
            older: page?.older ?? null,
            plan: first === undefined ? null : this.planBefore(live, this.indexAt(live, first)),
          }
          return page?.digested ? markPageDigested(snapshot) : snapshot
        })
      }
      return this.withBytes(live, images, () => this.liveSnapshot(live, from))
    }
    const record = this.core.recordOf(sessionId)
    const page = await this.parts.checkpoints.readPage(record, (store) =>
      from === undefined
        ? store.page(sessionId, null, null, images, digest)
        : store.tail(sessionId, from, images, digest),
    )
    // It went live, or away, while the page was read.
    if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
      return this.snapshot(sessionId, from, images, digest)
    }
    const hydrated = await this.parts.checkpoints.hydratePage(sessionId, page)
    await this.parts.botAccess.persistStaleBotTargetCards(record, hydrated?.entries)
    if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
      return this.snapshot(sessionId, from, images, digest)
    }
    return this.storedSnapshot(record, hydrated)
  }

  /**
   * What `take` reads of a live session: as it is, or with the bytes of the stored images it
   * holds, which are read first, so `take` still reads it at once, in step with its patches.
   */
  private async withBytes<T extends { entries: ThreadEntry[] }>(
    live: Live,
    images: ImageMode,
    take: () => T,
  ): Promise<T> {
    if (images === 'refs') return take()
    const bytes = new Map<string, string | null>()
    for (;;) {
      const missing = [...imageBlobs(take().entries)].filter((hash) => !bytes.has(hash))
      if (missing.length === 0) break
      await Promise.all(
        missing.map(async (hash) => {
          const blob = await this.parts.prompts.storedBlob(live.id, hash).catch(() => null)
          bytes.set(hash, blob ? Buffer.from(blob.data).toString('base64') : null)
        }),
      )
    }
    const taken = take()
    return { ...taken, entries: taken.entries.map((entry) => withImageBytes(entry, bytes)) }
  }

  private liveSnapshot(live: Live, from: number | undefined): SessionSnapshot {
    this.core.flushPatches(live)
    const { order, byId } = live.thread
    const start =
      from === undefined ? pageStart(order, byId, order.length) : this.indexAt(live, from)
    return {
      session: live.thread.session,
      entries: order.slice(start).map((id) => stripLegacyBotContextFromEntry(byId[id]!)),
      seq: live.seq,
      older: start > 0 ? this.posAt(live, start) : null,
      plan: this.planBefore(live, start),
    }
  }

  /** The view of a session that is not live, with its stored page; empty without one. */
  storedSnapshot(record: SessionRecord, page: ThreadPage | null): SessionSnapshot {
    const view = this.parts.attach.closedView(record)
    // Recover a readable fallback title when opening a cached Codex session whose stale `root` title was cleared.
    if (
      page &&
      record.origin !== 'subagent' &&
      record.origin !== 'task' &&
      harnessOf(record.agentId) === 'codex' &&
      record.customTitle === undefined &&
      record.titleSource === undefined &&
      view.title === null
    ) {
      const firstUser = page.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'user' }> =>
          entry.kind === 'user' && !entry.kettu,
      )
      const recovered = firstUser ? fallbackTitle(firstUser.content) : null
      if (recovered && !isIgnoredCodexTitle(record.agentId, recovered)) {
        view.title = recovered
        record.title = recovered
        if (this.core.records.has(record.id)) this.core.saveIndex(record.id)
      }
    }
    // 离线只读展示历史子代理时，还原已落盘的结束原因与描述，但禁用取消按钮。
    const subagent =
      record.origin === 'subagent' && page?.session.subagent
        ? { ...page.session.subagent, canCancel: false }
        : view.subagent
    const storedUsage =
      page?.session.usage?.cache &&
      page.session.usage.cache.ttl === null &&
      record.cache?.ttl != null &&
      page.session.usage.cache.lastRequestAt === record.cache.lastRequestAt
        ? {
            ...page.session.usage,
            cache: { ...page.session.usage.cache, ttl: record.cache.ttl },
          }
        : page?.session.usage
    const now = this.core.now()
    const snapshot: SessionSnapshot = {
      session: page
        ? {
            ...view,
            config: page.session.config,
            commands: page.session.commands,
            usage: storedUsage ?? null,
            subagent,
            ...(page.session.swarm ? { swarm: page.session.swarm } : {}),
            ...storedContext(page.session.context),
            ...storedSide(view, page.session.sideChat),
            ...storedMetrics(page.session.speed, page.session.lastRequest, page.session.turnCache),
          }
        : view,
      entries: page ? page.entries.map((entry) => settled(entry, now)) : [],
      seq: this.parts.attach.lastSeq(record.id),
      older: page?.older ?? null,
      plan: page?.plan ?? null,
    }
    if (page && page.session.commands.length > 0 && record.origin !== 'subagent') {
      const folderKey = record.scratch ? undefined : pathKey(record.projectPath, this.deps.platform)
      if (!folderKey || !this.deps.projectHooks?.hasSkipped(folderKey)) {
        this.parts.effects.recordCachedCommands(record.agentId, page.session.commands, folderKey, {
          onlyIfMissing: true,
        })
      }
    }
    return page?.digested ? markPageDigested(snapshot) : snapshot
  }

  /** The index of the first entry at or after a position. */
  indexAt(live: Live, pos: number): number {
    const { order } = live.thread
    let low = 0
    let high = order.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (live.positions.get(order[mid]!)! < pos) low = mid + 1
      else high = mid
    }
    return low
  }

  private posAt(live: Live, index: number): number {
    const id = live.thread.order[index]
    return id === undefined ? live.nextPos : live.positions.get(id)!
  }

  /** The indexes of the page before the position `before`, as memory holds the thread. */
  private pageRange(
    live: Live,
    before: number,
    from: number | undefined,
  ): { start: number; end: number } {
    const { order, byId } = live.thread
    const end = this.indexAt(live, before)
    let start = from === undefined ? pageStart(order, byId, end) : this.indexAt(live, from)
    if (from !== undefined) {
      start = Math.min(start, end)
      while (start > 0 && !opensTurn(byId[order[start]!]!, byId[order[start - 1]!]!)) start--
      if (end - start > PAGE_LIMIT) start = end - PAGE_LIMIT
    }
    return { start, end }
  }

  /**
   * The indexes of a bounded window starting at or around `targetPos` and strictly below `before`,
   * as memory holds the thread; null when no entry in memory lies in `[targetPos, before)`.
   */
  private pageWindowRange(
    live: Live,
    before: number,
    targetPos: number,
    alignTurn: boolean,
  ): { start: number; end: number; bound: number } | null {
    const { order, byId } = live.thread
    const bound = this.indexAt(live, before)
    const targetIdx = this.indexAt(live, targetPos)
    if (targetIdx >= bound) return null
    let start = targetIdx
    if (alignTurn) {
      while (start > 0 && !opensTurn(byId[order[start]!]!, byId[order[start - 1]!]!)) start--
      const maxBeforeTarget = Math.max(1, PAGE_LIMIT - PAGE_ENTRIES)
      if (targetIdx - start > maxBeforeTarget) start = targetIdx - maxBeforeTarget
    }
    const maxEnd = Math.min(bound, start + PAGE_LIMIT)
    let end = Math.min(maxEnd, Math.max(start + PAGE_ENTRIES, targetIdx + PAGE_ENTRIES))
    while (end < maxEnd && !opensTurn(byId[order[end]!]!, byId[order[end - 1]!]!)) end++
    if (bound <= start + PAGE_LIMIT && bound - end <= PAGE_ENTRIES) end = bound
    return { start, end, bound }
  }

  /** Whether a snapshot from `from`, or the latest page, reaches before what the window holds. */
  private reachesBack(live: Live, from: number | undefined): boolean {
    if (this.parts.checkpoints.leftOut(live) === 0) return false
    if (from !== undefined) return from < live.windowFrom
    const { order, byId } = live.thread
    return this.posAt(live, pageStart(order, byId, order.length)) < live.windowFrom
  }

  /** A page of a live session read from the store, once what it holds is stored. */
  private async readBack<T extends ThreadPage>(
    live: Live,
    read: (store: ThreadStore) => Promise<T | null>,
  ): Promise<T | null> {
    await this.parts.checkpoints.flushed(live)
    return this.parts.checkpoints.hydratePage(
      live.id,
      await this.parts.checkpoints.readPage(live.record, read),
    )
  }

  /**
   * Stored entries of a live session as memory holds them now: an entry it holds comes from there,
   * one it no longer has goes, and with `toEnd` what it added after them follows.
   */
  private heldNow(live: Live, stored: readonly ThreadEntry[], toEnd: boolean): ThreadEntry[] {
    const { order, byId } = live.thread
    let last = -1
    const entries: ThreadEntry[] = []
    for (const entry of stored) {
      const pos = live.positions.get(entry.id)
      if (pos === undefined) continue
      last = Math.max(last, pos)
      entries.push(stripLegacyBotContextFromEntry(byId[entry.id] ?? entry))
    }
    if (toEnd) {
      for (const id of order.slice(this.indexAt(live, last + 1))) {
        entries.push(stripLegacyBotContextFromEntry(byId[id]!))
      }
    }
    return entries
  }

  /** The latest plan, when it lies before the index `start`. */
  private planBefore(live: Live, start: number): PlanEntry | null {
    const { order, byId } = live.thread
    for (let i = order.length - 1; i >= 0; i--) {
      const entry = byId[order[i]!]
      if (entry?.kind === 'plan') return i < start ? entry : null
    }
    return null
  }

  /**
   * The page before the position `before`, for a renderer scrolling back through the thread; with
   * `from`, reaching back toward the turn holding that position, still bounded by `PAGE_LIMIT`.
   */
  async page(
    sessionId: string,
    before: number,
    from?: number,
    images: ImageMode = 'refs',
    digest = false,
  ): Promise<OlderPage> {
    const live = this.core.live.get(sessionId)
    if (live) {
      if (this.parts.checkpoints.leftOut(live) > 0) {
        const { start, end } = this.pageRange(live, before, from)
        const startPos = this.posAt(live, start)
        const needsStore =
          before <= live.windowFrom ||
          startPos < live.windowFrom ||
          (start === 0 && (from === undefined || from < live.windowFrom) && end < PAGE_LIMIT)
        if (needsStore) {
          const page = await this.readBack(live, (store) =>
            store.page(sessionId, before, from ?? null, images, digest),
          )
          if (this.core.live.get(sessionId) !== live) {
            return this.page(sessionId, before, from, images, digest)
          }
          return this.withBytes(live, images, () => {
            this.core.flushPatches(live)
            const result: OlderPage = {
              entries: this.heldNow(live, page?.entries ?? [], false),
              older: page?.older ?? null,
            }
            return page?.digested ? markPageDigested(result) : result
          })
        }
      }
      return this.withBytes(live, images, () => {
        // Patches go out before the page, so the renderer has every change to the entries it holds.
        this.core.flushPatches(live)
        const { order, byId } = live.thread
        const { start, end } = this.pageRange(live, before, from)
        return {
          entries: order.slice(start, end).map((id) => stripLegacyBotContextFromEntry(byId[id]!)),
          older:
            start > 0 || this.parts.checkpoints.leftOut(live) > 0 ? this.posAt(live, start) : null,
        }
      })
    }
    const record = this.core.recordOf(sessionId)
    const page = await this.parts.checkpoints.readPage(record, (store) =>
      store.page(sessionId, before, from ?? null, images, digest),
    )
    if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
      return this.page(sessionId, before, from, images, digest)
    }
    const hydrated = await this.parts.checkpoints.hydratePage(sessionId, page)
    if (!hydrated) return { entries: [], older: null }
    await this.parts.botAccess.persistStaleBotTargetCards(record, hydrated.entries)
    if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
      return this.page(sessionId, before, from, images, digest)
    }
    const now = this.core.now()
    const result: OlderPage = {
      entries: hydrated.entries.map((entry) => settled(entry, now)),
      older: hydrated.older,
    }
    return hydrated.digested ? markPageDigested(result) : result
  }

  /**
   * A bounded window of entries starting at or around `options.from` / `options.entryId` and
   * strictly below `before`, for direct outline/search jumps and on-demand gap loading.
   */
  async pageWindow(
    sessionId: string,
    before: number,
    options: PageWindowOptions,
    images: ImageMode = 'refs',
    digest = false,
  ): Promise<PageWindow> {
    const alignTurn = options.alignTurn !== false
    const live = this.core.live.get(sessionId)
    if (live) {
      const targetPos =
        options.from !== undefined
          ? options.from
          : options.entryId !== undefined
            ? live.positions.get(options.entryId)
            : undefined
      if (targetPos === undefined || targetPos >= before) {
        return this.withBytes(live, images, () => {
          this.core.flushPatches(live)
          return { entries: [], older: null, newer: null }
        })
      }
      if (this.parts.checkpoints.leftOut(live) > 0) {
        const range =
          targetPos >= live.windowFrom && before > live.windowFrom
            ? this.pageWindowRange(live, before, targetPos, alignTurn)
            : null
        const needsStore =
          targetPos < live.windowFrom ||
          before <= live.windowFrom ||
          (range !== null && this.posAt(live, range.start) < live.windowFrom) ||
          (alignTurn && range !== null && range.start === 0)
        if (needsStore) {
          const page = await this.readBack<ThreadPageWindow>(live, (store) =>
            store.pageWindow(sessionId, before, { from: targetPos, alignTurn }, images, digest),
          )
          if (this.core.live.get(sessionId) !== live) {
            return this.pageWindow(sessionId, before, options, images, digest)
          }
          return this.withBytes(live, images, () => {
            this.core.flushPatches(live)
            const result: PageWindow = {
              entries: this.heldNow(live, page?.entries ?? [], false),
              older: page?.older ?? null,
              newer: page?.newer ?? null,
            }
            return page?.digested ? markPageDigested(result) : result
          })
        }
      }
      return this.withBytes(live, images, () => {
        this.core.flushPatches(live)
        const { order, byId } = live.thread
        const range = this.pageWindowRange(live, before, targetPos, alignTurn)
        if (!range) return { entries: [], older: null, newer: null }
        return {
          entries: order
            .slice(range.start, range.end)
            .map((id) => stripLegacyBotContextFromEntry(byId[id]!)),
          older:
            range.start > 0 || this.parts.checkpoints.leftOut(live) > 0
              ? this.posAt(live, range.start)
              : null,
          newer: range.end < range.bound ? this.posAt(live, range.end) : null,
        }
      })
    }
    const record = this.core.recordOf(sessionId)
    const page = await this.parts.checkpoints.readPage<ThreadPageWindow>(record, (store) =>
      store.pageWindow(sessionId, before, options, images, digest),
    )
    if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
      return this.pageWindow(sessionId, before, options, images, digest)
    }
    const hydrated = await this.parts.checkpoints.hydratePage(sessionId, page)
    if (!hydrated) return { entries: [], older: null, newer: null }
    await this.parts.botAccess.persistStaleBotTargetCards(record, hydrated.entries)
    if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
      return this.pageWindow(sessionId, before, options, images, digest)
    }
    const now = this.core.now()
    const result: PageWindow = {
      entries: hydrated.entries.map((entry) => settled(entry, now)),
      older: hydrated.older,
      newer: hydrated.newer,
    }
    return hydrated.digested ? markPageDigested(result) : result
  }

  /** One entry of the thread whole, as a device opens a step its page held as a digest. */
  async entry(
    sessionId: string,
    entryId: string,
    images: ImageMode = 'refs',
  ): Promise<ThreadEntry> {
    const live = this.core.live.get(sessionId)
    if (live && !(entryId in live.thread.byId) && live.positions.has(entryId)) {
      const stored = await this.readStoredEntry(live.record, entryId, images)
      if (!stored) throw notFound(t('session.noEntry'))
      return settled(stored, this.core.now())
    }
    if (live) {
      this.parts.botAccess.reconcileBotTargetAccess(live)
      const { entries } = await this.withBytes(live, images, () => {
        // Patches go out first, so the patches after the entry are the ones it does not hold.
        this.core.flushPatches(live)
        const entry = live.thread.byId[entryId]
        return { entries: entry ? [stripLegacyBotContextFromEntry(entry)] : [] }
      })
      if (!entries[0]) throw notFound(t('session.noEntry'))
      return entries[0]
    }
    const record = this.core.recordOf(sessionId)
    const entry = await this.readStoredEntry(record, entryId, images)
    if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
      return this.entry(sessionId, entryId, images)
    }
    if (!entry) throw notFound(t('session.noEntry'))
    if (entry.kind === 'bot_target_access' && entry.outcome === null) {
      await this.parts.botAccess.persistStaleBotTargetCards(record, [entry])
    }
    return settled(entry, this.core.now())
  }

  /** One entry as the thread store holds it; undefined when it holds none, or cannot be read. */
  async readStoredEntry(
    record: SessionRecord,
    entryId: string,
    images: ImageMode,
  ): Promise<ThreadEntry | undefined> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return undefined
    let stored: StoredEntry | null = null
    try {
      stored = await store.entry(record.id, entryId, images)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
      )
    }
    if (!stored || !this.parts.checkpoints.isCurrent(record, stored.head)) return undefined
    // A tool entry stored with an artifact link comes as the page gives it, without the link.
    return sanitizeEntries(splitLinks([stored.entry]) ?? [stored.entry]).find(
      ({ id }) => id === entryId,
    )
  }

  /** What waits for the user's answer in a session, for a client that shows only that. */
  async requests(
    sessionId: string,
    images: ImageMode = 'refs',
  ): Promise<{ entries: ThreadEntry[]; askedAt?: Record<string, number> }> {
    const record = this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    if (!live) {
      if (record.archivedAt !== undefined || !record.waitingDecisions?.length) {
        return { entries: [] }
      }
      const stored = await this.parts.checkpoints.readThread(record).catch(() => null)
      if (!stored) return { entries: [] }
      const pending = new Set(record.waitingDecisions)
      const entries = stored.entries
        .map((item) => item.entry)
        .filter(
          (entry): entry is DecisionEntry =>
            entry.kind === 'decision' && entry.status === 'waiting' && pending.has(entry.id),
        )
      const askedAt: Record<string, number> = {}
      for (const entry of entries) askedAt[entry.id] = entry.at
      if (images === 'refs' || entries.length === 0) return { entries, askedAt }
      const bytes = new Map<string, string | null>()
      await Promise.all(
        [...imageBlobs(entries)].map(async (hash) => {
          const blob = await this.parts.prompts.storedBlob(sessionId, hash).catch(() => null)
          bytes.set(hash, blob ? Buffer.from(blob.data).toString('base64') : null)
        }),
      )
      return {
        entries: entries.map((entry) => withImageBytes(entry, bytes)),
        askedAt,
      }
    }
    this.parts.botAccess.reconcileBotTargetAccess(live)
    return this.withBytes(live, images, () => {
      // Patches go out first, so the patches after the entries are the ones they do not hold.
      this.core.flushPatches(live)
      const entries = this.parts.botAccess.waitingEntriesOf(live)
      const askedAt: Record<string, number> = {}
      for (const entry of entries) {
        const key =
          entry.kind === 'tool' || entry.kind === 'bot_work_request'
            ? entry.permission?.requestId
            : entry.id
        const at = key === undefined ? undefined : live.waitingSince.get(key)
        if (at !== undefined) askedAt[entry.id] = at
        else if (entry.kind === 'decision') askedAt[entry.id] = entry.at
      }
      return { entries, askedAt }
    })
  }

  private requestsTarget(sessionId: string): RequestsTarget {
    const record = this.core.recordOf(sessionId)
    const parent =
      record.origin === 'subagent' && record.parentId ? this.core.recordOf(record.parentId) : null
    return {
      agentId: record.agentId,
      cwd: workDir(record),
      acpSessionId: record.acpSessionId,
      configDir: record.configDir ?? null,
      parentAcpSessionId: parent?.acpSessionId ?? null,
    }
  }

  async modelRequests(sessionId: string, before: string | null): Promise<ModelRequestsPage | null> {
    const target = this.requestsTarget(sessionId)
    return (await this.deps.modelRequests?.page(target, before)) ?? null
  }

  async modelRequestsOverview(sessionId: string): Promise<ModelRequestsOverview | null> {
    const target = this.requestsTarget(sessionId)
    return (await this.deps.modelRequests?.summary(target)) ?? null
  }

  async modelRequestRaw(sessionId: string, raw: string, full: boolean): Promise<ModelRequestRaw> {
    const reader = this.deps.modelRequests
    if (!reader) throw notFound(t('session.noRequestRecord'))
    return reader.raw(this.requestsTarget(sessionId), raw, full)
  }

  /** The session's user messages, oldest first: first line, the text a filter reads, time and title. */
  async outline(sessionId: string): Promise<{ entries: OutlineEntry[] }> {
    const { rows } = await this.outlineRows(sessionId)
    return { entries: rows.map((row) => ({ ...row, text: firstLine(row.text), body: row.text })) }
  }

  /**
   * The sessions whose messages hold every word of `query`, each with its latest such message, as
   * the index finds them. A session no session list shows is left out before the most recently
   * changed `SEARCH_SESSIONS` are kept. Archived sessions and sessions in archived projects are
   * excluded unless `includeArchived` is true.
   */
  async search(
    query: string,
    options?: { includeArchived?: boolean },
  ): Promise<{ hits: ConversationHit[]; indexing: SearchIndexing | null }> {
    const words = queryWords(query)
    const threads = this.deps.threads
    if (!longEnough(words) || !threads) return { hits: [], indexing: null }
    const includeArchived = options?.includeArchived === true
    const { candidates, indexing } = await threads.search(words)
    const picks = candidates
      .filter((c) => this.searchable(c.sessionId, includeArchived))
      .slice(0, SEARCH_SESSIONS)
    const found = new Map(
      (await threads.snippets(words, picks)).map((snippet) => [snippet.sessionId, snippet]),
    )
    const hits = picks.flatMap((candidate): ConversationHit[] => {
      const snippet = found.get(candidate.sessionId)
      if (!snippet) return []
      const record =
        this.core.live.get(candidate.sessionId)?.record ??
        this.core.records.get(candidate.sessionId)
      const isArchivedHit = record !== undefined && this.core.isArchived(record)
      return [
        {
          sessionId: candidate.sessionId,
          pos: candidate.pos,
          entryId: snippet.entryId,
          role: snippet.role,
          snippet: snippet.snippet,
          matches: candidate.matches,
          ...(includeArchived && isArchivedHit
            ? { summary: this.parts.summaries.summary(candidate.sessionId), archived: true }
            : {}),
        },
      ]
    })
    return { hits, indexing }
  }

  /**
   * The messages of one session that hold every word of `query`, oldest first. A live session
   * writes its pending entries first, so a reply that has just ended is found.
   */
  async find(
    sessionId: string,
    query: string,
  ): Promise<{ matches: SessionFindMatch[]; capped: boolean; indexing: SearchIndexing | null }> {
    const words = queryWords(query)
    const threads = this.deps.threads
    if (!longEnough(words) || !threads) return { matches: [], capped: false, indexing: null }
    const live = this.core.live.get(sessionId)
    if (!live && !this.core.records.has(sessionId)) {
      return { matches: [], capped: false, indexing: null }
    }
    if (live) await this.parts.checkpoints.flushed(live)
    const { matches, capped, indexing } = await threads.find(sessionId, words, FIND_MESSAGES)
    return { matches, capped, indexing }
  }

  /**
   * Whether a session list shows the session: not a sub-agent's, not prepared or missing, and not
   * archived (itself, under an archived parent, or inside an archived project) unless requested.
   */
  private searchable(sessionId: string, includeArchived = false): boolean {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    return (
      record !== undefined &&
      record.origin !== 'subagent' &&
      !(
        record.origin === 'bot_work' &&
        this.parts.botSessions.botWorkVisibilityOf(record) !== 'project'
      ) &&
      !live?.prepared &&
      !this.parts.summaries.isMissing(sessionId) &&
      (includeArchived ||
        (!this.core.isArchived(record) && !this.parts.worktrees.isProjectArchived(record)))
    )
  }

  /**
   * The user messages with their text and titles, and the session's model: from memory while it
   * is live, with the titles stored, and from the thread store otherwise.
   */
  /** 判断活跃会话是否包含会影响大纲视图的未落盘变更，避免流式工具/回复输出触发无效强刷。 */
  private hasOutlineChanges(live: Live): boolean {
    if (live.rewrite || live.cutAt !== null) return true
    for (const id of live.dirty) {
      if (live.thread.byId[id]?.kind === 'user') return true
    }
    return false
  }

  /** 判断活跃会话是否包含会影响侧栏产物/链接/末轮回复视图的未落盘变更。 */
  private hasOutputsChanges(live: Live): boolean {
    if (live.rewrite || live.cutAt !== null || live.sessionDirty) return true
    for (const id of live.dirty) {
      const kind = live.thread.byId[id]?.kind
      if (kind === 'artifact' || kind === 'agent' || kind === 'plan' || kind === 'turn_end') {
        return true
      }
    }
    return false
  }

  private async outlineRows(
    sessionId: string,
  ): Promise<{ rows: OutlineRow[]; model: string | null }> {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.recordOf(sessionId)
    // 仅当存在会影响大纲行的脏变更时先触发落盘，流式工具/回复输出期间不强刷 writer。
    if (live && this.hasOutlineChanges(live)) await this.parts.checkpoints.flushed(live)
    const stored = await this.readOutline(record)
    const current = this.core.live.get(sessionId)
    if (!current) {
      return stored
        ? { rows: stored.entries, model: modelOf(stored.session.config) }
        : { rows: [], model: null }
    }
    const titles = new Map(stored?.entries.map((row) => [row.pos, row.title]))
    const rows: OutlineRow[] = []
    for (const id of current.thread.order) {
      const entry = current.thread.byId[id]
      const pos = current.positions.get(id)
      if (
        entry?.kind !== 'user' ||
        entry.from ||
        entry.approval ||
        entry.kettu ||
        pos === undefined
      ) {
        continue
      }
      rows.push({
        pos,
        entryId: id,
        text: outlineText(entry.content),
        title: titles.get(pos) ?? null,
        ...(entry.at !== undefined && { at: entry.at }),
      })
    }
    return { rows, model: modelOf(current.thread.session.config) }
  }

  /** What the session made, for its card in the sidebar, a live session's latest entries included. */
  async outputs(sessionId: string): Promise<SessionOutputs> {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.recordOf(sessionId)
    const changed = Boolean(live && this.hasOutputsChanges(live))
    if (live && changed) await this.parts.checkpoints.flushed(live)
    const store = this.deps.threads
    const none: SessionOutputs = {
      artifacts: [],
      references: [],
      reply: null,
      turnMs: null,
      turnStartedAt: live?.thread.session.turnStartedAt ?? null,
    }
    if (!store || !record.acpSessionId) return none
    const accountId = this.deps.artifactAccount?.() ?? null
    const flightKey = `${record.id}\0${accountId ?? ''}\0${record.acpSessionId}`
    // 当本次未触发新落盘且同一会话已有相同查询在途时，直接复用并发请求结果。
    if (!changed) {
      const existing = this.outputsInFlight.get(flightKey)
      if (existing) return existing
    }
    const run = (async (): Promise<SessionOutputs> => {
      try {
        const stored = await store.outputs(record.id, accountId)
        if (!stored || !this.parts.checkpoints.isCurrent(record, stored.head)) return none
        const dismissed = dismissedReferenceKeys(record)
        const references =
          dismissed.size === 0
            ? stored.outputs.references
            : stored.outputs.references.filter((url) => {
                const key = githubReferenceKey(url)
                return !key || !dismissed.has(key)
              })
        return { ...stored.outputs, references, turnStartedAt: none.turnStartedAt }
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `Could not read what session ${record.id} made: ${(error as Error).message}`,
        )
        return none
      }
    })()
    this.outputsInFlight.set(flightKey, run)
    const cleanup = (): void => {
      if (this.outputsInFlight.get(flightKey) === run) this.outputsInFlight.delete(flightKey)
    }
    run.then(cleanup, cleanup)
    return run
  }

  private async readOutline(record: SessionRecord): Promise<StoredOutline | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    try {
      const outline = await store.outline(record.id)
      if (!outline || !this.parts.checkpoints.isCurrent(record, outline.head)) return null
      return {
        ...outline,
        entries: outline.entries.map((row) => ({
          ...row,
          text: stripLegacyBotContext(row.text).slice(0, OUTLINE_TEXT),
          title: sanitizedTitle(row.title),
        })),
      }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the outline of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * Has the agent title the session's untitled messages and stores the titles. One runs at a time
   * for a session, and none for 5 minutes after one failed; either way the answer is empty.
   */
  async outlineTitles(sessionId: string): Promise<{ titles: OutlineTitle[] }> {
    const record = this.core.recordOf(sessionId)
    const failedAt = this.summaryFailedAt.get(sessionId)
    if (
      record.origin === 'subagent' ||
      this.titling.has(sessionId) ||
      (failedAt !== undefined && this.core.now() - failedAt < SUMMARY_RETRY_MS)
    ) {
      return { titles: [] }
    }
    this.titling.add(sessionId)
    let writer = record.agentId
    try {
      const { rows, model } = await this.outlineRows(sessionId)
      const untitled = rows.filter((row) => row.title === null && row.text.trim() !== '')
      if (untitled.length === 0) return { titles: [] }
      const { value: titles } = await this.parts.lightTasks.runLightTask({
        preferredAgentId: record.agentId,
        preferredModel: model,
        preferredProvider: record.provider ?? null,
        run: async (runtime, target, providerLaunch) => {
          writer = target.agentId
          await mkdir(this.deps.reportsDir, { recursive: true })
          return writeTitles(runtime, {
            dir: this.deps.reportsDir,
            model: target.model,
            messages: untitled,
            log: (message) => this.deps.diagnostics.log('warn', message),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      this.summaryFailedAt.delete(sessionId)
      await this.deps.threads?.setOutlineTitles(sessionId, titles).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not store the outline titles of session ${sessionId}: ${(error as Error).message}`,
        )
      })
      return { titles }
    } catch (error) {
      this.summaryFailedAt.set(sessionId, this.core.now())
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : writer
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(failedId)}: could not title the outline of session ${sessionId}: ${logText(cause)}`,
      )
      return { titles: [] }
    } finally {
      this.titling.delete(sessionId)
    }
  }

  /** The session's turns as the history tool reads them, numbered over the whole thread. */
  async historyTurns(sessionId: string): Promise<RenderedTurn[]> {
    const name = (id: AgentId): string => this.deps.agents.name(id)
    if (!this.core.live.has(sessionId)) {
      const record = this.core.recordOf(sessionId)
      const entries = await this.storedHistory(record)
      if (entries) return threadTurns(entries, this.parts.botSessions.firstAgentOf(record), name)
    }
    const live = await this.parts.release.revive(sessionId)
    if (this.parts.checkpoints.leftOut(live) > 0) {
      await this.parts.checkpoints.flushed(live)
      const entries = await this.storedHistory(live.record)
      if (entries)
        return threadTurns(entries, this.parts.botSessions.firstAgentOf(live.record), name)
      await this.parts.checkpoints.ensureWhole(live)
    }
    return threadTurns(
      threadEntries(live.thread),
      this.parts.botSessions.firstAgentOf(live.record),
      name,
    )
  }

  /**
   * `limit` turns of a session ending before turn `before`, with how many it has. A stopped
   * session's are read from the thread store alone, never its whole thread.
   */
  async historyTurnPage(
    sessionId: string,
    before: number | undefined,
    limit: number,
  ): Promise<HistoryPage> {
    const live = this.core.live.get(sessionId)
    if (!live || this.parts.checkpoints.leftOut(live) > 0) {
      if (live) await this.parts.checkpoints.flushed(live)
      const page = await this.storedHistoryPage(this.core.recordOf(sessionId), before, limit)
      if (page) return page
    }
    const all = await this.historyTurns(sessionId)
    return { turns: historyPage(all, before, limit), total: all.length }
  }

  /** As `storedHistory`, for a page of turns; null when only the whole thread can tell. */
  private async storedHistoryPage(
    record: SessionRecord,
    before: number | undefined,
    limit: number,
  ): Promise<HistoryPage | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    let stored: StoredHistory | null
    try {
      stored = await store.history(
        record.id,
        before ?? null,
        limit,
        record.rewound?.entryId ?? null,
      )
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the history of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (
      !stored ||
      stored.total === 0 ||
      !this.parts.checkpoints.isCurrent(record, stored.head) ||
      (await this.parts.release.writtenOutside(record))
    ) {
      return null
    }
    const now = this.core.now()
    const raw = sanitizeEntries(stored.entries.map((item) => item.entry))
    const entries = (splitLinks(raw) ?? raw).map((entry) => settled(entry, now))
    const agentId = stored.agentId ?? this.parts.botSessions.firstAgentOf(record)
    const offset = stored.first - 1
    const turns = threadTurns(entries, agentId, (id) => this.deps.agents.name(id)).map((turn) => ({
      ...turn,
      number: turn.number + offset,
    }))
    return { turns, total: stored.total }
  }

  /**
   * A stopped session's entries as a revive would show them, read without reviving it, so reading
   * a long session's history never keeps its whole thread in memory. Null when only a revive can
   * tell: nothing is stored, or a program outside Kettu wrote to the session since.
   */
  private async storedHistory(record: SessionRecord): Promise<ThreadEntry[] | null> {
    const stored = await this.parts.checkpoints.readThread(record)
    if (
      !stored ||
      isEmptyStoredThread(
        record,
        stored.entries.map((item) => item.entry),
        0,
        null,
        stored.setAside.length,
      ) ||
      (await this.parts.release.writtenOutside(record))
    ) {
      return null
    }
    let entries = stored.entries.map((item) => item.entry)
    const rewound = record.rewound
    const cutAt = rewound ? entries.findIndex((entry) => entry.id === rewound.entryId) : -1
    if (cutAt >= 0) entries = entries.slice(0, cutAt)
    entries = splitLinks(entries) ?? entries
    const now = this.core.now()
    return entries.map((entry) => settled(entry, now))
  }
}
