// Reading and cleaning the entries and metrics of a thread.

import type {
  AgentStatus,
  ContextBreakdown,
  LastTurn,
  LastTurnLimit,
  PlanLimit,
} from '@shared/agent-host'
import type { LastRequest as SessionLastRequest } from '@shared/model-requests'
import type { OutputSpeed } from '@shared/output-speed'
import type { TurnCacheTotals } from '@shared/prompt-cache'
import {
  harnessOf,
  stripLegacyBotContextFromEntry,
  type Patch,
  type QueuedPrompt,
  type SessionView,
  type ThreadEntry,
  type ThreadState,
  type UserContent,
} from '@shared/thread'
import type { PromptBlock } from '../connection'
import { stripSuggestionMarker } from '../turns/next-message-marker'
import type { CancelledLimitWindow, SessionRecord } from '../storage'
import type { PositionedEntry } from '../threads/model'
import type { StoredSideChat } from '../threads/side-chat'

/** How long after a window resets Kettu waits before it carries a session on. */
export const CONTINUE_AFTER_RESET_MS = 30_000

export function lastTurnLimit(status: AgentStatus, limit: PlanLimit): LastTurnLimit {
  return {
    window: limit.window,
    label: limit.label,
    account: status.account?.label || status.name,
    resetsAt: limit.resetsAt,
  }
}

/** 同一限额重置周期允许的时间戳精度差（兼容 `/usage` 分钟级与事件秒级精度差异）。 */
export const LIMIT_WINDOW_TOLERANCE_MS = 60_000

/** 判断两个带重置时间的限额窗口签名是否指向同一个限额重置周期。 */
export function sameLimitWindow(
  a: Pick<CancelledLimitWindow, 'window' | 'resetsAt'>,
  b: Pick<CancelledLimitWindow, 'window' | 'resetsAt'>,
): boolean {
  return a.window === b.window && Math.abs(a.resetsAt - b.resetsAt) < LIMIT_WINDOW_TOLERANCE_MS
}

/** 判断两个回合限额信息是否属于同一个限额窗口（两者均无重置时间时按窗口标识匹配）。 */
export function sameTurnLimitWindow(
  a: Pick<LastTurnLimit, 'window' | 'resetsAt'>,
  b: Pick<LastTurnLimit, 'window' | 'resetsAt'>,
): boolean {
  if (a.window !== b.window) return false
  if (a.resetsAt === null && b.resetsAt === null) return true
  if (a.resetsAt === null || b.resetsAt === null) return false
  return Math.abs(a.resetsAt - b.resetsAt) < LIMIT_WINDOW_TOLERANCE_MS
}

/** 从 `lastTurn` 提取可持久化的限额窗口签名（`window` + `resetsAt`）；缺少重置时间时返回 `null`。 */
export function limitWindowOf(turn: LastTurn | undefined): CancelledLimitWindow | null {
  if (turn?.reason !== 'limit' || !turn.limit) return null
  const resetsAt =
    typeof turn.limit.resetsAt === 'number'
      ? turn.limit.resetsAt
      : typeof turn.continuesAt === 'number'
        ? turn.continuesAt
        : null
  if (resetsAt === null) return null
  return { window: turn.limit.window, resetsAt }
}

/** Strips legacy `<kettu-bot-context>` preambles from user entries, keeping the input array when unchanged. */
/** Strips legacy `<kettu-bot-context>` preambles and any stray reply-tail suggestion markers. */
export function sanitizeEntry(entry: ThreadEntry): ThreadEntry {
  const withoutBot = stripLegacyBotContextFromEntry(entry)
  if (withoutBot.kind !== 'agent' || !withoutBot.markdown.includes('<!--')) return withoutBot
  const stripped = stripSuggestionMarker(withoutBot.markdown)
  if (stripped.text === withoutBot.markdown) return withoutBot
  return { ...withoutBot, markdown: stripped.text }
}

export function sanitizeEntries(entries: ThreadEntry[]): ThreadEntry[] {
  let out: ThreadEntry[] | null = null
  entries.forEach((entry, index) => {
    const cleaned = sanitizeEntry(entry)
    if (cleaned !== entry) {
      out ??= entries.slice(0, index)
      out.push(cleaned)
    } else if (out) {
      out.push(entry)
    }
  })
  return out ?? entries
}

/** Strips legacy preambles and stray suggestion markers from positioned stored entries without extra copies. */
export function sanitizePositioned(entries: PositionedEntry[]): PositionedEntry[] {
  let out: PositionedEntry[] | null = null
  entries.forEach((item, index) => {
    const cleaned = sanitizeEntry(item.entry)
    if (cleaned !== item.entry) {
      out ??= entries.slice(0, index)
      out.push({ ...item, entry: cleaned })
    } else if (out) {
      out.push(item)
    }
  })
  return out ?? entries
}

/** The ids of the attachments a prompt's content names. */
export function attachmentIds(content: readonly UserContent[]): string[] {
  return content.flatMap((item) =>
    item.type === 'ref' && item.ref.kind === 'attachment' ? [item.ref.attachment.id] : [],
  )
}

/** Attachments referenced by one queued prompt. */
export function promptAttachmentIds(item: Pick<QueuedPrompt, 'content'>): string[] {
  return item.content.flatMap((c) =>
    c.type === 'ref' && c.ref.kind === 'attachment' ? [c.ref.attachment.id] : [],
  )
}

export function steerRequeueContent(
  content: readonly UserContent[],
): readonly UserContent[] | undefined {
  return content.some((part) => part.type !== 'text' || part.command !== undefined)
    ? content
    : undefined
}

/** Whether a prompt starts with `/` so nothing may be prepended ahead of it. */
export function opensWithSlash(wire: readonly PromptBlock[]): boolean {
  const first = wire[0]
  return first?.type === 'text' && first.text.startsWith('/')
}

/** Whether the patch, applied to `thread`, completes a compaction of the agent's context. */
export function compacted(thread: Pick<ThreadState, 'byId'>, patch: Patch): boolean {
  if (patch.op === 'entry.add') {
    return patch.entry.kind === 'compaction' && patch.entry.status === 'completed'
  }
  return (
    patch.op === 'entry.update' &&
    thread.byId[patch.id]?.kind === 'compaction' &&
    'status' in patch.changes &&
    patch.changes.status === 'completed'
  )
}

/** The entries of the tool calls whose commands the session lists as running on past their turn. */
export function callsRunningOn(session: SessionView): Set<string> {
  const ids = new Set<string>()
  for (const task of session.background ?? []) {
    if (task.status === 'running' && task.entryId !== undefined) ids.add(task.entryId)
  }
  return ids
}

/** A breakdown stored with the session as its context report, until a read replaces it. */
/** The stored side chat on a view that has one; its route follows the session's agent. */
export function storedSide(
  view: SessionView,
  stored: StoredSideChat | null,
): Pick<SessionView, 'sideChat'> {
  if (!view.sideChat || !stored) return {}
  return {
    sideChat: { ...view.sideChat, answerAgent: stored.answerAgent, entries: stored.entries },
  }
}

export function storedContext(breakdown: ContextBreakdown | null): Pick<SessionView, 'context'> {
  if (!breakdown) return {}
  const key = `${breakdown.used}/${breakdown.size}`
  return { context: { key, breakdown, loading: false, error: null } }
}

export function storedMetrics(
  speed: OutputSpeed | null,
  lastRequest: SessionLastRequest | null,
  turnCache: TurnCacheTotals | null = null,
): Pick<SessionView, 'speed' | 'lastRequest' | 'turnCache'> {
  return {
    ...(speed ? { speed } : {}),
    ...(lastRequest ? { lastRequest } : {}),
    ...(turnCache ? { turnCache } : {}),
  }
}

/** Returns confirmed token usage for `turnStartUsed`, omitting pending post-compaction zeroes. */
export function knownUsed(usage: SessionView['usage'] | undefined): number | null {
  return usage && !usage.pending ? usage.used : null
}

export function isLifecycleOnlyEntry(entry: ThreadEntry): boolean {
  return entry.kind === 'turn_end'
}

export function hasStoredThreadContent(entries: readonly ThreadEntry[]): boolean {
  return entries.some((entry) => !isLifecycleOnlyEntry(entry))
}

/**
 * Whether a stored thread with 0 entries (or only lifecycle markers on a lazily-loaded subagent)
 * should be treated as an empty cached replay and re-loaded from the agent instead of rendering a
 * permanently blank thread.
 */
export function isEmptyStoredThread(
  record: SessionRecord,
  entries: readonly ThreadEntry[],
  nextPos: number,
  older: number | null,
  setAsideCount = 0,
): boolean {
  if (older !== null || setAsideCount > 0) return false
  if (record.acpSessionId === '') return false
  // Metadata-only historical subagents (agy, Pi) may have 0 entries or only lifecycle markers
  // (e.g. `turn_end` written when a subagent completed before it was ever opened) until lazily
  // loaded.
  if (
    record.origin === 'subagent' &&
    (harnessOf(record.agentId) === 'antigravity' || harnessOf(record.agentId) === 'pi')
  ) {
    return !hasStoredThreadContent(entries)
  }
  if (entries.length > 0 || nextPos > 0) return false
  if (record.origin !== 'user') return false
  if (
    record.rewound ||
    record.carry ||
    record.queue?.length ||
    record.pendingInterSession?.length
  ) {
    return false
  }
  return (
    record.imported === true ||
    harnessOf(record.agentId) === 'antigravity' ||
    record.titleSource === 'agent' ||
    record.title !== null ||
    record.instructionsAhead === true
  )
}

/** Whether a thread entry represents real conversation content (message or dispatch card). */
export function isConversationEntry(entry: ThreadEntry | undefined): boolean {
  return (
    entry !== undefined &&
    (entry.kind === 'user' ||
      entry.kind === 'agent' ||
      entry.kind === 'bot_dispatch' ||
      entry.kind === 'bot_receipt')
  )
}
