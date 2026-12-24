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
import {
  harnessOf,
  threadEntries,
  type OlderPage,
  type SessionSnapshot,
  type ThreadEntry,
  type PageWindow,
} from '@shared/thread'
import { isManagedOmpModeOption } from '../acp/omp-access'
import {
  historyPage,
  threadTurns,
  type HistoryPage,
  type RenderedTurn,
} from '../turns/carried-context'
import type { SessionRecord } from '../storage'
import {
  settled,
  splitLinks,
  type ImageMode,
  type StoredHistory,
  type PageWindowOptions,
} from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isEmptyStoredThread, sanitizeEntries, hasReadableStoredThread } from './stored-entries'
import { addTurnTools } from './plugin-sessions'

export class SessionPages {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'diagnostics' | 'threads'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'botSessions' | 'checkpoints' | 'release' | 'switching' | 'threadPages' | 'viewers'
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
  snapshot(
    sessionId: string,
    from?: number,
    images?: ImageMode,
    digest?: boolean,
  ): Promise<SessionSnapshot> {
    return this.parts.threadPages.snapshot(sessionId, from, images, digest)
  }

  /**
   * The page before the position `before`, for a renderer scrolling back through the thread; with
   * `from`, reaching back toward the turn holding that position, still bounded by `PAGE_LIMIT`.
   */
  page(
    sessionId: string,
    before: number,
    from?: number,
    images?: ImageMode,
    digest?: boolean,
  ): Promise<OlderPage> {
    return this.parts.threadPages.page(sessionId, before, from, images, digest)
  }

  /**
   * A bounded window of entries starting at or around `options.from` / `options.entryId` and
   * strictly below `before`, for direct outline/search jumps and on-demand gap loading.
   */
  pageWindow(
    sessionId: string,
    before: number,
    options: PageWindowOptions,
    images?: ImageMode,
    digest?: boolean,
  ): Promise<PageWindow> {
    return this.parts.threadPages.pageWindow(sessionId, before, options, images, digest)
  }

  /** One entry of the thread whole, as a device opens a step its page held as a digest. */
  entry(sessionId: string, entryId: string, images?: ImageMode): Promise<ThreadEntry> {
    return this.parts.threadPages.entry(sessionId, entryId, images)
  }

  /** What waits for the user's answer in a session, for a client that shows only that. */
  requests(
    sessionId: string,
    images?: ImageMode,
  ): Promise<{ entries: ThreadEntry[]; askedAt?: Record<string, number> }> {
    return this.parts.threadPages.requests(sessionId, images)
  }

  modelRequests(sessionId: string, before: string | null): Promise<ModelRequestsPage | null> {
    return this.parts.threadPages.modelRequests(sessionId, before)
  }

  modelRequestsOverview(sessionId: string): Promise<ModelRequestsOverview | null> {
    return this.parts.threadPages.modelRequestsOverview(sessionId)
  }

  modelRequestRaw(sessionId: string, raw: string, full: boolean): Promise<ModelRequestRaw> {
    return this.parts.threadPages.modelRequestRaw(sessionId, raw, full)
  }

  /** The session's user messages, oldest first: first line, the text a filter reads, time and title. */
  outline(sessionId: string): Promise<{ entries: OutlineEntry[] }> {
    return this.parts.threadPages.outline(sessionId)
  }

  /**
   * The sessions whose messages hold every word of `query`, each with its latest such message, as
   * the index finds them. A session no session list shows is left out before the most recently
   * changed `SEARCH_SESSIONS` are kept. Archived sessions and sessions in archived projects are
   * excluded unless `includeArchived` is true.
   */
  search(
    query: string,
    options?: { includeArchived?: boolean },
  ): Promise<{ hits: ConversationHit[]; indexing: SearchIndexing | null }> {
    return this.parts.threadPages.search(query, options)
  }

  /**
   * The messages of one session that hold every word of `query`, oldest first. A live session
   * writes its pending entries first, so a reply that has just ended is found.
   */
  find(
    sessionId: string,
    query: string,
  ): Promise<{ matches: SessionFindMatch[]; capped: boolean; indexing: SearchIndexing | null }> {
    return this.parts.threadPages.find(sessionId, query)
  }

  /** All loaded session IDs that should be excluded from the derived full-text search index. */
  searchExcludedSessionIds(): string[] {
    return this.parts.threadPages.searchExcludedSessionIds()
  }

  /** Syncs the authoritative search-index exclusion set into the thread store's indexer. */
  syncSearchIndexExclusions(): Promise<void> {
    return this.parts.threadPages.syncSearchIndexExclusions()
  }

  /** What the session made, for its card in the sidebar, a live session's latest entries included. */
  outputs(sessionId: string): Promise<SessionOutputs> {
    return this.parts.threadPages.outputs(sessionId)
  }

  /**
   * Has the agent title the session's untitled messages and stores the titles. One runs at a time
   * for a session, and none for 5 minutes after one failed; either way the answer is empty.
   */
  outlineTitles(sessionId: string): Promise<{ titles: OutlineTitle[] }> {
    return this.parts.threadPages.outlineTitles(sessionId)
  }

  /**
   * The session's turns as the history tool reads them, numbered over the whole thread;
   * `forFile` writes them for an exported file, and `tools` adds each turn's tool calls.
   */
  async historyTurns(sessionId: string, forFile = false, tools = false): Promise<RenderedTurn[]> {
    const { record, entries } = await this.historyEntries(sessionId)
    const turns = threadTurns(
      entries,
      this.parts.botSessions.firstAgentOf(record),
      (id) => this.deps.agents.name(id),
      undefined,
      undefined,
      forFile,
    )
    if (tools) addTurnTools(turns, entries)
    return turns
  }

  /** Every entry of the session, read without reviving it where the thread store has them. */
  async historyEntries(
    sessionId: string,
  ): Promise<{ record: SessionRecord; entries: readonly ThreadEntry[] }> {
    if (!this.core.live.has(sessionId)) {
      const record = this.core.recordOf(sessionId)
      const entries = await this.storedHistory(record)
      if (entries) return { record, entries }
    }
    const live = await this.parts.release.revive(sessionId)
    if (this.parts.checkpoints.leftOut(live) > 0) {
      await this.parts.checkpoints.flushed(live)
      const entries = await this.storedHistory(live.record)
      if (entries) return { record: live.record, entries }
      await this.parts.checkpoints.ensureWhole(live)
    }
    return { record: live.record, entries: threadEntries(live.thread) }
  }

  /**
   * `limit` turns of a session ending before turn `before`, with how many it has. A stopped
   * session's are read from the thread store alone, never its whole thread.
   */
  async historyTurnPage(
    sessionId: string,
    before: number | undefined,
    limit: number,
    tools = false,
  ): Promise<HistoryPage> {
    const live = this.core.live.get(sessionId)
    if (!live || this.parts.checkpoints.leftOut(live) > 0) {
      if (live) await this.parts.checkpoints.flushed(live)
      const page = await this.storedHistoryPage(this.core.recordOf(sessionId), before, limit, tools)
      if (page) return page
    }
    const all = await this.historyTurns(sessionId, false, tools)
    return { turns: historyPage(all, before, limit), total: all.length }
  }

  /** As `storedHistory`, for a page of turns; null when only the whole thread can tell. */
  private async storedHistoryPage(
    record: SessionRecord,
    before: number | undefined,
    limit: number,
    tools: boolean,
  ): Promise<HistoryPage | null> {
    const store = this.deps.threads
    if (!store || !hasReadableStoredThread(record)) return null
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
    const turns = threadTurns(entries, agentId, (id) => this.deps.agents.name(id))
    if (tools) addTurnTools(turns, entries)
    for (const turn of turns) turn.number += offset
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
