// The errors and notices a turn or a start can end in.

import { REMOVED_WHILE_STARTING } from '@shared/agent-host'
import {
  harnessOf,
  type AgentId,
  type ConfigOption,
  type FromSession,
  type SessionStatus,
  type ThreadState,
} from '@shared/thread'
import {
  isAgyExplicitAuthRejection,
  isAgyTransientNetworkError,
} from '../antigravity/antigravity-token'
import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { formatExitReason, type AgentExitDetail } from '../turns/exit-reason'
import { t } from '../i18n'
import { modelOf } from '../session-updates'

/** Bot 主会话收到工作汇报后静默超时、且自动唤醒重试仍无有效响应时抛出的显式失败错误。 */
export class BotReportStallError extends HostError {
  constructor(
    readonly noticeTitle: string,
    readonly noticeDescription: string,
  ) {
    super('agent_error', `${noticeTitle}: ${noticeDescription}`)
  }
}

/** Release reason logged when an agent's sign-in or account changes. */
export const ACCOUNT_CHANGED_REASON = 'account changed'

/** What a session is sent when retrying a failed segment after an earlier `turn_end` already settled the user's message. */
export const RETRY_CONTINUE_PROMPT =
  'The previous turn failed before finishing. Continue the work from where you left off without repeating completed work.'

/** Marks Kettu's retry-continue prompt so the thread renders it as a Kettu divider. */
export function retryContinueFrom(): FromSession {
  return { sessionId: '', title: '', report: false, event: { kind: 'retried' } }
}

/** Whether the agent added no message, thought, tool call or plan after the user entry `entryId`. */
export function agentAddedNothing(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string | null,
): boolean {
  const at = entryId ? thread.order.indexOf(entryId) : -1
  if (at < 0) return false
  return thread.order.slice(at + 1).every((id) => {
    const kind = thread.byId[id]?.kind
    return kind !== 'agent' && kind !== 'thought' && kind !== 'tool' && kind !== 'plan'
  })
}

/** A new session or fork deleted, or its project removed, while it started. */
export function removedWhileStarting(): HostError {
  return new HostError('not_found', t('session.removedWhileStarting'), {
    reason: REMOVED_WHILE_STARTING,
  })
}

/** JSON-RPC's code for a session the agent does not have. */
export const RESOURCE_NOT_FOUND = -32002

/** The agent does not have the session it was asked to resume. */
export function unknownSession(error: AgentRequestError): boolean {
  return error.code === RESOURCE_NOT_FOUND
}

/** Pi exited before completing its RPC startup handshake while resuming an existing session. */
export function isPiResumeStartExit(error: unknown): boolean {
  if (!(error instanceof AgentRequestError)) return false
  const data = error.data as { piResumeExited?: unknown } | null | undefined
  return data?.piResumeExited === true
}

export function formatSessionError(
  error: { message?: string; detail?: string } | null | undefined,
): string | null {
  if (!error) return null
  const message = typeof error.message === 'string' ? error.message.trim() : ''
  const detail = typeof error.detail === 'string' ? error.detail.trim() : ''
  if (message && detail && !message.includes(detail)) return `${message}: ${detail}`
  return message || detail || null
}

export function busyError(status: SessionStatus, detail?: string | null): HostError {
  const base = t('session.busy', { status: t(`session.status.${status}`) })
  const trimmed = detail?.trim()
  if (trimmed) {
    return new HostError('busy', `${base}: ${trimmed}`, { status, error: trimmed })
  }
  return new HostError('busy', base, { status })
}

// Something for the user to do rather than a fault, so a warning; the composer offers Retry.
export function outOfCreditNotice(
  agent: string,
  config: readonly ConfigOption[],
  message: string,
): {
  severity: 'warning'
  title: string
  description: string
  cause: 'out_of_credit'
  model?: string
} {
  const model = modelOf(config)
  const option = config.find((o) => o.category === 'model')
  const name = model && (option?.choices?.find((c) => c.value === model)?.name ?? model)
  return {
    severity: 'warning',
    title: name
      ? t('notice.outOfCredit.title', { model: name.slice(name.lastIndexOf('/') + 1) })
      : t('notice.outOfCredit.titleNoModel', { agent }),
    description: message,
    cause: 'out_of_credit',
    ...(model ? { model } : {}),
  }
}

export function contextOverflowNotice(
  agent: string,
  options: {
    compactSupported: boolean
    compactFailed: boolean
    detail?: string | null
    retryable?: boolean
  },
): {
  title: string
  description: string
  cause?: 'turn_failed'
} {
  const guidance = options.compactFailed
    ? t('notice.contextOverflow.descriptionCompactFailed')
    : options.compactSupported
      ? t('notice.contextOverflow.description')
      : t('notice.contextOverflow.descriptionNoCompact', { agent })
  const detail = options.detail?.trim() ?? ''
  const description =
    detail && detail !== guidance
      ? t('notice.contextOverflow.descriptionWithDetail', { guidance, detail })
      : guidance
  return {
    title: t('notice.contextOverflow.title'),
    description,
    ...(options.retryable ? { cause: 'turn_failed' as const } : {}),
  }
}

// The exit event and the failed prompt race, so both say the same thing. The notice ends the cut
// turn, where the renderer offers to resume it.
export function stoppedNotice(
  name: string,
  detail?: AgentExitDetail,
): { title: string; description?: string; cause: 'agent_stopped' } {
  const description = detail ? formatExitReason(detail) : undefined
  return {
    title: t('notice.stopped.title', { agent: name }),
    ...(description ? { description } : {}),
    cause: 'agent_stopped',
  }
}

/**
 * Defense-in-depth guard ensuring an Antigravity transient OAuth network/proxy error never trips
 * `auth_required` or flips the global account sign-in state, while preserving explicit rejections.
 */
export function normalizeAgyTransientAuthError(
  agentId: AgentId,
  raw: unknown,
  mapped: HostError,
): HostError {
  if (harnessOf(agentId) !== 'antigravity' || mapped.code !== 'auth_required') return mapped
  const rawMessage = raw instanceof Error ? raw.message : ''
  if (
    isAgyExplicitAuthRejection(mapped.message) ||
    (rawMessage !== '' && isAgyExplicitAuthRejection(rawMessage))
  ) {
    return mapped
  }
  if (
    isAgyTransientNetworkError(mapped.message) ||
    (rawMessage !== '' && isAgyTransientNetworkError(rawMessage))
  ) {
    return new HostError('agent_error', mapped.message, mapped.data)
  }
  return mapped
}

/** Detects whether an `auth_required` error explicitly reports HTTP 401 or expired credentials. */
export function isCredentialExpiredError(raw: unknown, mapped: HostError): boolean {
  const has401Data = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null) return false
    const record = value as Record<string, unknown>
    return record.statusCode === 401 || record.httpStatusCode === 401 || record.status === 401
  }
  if (raw instanceof AgentRequestError && has401Data(raw.data)) return true
  if (has401Data(mapped.data)) return true
  const text = `${raw instanceof Error ? raw.message : ''} ${mapped.message}`
  return /\b401\b|token\s+expired|credentials?\s+(?:expired|invalid)|invalid\s+token|unauthorized/i.test(
    text,
  )
}
