// What the session list shows: each session's summary, the archived ones, and the revisions and
// tombstones that let a client ask only for what changed since it last did.

import type {
  ArchivedSessionsPage,
  ArchivedSessionsStats,
  HostParams,
  SessionAttention,
  SessionListDelta,
  SessionSummary,
  SessionSummaryResult,
} from '@shared/agent-host'
import { effectiveEffortOf } from '@shared/effort'
import { deriveSwarmBadgeSummary } from '@shared/swarm'
import type { SessionStatus } from '@shared/thread'
import { turnPhase } from '@shared/turn-phase'
import { pathKey, samePath } from '../../../common/node/paths'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import type { RunningSessionSnapshot } from './running-file'
import { isTakeoverCarry } from './fork-values'
import { isSyntheticOnlyConfig } from './config-values'
import {
  dismissedReferenceKeys,
  githubReferenceKey,
  sessionPullRequests,
} from './pull-request-values'
import { workDir } from './worktree-records'
import { formatSessionError } from './notices'
import { sameSummaryValue, snapshotSummaryForDiff } from './summary-diff'
import { SESSION_LIST_TOMBSTONE_LIMIT } from './constants'

export class SessionSummaries {
  /** Subagents the last replay of their parent did not bring back. */
  readonly missing = new Set<string>()
  /** What the windows last got for each session. */
  readonly lastSummaries = new Map<string, SessionSummary>()
  /** 会话列表全局单调递增修订号，仅在公开列表（新增/变更/删除）发生变动时递增。 */
  private listRev = 0
  /** 每个公开会话最近一次列表变更对应的修订号。 */
  private readonly summaryRevs = new Map<string, number>()
  /** 公开会话的删除墓碑记录（按 rev 递增排列，按上限滑动截断）。 */
  private readonly removedLog: { id: string; rev: number; projectKey: string | null }[] = []
  /** 被淘汰墓碑的最大修订号；若客户端 `since < tombstoneFloorRev`，必须回退全量列表。 */
  private tombstoneFloorRev = 0

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'cards' | 'git' | 'listTombstoneLimit' | 'platform' | 'projects'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'archivedList'
      | 'botAccess'
      | 'botSessions'
      | 'folderQuestions'
      | 'plans'
      | 'recovery'
      | 'removal'
      | 'workViews'
      | 'worktrees'
    >,
  ) {}

  /** Gives the sessions of the index the first revision, so a client's first delta has one. */
  startRevisions(records: readonly SessionRecord[]): void {
    const listed = records.filter((record) => this.isListedOrigin(record.origin))
    if (listed.length === 0) return
    if (this.listRev === 0) this.listRev = 1
    for (const record of listed) this.summaryRevs.set(record.id, this.listRev)
  }

  markMissing(sessionId: string): void {
    this.missing.add(sessionId)
  }

  clearMissing(sessionId: string): void {
    this.missing.delete(sessionId)
  }

  isMissing(sessionId: string): boolean {
    return this.missing.has(sessionId)
  }

  /** Whether `summary` says something else than the last one sent for its session. */
  /** The summary the ports were last sent of a session. */
  lastSent(sessionId: string): SessionSummary | undefined {
    return this.lastSummaries.get(sessionId)
  }

  isNews(summary: SessionSummary): boolean {
    const prev = this.lastSummaries.get(summary.id)
    return !prev || !sameSummaryValue(prev, summary)
  }

  noteSent(summary: SessionSummary): void {
    this.lastSummaries.set(summary.id, snapshotSummaryForDiff(summary))
  }

  wasSent(sessionId: string): boolean {
    return this.lastSummaries.has(sessionId)
  }

  /** The sessions a summary went out for, which the windows may still list. */
  sentIds(): string[] {
    return [...this.lastSummaries.keys()]
  }

  /** Drops what is kept of a session that leaves the index; its tombstone is written apart. */
  forget(sessionId: string): void {
    this.lastSummaries.delete(sessionId)
    this.missing.delete(sessionId)
    this.summaryRevs.delete(sessionId)
  }

  // Summaries and patches.

  persistedUnread(record: SessionRecord): boolean {
    if (record.origin === 'subagent') return false
    return record.lastViewedAt !== null && record.updatedAt > record.lastViewedAt
  }

  /**
   * Whether a session shows an unread state of its own. A subagent's is its parent's, and a private
   * Bot work session's is its Bot's; one shown in the project list has its own, as any other there.
   */
  showsUnread(record: SessionRecord): boolean {
    if (record.origin === 'subagent') return false
    return (
      record.origin !== 'bot_work' ||
      this.parts.botSessions.botWorkVisibilityOf(record) === 'project'
    )
  }

  /** Whether the user marked the session unread and has not opened it since. */
  markedUnread(record: SessionRecord): boolean {
    return record.manualUnread === true && this.showsUnread(record)
  }

  isUnread(record: SessionRecord, live: Live | undefined): boolean {
    if (!this.showsUnread(record)) return false
    return this.markedUnread(record) || (live ? live.unread : this.persistedUnread(record))
  }

  /**
   * Whether the session's failure comes ahead of its unread state. One that could not start stays
   * failed once seen, except under the user's own unread mark, which it would hide for good.
   */
  failureShown(record: SessionRecord, live: Live | undefined): boolean {
    const session = live?.thread.session
    if (!live || !session || session.status === 'running') return false
    if (session.status === 'failed') return !live.errorSeen || !this.markedUnread(record)
    return Boolean(session.error) && !live.errorSeen
  }

  summary(sessionId: string): SessionSummary {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.recordOf(sessionId)
    const session = live?.thread.session
    const status: SessionStatus = session?.status ?? 'closed'
    const now = this.core.now()
    if (live && this.parts.botAccess.hasStaleBotTargetOrigin(live, now)) {
      this.parts.botAccess.scheduleStaleBotTargetReconcile(live.id)
    }
    // A suggestion waits in the cards file, and a non-blocking decision waits on the record even
    // while the session is not live.
    const persistedDecisions =
      !live && record.archivedAt === undefined ? (record.waitingDecisions?.length ?? 0) : 0
    const waitingCards = this.deps.cards?.waiting(record.id) ?? 0
    const permissionCount =
      (live ? this.parts.botAccess.waitingCountOf(live, now) : persistedDecisions) + waitingCards
    const directPermissionCount =
      record.origin === 'bot_work'
        ? (live ? this.parts.botAccess.directWaitingCountOf(live, now) : persistedDecisions) +
          waitingCards
        : 0
    let attention: SessionAttention = 'none'
    if (permissionCount > 0) attention = 'permission'
    else if (this.failureShown(record, live)) attention = 'error'
    else if (this.isUnread(record, live)) attention = 'unread'
    const folderAsk =
      record.archivedAt === undefined &&
      !live?.prepared &&
      this.parts.folderQuestions.asks(record.id)
    // Nothing waits on it, so a failure or an unread reply is named first.
    if (folderAsk && attention === 'none') attention = 'permission'
    const git = this.deps.git()
    const dismissed = dismissedReferenceKeys(record)
    const rawPr =
      record.branch && git
        ? (git.branchPullRequests(workDir(record)).get(record.branch) ??
          git.branchPullRequests(record.projectPath).get(record.branch) ??
          null)
        : null
    const rawPrKey = rawPr ? githubReferenceKey(rawPr.url) : null
    const pr = rawPr && (!rawPrKey || !dismissed.has(rawPrKey)) ? rawPr : null
    return {
      id: record.id,
      agentId: record.agentId,
      ...(record.home ? { home: record.home } : {}),
      projectPath: record.projectPath,
      ...(record.projectOwner ? { projectOwner: record.projectOwner } : {}),
      ...(record.folders && record.folders.length > 1 ? { folders: [...record.folders] } : {}),
      scratch: this.parts.worktrees.isScratchRecord(record),
      title:
        record.customTitle ??
        this.core.effectiveRecordTitle(record, session ? session.title : record.title),
      status,
      ...(formatSessionError(session?.error) ? { error: formatSessionError(session?.error)! } : {}),
      attention,
      ...(folderAsk ? { folderAsk } : {}),
      ...(this.markedUnread(record) ? { manualUnread: true as const } : {}),
      permissionCount,
      ...(directPermissionCount > 0 ? { directPermissionCount } : {}),
      createdAt: record.createdAt,
      updatedAt: session?.updatedAt ?? record.updatedAt,
      parentId: record.parentId,
      origin: record.origin,
      routine: record.routine ?? null,
      task: record.task ?? null,
      bot: record.bot ?? null,
      ...(record.movedChat ? { botMoved: true as const } : {}),
      description: record.description,
      missing: this.missing.has(record.id),
      branch: record.branch,
      pr: pr ? { number: pr.number, state: pr.state, url: pr.url } : null,
      prs: sessionPullRequests(record, pr?.url ?? null, git),
      ...(record.dismissedReferences && record.dismissedReferences.length > 0
        ? { dismissedReferences: [...record.dismissedReferences] }
        : {}),
      cache: record.cache ?? null,
      model: record.model ?? null,
      effort:
        live &&
        !isTakeoverCarry(record.carry) &&
        live.thread.session.config.length > 0 &&
        !isSyntheticOnlyConfig(live.thread.session.config)
          ? effectiveEffortOf(live.thread.session.config)
          : (record.effort ?? null),
      provider: record.provider ? { ...record.provider } : null,
      pinnedAt: record.pinnedAt ?? null,
      ...(record.pinnedAt !== undefined
        ? {
            pinScope:
              record.pinScope === 'project' && this.parts.removal.canProjectPin(record)
                ? ('project' as const)
                : ('global' as const),
          }
        : {}),
      archivedAt: record.archivedAt ?? null,
      acpSessionId: record.acpSessionId || null,
      plan: live ? this.parts.plans.planProgressOf(live) : null,
      turnStartedAt:
        live && !(status === 'running' && live.thread.session.waitingBackground === true)
          ? (live.thread.session.turnStartedAt ?? null)
          : null,
      activity:
        live &&
        !(status === 'running' && live.thread.session.waitingBackground === true) &&
        (status === 'running' || status === 'awaiting_permission')
          ? live.activity.current(live.thread)
          : null,
      phase: live && status === 'running' ? turnPhase(live.thread).phase : null,
      modelWait:
        live && status === 'running' && !live.thread.session.waitingBackground
          ? (live.thread.session.modelWait ?? null)
          : null,
      lastTurn: record.lastTurn ?? null,
      userTurnAt: record.userTurnAt ?? null,
      stillRunning: live ? this.parts.activity.stillRunning(live) : null,
      ...(session?.restart ? { restart: session.restart } : {}),
      ...(this.parts.activity.workPending(record, status) ? { workPending: true as const } : {}),
      ...(record.botDelivery ? { botDeliveryAt: record.botDelivery.reportedAt } : {}),
      ...(record.botResumedAt !== undefined ? { botResumedAt: record.botResumedAt } : {}),
      ...(this.parts.workViews.seen(record) ? { botSeen: true as const } : {}),
      ...(record.botOutsideOnly ? { botOutsideOnly: true as const } : {}),
      ...(record.origin === 'bot_work' && record.bot?.sourceKind === 'webhook'
        ? { botOutsideTurns: true as const }
        : {}),
      ...(record.botDroppedCalls ? { botDroppedCalls: [...record.botDroppedCalls] } : {}),
      ...(record.interrupted ? { interrupted: { ...record.interrupted } } : {}),
      ...(session?.swarm
        ? {
            swarm: deriveSwarmBadgeSummary(
              session.swarm,
              this.parts.activity.swarmWaitingApprovalCount(record.id, permissionCount, now),
            ),
          }
        : {}),
      ...(record.origin === 'bot_main' && !this.parts.botSessions.isNonEmptyBotMain(record)
        ? { empty: true as const }
        : {}),
      ...(record.worktree
        ? { worktree: this.parts.worktrees.worktreeSummary(record.worktree) }
        : {}),
      ...(record.externalWorktree ? { externalWorktree: true as const } : {}),
      ...(record.importInfo ? { importInfo: { ...record.importInfo } } : {}),
      ...(record.agentWorktree ? { agentWorktree: { ...record.agentWorktree } } : {}),
      ...(live?.prepared
        ? {
            prepared: {
              config: session?.config ?? [],
              commands: session?.commands ?? [],
              notices: live.prepared.notices,
              openedAt: live.prepared.openedAt,
            },
          }
        : {}),
    }
  }

  list(projectPath?: string, options?: { excludeArchived?: boolean }): SessionSummary[] {
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    const key = projectPath === undefined ? null : pathKey(projectPath, this.deps.platform)
    const excludeArchived = options?.excludeArchived === true
    const out: SessionSummary[] = []
    for (const id of ids) {
      const live = this.core.live.get(id)
      // A prepared session is its window's alone until its first message.
      if (live?.prepared) continue
      const record = live?.record ?? this.core.records.get(id)
      if (!record) continue
      // A routine's runs are listed under their routine, a task's steps under their task.
      if (record.origin === 'routine' || record.origin === 'task') continue
      if (excludeArchived && this.core.isArchived(record)) continue
      if (key !== null && pathKey(record.projectPath, this.deps.platform) !== key) continue
      out.push(this.summary(id))
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * Computes the most recent real activity timestamp (ms) per owning project key and for scratch
   * sessions across both active and archived sessions, ignoring `archivedAt` so archiving never
   * drops a recently active project or bumps an inactive one.
   */
  projectActivitySnapshot(shownBotIds?: ReadonlySet<string>): {
    byProject: Map<string, number>
    noProject: number
  } {
    const byProject = new Map<string, number>()
    let noProject = 0
    const platform = this.deps.platform
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])

    const resolveRootOrigin = (record: SessionRecord): SessionRecord => {
      let current = record
      const visited = new Set<string>([current.id])
      while (current.origin === 'subagent' && current.parentId !== null) {
        if (visited.has(current.parentId)) break
        visited.add(current.parentId)
        const parent =
          this.core.live.get(current.parentId)?.record ?? this.core.records.get(current.parentId)
        if (!parent) break
        current = parent
      }
      return current
    }

    for (const id of ids) {
      const live = this.core.live.get(id)
      if (live?.prepared) continue
      const record = live?.record ?? this.core.records.get(id)
      if (!record) continue
      const root = record.origin === 'subagent' ? resolveRootOrigin(record) : record
      if (root.origin === 'routine' || root.origin === 'task' || root.origin === 'bot_main') {
        continue
      }
      if (root.origin === 'bot_work') {
        const visibility = root.bot?.visibility
        if (visibility === 'bot_private') continue
        if (visibility !== 'project' && !(root.bot?.botId && shownBotIds?.has(root.bot.botId))) {
          continue
        }
      }
      const activityAt = Math.max(record.updatedAt || 0, record.interrupted?.at ?? 0)
      if (!(activityAt > 0)) continue
      if (this.parts.worktrees.isScratchRecord(root)) {
        if (activityAt > noProject) noProject = activityAt
        continue
      }
      const owner = this.owningProjectOf(root)
      const key = pathKey(owner?.path ?? root.projectPath, platform)
      const prev = byProject.get(key) ?? 0
      if (activityAt > prev) byProject.set(key, activityAt)
    }

    return { byProject, noProject }
  }

  /** Finds the canonical project for `folderPath`, preferring primary path over extra folders. */
  findProjectByPath(
    folderPath: string,
  ):
    | { path: string; name: string; folders?: readonly string[]; archivedAt?: number | null }
    | undefined {
    const { projects, platform } = this.deps
    if (typeof projects.find === 'function') return projects.find(folderPath)
    const list = projects.list()
    return (
      list.find((p) => samePath(p.path, folderPath, platform)) ??
      list.find((p) => p.folders?.some((f) => samePath(f, folderPath, platform)))
    )
  }

  /** Resolves the owning project for a non-scratch session record, matching renderer ownership rules. */
  owningProjectOf(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ):
    | { path: string; name: string; folders?: readonly string[]; archivedAt?: number | null }
    | undefined {
    if (this.parts.worktrees.isScratchRecord(record)) return undefined
    const { projects, platform } = this.deps
    const hasFindPrimary = typeof projects.findPrimary === 'function'
    const hasFind = typeof projects.find === 'function'
    if (hasFindPrimary || hasFind) {
      const primary = hasFindPrimary ? projects.findPrimary(record.projectPath) : undefined
      if (primary) return primary
      const explicitOwner =
        hasFindPrimary && record.projectOwner !== undefined
          ? projects.findPrimary(record.projectOwner)
          : undefined
      if (
        explicitOwner &&
        explicitOwner.folders?.some((f) => samePath(f, record.projectPath, platform))
      ) {
        return explicitOwner
      }
      const folderOwner = hasFind ? projects.find(record.projectPath) : undefined
      return folderOwner ?? explicitOwner
    }
    const list = projects.list()
    const primary = list.find((p) => samePath(p.path, record.projectPath, platform))
    if (primary) return primary
    const explicitOwner =
      record.projectOwner !== undefined
        ? list.find((p) => samePath(p.path, record.projectOwner!, platform))
        : undefined
    if (
      explicitOwner &&
      explicitOwner.folders?.some((f) => samePath(f, record.projectPath, platform))
    ) {
      return explicitOwner
    }
    return (
      list.find((p) => p.folders?.some((f) => samePath(f, record.projectPath, platform))) ??
      explicitOwner
    )
  }

  /**
   * Cursor-paginated archived session listing with filtering and full-corpus facet counts.
   * By default returns top-level archived entries and sub-sessions archived on their own while
   * their parent stays active (matching Settings > Archived). When `includeDescendants` is true,
   * returns all searchable archived sessions including sub-sessions archived under an archived
   * parent (used by global Cmd+K search).
   */
  listArchived(params?: HostParams<'sessions.listArchived'>): ArchivedSessionsPage {
    return this.parts.archivedList.listArchived(params)
  }

  /** Lightweight host-wide aggregate stats over archived sessions for greeting and dialogs. */
  archivedStats(): ArchivedSessionsStats {
    return this.parts.archivedList.archivedStats()
  }

  /**
   * Total number of archived non-subagent sessions on this host (including workflow step
   * sessions, routine runs, Bot sessions, and child sub-sessions archived under an archived
   * parent), matching what `archive_session` manages.
   */
  archivedSessionCount(): number {
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    let count = 0
    for (const id of ids) {
      const live = this.core.live.get(id)
      if (live?.prepared) continue
      const record = live?.record ?? this.core.records.get(id)
      if (!record || record.origin === 'subagent') continue
      if (record.origin === 'bot_main' && !this.parts.botSessions.isNonEmptyBotMain(record))
        continue
      if (!this.core.isArchived(record)) continue
      count += 1
    }
    return count
  }

  /**
   * Looks up a single session's summary for on-demand hydration, optionally including its ancestor
   * chain and archived family descendants so archived sessions render identically to live ones.
   */
  summaryLookup(sessionId: string, options?: { includeFamily?: boolean }): SessionSummaryResult {
    const live = this.core.live.get(sessionId)
    if (live?.prepared) return { summary: null }
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record) return { summary: null }

    const summary = this.summary(sessionId)
    const relatedIds: string[] = []
    const seen = new Set<string>([sessionId])
    const MAX_RELATED = 200

    let cursor: SessionRecord = record
    let root: SessionRecord = record
    while (cursor.parentId !== null && !seen.has(cursor.parentId)) {
      const parent: SessionRecord | undefined =
        this.core.live.get(cursor.parentId)?.record ?? this.core.records.get(cursor.parentId)
      if (!parent || this.core.live.get(parent.id)?.prepared) break
      seen.add(parent.id)
      relatedIds.push(parent.id)
      cursor = parent
      root = parent
    }

    if (options?.includeFamily === true) {
      const targetRoot = this.core.isArchived(root) ? root.id : record.id
      for (const descendant of this.core.descendants(targetRoot)) {
        if (relatedIds.length >= MAX_RELATED) break
        if (seen.has(descendant.id) || this.core.live.get(descendant.id)?.prepared) continue
        seen.add(descendant.id)
        relatedIds.push(descendant.id)
      }
    }

    const related = relatedIds.map((id) => this.summary(id))
    return related.length > 0 ? { summary, related } : { summary }
  }

  /** Re-emits summaries for unarchived descendants after restoring an archived root session. */
  emitRestoredDescendants(rootId: string): void {
    for (const child of this.core.descendants(rootId)) {
      if (this.core.live.get(child.id)?.prepared) continue
      if (this.core.isArchived(child)) continue
      // Force summary re-emission because child summaries may not have changed since archive.
      this.lastSummaries.delete(child.id)
      this.core.touch(child.id)
    }
  }

  /**
   * Unarchived non-prepared session summaries that can contribute to the host live-activity
   * snapshot (live sessions, sessions with waiting suggestion cards, or sessions active within the
   * 30-minute activity window). Avoids rebuilding summaries and git PR lookups for old history.
   */
  activitySummaries(now: number): SessionSummary[] {
    const cutoff = now - 30 * 60_000
    const seen = new Set<string>()
    const out: SessionSummary[] = []
    for (const [id, live] of this.core.live) {
      if (live.prepared || live.record.archivedAt !== undefined) continue
      if (!this.isListedOrigin(live.record.origin)) continue
      seen.add(id)
      out.push(this.summary(id))
    }
    for (const [id, record] of this.core.records) {
      if (seen.has(id) || record.archivedAt !== undefined) continue
      if (!this.isListedOrigin(record.origin)) continue
      const waiting = (this.deps.cards?.waiting(id) ?? 0) > 0
      const recentTurn = record.lastTurn !== undefined && record.lastTurn.endedAt >= cutoff
      if (!waiting && !recentTurn && record.updatedAt < cutoff) continue
      out.push(this.summary(id))
    }
    return out
  }

  /**
   * 按修订号增量拉取公开会话列表（包含归档会话与子 Agent，排除 routine / task / prepared）。
   * 当 `since <= 0`、`since > listRev`（主机重启或游标异常）或落后于删除墓碑窗口时自动回退全量。
   */
  listDelta(
    since: number,
    projectPath?: string,
    options?: { excludeArchived?: boolean },
  ): SessionListDelta {
    if (since <= 0 || since > this.listRev || since < this.tombstoneFloorRev) {
      return {
        revision: this.listRev,
        full: true,
        changed: this.list(projectPath, options),
        removed: [],
      }
    }
    const key = projectPath === undefined ? null : pathKey(projectPath, this.deps.platform)
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    const changed: SessionSummary[] = []
    for (const id of ids) {
      if (this.core.live.get(id)?.prepared) continue
      const rev = this.summaryRevs.get(id)
      // 仅返回修订号严格大于 since 的会话；未登记 rev 的公开会话保守按已变更处理。
      if (rev !== undefined && rev <= since) continue
      const summary = this.summary(id)
      if (!this.isListedOrigin(summary.origin)) continue
      if (key === null || pathKey(summary.projectPath, this.deps.platform) === key) {
        changed.push(summary)
      }
    }
    changed.sort((a, b) => b.updatedAt - a.updatedAt)
    const removed: string[] = []
    for (const item of this.removedLog) {
      if (item.rev <= since) continue
      if (key === null || item.projectKey === null || item.projectKey === key) {
        removed.push(item.id)
      }
    }
    return {
      revision: this.listRev,
      full: false,
      changed,
      removed,
    }
  }

  /** 是否属于公开会话列表的来源（routine 与 task 在各自独立列表下展示）。 */
  isListedOrigin(origin: SessionSummary['origin'] | undefined): boolean {
    return origin !== 'routine' && origin !== 'task'
  }

  /** 记录公开会话摘要变更的修订号；若此前有同 ID 墓碑（如回滚恢复）一并移除。 */
  recordSummaryRevision(summary: SessionSummary): number | undefined {
    if (!this.isListedOrigin(summary.origin)) return undefined
    const rev = ++this.listRev
    this.summaryRevs.set(summary.id, rev)
    const tombAt = this.removedLog.findIndex((item) => item.id === summary.id)
    if (tombAt >= 0) this.removedLog.splice(tombAt, 1)
    return rev
  }

  /** 记录公开会话删除墓碑，并在超过上限时滑动推进 `tombstoneFloorRev`。 */
  recordRemovalRevision(sessionId: string, projectKey: string | null): number {
    const rev = ++this.listRev
    this.summaryRevs.delete(sessionId)
    const existing = this.removedLog.findIndex((item) => item.id === sessionId)
    if (existing >= 0) this.removedLog.splice(existing, 1)
    this.removedLog.push({ id: sessionId, rev, projectKey })
    const limit = Math.max(0, this.deps.listTombstoneLimit ?? SESSION_LIST_TOMBSTONE_LIMIT)
    while (this.removedLog.length > limit) {
      const dropped = this.removedLog.shift()!
      if (dropped.rev > this.tombstoneFloorRev) this.tombstoneFloorRev = dropped.rev
    }
    return rev
  }

  /** 提取面向会话工具的具体失败原因，覆盖实时错误、最近失败轮次与已删除工作树。 */
  sessionErrorForTool(record: SessionRecord, live: Live | undefined): string | null {
    const liveError = formatSessionError(live?.thread.session.error)
    if (liveError) return liveError
    if (record.lastTurn?.reason === 'failed' || record.lastTurn?.reason === 'limit') {
      const turnError = record.lastTurn.error ?? null
      if (turnError && turnError.trim() !== '') return turnError
    }
    if (record.worktree?.removed === 'branch') return t('session.worktreeGone')
    return null
  }

  /** Total pending user requests for a session (live waits, persisted decisions, or suggestion cards). */
  waitingRequestsOf(record: SessionRecord, live: Live | undefined, now = this.core.now()): number {
    const persistedDecisions =
      !live && record.archivedAt === undefined ? (record.waitingDecisions?.length ?? 0) : 0
    const waitingCards = this.deps.cards?.waiting(record.id) ?? 0
    return (
      (live ? this.parts.botAccess.waitingCountOf(live, now) : persistedDecisions) + waitingCards
    )
  }

  /**
   * All local sessions actively executing work, awaiting user approval, or waiting on background
   * tasks/subagents or their next scheduled run right now, including workflow steps, routines, Bot
   * sessions, and child or native subagent sessions. Excludes archived sessions, prepared drafts, unsaved sessions,
   * user-cancelled turns, and idle ready sessions only holding finished-turn background shell
   * commands.
   */
  activeRunningSnapshots(): RunningSessionSnapshot[] {
    const out: RunningSessionSnapshot[] = []
    const seen = new Set<string>()
    for (const live of this.core.live.values()) {
      const snapshot = this.parts.recovery.activeRunningState(live)
      if (snapshot) {
        seen.add(snapshot.sessionId)
        out.push(snapshot)
      }
    }
    for (const record of this.core.records.values()) {
      if (
        seen.has(record.id) ||
        this.core.live.has(record.id) ||
        record.origin !== 'bot_work' ||
        this.core.isArchived(record) ||
        this.parts.worktrees.isProjectArchived(record)
      ) {
        continue
      }
      if (!this.parts.activity.workPending(record, 'closed')) continue
      out.push({
        sessionId: record.id,
        startedAt: record.updatedAt || this.core.now(),
        waitingForUser: false,
        waitingBackground: true,
        origin: record.origin,
        ...(record.parentId ? { parentId: record.parentId } : {}),
      })
    }
    out.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
    return out
  }

  summaries(): SessionSummary[] {
    return this.list()
  }
}
