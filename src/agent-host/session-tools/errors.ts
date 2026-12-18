// The refusals of the session tools, each a tool error whose text says what to do next.

import type { RunningWork } from '@shared/agent-host'
import { HostError } from '../errors'
import type { ToolSession } from './deps'
import { count, listed, titleOf } from './results'
import { type StartLimitInfo, toolStatus } from './rules'

export type SessionToolErrorCode = 'not_found' | 'not_allowed' | 'busy' | 'limit' | 'invalid'

/** A refusal, returned as a tool error whose text says what to do next. */
export class SessionToolError extends Error {
  constructor(
    readonly code: SessionToolErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'SessionToolError'
  }
}

export function invalid(message: string): SessionToolError {
  return new SessionToolError('invalid', message)
}

export function notFound(sessionId: string): SessionToolError {
  return new SessionToolError(
    'not_found',
    `No session ${sessionId} found. list_sessions shows the ones you can use.`,
  )
}

export function ambiguousAcpSession(
  acpSessionId: string,
  matches: readonly ToolSession[],
): SessionToolError {
  const sorted = [...matches].sort(
    (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  )
  const items = sorted.map((item) => `- ${item.id} "${titleOf(item)}" (agent: ${item.agentId})`)
  return new SessionToolError(
    'invalid',
    `Multiple sessions share agent session ID ${acpSessionId}. Pass the exact Kettu session id instead:\n${items.join('\n')}`,
  )
}

export function notAllowed(
  message = 'You cannot perform this action on that session.',
): SessionToolError {
  return new SessionToolError('not_allowed', message)
}

export function busy(session: ToolSession): SessionToolError {
  return new SessionToolError(
    'busy',
    `"${titleOf(session)}" is ${toolStatus(session.status)}. ` +
      'Stop it with stop_session or wait for its turn to end.',
  )
}

/** The caller's own work stops archiving it; its running turn and what that waits on do not. */
export function stillRunningHere(running: string[]): SessionToolError {
  return new SessionToolError(
    'busy',
    `Not archived: this session still runs ${listed(running)}. ` +
      'Stop that work or wait for it to end, then archive again.',
  )
}

export function stillRunning(session: ToolSession, running: string[]): SessionToolError {
  return new SessionToolError(
    'busy',
    `"${titleOf(session)}" still runs ${listed(running)}. ` +
      'Stop it with stop_session (cascade: true) or wait for it to end, then archive it.',
  )
}

export function workNames(
  work: readonly RunningWork[],
  targetId: string,
  ownTurn: boolean,
): string[] {
  const out: string[] = []
  for (const item of work) {
    const own = item.sessionId === targetId
    const where = own ? '' : ` in "${item.title ?? 'Untitled session'}"`
    if (item.turn && !(own && ownTurn)) out.push(own ? 'its turn' : `a turn${where}`)
    if (item.waiting > 0 && !(own && ownTurn)) {
      out.push(`${count(item.waiting, 'request', 'requests')} waiting for the user${where}`)
    }
    for (const name of item.commands) out.push(`background command "${name}"${where}`)
    for (const name of item.tasks) out.push(`background task "${name}"${where}`)
    for (const name of item.subagents) out.push(`subagent "${name}"${where}`)
    if (item.scheduled > 0) {
      out.push(`${count(item.scheduled, 'scheduled job', 'scheduled jobs')}${where}`)
    }
    if (item.unnamed) out.push(`background work${where}`)
  }
  return out
}

export function limitError(limit: Extract<StartLimitInfo, { kind: 'working' }>): SessionToolError {
  return new SessionToolError(
    'limit',
    `You have ${limit.limit} sessions working, the most at once. ` +
      'You can start another when one of them ends.',
  )
}

export function mapHostError(
  error: unknown,
  context?: { worktreeGone?: boolean; sessionError?: string | null },
): never {
  if (error instanceof SessionToolError) throw error
  if (error instanceof HostError) {
    const data =
      error.data !== null && typeof error.data === 'object'
        ? (error.data as Record<string, unknown>)
        : null
    const worktreeGone = data?.worktreeGone === true || context?.worktreeGone === true
    const dataError =
      typeof data?.error === 'string' && data.error.trim() !== '' ? data.error : null
    const fallbackError =
      context?.sessionError && context.sessionError.trim() !== ''
        ? context.sessionError.trim()
        : null
    const extraError = dataError ?? fallbackError
    const message =
      extraError && !error.message.includes(extraError)
        ? `${error.message}: ${extraError}`
        : error.message
    const details: Record<string, unknown> = {
      ...(extraError ? { reason: extraError } : {}),
      ...(worktreeGone ? { worktree_gone: true } : {}),
    }
    const extra = Object.keys(details).length > 0 ? details : undefined
    if (error.code === 'not_found') throw new SessionToolError('not_found', message, extra)
    if (error.code === 'invalid_params') throw new SessionToolError('invalid', message, extra)
    if (error.code === 'conflict' || error.code === 'busy') {
      throw new SessionToolError('busy', message, extra)
    }
    throw new SessionToolError('not_allowed', message, extra)
  }
  throw error
}
