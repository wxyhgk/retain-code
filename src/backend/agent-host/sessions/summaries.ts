// What the session list shows: each session's summary, the archived ones, and the revisions and
// tombstones that let a client ask only for what changed since it last did.

import {
  DEFAULT_ARCHIVED_LIST_LIMIT,
  MAX_ARCHIVED_LIST_LIMIT,
  type ArchivedSessionItem,
  type ArchivedSessionsPage,
  type ArchivedSessionsStats,
  type HostParams,
  type SessionAttention,
  type SessionListDelta,
  type SessionPullRequest,
  type SessionSummary,
  type SessionSummaryResult,
} from '@shared/agent-host'
import { effectiveEffortOf } from '@shared/effort'
import { githubReferenceOf } from '@shared/git'
import { foldBulk, queryWords } from '@shared/search-fold'
import { deriveSwarmBadgeSummary } from '@shared/swarm'
import type { AgentId, SessionStatus } from '@shared/thread'
import { turnPhase } from '@shared/turn-phase'
import path from 'node:path'
import { pathKey, samePath } from '../../../common/node/paths'
import type { GitServiceApi } from '../git/api'
import { t } from '../i18n'
import { sanitizedTitle } from '../small-model/session-titles'
import type { RunningSessionSnapshot, SessionRecord } from '../storage'
import { isTakeoverCarry } from './carry'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { isSyntheticOnlyConfig } from './option-values'
import {
  dismissedReferenceKeys,
  githubReferenceKey,
  isRecoverableInterruptedOrigin,
  workDir,
} from './records'
import { formatSessionError } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import type { SessionUsage } from '@shared/thread'

/** 会话列表增量同步保留的最大删除墓碑数；客户端落后超出该窗口时自动回退全量同步。 */
const SESSION_LIST_TOMBSTONE_LIMIT = 500

/** A row's pull requests: the ones it opened, newest first, then its branch's if not among them. */
function sessionPullRequests(
  record: SessionRecord,
  branchUrl: string | null,
  git: GitServiceApi | null,
): SessionPullRequest[] {
  const dismissed = dismissedReferenceKeys(record)
  const urls = [...(record.pullRequests ?? [])].reverse()
  if (branchUrl && !urls.includes(branchUrl)) urls.push(branchUrl)
  return urls.flatMap((url) => {
    const ref = githubReferenceOf(url)
    if (ref?.kind !== 'pull') return []
    const key = githubReferenceKey(url)
    if (key && dismissed.has(key)) return []
    const known = git?.knownPullRequest(url) ?? null
    return [
      {
        url,
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
        state: known?.state ?? null,
        failing: known?.failing ?? false,
      },
    ]
  })
}

export function sameSummaryValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameSummaryValue(a[i], b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let countA = 0
  for (const key in recA) {
    if (!Object.hasOwn(recA, key) || recA[key] === undefined) continue
    countA++
    if (!sameSummaryValue(recA[key], recB[key])) return false
  }
  let countB = 0
  for (const key in recB) {
    if (!Object.hasOwn(recB, key) || recB[key] === undefined) continue
    countB++
  }
  return countA === countB
}

/**
 * Merges cumulative `.jsonl` usage collected for a Pi subagent into its existing `SessionUsage`,
 * returning `null` when nothing changed so repeated terminal syncs are strictly idempotent.
 */
export function mergePiSubagentUsage(
  existing: SessionUsage | null | undefined,
  computed: SessionUsage,
): SessionUsage | null {
  const next: SessionUsage = {
    used: computed.used > 0 ? computed.used : (existing?.used ?? 0),
    size: computed.size > 0 ? computed.size : (existing?.size ?? 0),
    cost: computed.cost ?? existing?.cost ?? null,
    tokens: computed.tokens ?? existing?.tokens ?? null,
    ...(existing?.cache ? { cache: existing.cache } : {}),
    ...(computed.pending
      ? { pending: true }
      : existing?.pending && !(computed.used > 0)
        ? { pending: true }
        : {}),
  }
  if (existing && sameSummaryValue(existing, next)) return null
  return next
}

/** Decouples fields that may be mutated in place on a record or live session before caching. */
export function snapshotSummaryForDiff(summary: SessionSummary): SessionSummary {
  if (
    !summary.lastTurn &&
    !summary.bot &&
    !summary.routine &&
    !summary.task &&
    !summary.cache &&
    !summary.activity &&
    !summary.prepared
  ) {
    return summary
  }
  return {
    ...summary,
    ...(summary.lastTurn
      ? {
          lastTurn: {
            ...summary.lastTurn,
            ...(summary.lastTurn.limit ? { limit: { ...summary.lastTurn.limit } } : {}),
          },
        }
      : {}),
    ...(summary.bot ? { bot: { ...summary.bot } } : {}),
    ...(summary.routine ? { routine: { ...summary.routine } } : {}),
    ...(summary.task ? { task: { ...summary.task } } : {}),
    ...(summary.cache ? { cache: { ...summary.cache } } : {}),
    ...(summary.activity ? { activity: { ...summary.activity } } : {}),
    ...(summary.prepared ? { prepared: structuredClone(summary.prepared) } : {}),
  }
}

export class SessionSummaries {
  /** Subagents the last replay of their parent did not bring back. */
  private readonly missing = new Set<string>()
  /** What the windows last got for each session. */
  private readonly lastSummaries = new Map<string, SessionSummary>()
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
      'activity' | 'botAccess' | 'botSessions' | 'compact' | 'plans' | 'removal' | 'worktrees'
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

  persistedUnread(record: SessionRecord): boolean {
    // 子代理与 Bot 内部工作会话不由用户直接标记已读，其未读提醒由所属会话或 Bot 统一汇总。
    if (record.origin === 'subagent' || record.origin === 'bot_work') return false
    return record.lastViewedAt !== null && record.updatedAt > record.lastViewedAt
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
    else if (status === 'failed' || (session?.error && status !== 'running' && !live?.errorSeen))
      attention = 'error'
    else if (
      record.origin !== 'subagent' &&
      record.origin !== 'bot_work' &&
      (live ? live.unread : this.persistedUnread(record))
    )
      attention = 'unread'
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
      projectPath: record.projectPath,
      ...(record.projectOwner ? { projectOwner: record.projectOwner } : {}),
      ...(record.folders && record.folders.length > 1 ? { folders: [...record.folders] } : {}),
      scratch: this.parts.worktrees.isScratchRecord(record),
      title: record.customTitle ?? sanitizedTitle(session ? session.title : record.title),
      status,
      ...(formatSessionError(session?.error) ? { error: formatSessionError(session?.error)! } : {}),
      attention,
      permissionCount,
      ...(directPermissionCount > 0 ? { directPermissionCount } : {}),
      createdAt: record.createdAt,
      updatedAt: session?.updatedAt ?? record.updatedAt,
      parentId: record.parentId,
      origin: record.origin,
      routine: record.routine ?? null,
      task: record.task ?? null,
      bot: record.bot ?? null,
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
      lastTurn: record.lastTurn ?? null,
      stillRunning: live ? this.parts.activity.stillRunning(live) : null,
      ...(this.parts.activity.workPending(record, status) ? { workPending: true as const } : {}),
      ...(record.botDelivery ? { botDeliveryAt: record.botDelivery.reportedAt } : {}),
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

  /** Resolves the owning project for a non-scratch session record, matching renderer ownership rules. */
  private owningProjectOf(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ): { path: string; name: string } | undefined {
    if (this.parts.worktrees.isScratchRecord(record)) return undefined
    const { projects, platform } = this.deps
    if (typeof projects.find === 'function') {
      return (
        projects.find(record.projectPath) ??
        (record.projectOwner !== undefined ? projects.findPrimary(record.projectOwner) : undefined)
      )
    }
    const list = projects.list()
    return (
      list.find((p) => samePath(p.path, record.projectPath, platform)) ??
      list.find((p) => p.folders?.some((f) => samePath(f, record.projectPath, platform))) ??
      (record.projectOwner !== undefined
        ? list.find((p) => samePath(p.path, record.projectOwner!, platform))
        : undefined)
    )
  }

  /** Counts non-subagent, non-prepared user sub-sessions archived under `rootId`. */
  private countArchivedSubSessions(rootId: string): number {
    const visited = new Set<string>([rootId])
    const walk = (id: string): number => {
      let total = 0
      for (const child of this.core.children(id)) {
        if (visited.has(child.id)) continue
        visited.add(child.id)
        if (this.core.live.get(child.id)?.prepared) continue
        if (
          child.origin === 'routine' ||
          child.origin === 'task' ||
          child.origin === 'bot_main' ||
          child.origin === 'bot_work'
        ) {
          continue
        }
        if (child.origin === 'subagent') {
          total += walk(child.id)
        } else {
          total += 1 + walk(child.id)
        }
      }
      return total
    }
    return walk(rootId)
  }

  /** Whether a record's origin is eligible for Settings > Archived and archived search. */
  private isArchivedListOrigin(record: SessionRecord): boolean {
    if (record.origin === 'subagent' || record.origin === 'routine' || record.origin === 'task') {
      return false
    }
    if (record.origin === 'bot_main') return this.parts.botSessions.isNonEmptyBotMain(record)
    return true
  }

  /**
   * Cursor-paginated archived session listing with filtering and full-corpus facet counts.
   * By default returns top-level archived entries and sub-sessions archived on their own while
   * their parent stays active (matching Settings > Archived). When `includeDescendants` is true,
   * returns all searchable archived sessions including sub-sessions archived under an archived
   * parent (used by global Cmd+K search).
   */
  listArchived(params: HostParams<'sessions.listArchived'> = {}): ArchivedSessionsPage {
    const limit = Math.min(
      MAX_ARCHIVED_LIST_LIMIT,
      Math.max(1, params.limit ?? DEFAULT_ARCHIVED_LIST_LIMIT),
    )
    const includeDescendants = params.includeDescendants === true
    const words = params.query ? queryWords(params.query) : []
    const { platform } = this.deps
    let projectFilterKey: string | null | undefined = undefined
    if (params.projectPath === null) {
      projectFilterKey = null
    } else if (params.projectPath !== undefined) {
      const owner =
        typeof this.deps.projects.find === 'function'
          ? this.deps.projects.find(params.projectPath)
          : this.deps.projects
              .list()
              .find(
                (p) =>
                  samePath(p.path, params.projectPath!, platform) ||
                  (p.folders?.some((f) => samePath(f, params.projectPath!, platform)) ?? false),
              )
      projectFilterKey = pathKey(owner?.path ?? params.projectPath, platform)
    }

    let cursorAt: number | null = null
    let cursorId: string | null = null
    if (params.cursor) {
      const sep = params.cursor.indexOf(':')
      if (sep > 0) {
        const parsedAt = Number(params.cursor.slice(0, sep))
        const parsedId = params.cursor.slice(sep + 1)
        if (Number.isSafeInteger(parsedAt) && parsedAt >= 0 && parsedId.length > 0) {
          cursorAt = parsedAt
          cursorId = parsedId
        }
      }
    }

    interface Candidate {
      record: SessionRecord
      projectPath: string | null
      projectKey: string | null
      projectLabel: string
      parentTitle: string | null
      sortAt: number
    }

    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    const candidates: Candidate[] = []
    for (const id of ids) {
      const live = this.core.live.get(id)
      if (live?.prepared) continue
      const record = live?.record ?? this.core.records.get(id)
      if (!record || !this.isArchivedListOrigin(record)) continue
      const parentRecord =
        record.parentId !== null
          ? (this.core.live.get(record.parentId)?.record ?? this.core.records.get(record.parentId))
          : undefined
      if (includeDescendants) {
        if (this.missing.has(id) || !this.core.isArchived(record)) continue
      } else {
        if (record.archivedAt === undefined) continue
        if (parentRecord && this.core.isArchived(parentRecord)) continue
      }
      const isProjectless =
        this.parts.worktrees.isScratchRecord(record) || record.origin === 'bot_main'
      const owner = isProjectless ? undefined : this.owningProjectOf(record)
      const resolvedProjectPath = isProjectless ? null : (owner?.path ?? record.projectPath)
      const resolvedProjectKey =
        resolvedProjectPath === null ? null : pathKey(resolvedProjectPath, platform)
      const projectLabel = isProjectless
        ? ''
        : (owner?.name ?? path.basename(record.projectPath.replace(/[\\/]+$/, '')))
      let parentTitle: string | null = null
      if (parentRecord) {
        const parentLive = this.core.live.get(parentRecord.id)
        const rawTitle =
          parentRecord.customTitle ??
          sanitizedTitle(parentLive ? parentLive.thread.session.title : parentRecord.title)
        parentTitle = rawTitle?.trim() || ''
      }
      const sortAt = includeDescendants
        ? (live?.thread.session.updatedAt ?? record.updatedAt)
        : (record.archivedAt ?? record.updatedAt)
      candidates.push({
        record,
        projectPath: resolvedProjectPath,
        projectKey: resolvedProjectKey,
        projectLabel,
        parentTitle,
        sortAt,
      })
    }

    const totalArchived = candidates.length
    const matchesQuery = (candidate: Candidate): boolean => {
      if (words.length === 0) return true
      const { record } = candidate
      const live = this.core.live.get(record.id)
      const title =
        record.customTitle ?? sanitizedTitle(live ? live.thread.session.title : record.title) ?? ''
      const botText = record.bot
        ? `${record.bot.botName ?? ''}\n${record.bot.botHandle ? `@${record.bot.botHandle}` : ''}`
        : ''
      const branch = record.worktree?.branch ?? record.branch ?? ''
      const haystack = foldBulk(
        `${title}\n${candidate.projectLabel}\n${branch}\n${candidate.parentTitle ?? ''}\n${record.description ?? ''}\n${botText}`,
      )
      return words.every((word) => haystack.includes(word))
    }

    const projectFacetCounts = new Map<
      string | null,
      { projectPath: string | null; count: number }
    >()
    const agentFacetCounts = new Map<AgentId, number>()
    const matched: Candidate[] = []

    for (const candidate of candidates) {
      if (!matchesQuery(candidate)) continue
      const matchesProject =
        projectFilterKey === undefined
          ? true
          : projectFilterKey === null
            ? candidate.projectKey === null
            : candidate.projectKey === projectFilterKey
      const matchesAgent =
        params.agentId === undefined || candidate.record.agentId === params.agentId

      if (matchesAgent) {
        const bucketKey = candidate.projectKey
        const existing = projectFacetCounts.get(bucketKey)
        if (existing) existing.count += 1
        else projectFacetCounts.set(bucketKey, { projectPath: candidate.projectPath, count: 1 })
      }
      if (matchesProject) {
        agentFacetCounts.set(
          candidate.record.agentId,
          (agentFacetCounts.get(candidate.record.agentId) ?? 0) + 1,
        )
      }
      if (matchesProject && matchesAgent) {
        matched.push(candidate)
      }
    }

    matched.sort((a, b) => {
      if (b.sortAt !== a.sortAt) return b.sortAt - a.sortAt
      return b.record.id > a.record.id ? 1 : b.record.id < a.record.id ? -1 : 0
    })

    const total = matched.length
    const afterCursor =
      cursorAt !== null && cursorId !== null
        ? matched.filter(
            (item) =>
              item.sortAt < cursorAt! || (item.sortAt === cursorAt! && item.record.id < cursorId!),
          )
        : matched

    const pageCandidates = afterCursor.slice(0, limit)
    const hasMore = afterCursor.length > limit
    const last = pageCandidates.at(-1)
    const nextCursor = hasMore && last ? `${last.sortAt}:${last.record.id}` : null

    const items: ArchivedSessionItem[] = pageCandidates.map((candidate) => ({
      summary: this.summary(candidate.record.id),
      parentTitle: candidate.parentTitle,
      subSessionCount: this.countArchivedSubSessions(candidate.record.id),
    }))

    const projectFacets = [...projectFacetCounts.values()].sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      if ((a.projectPath === null) !== (b.projectPath === null)) {
        return a.projectPath === null ? 1 : -1
      }
      return (a.projectPath ?? '').localeCompare(b.projectPath ?? '')
    })
    const agentFacets = [...agentFacetCounts.entries()]
      .map(([id, count]) => ({ agentId: id, count }))
      .sort((a, b) => b.count - a.count || a.agentId.localeCompare(b.agentId))

    return {
      items,
      nextCursor,
      total,
      totalArchived,
      projectFacets,
      agentFacets,
    }
  }

  /** Lightweight host-wide aggregate stats over archived sessions for greeting and dialogs. */
  archivedStats(): ArchivedSessionsStats {
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    let total = 0
    let topLevel = 0
    let lastUserStartedAt: number | null = null
    const byProject: Record<string, number> = {}
    const byProjectTopLevel: Record<string, number> = {}
    const byBot: Record<string, { mainChats: number; workSessions: number }> = {}

    for (const id of ids) {
      const live = this.core.live.get(id)
      if (live?.prepared) continue
      const record = live?.record ?? this.core.records.get(id)
      if (!record || !this.isListedOrigin(record.origin)) continue
      if (!this.core.isArchived(record)) continue

      total += 1
      if (record.origin === 'user') {
        if (lastUserStartedAt === null || record.createdAt > lastUserStartedAt) {
          lastUserStartedAt = record.createdAt
        }
      }

      const parentRecord =
        record.parentId !== null
          ? (this.core.live.get(record.parentId)?.record ?? this.core.records.get(record.parentId))
          : undefined
      if (
        this.isArchivedListOrigin(record) &&
        record.archivedAt !== undefined &&
        !(parentRecord && this.core.isArchived(parentRecord))
      ) {
        topLevel += 1
      }

      if (!this.parts.worktrees.isScratchRecord(record) && record.origin !== 'subagent') {
        const owner = this.owningProjectOf(record)
        if (owner) {
          byProject[owner.path] = (byProject[owner.path] ?? 0) + 1
          if (record.origin !== 'bot_main') {
            const parentOwner =
              parentRecord && !this.parts.worktrees.isScratchRecord(parentRecord)
                ? this.owningProjectOf(parentRecord)
                : undefined
            if (parentOwner?.path !== owner.path) {
              byProjectTopLevel[owner.path] = (byProjectTopLevel[owner.path] ?? 0) + 1
            }
          }
        }
      }

      const botId = record.bot?.botId
      if (botId) {
        if (record.origin === 'bot_main' && this.parts.botSessions.isNonEmptyBotMain(record)) {
          const entry = (byBot[botId] ??= { mainChats: 0, workSessions: 0 })
          entry.mainChats += 1
        } else if (record.origin === 'bot_work') {
          const entry = (byBot[botId] ??= { mainChats: 0, workSessions: 0 })
          entry.workSessions += 1
        }
      }
    }

    return {
      total,
      topLevel,
      lastUserStartedAt,
      byProject,
      byProjectTopLevel,
      byBot,
    }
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

  /**
   * Local recoverable sessions (user, Bot main, and Bot work) actively executing work, awaiting
   * user approval, or waiting on background tasks/subagents right now. Excludes archived sessions,
   * prepared drafts, unsaved sessions, user-cancelled turns, workflow/routine/subagent sessions,
   * and idle ready sessions only holding finished-turn background shell commands.
   */
  activeRunningSnapshots(): RunningSessionSnapshot[] {
    const out: RunningSessionSnapshot[] = []
    for (const live of this.core.live.values()) {
      if (
        !live.saved ||
        !isRecoverableInterruptedOrigin(live.record.origin) ||
        live.prepared !== null ||
        live.closing ||
        live.removing ||
        live.turn?.cancelRequested ||
        this.core.isArchived(live.record) ||
        this.parts.worktrees.isProjectArchived(live.record)
      ) {
        continue
      }
      const { status, waitingBackground, turnStartedAt } = live.thread.session
      const subagents = this.parts.activity.workingSubagents(live)
      const subagentWaiting = subagents.some((item) => item.waiting)
      const subagentRunning = subagents.some((item) => !item.waiting)
      const hasActiveTurn = live.turn !== null || live.agentTurn
      const waitingForUser =
        (hasActiveTurn &&
          (status === 'awaiting_permission' ||
            this.parts.compact.blockingWaitingCount(live) > 0)) ||
        subagentWaiting
      const activeForeground = status === 'running' && waitingBackground !== true && hasActiveTurn
      const activeBackground =
        (status === 'running' && waitingBackground === true) ||
        (!activeForeground && subagentRunning)
      if (!waitingForUser && !activeForeground && !activeBackground) continue
      const snapshotWaitingBackground = !waitingForUser && !activeForeground && activeBackground
      out.push({
        sessionId: live.id,
        startedAt: turnStartedAt ?? live.turn?.startedAt ?? this.core.now(),
        waitingForUser,
        ...(snapshotWaitingBackground ? { waitingBackground: true } : {}),
      })
    }
    out.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
    return out
  }

  summaries(): SessionSummary[] {
    return this.list()
  }
}
