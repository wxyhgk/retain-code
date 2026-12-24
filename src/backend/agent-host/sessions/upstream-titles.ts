// Sends the titles Kettu keeps back to the agents that take one, such as Codex's `thread/name/set`:
// one session's syncs run in order, and a title that another overtook is not sent.

import { harnessOf, type AgentId } from '@shared/thread'
import { AgentRequestError } from '../connection'
import type { SessionRecord } from '../storage'
import type { SessionCore } from './core'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionParts } from './parts'
import { effectiveRecordTitle } from './titles'
import { unknownSession } from './turn-errors'

export class SessionUpstreamTitles {
  /** Serialized, coalesced upstream title sync runners per session id. */
  private readonly syncs = new Map<string, { pending: string | null; running: Promise<void> }>()
  /** Last upstream title synced for each session's active thread, for initial-bind deduplication. */
  private readonly lastSynced = new Map<string, string>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'diagnostics'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'switching'>,
  ) {}

  /**
   * Returns a Kettu-owned title to push when a session binds to a fresh upstream thread, skipping
   * temporary first-message fallback placeholders (`titleSource === undefined`).
   */
  private initialUpstreamTitle(
    record: SessionRecord,
    live?: Live,
    options?: { includeAgent?: boolean },
  ): string | null {
    if (record.customTitle !== undefined) return record.customTitle
    const hasOwnedTitle =
      record.titleSource === 'written' ||
      record.titleSource === 'given' ||
      (options?.includeAgent === true && record.titleSource === 'agent')
    if (!hasOwnedTitle) return null
    return effectiveRecordTitle(record, live ? live.thread.session.title : record.title)
  }

  syncInitialUpstreamTitle(live: Live, options?: { includeAgent?: boolean }): void {
    const title = this.initialUpstreamTitle(live.record, live, options)
    if (title) this.syncUpstreamTitle(live.id, title, { dedupe: true })
  }

  private upstreamTitleTargets(
    record: SessionRecord,
  ): { agentId: AgentId; acpSessionId: string }[] {
    const owned = [
      { agentId: record.agentId, acpSessionId: record.acpSessionId },
      ...(record.earlier ?? []),
    ]
    const seen = new Set<string>()
    const targets: { agentId: AgentId; acpSessionId: string }[] = []
    for (const owner of owned) {
      if (owner.acpSessionId === '') continue
      if (!this.deps.agents.has(owner.agentId) || this.deps.agents.isDisabled?.(owner.agentId)) {
        continue
      }
      const runtime = this.deps.agents.runtime(owner.agentId)
      if (runtime) {
        if (
          !runtime.init.capabilities.renameSession ||
          typeof runtime.connection.renameSession !== 'function'
        ) {
          continue
        }
      } else if (
        harnessOf(owner.agentId) !== 'codex' ||
        typeof this.deps.agents.ensureReady !== 'function'
      ) {
        continue
      }
      const key = `${owner.agentId}\0${owner.acpSessionId}`
      if (seen.has(key)) continue
      seen.add(key)
      targets.push({ agentId: owner.agentId, acpSessionId: owner.acpSessionId })
    }
    return targets
  }

  /**
   * Best-effort, per-session serialized sync of Kettu session titles back to upstream agents that
   * declare `capabilities.renameSession` (such as Codex `thread/name/set`).
   */
  syncUpstreamTitle(sessionId: string, title: string, options?: { dedupe?: boolean }): void {
    if (this.core.stopped) return
    const normalized = title.trim().replace(/\s+/g, ' ')
    if (!normalized) return
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin === 'subagent' || live?.prepared || this.core.isArchived(record)) {
      return
    }
    if (this.upstreamTitleTargets(record).length === 0) return
    if (options?.dedupe) {
      const key = `${record.agentId}\0${record.acpSessionId}\0${normalized}`
      if (this.lastSynced.get(sessionId) === key) return
    }
    const existing = this.syncs.get(sessionId)
    if (existing) {
      existing.pending = normalized
      return
    }
    const state: { pending: string | null; running: Promise<void> } = {
      pending: normalized,
      running: Promise.resolve(),
    }
    state.running = this.runUpstreamTitleSync(sessionId, state).finally(() => {
      if (this.syncs.get(sessionId) === state) {
        this.syncs.delete(sessionId)
      }
    })
    this.syncs.set(sessionId, state)
  }

  private async runUpstreamTitleSync(
    sessionId: string,
    state: { pending: string | null; running: Promise<void> },
  ): Promise<void> {
    while (state.pending !== null && !this.core.stopped) {
      const nextTitle = state.pending
      state.pending = null
      const live = this.core.live.get(sessionId)
      const record = live?.record ?? this.core.records.get(sessionId)
      if (
        !record ||
        record.origin === 'subagent' ||
        live?.prepared ||
        this.core.isArchived(record) ||
        this.parts.switching.isTeardownPending(sessionId)
      ) {
        return
      }
      const targets = this.upstreamTitleTargets(record)
      if (targets.length === 0) return
      for (const target of targets) {
        if (this.core.stopped || state.pending !== null) break
        let runtime = this.deps.agents.runtime(target.agentId)
        if (
          !runtime &&
          harnessOf(target.agentId) === 'codex' &&
          typeof this.deps.agents.ensureReady === 'function'
        ) {
          try {
            runtime = await this.deps.agents.ensureReady(target.agentId)
          } catch (error) {
            this.deps.diagnostics.log(
              'warn',
              `session/rename sync skipped for ${sessionId}: ${(error as Error).message}`,
            )
            continue
          }
        }
        if (this.core.stopped || state.pending !== null) break
        const currentLive = this.core.live.get(sessionId)
        const currentRecord = currentLive?.record ?? this.core.records.get(sessionId)
        if (
          !currentRecord ||
          currentRecord.origin === 'subagent' ||
          currentLive?.prepared ||
          this.core.isArchived(currentRecord) ||
          this.parts.switching.isTeardownPending(sessionId)
        ) {
          return
        }
        const stillOwned =
          (currentRecord.agentId === target.agentId &&
            currentRecord.acpSessionId === target.acpSessionId) ||
          (currentRecord.earlier?.some(
            (owner) =>
              owner.agentId === target.agentId && owner.acpSessionId === target.acpSessionId,
          ) ??
            false)
        if (!stillOwned) continue
        if (
          !runtime?.init.capabilities.renameSession ||
          typeof runtime.connection.renameSession !== 'function' ||
          runtime.connection.isClosed
        ) {
          continue
        }
        try {
          await runtime.connection.renameSession(target.acpSessionId, nextTitle)
          if (
            target.agentId === currentRecord.agentId &&
            target.acpSessionId === currentRecord.acpSessionId
          ) {
            this.lastSynced.set(
              sessionId,
              `${target.agentId}\0${target.acpSessionId}\0${nextTitle}`,
            )
          }
        } catch (error) {
          if (error instanceof AgentRequestError && unknownSession(error)) continue
          this.deps.diagnostics.log(
            'warn',
            `session/rename sync failed for ${sessionId}: ${(error as Error).message}`,
          )
        }
      }
    }
  }

  /** Drops what waits to be sent for a session that left the index. */
  forget(sessionId: string): void {
    const waiting = this.syncs.get(sessionId)
    if (waiting) waiting.pending = null
    this.lastSynced.delete(sessionId)
  }

  shutdown(): void {
    for (const sync of this.syncs.values()) sync.pending = null
  }
}
