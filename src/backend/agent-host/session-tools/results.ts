// What the session tools return: the results, the lines and fields that describe a session, and the
// reports a session gets when a turn it asked for ends.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { PRODUCT_NAME } from '@shared/product'
import type { SessionUsage, StopReason } from '@shared/thread'
import type { OfferedModel } from '../turns/started-options'
import { LAST_REPLY_BYTES } from './definitions'
import type { ToolChoices, ToolMode, ToolSession } from './deps'
import type { SessionToolError } from './errors'
import { type IdleChildSummary, type SessionContextUsage, toolStatus } from './rules'
import type { TurnWaitState } from '@shared/agent-host'

/** "a", "a and b", "a, b and c". */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

export function contextUsageOf(usage: SessionUsage | null | undefined): SessionContextUsage | null {
  if (!usage || usage.pending || !Number.isFinite(usage.used)) return null
  const used = Math.max(0, Math.round(usage.used))
  const size = Number.isFinite(usage.size) ? Math.max(0, Math.round(usage.size)) : 0
  if (size > 0) return { used, size, percent: Math.round((used / size) * 100) }
  if (used > 0) return { used, size: null, percent: null }
  return null
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return `${tokens}`
}

export function formatContextUsage(usage: SessionContextUsage | null): string {
  if (!usage) return 'unknown'
  if (usage.size !== null && usage.percent !== null) {
    return `${usage.percent}% (${formatTokenCount(usage.used)}/${formatTokenCount(usage.size)} tokens)`
  }
  return `${formatTokenCount(usage.used)} tokens`
}

export function idleChildLine(child: IdleChildSummary): string {
  return (
    `- ${child.id} "${child.title}" ` +
    `(agent: ${child.agent}, status: ${child.status}, context: ${formatContextUsage(child.context_usage)})`
  )
}

export function titleOf(session: Pick<ToolSession, 'title'>): string {
  return session.title ?? 'Untitled session'
}

export function iso(ms: number): string {
  return new Date(ms).toISOString()
}

export function range(from: number, to: number): string {
  return from === to ? `Turn ${from}` : `Turns ${from} to ${to}`
}

export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '')
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed
}

export function result(text: string, value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent: value }
}

export function failure(error: SessionToolError): CallToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: { code: error.code, message: error.message, ...(error.details ?? {}) },
    isError: true,
  }
}

export function modeText(mode: ToolMode | null): string {
  return mode ? ` in ${mode.name} (${mode.id})` : ''
}

export function choicesText(choices: ToolChoices | undefined): string {
  if (!choices) return ''
  const { model, effort } = choices
  return (
    (model ? ` on ${model.name} (${model.id})` : '') +
    (effort ? ` at ${effort.name} (${effort.id}) effort` : '')
  )
}

export function worktreeText(
  session: Pick<ToolSession, 'worktreePath' | 'worktreeBranch'>,
): string {
  if (!session.worktreePath) return ''
  return session.worktreeBranch
    ? ` in worktree ${session.worktreePath} (branch: ${session.worktreeBranch})`
    : ` in worktree ${session.worktreePath}`
}

export function modelsText(models: readonly OfferedModel[]): string {
  return models
    .map((model) => (model.efforts ? `${model.id} [${model.efforts.join(', ')}]` : model.id))
    .join(', ')
}

export function sessionLine(
  session: ToolSession,
  callerId: string,
  extra?: { hostName?: string; showProject?: boolean },
): string {
  const details = [
    `agent: ${session.agentId}`,
    `status: ${toolStatus(session.status)}`,
    ...(extra?.hostName ? [`host: ${extra.hostName}`] : []),
    ...(extra?.showProject && session.projectPath
      ? [`project: ${basenameOf(session.projectPath)}`]
      : []),
    ...(session.id === callerId && !extra?.hostName ? ['you'] : []),
    ...(session.startedBy === callerId ? ['started by you'] : []),
    ...(session.parentId ? [`parent: ${session.parentId}`] : []),
    ...(session.archived ? ['archived'] : []),
    `updated: ${iso(session.updatedAt)}`,
  ]
  return `- ${session.id} "${titleOf(session)}" (${details.join(', ')})`
}

function formatModelWaitDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1_000))
  const hours = Math.floor(secs / 3_600)
  const mins = Math.floor((secs % 3_600) / 60)
  const rem = secs % 60
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  if (mins > 0) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
  return `${rem}s`
}

export function modelWaitHeaderText(wait: TurnWaitState, now: number): string {
  const parts: string[] = [`idle ${formatModelWaitDuration(now - wait.since)}`]
  if (wait.attempt !== undefined) {
    const label =
      wait.maxAttempts !== undefined
        ? `retry ${wait.attempt}/${wait.maxAttempts}`
        : `retry ${wait.attempt}`
    parts.push(wait.error ? `${label}: ${wait.error}` : label)
  } else if (wait.error) {
    parts.push(wait.error)
  }
  return `, waiting for model response (${parts.join(', ')})`
}

export function infoOf(
  session: ToolSession,
  callerId: string,
  lastReply?: string | null,
  mode?: ToolMode | null,
  choices?: ToolChoices,
  remote?: { hostId: string | null; hostName: string },
  now = Date.now(),
): Record<string, unknown> {
  const isRemote = remote !== undefined && remote.hostId !== null
  const wait = session.status === 'running' ? (session.modelWait ?? null) : null
  return {
    id: session.id,
    title: titleOf(session),
    agent: session.agentId,
    status: toolStatus(session.status),
    ...(wait
      ? {
          model_wait: {
            since: iso(wait.since),
            idle_ms: Math.max(0, now - wait.since),
            ...(wait.attempt !== undefined ? { attempt: wait.attempt } : {}),
            ...(wait.maxAttempts !== undefined ? { max_attempts: wait.maxAttempts } : {}),
            ...(wait.error ? { error: wait.error } : {}),
            ...(wait.nextRetryAt !== undefined ? { next_retry_at: iso(wait.nextRetryAt) } : {}),
          },
        }
      : {}),
    ...(session.error ? { error: session.error } : {}),
    ...(session.worktreeGone ? { worktree_gone: true } : {}),
    ...(session.worktreePath ? { worktree_path: session.worktreePath } : {}),
    ...(session.worktreeBranch ? { branch: session.worktreeBranch } : {}),
    updated_at: iso(session.updatedAt),
    parent_id: session.parentId,
    started_by_you: session.startedBy === callerId,
    is_you: !isRemote && session.id === callerId,
    archived: session.archived,
    ...(remote ? { host_id: remote.hostId, host_name: remote.hostName } : {}),
    ...(session.projectPath ? { project: session.projectPath } : {}),
    ...(mode ? { mode } : {}),
    ...(choices?.model ? { model: choices.model } : {}),
    ...(choices?.effort ? { effort: choices.effort } : {}),
    ...(lastReply ? { last_reply: lastReply } : {}),
  }
}

/**
 * What a session is told when a turn it asked a started session for ends. It goes in as a user
 * message, so it holds nothing another agent wrote, not even the title it may give its session:
 * the reply is read through get_session.
 */
export function reportText(
  agent: string,
  sessionId: string,
  stopReason: StopReason | null,
  round?: number,
  tokenLimit?: number,
): string {
  const turnLabel =
    typeof round === 'number' && Number.isSafeInteger(round) && round >= 1
      ? `the turn (round ${round})`
      : 'the turn'
  if (tokenLimit !== undefined) {
    return (
      `${PRODUCT_NAME}: ${turnLabel} you asked the ${agent} session ${sessionId} for was stopped: the session reached ` +
      `the ${tokenLimit} tokens the user lets a started session use. Its work is partial. Read it with ` +
      'get_session and go on from there; do not start the same task again as a whole.'
    )
  }
  if (stopReason === 'cancelled') {
    return (
      `${PRODUCT_NAME}: ${turnLabel} you asked the ${agent} session ${sessionId} for was stopped (cancelled; partial/incomplete). ` +
      'Do not treat it as completed or start duplicate follow-up work unless needed; inspect with get_session if relevant.'
    )
  }
  const how =
    stopReason === 'end_turn'
      ? 'has ended'
      : stopReason === 'refusal'
        ? 'ended in a refusal'
        : stopReason === null
          ? 'failed'
          : 'ended at a limit'
  return (
    `${PRODUCT_NAME}: ${turnLabel} you asked the ${agent} session ${sessionId} for ${how}. ` +
    'Read its reply with get_session.'
  )
}

/**
 * Combines multiple child-session completion reports into one prompt delivered in a single
 * turn or steering injection instead of serializing N separate model round-trips.
 */
export function combineReportTexts(texts: readonly string[]): string {
  if (texts.length <= 1) return texts[0] ?? ''
  return [
    `${PRODUCT_NAME}: ${texts.length} sessions you started have finished. Read their replies with get_session:`,
    ...texts.map((text, index) => `${index + 1}. ${text}`),
  ].join('\n')
}

export interface ReplySlice {
  text: string
  offset: number
  end: number
  nextOffset: number | null
  totalLength: number
}

export function sliceReply(reply: string, offset = 0, limit?: number): ReplySlice {
  const totalLength = reply.length
  if (offset >= totalLength) {
    return { text: '', offset, end: totalLength, nextOffset: null, totalLength }
  }
  const rest = reply.slice(offset)
  let maxEnd: number
  if (limit !== undefined) {
    if (rest.length <= limit) {
      return { text: rest, offset, end: totalLength, nextOffset: null, totalLength }
    }
    let chars = 0
    for (const char of rest) {
      if (chars > 0 && chars + char.length > limit) break
      chars += char.length
      if (chars >= limit) break
    }
    maxEnd = chars
  } else {
    if (Buffer.byteLength(rest, 'utf8') <= LAST_REPLY_BYTES) {
      return { text: rest, offset, end: totalLength, nextOffset: null, totalLength }
    }
    let bytes = 0
    let chars = 0
    for (const char of rest) {
      const size = Buffer.byteLength(char, 'utf8')
      if (chars > 0 && bytes + size > LAST_REPLY_BYTES) break
      bytes += size
      chars += char.length
    }
    maxEnd = chars
  }
  const newline = rest.lastIndexOf('\n', maxEnd - 1)
  const cutAt = newline >= Math.floor(maxEnd / 2) ? newline + 1 : maxEnd
  const text = rest.slice(0, cutAt)
  const end = offset + text.length
  return {
    text,
    offset,
    end,
    nextOffset: end < totalLength ? end : null,
    totalLength,
  }
}

/** The latest reply cut to 8 KB at a line, so one long answer cannot fill a tool result. */
export function cutReply(reply: string): string {
  return sliceReply(reply, 0).text
}
