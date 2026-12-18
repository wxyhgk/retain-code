// The rules of the session tools: the statuses they show, which sessions a caller may reach or
// stop, and the limits on started sessions.

import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import type { StartedSessionLimits } from '@shared/started-sessions'
import type { AgentId, SessionStatus } from '@shared/thread'
import type { ToolSession } from './deps'

/** The tool's view of a status; a session waiting to sign in reads as failed, which needs the user. */
export type ToolSessionStatus =
  'starting' | 'ready' | 'running' | 'awaiting_permission' | 'failed' | 'closed'

export const TOOL_STATUSES: ToolSessionStatus[] = [
  'starting',
  'ready',
  'running',
  'awaiting_permission',
  'failed',
  'closed',
]

export const WORKING: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])

export function toolStatus(status: SessionStatus): ToolSessionStatus {
  return status === 'auth_required' ? 'failed' : status
}

/** Whether a session can be started with an agent now, as list_agents shows it. */
export type ToolAgentStatus = 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'

export const AGENT_STATUSES: ToolAgentStatus[] = [
  'ready',
  'needs_sign_in',
  'installing',
  'not_installed',
  'failed',
]

/** The agent's status for the tools, or null for one New session never offers: turned off or hidden. */
export function toolAgentStatus(status: AgentStatus): ToolAgentStatus | null {
  if (status.registered === false || status.disabled || status.hidden) return null
  switch (status.state) {
    case 'not-installed':
    case 'node-missing':
    case 'node-outdated':
      return 'not_installed'
    case 'installing':
      return 'installing'
    case 'failed':
      return 'failed'
  }
  if (status.uninstalled || (status.package && !status.package.installed && !status.cli)) {
    return 'not_installed'
  }
  return status.signIn === 'required' ? 'needs_sign_in' : 'ready'
}

/** The caller, or a session it started. One level only: a started session's own child is out. */
export function canTarget(
  session: Pick<ToolSession, 'id' | 'startedBy'>,
  callerId: string,
): boolean {
  return session.id === callerId || session.startedBy === callerId
}

/**
 * Whether `targetId` is an ancestor of `callerId`, so a sub-session cannot stop its parent.
 */
export function isAncestorOf(
  callerId: string,
  targetId: string,
  lookup: (sessionId: string) => Pick<ToolSession, 'id' | 'startedBy' | 'parentId'> | null,
): boolean {
  if (callerId === targetId) return false
  const visited = new Set<string>([callerId])
  const queue: string[] = [callerId]
  while (queue.length > 0) {
    const currentId = queue.shift()!
    const current = lookup(currentId)
    if (!current) continue
    for (const nextId of [current.startedBy, current.parentId]) {
      if (!nextId) continue
      if (nextId === targetId) return true
      if (!visited.has(nextId)) {
        visited.add(nextId)
        queue.push(nextId)
      }
    }
  }
  return false
}

/**
 * Whether `callerId` may stop the target: never itself, an ancestor or a Bot's main chat; its own
 * subtree and other sessions it works with are fine.
 */
export function canStop(
  target: Pick<ToolSession, 'id' | 'startedBy' | 'parentId' | 'origin'>,
  callerId: string,
  lookup: (sessionId: string) => Pick<ToolSession, 'id' | 'startedBy' | 'parentId'> | null,
): boolean {
  if (target.id === callerId) return false
  if (target.origin === 'bot_main') return false
  if (isAncestorOf(callerId, target.id, lookup)) return false
  return true
}

/**
 * What a Bot's session may do with a session: anything its own Bot's sessions allow (`own`), only
 * read and message one of the user's own sessions (`user`, once a grant covers its project), or
 * nothing (`none`): other Bots' sessions, workflow steps, routine runs, No project chats and
 * archived sessions of the user.
 */
export type BotReach = 'own' | 'user' | 'none'

export function botReach(
  target: Pick<ToolSession, 'id' | 'origin' | 'archived' | 'botId' | 'scratch'> &
    Partial<Pick<ToolSession, 'startedBy' | 'parentId'>>,
  botId: string,
  lookup?: (sessionId: string) => Pick<ToolSession, 'botId' | 'startedBy' | 'parentId'> | null,
  options?: { allowArchivedUser?: boolean },
): BotReach {
  if (target.botId === botId) return 'own'
  if (target.botId) return 'none'
  // A sub-session one of the Bot's sessions started is the Bot's too.
  if (lookup) {
    const seen = new Set<string>([target.id])
    const queue = [target.startedBy, target.parentId]
    while (queue.length > 0) {
      const id = queue.shift()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const ancestor = lookup(id)
      if (!ancestor) continue
      if (ancestor.botId === botId) return 'own'
      queue.push(ancestor.startedBy, ancestor.parentId)
    }
  }
  if ((target.origin ?? 'user') !== 'user' || target.scratch) return 'none'
  if (target.archived && !options?.allowArchivedUser) return 'none'
  return 'user'
}

export interface StartCandidate {
  id?: string
  status: SessionStatus
  startedBy: string | null
  archived?: boolean
}

export type StartLimitInfo =
  { kind: 'working'; limit: number } | { kind: 'unarchived'; limit: number; count: number }

export interface IdleChildContextUsage {
  used: number
  size: number | null
  percent: number | null
}

export interface IdleChildSummary {
  id: string
  title: string
  agent: AgentId
  status: ToolSessionStatus
  updated_at: string
  context_usage: IdleChildContextUsage | null
}

/** Checks whether a starter exceeded optional child session limits (null means unlimited). */
export function startLimit(
  callerId: string,
  sessions: readonly StartCandidate[],
  limits: Pick<StartedSessionLimits, 'working'> & { unarchived?: number | null },
): StartLimitInfo | null {
  const started = sessions.filter((session) => session.startedBy === callerId)
  if (limits.working !== null) {
    const working = started.filter((session) => WORKING.has(session.status)).length
    if (working >= limits.working) return { kind: 'working', limit: limits.working }
  }
  if (limits.unarchived !== undefined && limits.unarchived !== null) {
    const unarchived = started.filter((session) => session.archived === false).length
    if (unarchived >= limits.unarchived) {
      return { kind: 'unarchived', limit: limits.unarchived, count: unarchived }
    }
  }
  return null
}

export function summaryToToolSession(
  summary: SessionSummary,
  startedByCaller: boolean,
  callerId: string,
): ToolSession {
  const worktreeGone = summary.worktree?.state === 'gone'
  const activeWorktree =
    summary.worktree && summary.worktree.path !== '' && summary.worktree.state !== 'gone'
      ? summary.worktree
      : null
  const turnError =
    summary.lastTurn?.reason === 'failed' || summary.lastTurn?.reason === 'limit'
      ? (summary.lastTurn.error ?? null)
      : null
  const error =
    summary.error ??
    turnError ??
    (worktreeGone
      ? "This session's worktree and its branch were removed, so it can't continue."
      : null)
  return {
    id: summary.id,
    ...(summary.acpSessionId ? { acpSessionId: summary.acpSessionId } : {}),
    title: summary.title,
    agentId: summary.agentId,
    status: summary.status,
    ...(error ? { error } : {}),
    ...(worktreeGone ? { worktreeGone: true } : {}),
    ...(activeWorktree ? { worktreePath: activeWorktree.cwd ?? activeWorktree.path } : {}),
    ...(activeWorktree?.branch ? { worktreeBranch: activeWorktree.branch } : {}),
    updatedAt: summary.updatedAt,
    createdAt: summary.createdAt,
    parentId: summary.parentId,
    startedBy: startedByCaller ? callerId : null,
    archived: summary.archivedAt !== null && summary.archivedAt !== undefined,
    projectPath: summary.projectPath,
    ...(summary.projectOwner ? { projectOwner: summary.projectOwner } : {}),
    ...(summary.scratch ? { scratch: true } : {}),
    botId: summary.bot?.botId ?? null,
    ...(summary.bot?.visibility ? { botVisibility: summary.bot.visibility } : {}),
    origin: summary.origin,
  }
}

export interface ChildSlotReservation {
  ownerId: string
  kind: 'start' | 'unarchive'
  replacingIds: Set<string>
  task?: StartedTask
}

/** What a started session was asked, and where: the same task elsewhere is another one. */
export interface StartedTask {
  ownerId: string
  where: string
  prompt: string
}
