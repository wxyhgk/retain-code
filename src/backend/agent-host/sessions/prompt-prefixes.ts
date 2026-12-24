// The frozen start of each session's prompt, kept so that a resumed session sends the same one and
// the provider's cache holds. The payloads are files named by their hash, which sessions share, so
// one that no session refers to any more is swept.

import path from 'node:path'
import type { SessionOptions } from '../connection'
import { mapLimit } from '../system/map-limit'
import { hashPromptPrefixPayload, PromptPrefixStore } from '../turns/prompt-prefix-store'
import type { PromptPrefixPayload, PromptPrefixSnapshot, SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { SessionCore } from './core'
import { PROMPT_PREFIX_SWEEP_DELAY_MS } from './constants'
import { isFrozenPromptPrefixCompatible } from './worktree-records'

export class SessionPromptPrefixes {
  /** Content-addressed external store for frozen prompt prefix payloads. */
  private readonly promptPrefixes: PromptPrefixStore
  /** Debounced GC timer sweeping unreferenced prompt prefix files after drops/archives/deletes. */
  private promptPrefixSweepTimer: ReturnType<typeof setTimeout> | null = null
  /** Whether a sweep of unreferenced prompt prefix files is waiting to run. */
  private promptPrefixSweepPending = false

  toolPlugins = false

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'diagnostics' | 'file' | 'promptPrefixes'>,
    private readonly core: SessionCore,
  ) {
    this.promptPrefixes =
      deps.promptPrefixes ??
      new PromptPrefixStore(path.join(path.dirname(deps.file.file), 'prompt-prefixes'), {
        log: (level, message) => deps.diagnostics.log(level, message),
      })
  }

  /** Waits until the store has written what it was given. */
  flush(): Promise<void> {
    return this.promptPrefixes.flush()
  }

  /** Whether a sweep is due, which a flush runs at once instead of waiting for its timer. */
  isSweepPending(): boolean {
    return this.promptPrefixSweepPending
  }

  shutdown(): void {
    if (this.promptPrefixSweepTimer) clearTimeout(this.promptPrefixSweepTimer)
    this.promptPrefixSweepTimer = null
  }

  private referencedPromptPrefixHashes(): Set<string> {
    const hashes = new Set<string>()
    for (const record of this.core.records.values()) {
      if (record.promptPrefixRef?.hash) hashes.add(record.promptPrefixRef.hash)
    }
    for (const live of this.core.live.values()) {
      if (live.record.promptPrefixRef?.hash) hashes.add(live.record.promptPrefixRef.hash)
    }
    return hashes
  }

  hasPromptPrefixFor(record: SessionRecord, acpSessionId: string): boolean {
    return acpSessionId !== '' && record.promptPrefixRef?.acpSessionId === acpSessionId
  }

  clearPromptPrefix(record: SessionRecord, scheduleSweep = true): boolean {
    const had = record.promptPrefixRef !== undefined || record.promptPrefixSnapshot !== undefined
    if (!had) return false
    delete record.promptPrefixRef
    delete record.promptPrefixSnapshot
    if (scheduleSweep) this.schedulePromptPrefixSweep()
    return true
  }

  schedulePromptPrefixSweep(): void {
    if (this.deps.file.readOnly) return
    this.promptPrefixSweepPending = true
    if (this.core.stopped || this.promptPrefixSweepTimer !== null) return
    this.promptPrefixSweepTimer = setTimeout(() => {
      this.promptPrefixSweepTimer = null
      void this.sweepPromptPrefixes()
    }, PROMPT_PREFIX_SWEEP_DELAY_MS)
    this.promptPrefixSweepTimer.unref?.()
  }

  async sweepPromptPrefixes(): Promise<number> {
    if (this.promptPrefixSweepTimer !== null) {
      clearTimeout(this.promptPrefixSweepTimer)
      this.promptPrefixSweepTimer = null
    }
    this.promptPrefixSweepPending = false
    if (this.core.listIncomplete) return 0
    return this.promptPrefixes.sweep(() => this.referencedPromptPrefixHashes())
  }

  /**
   * Migrates legacy inline `promptPrefixSnapshot` payloads from `sessions.json` into the
   * content-addressed store, drops snapshots/refs on archived or stale records, and sweeps any
   * unreferenced hash files on disk.
   */
  async migrateAndSweepPromptPrefixes(): Promise<void> {
    if (this.deps.file.readOnly) return
    const toMigrate: Array<{ record: SessionRecord; snapshot: PromptPrefixSnapshot }> = []
    const refsToValidate: Array<{ record: SessionRecord; hash: string }> = []
    const dirtyIds: string[] = []
    for (const record of this.core.records.values()) {
      if (this.core.isArchived(record)) {
        if (this.clearPromptPrefix(record, false)) dirtyIds.push(record.id)
        continue
      }
      const snapshot = record.promptPrefixSnapshot
      if (snapshot) {
        if (
          record.acpSessionId !== '' &&
          snapshot.acpSessionId === record.acpSessionId &&
          isFrozenPromptPrefixCompatible(record, snapshot)
        ) {
          toMigrate.push({ record, snapshot })
        } else {
          delete record.promptPrefixSnapshot
          dirtyIds.push(record.id)
        }
      }
      if (
        record.promptPrefixRef &&
        (record.acpSessionId === '' || record.promptPrefixRef.acpSessionId !== record.acpSessionId)
      ) {
        delete record.promptPrefixRef
        dirtyIds.push(record.id)
      } else if (record.promptPrefixRef && record.origin === 'bot_work') {
        refsToValidate.push({ record, hash: record.promptPrefixRef.hash })
      }
    }
    if (refsToValidate.length > 0) {
      const byHash = new Map<string, SessionRecord[]>()
      for (const { record, hash } of refsToValidate) {
        const list = byHash.get(hash)
        if (list) list.push(record)
        else byHash.set(hash, [record])
      }
      await mapLimit([...byHash.entries()], 8, async ([hash, records]) => {
        const payload = await this.promptPrefixes.get(hash)
        if (!payload) return
        for (const record of records) {
          if (!isFrozenPromptPrefixCompatible(record, payload)) {
            delete record.promptPrefixRef
            dirtyIds.push(record.id)
          }
        }
      })
    }
    if (toMigrate.length > 0) {
      const byHash = new Map<
        string,
        {
          payload: PromptPrefixPayload
          entries: Array<{ record: SessionRecord; acpSessionId: string }>
        }
      >()
      for (const { record, snapshot } of toMigrate) {
        const payload: PromptPrefixPayload = {
          memory: snapshot.memory ? { text: snapshot.memory.text } : null,
          botContext: snapshot.botContext,
          ...(snapshot.systemPromptAppend !== undefined
            ? { systemPromptAppend: snapshot.systemPromptAppend }
            : {}),
        }
        const { hash } = hashPromptPrefixPayload(payload)
        let group = byHash.get(hash)
        if (!group) {
          group = { payload, entries: [] }
          byHash.set(hash, group)
        }
        group.entries.push({ record, acpSessionId: snapshot.acpSessionId })
      }
      await mapLimit([...byHash.values()], 8, async (group) => {
        const { hash, persisted } = await this.promptPrefixes.put(group.payload)
        if (!persisted) return
        for (const { record, acpSessionId } of group.entries) {
          record.promptPrefixRef = { acpSessionId, hash }
          delete record.promptPrefixSnapshot
          dirtyIds.push(record.id)
        }
      })
    }
    if (dirtyIds.length > 0) {
      this.core.saveIndex(dirtyIds)
    }
    await this.sweepPromptPrefixes()
  }

  async loadFrozenPromptPrefix(
    record: SessionRecord,
    freshPrefix: boolean,
  ): Promise<PromptPrefixPayload | null> {
    if (freshPrefix || record.acpSessionId === '') return null
    const ref = record.promptPrefixRef
    if (ref && ref.acpSessionId === record.acpSessionId) {
      const payload = await this.promptPrefixes.get(ref.hash)
      if (payload) {
        if (isFrozenPromptPrefixCompatible(record, payload)) return payload
        // Stale or role/worktree-mismatched prefix (e.g. legacy Bot worktree/role cache on an
        // in-place session): drop it so this attach rebuilds and re-freezes a valid prefix.
        this.clearPromptPrefix(record)
        if (this.core.records.get(record.id) === record) this.core.saveIndex(record.id)
        return null
      }
      // Missing or corrupt blob on disk: drop the dangling ref so this attach re-freezes cleanly.
      delete record.promptPrefixRef
      if (this.core.records.get(record.id) === record) this.core.saveIndex(record.id)
    }
    const legacy = record.promptPrefixSnapshot
    if (legacy && legacy.acpSessionId === record.acpSessionId) {
      const payload: PromptPrefixPayload = {
        memory: legacy.memory ? { text: legacy.memory.text } : null,
        botContext: legacy.botContext,
        ...(legacy.systemPromptAppend !== undefined
          ? { systemPromptAppend: legacy.systemPromptAppend }
          : {}),
      }
      if (isFrozenPromptPrefixCompatible(record, payload)) return payload
      this.clearPromptPrefix(record)
      if (this.core.records.get(record.id) === record) this.core.saveIndex(record.id)
      return null
    }
    return null
  }

  /** Freezes the initial static prompt prefix payload for `acpSessionId` in the external store. */
  freezePromptPrefix(
    record: SessionRecord,
    attach: SessionOptions,
    acpSessionId: string,
    supportsSystemPromptAppend: boolean,
  ): void {
    if (!acpSessionId) return
    const previousHash = record.promptPrefixRef?.hash
    const payload: PromptPrefixPayload = {
      memory: attach.memory ? { text: attach.memory.text } : null,
      botContext: attach.botContext ?? null,
      ...(supportsSystemPromptAppend
        ? { systemPromptAppend: attach.systemPromptAppend ?? null }
        : {}),
    }
    const hash = this.promptPrefixes.putQueued(payload)
    record.promptPrefixRef = { acpSessionId, hash }
    delete record.promptPrefixSnapshot
    if (previousHash !== undefined && previousHash !== hash) {
      this.schedulePromptPrefixSweep()
    }
  }
}
