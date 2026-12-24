// agy's replies as they stream: the next-message marker stripped from the text, its warnings and
// restart notices, and the retries of a transient 404.

import type { AcpDeps } from './deps'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { parseAgyInlineWarning } from '@shared/thread'
import { agentEntryBefore } from '../../artifacts/entries'
import type { SessionTarget } from '../../connection'
import {
  AgySuggestionStripper,
  type MarkerOutcome,
  type MarkerSuggestStatus,
} from '../../turns/next-message-marker'
import { addEntry, findMessageEntryId, type MapperOutput } from '../../session-updates'
import { type AgyNotFoundRetryState, isAgyTransientNotFound } from '../agy-not-found-retry'
import { stripAgySwarmDeadHint } from '../agy-swarm'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import {
  rewriteAgyMediaBudgetNotice,
  isAgyInlineMediaBudgetError,
  formatAgyInlineMediaBudgetError,
} from '../agy-media-budget'
import { AgySystemMessageStripper } from '../agy-system-message'
import { isAgyPoisonedModelError } from '../agy-model'

/** Per-session streaming strippers and turn tracking for Antigravity replies. */
interface AgySuggestionState {
  systemMessageStripper: AgySystemMessageStripper
  stripper: AgySuggestionStripper
  messageId: string | null
  pendingMarker: MarkerOutcome | null
  hadReplyText: boolean
  isCompact: boolean
}

/**
 * Updates that end or interrupt a contiguous agent text message block.
 * `agent_thought_chunk` is intentionally excluded because `agy` can interleave late thought tail
 * chunks with early reply chunks within the same model step without ending the reply.
 */
const AGENT_MESSAGE_BOUNDARIES: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set([
  'agent_message_chunk',
  'user_message_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'session_message',
  'session_message_chunk',
])

/** Updates showing agy resumed real work after an inline transient warning. */
const AGY_PROGRESS_UPDATES: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set([
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
])

const AGY_SERVER_RESTART_NOTICE =
  /All your subagents and background tasks have been stopped due to server restart\./i

/** Matches Antigravity's server-restart notice emitted when a fresh process resumes a session. */
export function isAgyServerRestartNotice(text: string): boolean {
  return AGY_SERVER_RESTART_NOTICE.test(text)
}

function matchesAgyServerRestartUpdate(update: SessionUpdate): boolean {
  switch (update.sessionUpdate) {
    case 'notice':
      return (
        isAgyServerRestartNotice(update.title) ||
        (typeof update.description === 'string' && isAgyServerRestartNotice(update.description))
      )
    case 'session_message': {
      const text = (update.content ?? [])
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
      return isAgyServerRestartNotice(text)
    }
    case 'session_message_chunk':
      return update.content.type === 'text' && isAgyServerRestartNotice(update.content.text)
    case 'user_message_chunk':
      return update.content.type === 'text' && isAgyServerRestartNotice(update.content.text)
    case 'agent_message_chunk': {
      if (update.content.type !== 'text') return false
      const inlineWarning = parseAgyInlineWarning(update.content.text)
      return inlineWarning !== null && isAgyServerRestartNotice(inlineWarning)
    }
    default:
      return false
  }
}

export class AgyReplies {
  /** Per-session streaming strippers for agy's hidden `<!--kettu-next: ...-->` marker. */
  readonly agySuggestions = new Map<string, AgySuggestionState>()
  /** Trailing inline warning notice observed during the current agy prompt (`id` is null while suppressed for auto-retry). */
  private readonly agyTurnNotice = new Map<string, { id: string | null; message: string }>()
  /** agy sessions whose current prompt or steered segment is a `/compact` awaiting completion. */
  readonly agyPendingCompact = new Set<string>()
  /** Active per-turn transient 404 retry budget and backoff timer for each agy session. */
  private readonly agyNotFoundRetry = new Map<string, AgyNotFoundRetryState>()
  /** agy sessions resumed right after Kettu's own clean idle release, cleared after the first prompt. */
  private readonly agyCleanResumes = new Set<string>()
  /** Suppressed restart session_message ids per session for the active clean-resume window. */
  private readonly agySuppressedMessages = new Map<string, Set<string>>()

  /** Whether a crow-cli session-open RPC has already been attempted on this connection. */
  hasAttemptedCrowSession = false

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'commands' | 'access' | 'subagents' | 'updates'>,
  ) {}

  agySuggestionOf(sessionId: string): AgySuggestionState {
    let state = this.agySuggestions.get(sessionId)
    if (!state) {
      state = {
        systemMessageStripper: new AgySystemMessageStripper(),
        stripper: new AgySuggestionStripper(),
        messageId: null,
        pendingMarker: null,
        hadReplyText: false,
        isCompact: false,
      }
      this.agySuggestions.set(sessionId, state)
    }
    return state
  }

  /** 在写入线程前原地剥离单条 `entry.add` 中的 agy Swarm CLI 死文案与 `sidecar://` 链接。 */
  private stripSwarmDeadHintInOutput(out: MapperOutput): MapperOutput {
    if (!this.core.agy || out.patches.length === 0) return out
    let changed = false
    const patches = out.patches.map((patch) => {
      if (patch.op !== 'entry.add' || patch.entry.kind !== 'agent') return patch
      const cleaned = stripAgySwarmDeadHint(patch.entry.markdown)
      if (!cleaned.stripped) return patch
      changed = true
      return {
        ...patch,
        entry: { ...patch.entry, markdown: cleaned.text },
      }
    })
    return changed ? { ...out, patches } : out
  }

  /** 对流式分片拼接后的当前 `agent` 条目补做一次死文案与 `sidecar://` 链接清洗，避免跨 chunk 漏网或入库。 */
  private reconcileAgySwarmDeadHint(target: SessionTarget, messageId?: string | null): void {
    if (!this.core.agy) return
    const ctx = target.context()
    const thread = ctx.thread
    let entryId: string | null = findMessageEntryId(ctx, 'agent', messageId)
    if (entryId === null) {
      for (let i = thread.order.length - 1; i >= 0; i--) {
        const id = thread.order[i]!
        if (thread.byId[id]?.kind === 'agent') {
          entryId = id
          break
        }
      }
    }
    if (entryId === null) return
    const entry = thread.byId[entryId]
    if (!entry || entry.kind !== 'agent') return
    const cleaned = stripAgySwarmDeadHint(entry.markdown)
    if (!cleaned.stripped || cleaned.text === entry.markdown) return
    target.apply({
      patches: [{ op: 'entry.update', id: entry.id, changes: { markdown: cleaned.text } }],
      effects: [],
    })
  }

  private emitStrippedAgentText(
    sessionId: string,
    target: SessionTarget,
    text: string,
    messageId: string | null,
  ): void {
    if (text === '') return
    const chunk: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      ...(messageId !== null ? { messageId } : {}),
    }
    const mapped = this.stripSwarmDeadHintInOutput(
      this.parts.access.withAccess(
        sessionId,
        this.parts.updates.map(sessionId, chunk, target.context()),
      ),
    )
    target.apply(mapped)
    this.reconcileAgySwarmDeadHint(target, messageId)
  }

  /** Flushes held text before a non-text update or turn boundary without leaking markers. */
  flushAgySuggestionBoundary(
    sessionId: string,
    target: SessionTarget | undefined,
    keepPending: boolean,
  ): void {
    if (!this.core.agy) return
    const state = this.agySuggestions.get(sessionId)
    if (!state) return
    const messageId = state.messageId
    const sysFlushed = state.systemMessageStripper.flushBoundary()
    const pushed = sysFlushed !== '' ? state.stripper.push(sysFlushed) : ''
    const { text: suggestionFlushed, marker } = state.stripper.flushBoundary()
    const text = pushed + suggestionFlushed
    state.messageId = null
    if (text !== '' && target) this.emitStrippedAgentText(sessionId, target, text, messageId)
    else if (target) this.reconcileAgySwarmDeadHint(target, messageId)
    if (!keepPending) {
      state.pendingMarker = null
    } else if (marker !== null && !target?.context().replaying) {
      state.pendingMarker = marker
    }
  }

  /** Finalizes held text at turn end, cancellation/error, or replay/subagent completion. */
  finishAgySuggestion(
    sessionId: string,
    target: SessionTarget | undefined,
    mode: 'end' | 'abort' | 'replay',
  ): { text: string | null; status: MarkerSuggestStatus } | undefined {
    if (!this.core.agy) return undefined
    const state = this.agySuggestions.get(sessionId)
    if (!state) return undefined
    const messageId = state.messageId
    const sysFlushed = state.systemMessageStripper.finish(mode)
    const removed = state.systemMessageStripper.takeRemovedTurns()
    if (removed > 0) {
      this.deps.hooks.log('info', 'agy made-up user turns removed', { sessionId, count: removed })
    }
    const pushed = sysFlushed !== '' ? state.stripper.push(sysFlushed) : ''
    const result = state.stripper.finish(mode)
    const finalText = pushed + result.text
    state.messageId = null
    if (finalText !== '' && target) {
      this.emitStrippedAgentText(sessionId, target, finalText, messageId)
    } else if (target) {
      this.reconcileAgySwarmDeadHint(target, messageId)
    }
    const pending = state.pendingMarker
    const hadReplyText = state.hadReplyText
    const isCompact = state.isCompact
    state.pendingMarker = null
    state.hadReplyText = false
    state.isCompact = false
    if (mode !== 'end' || this.parts.subagents.isSubagent(sessionId)) return undefined
    if (isCompact || !hadReplyText) return undefined
    if (result.status === 'hit') return { text: result.suggestion, status: 'hit' }
    if (result.status === 'malformed') return { text: null, status: 'malformed' }
    if (pending !== null) return { text: pending.suggestion, status: pending.status }
    return { text: null, status: 'miss' }
  }

  clearAgyCleanResume(sessionId: string): void {
    this.agyCleanResumes.delete(sessionId)
    this.agySuppressedMessages.delete(sessionId)
  }

  /**
   * Suppresses Antigravity's spurious server-restart notice only when the session was resumed
   * directly after Kettu's own clean idle release (where no local tasks or subagents were active).
   */
  private shouldSuppressAgyRestartUpdate(sessionId: string, update: SessionUpdate): boolean {
    if (!this.core.agy || !this.agyCleanResumes.has(sessionId)) return false
    switch (update.sessionUpdate) {
      case 'notice':
        return (
          isAgyServerRestartNotice(update.title) ||
          (typeof update.description === 'string' && isAgyServerRestartNotice(update.description))
        )
      case 'session_message': {
        const text = (update.content ?? [])
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('')
        if (!isAgyServerRestartNotice(text)) return false
        let ids = this.agySuppressedMessages.get(sessionId)
        if (!ids) {
          ids = new Set()
          this.agySuppressedMessages.set(sessionId, ids)
        }
        ids.add(update.messageId)
        return true
      }
      case 'session_message_chunk': {
        const ids = this.agySuppressedMessages.get(sessionId)
        if (ids?.has(update.messageId)) return true
        if (update.content.type === 'text' && isAgyServerRestartNotice(update.content.text)) {
          if (ids) ids.add(update.messageId)
          else this.agySuppressedMessages.set(sessionId, new Set([update.messageId]))
          return true
        }
        return false
      }
      case 'user_message_chunk':
        return update.content.type === 'text' && isAgyServerRestartNotice(update.content.text)
      case 'agent_message_chunk': {
        if (update.content.type !== 'text') return false
        const inlineWarning = parseAgyInlineWarning(update.content.text)
        return inlineWarning !== null && isAgyServerRestartNotice(inlineWarning)
      }
      default:
        return false
    }
  }

  /** Maps and applies one session update, streaming agy text through the marker stripper first. */
  applyUpdate(sessionId: string, update: SessionUpdate, target: SessionTarget): void {
    if (!this.core.agy) {
      target.apply(
        this.parts.access.withAccess(
          sessionId,
          this.parts.updates.map(sessionId, update, target.context()),
          update,
        ),
      )
      return
    }
    if (this.shouldSuppressAgyRestartUpdate(sessionId, update)) return
    if (!target.context().replaying && matchesAgyServerRestartUpdate(update)) {
      // agy stopped all subagents and background tasks when its server restarted; converge both.
      const rootId = this.parts.subagents.agyRootOf(sessionId)
      void this.parts.subagents.reconcileRestarted(rootId)
      this.parts.commands.stopSessionCommandsForRestart(sessionId)
      if (rootId !== sessionId) this.parts.commands.stopSessionCommandsForRestart(rootId)
    }
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      const replaying = target.context().replaying
      const inlineWarning = parseAgyInlineWarning(update.content.text)
      if (inlineWarning !== null) {
        this.flushAgySuggestionBoundary(sessionId, target, false)
        const suppressForRetry =
          !replaying &&
          this.core.prompting.has(sessionId) &&
          ((isAgyTransientNotFound(inlineWarning) &&
            (this.agyNotFoundRetry.get(sessionId)?.canRetry() ?? false)) ||
            isAgyPoisonedModelError(inlineWarning))
        if (suppressForRetry) {
          this.agyTurnNotice.set(sessionId, { id: null, message: inlineWarning })
          return
        }
        const noticeText = isAgyInlineMediaBudgetError(inlineWarning)
          ? formatAgyInlineMediaBudgetError({
              agent: this.deps.hooks.name,
              version: this.core.version,
              rawMessage: inlineWarning,
            })
          : inlineWarning
        const ctx = target.context()
        const id = ctx.nextId()
        const out: MapperOutput = { patches: [], effects: [] }
        addEntry(ctx, out, {
          kind: 'notice',
          id,
          severity: 'error',
          title: noticeText,
          after: agentEntryBefore(ctx.thread),
        })
        target.apply(out)
        if (!replaying) this.agyTurnNotice.set(sessionId, { id, message: noticeText })
        return
      }
      if (!replaying && update.content.text !== '') {
        this.agyTurnNotice.delete(sessionId)
        this.agyNotFoundRetry.get(sessionId)?.noteProgress()
      }
      const state = this.agySuggestionOf(sessionId)
      const nextMessageId = update.messageId ?? null
      if (state.messageId !== null && nextMessageId !== null && state.messageId !== nextMessageId) {
        this.flushAgySuggestionBoundary(sessionId, target, !replaying)
      }
      if (nextMessageId !== null) state.messageId = nextMessageId
      if (!replaying && update.content.text !== '') state.hadReplyText = true
      const withoutSystem = state.systemMessageStripper.push(update.content.text)
      const clean = withoutSystem === '' ? '' : state.stripper.push(withoutSystem)
      if (clean === '') return
      if (!replaying && clean.trim() !== '') state.pendingMarker = null
      const filtered: SessionUpdate = {
        ...update,
        content: { ...update.content, text: clean },
      }
      const mapped = this.stripSwarmDeadHintInOutput(
        this.parts.access.withAccess(
          sessionId,
          this.parts.updates.map(sessionId, filtered, target.context()),
        ),
      )
      target.apply(mapped)
      this.reconcileAgySwarmDeadHint(target, nextMessageId)
      return
    }
    if (!target.context().replaying && AGY_PROGRESS_UPDATES.has(update.sessionUpdate)) {
      this.agyTurnNotice.delete(sessionId)
      this.agyNotFoundRetry.get(sessionId)?.noteProgress()
    }
    if (AGENT_MESSAGE_BOUNDARIES.has(update.sessionUpdate)) {
      this.flushAgySuggestionBoundary(sessionId, target, !target.context().replaying)
    }
    const replaying = target.context().replaying
    let effectiveUpdate: SessionUpdate = update
    let mediaBudgetNotice: string | null = null
    if (update.sessionUpdate === 'notice' && update.severity === 'error') {
      const rawMessage = update.description
        ? `${update.title}: ${update.description}`
        : update.title
      const suppressForRetry =
        !replaying &&
        this.core.prompting.has(sessionId) &&
        ((isAgyTransientNotFound(rawMessage) &&
          (this.agyNotFoundRetry.get(sessionId)?.canRetry() ?? false)) ||
          isAgyPoisonedModelError(rawMessage))
      if (suppressForRetry) {
        this.agyTurnNotice.set(sessionId, { id: null, message: rawMessage })
        return
      }
      const rewritten = rewriteAgyMediaBudgetNotice(update, {
        agent: this.deps.hooks.name,
        version: this.core.version,
      })
      if (rewritten !== null) {
        mediaBudgetNotice = rewritten.message
        effectiveUpdate = {
          ...update,
          title: rewritten.title,
          description: rewritten.description,
        }
      }
    }
    const mapped = this.parts.access.withAccess(
      sessionId,
      this.parts.updates.map(sessionId, effectiveUpdate, target.context()),
    )
    target.apply(mapped)
    if (
      !replaying &&
      this.core.prompting.has(sessionId) &&
      update.sessionUpdate === 'notice' &&
      update.severity === 'error'
    ) {
      const added = mapped.patches.find(
        (patch): patch is Extract<typeof patch, { op: 'entry.add' }> =>
          patch.op === 'entry.add' && patch.entry.kind === 'notice',
      )
      const message =
        mediaBudgetNotice ??
        (update.description ? `${update.title}: ${update.description}` : update.title)
      if (message.trim()) {
        this.agyTurnNotice.set(sessionId, { id: added?.entry.id ?? null, message })
      }
    }
  }

  /** The divider for a compaction agy ran without saying so, as the entry every agent gets. */
  showCompaction(sessionId: string): void {
    const target = this.core.targets.get(sessionId)
    if (!target) return
    const ctx = target.context()
    const out: MapperOutput = { patches: [], effects: [] }
    addEntry(ctx, out, {
      kind: 'compaction',
      id: `c:${ctx.nextId()}`,
      status: 'completed',
      summary: '',
    })
    const previous = ctx.thread.session.usage
    out.patches.push({
      op: 'session.update',
      changes: {
        context: { key: '', breakdown: null, loading: false, error: null },
        lastRequest: null,
        ...(previous
          ? {
              usage: {
                used: 0,
                size: previous.size,
                cost: previous.cost,
                tokens: previous.tokens,
                pending: true,
              },
            }
          : {}),
      },
    })
    target.apply(out)
  }

  /** Notes a resume right after Kettu's own clean release, whose restart notice is spurious. */
  markCleanResume(sessionId: string): void {
    this.agyCleanResumes.add(sessionId)
    this.agySuppressedMessages.delete(sessionId)
  }

  trackNotFoundRetry(sessionId: string, retry: AgyNotFoundRetryState): void {
    this.agyNotFoundRetry.set(sessionId, retry)
  }

  notFoundRetryProgressed(sessionId: string): void {
    this.agyNotFoundRetry.get(sessionId)?.noteProgress()
  }

  cancelNotFoundRetry(sessionId: string): void {
    this.agyNotFoundRetry.get(sessionId)?.cancel()
  }

  /** Stops retrying the turn of session `sessionId`. */
  endNotFoundRetry(sessionId: string): void {
    this.agyNotFoundRetry.get(sessionId)?.close()
    this.agyNotFoundRetry.delete(sessionId)
  }

  /** Notes that the turn of session `sessionId` compacts its context. */
  notePendingCompact(sessionId: string): void {
    this.agyPendingCompact.add(sessionId)
  }

  /** Whether the turn of session `sessionId` was to compact, which it no longer is. */
  takePendingCompact(sessionId: string): boolean {
    return this.agyPendingCompact.delete(sessionId)
  }

  /** The suggestion state of session `sessionId`, if it has one. */
  peekAgySuggestion(sessionId: string): AgySuggestionState | undefined {
    return this.agySuggestions.get(sessionId)
  }

  turnNoticeOf(sessionId: string): { id: string | null; message: string } | undefined {
    return this.agyTurnNotice.get(sessionId)
  }

  dropTurnNotice(sessionId: string): void {
    this.agyTurnNotice.delete(sessionId)
  }

  /** Forgets a session Kettu let go of. */
  release(sessionId: string): void {
    this.agySuggestions.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.clearAgyCleanResume(sessionId)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.agySuppressedMessages.delete(sessionId)
    this.agySuggestions.delete(sessionId)
    this.agyTurnNotice.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.agyNotFoundRetry.get(sessionId)?.close()
    this.agyNotFoundRetry.delete(sessionId)
    this.clearAgyCleanResume(sessionId)
  }

  close(): void {
    this.agySuggestions.clear()
    this.agyPendingCompact.clear()
    for (const retry of this.agyNotFoundRetry.values()) retry.close()
    this.agyNotFoundRetry.clear()
    this.agyCleanResumes.clear()
    this.agySuppressedMessages.clear()
  }
}
