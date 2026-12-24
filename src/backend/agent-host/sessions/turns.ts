// A turn from its start to its end: what is sent ahead of and with the prompt, the turns the agent
// starts by itself, and what a turn that finished, was cancelled or failed leaves behind and starts
// next.

import type { LastTurn } from '@shared/agent-host'
import { PROMPT_BYTES } from '@shared/attachments'
import { isWorktreeUnreadable } from '@shared/git'
import { firstLine } from '@shared/outline'
import { isNonLimitTurnError, modelOptionForValue } from '@shared/plan-limits'
import {
  CACHE_NOTICE_MIN_TOKENS,
  cacheExpiry,
  cacheHitOf,
  cacheSampleOf,
  detectCacheDrop,
  knownExpiry,
  type CacheSample,
} from '@shared/prompt-cache'
import { reachedLimit } from '@shared/session-groups'
import { findSkillTokens } from '@shared/slash'
import {
  harnessOf,
  isSkillCommand,
  lastVisibleEntry,
  trailingSameErrorNotice,
  type ConfigOption,
  type Patch,
  type PluginAttached,
  type SessionView,
  type SlashCommand,
  type StopReason,
  type ThreadEntry,
  type TokenTotals,
  type UserContent,
} from '@shared/thread'
import { isSubscriptionAccount, type TurnUsage } from '@shared/turn-usage'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isAgyProcessLostError } from '../acp/agy-access'
import { isAgyPoisonedModelError } from '../acp/agy-model'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { blockBytes } from '../files/attachments'
import { changedFiles, extractExitCode, replySummary } from '../turns/attention'
import {
  AgentRequestError,
  type AgentConnection,
  type ModelTokens,
  type PromptBlock,
  type PromptResult,
} from '../connection'
import {
  isCompactCommand,
  isContextOverflowError,
  isContextWindowFull,
} from '../turns/context-overflow'
import { HostError } from '../errors'
import { t } from '../i18n'
import { agySuggestMode } from '../turns/next-message'
import { isOutOfCredit } from '../turns/out-of-credit'
import { attachmentText, type PluginAttachment } from '../plugin-runtime/hooks'
import { fallbackTitle } from '../small-model/session-titles'
import { addTokenTotals, newTurnScope, type MapperEffect } from '../session-updates'
import { normalizeModel, priceFor } from '../usage/model'
import { buildTurnUsage, recordRows } from '../usage/record'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import { workDir } from './records'
import {
  attachmentIds,
  callsRunningOn,
  knownUsed,
  lastTurnLimit,
  limitWindowOf,
  opensWithSlash,
  sameTurnLimitWindow,
} from './thread-entries'
import {
  agentAddedNothing,
  BotReportStallError,
  contextOverflowNotice,
  isPiResumeStartExit,
  normalizeAgyTransientAuthError,
  outOfCreditNotice,
  stoppedNotice,
} from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { inferredAntigravityQuotaLimit } from '@shared/plan-limits'
import { isCodexLimitRejectionError } from '../codex/account'

/** Bot 汇报/唤醒回合命中静默超时后允许自动执行的最多安全唤醒重试次数。 */
const MAX_BOT_REPORT_SILENT_STALL_RETRIES = 1

/**
 * Built-in agent control commands (across Claude Code, Codex, DeepSeek Harness, Pi, OpenCode,
 * Cline, and ACP agents) that configure or control the session rather than sending a task prompt.
 * `session.beforeSend` skips these whether invoked bare or with arguments.
 */
const AGENT_CONTROL_COMMANDS: ReadonlySet<string> = new Set([
  'clear',
  'compact',
  'login',
  'logout',
  'model',
  'permission',
  'permissions',
  'cost',
  'status',
  'exit',
  'quit',
  'help',
  'config',
  'doctor',
  'context',
  'memory',
  'usage',
  'mcp',
  'skills',
  'rename',
  'fast',
  'ultrafast',
  'effort',
  'export',
  'theme',
  'vim',
  'todos',
  'keybindings-help',
  'release-notes',
  'resume',
  'rewind',
  'version',
  'upgrade',
  'stats',
  'copy',
  'sandbox',
  // Pi RPC control commands (src/backend/agent-host/pi/commands.ts)
  'autocompact',
  'session',
  'name',
  'steering',
  'follow-up',
  'changelog',
  // DeepSeek Harness Chinese aliases for compact and permission (src/backend/agent-host/dsh/commands.ts)
  '\u538b\u7f29',
  '\u6743\u9650',
])

/**
 * Whether a prompt opens with an agent control command that `session.beforeSend` hooks should
 * skip. Registered skills (`kind === 'skill'`) and slash invocations carrying a task body still
 * run hooks, while bare slash commands and known control commands (even with arguments) skip them.
 */
export function opensWithCommand(
  wire: readonly PromptBlock[],
  commands: readonly SlashCommand[] = [],
): boolean {
  const first = wire[0]
  if (first?.type !== 'text') return false
  const trimmed = first.text.trimStart()
  if (!trimmed.startsWith('/')) return false
  const match = /^\/(\S+)([\s\S]*)$/.exec(trimmed)
  if (!match) return false
  const name = match[1]!
  // Paths like `/Users/me/file.ts` or `// comment` are plain text, not slash commands.
  if (name.includes('/')) return false
  const lower = name.toLowerCase()
  if (commands.length > 0) {
    const matched =
      commands.find((command) => command.name === name) ??
      commands.find((command) => command.name.toLowerCase() === lower)
    if (matched) {
      if (isSkillCommand(matched)) return false
    } else {
      // Handle registered skills followed immediately by punctuation or non-ASCII text without
      // whitespace, such as `/dsh-team` followed directly by CJK text.
      const exclusive = new Set<string>()
      const skillNames: string[] = []
      for (const command of commands) {
        if (isSkillCommand(command)) {
          if (!exclusive.has(command.name)) skillNames.push(command.name)
        } else {
          exclusive.add(command.name)
        }
      }
      if (
        skillNames.length > 0 &&
        findSkillTokens(trimmed, skillNames).some((token) => token.from === 0)
      ) {
        return false
      }
    }
  }
  if (AGENT_CONTROL_COMMANDS.has(lower)) return true
  const hasBody =
    match[2]!.trim().length > 0 ||
    wire.slice(1).some((block) => block.type !== 'text' || block.text.trim().length > 0)
  return !hasBody
}

/**
 * A turn's totals from its counts per model, which hold Claude Code's subagents where its
 * `usage` does not. Reasoning comes from `usage`, since only Codex reports it in both.
 */
function sumModelTokens(models: ModelTokens[], usage: TokenTotals | null): TokenTotals {
  let sum: TokenTotals | null = null
  for (const { tokens } of models) sum = addTokenTotals(sum, { ...tokens, thought: null })
  return { ...sum!, thought: usage?.thought ?? null }
}

/** Resolves the session's model id for usage pricing, preferring a choice's explicit `modelId`. */
function usageModelOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  if (!option || typeof option.value !== 'string') return null
  return option.choices?.find((choice) => choice.value === option.value)?.modelId ?? option.value
}

/**
 * Resolves the normalized main-thread model name for a completed turn, preferring the model
 * reported in `models` when unambiguous, else the selected config option's `modelId` or value.
 */
function resolvedTurnModel(
  config: readonly ConfigOption[],
  models: readonly ModelTokens[],
): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  const configValue = typeof option?.value === 'string' ? option.value : null
  const choiceModelId =
    configValue !== null
      ? (option?.choices?.find((choice) => choice.value === configValue)?.modelId ?? null)
      : null
  const normalizedConfig = normalizeModel(choiceModelId ?? configValue)
  if (models.length === 1) {
    const reported = normalizeModel(models[0]!.model)
    if (reported !== '') return reported
  } else if (models.length > 1) {
    if (normalizedConfig !== '') {
      const matched = models.find((item) => normalizeModel(item.model) === normalizedConfig)
      if (matched) return normalizeModel(matched.model)
    }
    let best: { model: string; input: number } | null = null
    for (const item of models) {
      const name = normalizeModel(item.model)
      if (name === '') continue
      const input = item.tokens.input + (item.tokens.cacheRead ?? 0) + (item.tokens.cacheWrite ?? 0)
      if (!best || input > best.input) best = { model: name, input }
    }
    if (best) return best.model
  }
  return normalizedConfig !== '' ? normalizedConfig : null
}

/**
 * Extracts a reliable measured cache sample for a completed turn from main-thread turn tokens,
 * single-model usage, or a completed in-turn `lastRequest`; returns null when no reliable
 * cache-read reporting is available.
 */
function turnCacheSample(
  turn: Turn,
  session: SessionView,
  tokens: TokenTotals | null,
  models: readonly ModelTokens[],
  now: number,
): CacheSample | null {
  const model = resolvedTurnModel(session.config, models)
  if (tokens && tokens.cacheRead !== null) {
    return cacheSampleOf({
      input: tokens.input,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      model,
      at: now,
    })
  }
  if (models.length === 1 && models[0]!.tokens.cacheRead !== null) {
    const single = models[0]!
    return cacheSampleOf({
      input: single.tokens.input,
      cacheRead: single.tokens.cacheRead,
      cacheWrite: single.tokens.cacheWrite,
      model: normalizeModel(single.model) || model,
      at: now,
    })
  }
  const last = session.lastRequest
  if (last && last.at >= turn.startedAt) {
    const hit = cacheHitOf(last)
    if (hit) {
      return cacheSampleOf({
        input: hit.uncachedInput,
        cacheRead: hit.cacheRead,
        cacheWrite: hit.cacheWrite,
        model,
        at: now,
      })
    }
  }
  return null
}

export class SessionTurns {
  /** Monotonic per-host turn sequence for unique `Turn.turnId` generation. */
  private turnSeq = 0

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentInbox'
      | 'agents'
      | 'attachments'
      | 'cards'
      | 'diagnostics'
      | 'events'
      | 'git'
      | 'mcp'
      | 'platform'
      | 'plugins'
      | 'portDevice'
      | 'portOpen'
      | 'routine'
      | 'task'
      | 'usage'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'botContext'
      | 'cancel'
      | 'checkpoints'
      | 'compact'
      | 'computer'
      | 'connection'
      | 'context'
      | 'decisions'
      | 'effects'
      | 'failures'
      | 'interSession'
      | 'limits'
      | 'permissions'
      | 'prepared'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'recovery'
      | 'release'
      | 'reports'
      | 'rewind'
      | 'startTool'
      | 'subagents'
      | 'suggestions'
      | 'summaries'
      | 'switching'
      | 'titles'
      | 'toolSessions'
      | 'viewers'
      | 'waits'
    >,
  ) {}

  startTurn(
    live: Live,
    content: UserContent[],
    now: number,
    entryId: string | null = null,
    portId: string | null = null,
    interSession = false,
    recoverGoneWorktree?: boolean,
    retryNoticeId: string | null = null,
  ): void {
    const turn = this.openTurn(
      live,
      now,
      content,
      entryId,
      portId,
      false,
      interSession,
      recoverGoneWorktree,
      retryNoticeId,
    )
    this.deps.agentInbox?.resolveOpenForSessions?.([live.id], {
      kinds: ['report', 'failed'],
      excludeTurnId: turn.turnId,
      label: 'Handled in session',
      outcome: 'Continued in session',
    })
    if (!interSession && live.userTurn) {
      this.parts.decisions.resolveBotWorkAutoInboxForContinuation(live.id, {
        label: 'Handled in session',
        outcome: 'Continued in session',
      })
    }
    if (live.record.origin === 'routine' && !live.routineTurnStarted) {
      live.routineTurnStarted = true
      this.deps.routine?.current?.turnStarted(live.id)
    }
    if (live.record.origin !== 'bot_main') this.parts.titles.maybeWriteTitle(live)
    void this.runTurn(live, turn)
  }

  openTurn(
    live: Live,
    now: number,
    content: UserContent[],
    entryId: string | null,
    portId: string | null,
    byAgent: boolean,
    interSession = false,
    recoverGoneWorktree?: boolean,
    retryNoticeId: string | null = null,
  ): Turn {
    const account = this.deps.agents.has(live.record.agentId)
      ? (this.deps.agents.status(live.record.agentId).account ?? null)
      : null
    const prevExpiry = knownExpiry(cacheExpiry(live.thread.session, account))
    const prevUsed = live.thread.session.usage?.used ?? 0
    const expiredBeforeSend = prevExpiry !== null && now >= prevExpiry.expiresAt
    const knownExpiredBeforeSend = expiredBeforeSend && prevUsed >= CACHE_NOTICE_MIN_TOKENS
    const compactedBeforeTurn = live.compactedSinceBaseline
    live.compactedSinceBaseline = false
    const previousTurn = live.record.lastTurn
    const priorLimit = previousTurn?.reason === 'limit' ? (previousTurn.limit ?? null) : null
    const turn: Turn = {
      turnId: `turn-${++this.turnSeq}-${now}`,
      startedAt: now,
      segmentStartedAt: now,
      settledByWait: false,
      notifiedByWait: false,
      waitingTurnEndId: null,
      content,
      written: content,
      attachments: [],
      entryId,
      portId,
      ended: false,
      cancelRequested: false,
      promptDispatched: byAgent,
      fallback: null,
      silentStall: null,
      lastActivityAt: now,
      modelWaitTimer: null,
      modelWaitDueAt: 0,
      requested: false,
      byAgent,
      priorLimit,
      interSession,
      ...(recoverGoneWorktree ? { recoverGoneWorktree: true } : {}),
      retryNoticeId,
      hadOutput: false,
      ends: [],
      suggestion: null,
      markerSuggestion: null,
      providerTurnId: null,
      cacheCheck: {
        knownExpiredBeforeSend,
        knownTtlBeforeSend: prevExpiry?.ttl ?? null,
        lastRequestAtBeforeSend: live.thread.session.usage?.cache?.lastRequestAt ?? null,
        lastObservedRequestAt: null,
        expiredMidTurn: expiredBeforeSend && !knownExpiredBeforeSend,
        compacted: compactedBeforeTurn,
        requestCount: 0,
      },
    }
    live.turn = turn
    live.planProgressDirty = true
    live.cutNoticeId = null
    this.parts.suggestions.stopSuggesting(live.id)
    live.sender =
      portId === null ? null : { portId, device: this.deps.portDevice?.(portId) ?? null }
    live.scope = newTurnScope()
    live.interruptibleWaits.clear()
    live.failure = null
    // Starting a new turn supersedes any unseen completion/error notice from the previous turn.
    live.unread = false
    live.errorSeen = true
    this.deps.events.seen(live.id)
    // A running turn has no ending, so a list never shows the last one's on it.
    delete live.record.lastTurn
    if (!byAgent && live.userTurn) {
      // 用户主动发起新一轮消息时清除此前取消自动继续的限额窗口签名。
      delete live.record.cancelledLimit
    } else if (
      byAgent &&
      !live.record.cancelledLimit &&
      previousTurn?.reason === 'limit' &&
      previousTurn.continuesAt === null
    ) {
      // 兼容旧版持久化数据：升级前点过「不自动继续」仅保留了 continuesAt: null，后台唤醒清空 lastTurn 前补记窗口签名。
      const legacyCancelled = limitWindowOf(previousTurn)
      if (legacyCancelled) live.record.cancelledLimit = legacyCancelled
    }
    const clearedInterrupted = this.parts.recovery.clearInterrupted(live.id, {
      save: false,
      touch: false,
    })
    this.parts.limits.clearContinue(live.id)
    this.parts.limits.tellStepLimit(live.record)
    if (live.record.origin === 'task') {
      this.deps.task?.current?.turnStarted(live.id, { byUser: !byAgent && live.userTurn })
    }
    // The touch below sends the count without the suggestions the user talked past.
    this.deps.cards?.turnStarted(live.id)
    this.core.update(live, {
      status: 'running',
      turnStartedAt: now,
      turnStartUsed: knownUsed(live.thread.session.usage),
      error: null,
      updatedAt: now,
      // Always clear explicitly so replicas that held a suggestion or drop notice drop it.
      suggestion: null,
      cacheDrop: null,
      modelWait: null,
      ...(clearedInterrupted ? { interrupted: null } : {}),
      ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
    })
    if (byAgent) this.parts.waits.armModelWait(live, turn)
    this.core.persist(live)
    if (clearedInterrupted) this.core.writeIndexNow()
    this.parts.recovery.syncRunningSnapshot()
    this.core.touch(live.id)
    return turn
  }

  /**
   * A turn the agent started between the host's, as when a command it ran in the background
   * ended. It runs as any turn does, with no message, and ends when the agent says it has.
   */
  agentTurn(live: Live, effect: Extract<MapperEffect, { kind: 'agentTurn' }>): void {
    if (effect.phase === 'started' || effect.phase === 'joined') {
      // A prompt that crossed it joins it, and its turn ends the two as one.
      live.agentTurn = effect.phase === 'started'
      this.followAgentTurn(live)
      return
    }
    live.agentTurn = false
    if (live.unansweredCancel?.byAgent) live.unansweredCancel = null
    const turn = live.turn
    if (!turn?.byAgent || turn.ended) return
    if (effect.phase === 'failed') {
      this.failTurn(live, turn, effect.error)
      return
    }
    const { stopReason, tokens, models } = effect.result
    turn.markerSuggestion = effect.result.markerSuggestion ?? null
    turn.providerTurnId = effect.result.turnId ?? null
    this.endTurn(live, turn, stopReason, tokens, models)
  }

  /**
   * Shows the agent's own turn once no other runs: it can start just as the host's turn ends,
   * before the host has heard that turn's answer.
   */
  private followAgentTurn(live: Live): void {
    if (!live.agentTurn || live.turn || live.closing) return
    this.openTurn(live, this.core.now(), [], null, null, true)
  }

  async runTurn(live: Live, turn: Turn): Promise<void> {
    const expectedAgentId = live.record.agentId
    const expectedGeneration = live.handoffGeneration ?? 0
    const isTurnStale = (): boolean =>
      turn.ended ||
      live.turn !== turn ||
      live.closing ||
      live.removing ||
      this.core.live.get(live.id) !== live ||
      live.record.agentId !== expectedAgentId ||
      (live.handoffGeneration ?? 0) !== expectedGeneration
    const cancelledBeforePrompt = (): boolean => {
      if (isTurnStale()) return true
      if (turn.cancelRequested || live.startSignal?.aborted) {
        this.endTurn(live, turn, 'cancelled', null)
        return true
      }
      return false
    }
    if (cancelledBeforePrompt()) return
    if (live.record.rewound) {
      // An edit waits to be sent: the agent's session is cut there before the message goes.
      try {
        await this.parts.rewind.applyRewind(live)
      } catch (error) {
        if (!turn.ended && live.turn === turn) this.failTurn(live, turn, error)
        return
      }
      if (cancelledBeforePrompt()) return
    }
    let attempt = 0
    let prePromptEvicted = false
    let agyPoisonRetries = 0
    let promptPrepared = false
    let attachmentsCommitted = false
    let pluginAttachmentsLoaded = false
    let cachedPluginAttachments: PromptBlock[] = []
    const turnOpening = turn.entryId ? live.thread.byId[turn.entryId] : undefined
    const allowRecoverGoneWorktree =
      turn.recoverGoneWorktree === true ||
      (!turn.byAgent &&
        !turn.interSession &&
        turn.autoCompact === undefined &&
        !(
          turnOpening?.kind === 'user' &&
          (turnOpening.kettu === true || turnOpening.from !== undefined)
        ))
    const worktreeHintText = allowRecoverGoneWorktree
      ? (fallbackTitle(turn.content) ?? '')
      : undefined
    for (;;) {
      turn.promptDispatched = false
      let connection: AgentConnection
      try {
        if (
          allowRecoverGoneWorktree &&
          live.connection !== null &&
          live.record.worktree?.removed === 'branch' &&
          !isWorktreeUnreadable(live.record.worktree)
        ) {
          // 防御性断开已绑定在已删工作树上的残留连接，确保走全新工作树与新底层会话续接。
          await this.parts.switching.letGo(live)
          if (cancelledBeforePrompt()) return
        }
        if (
          live.releaseAfterIdle !== null &&
          live.connection !== null &&
          !live.background &&
          live.scheduled === 0 &&
          this.parts.activity.workingSubagents(live).length === 0 &&
          this.parts.failures.canReopen(live)
        ) {
          const why = live.releaseAfterIdle
          live.releaseAfterIdle = null
          this.deps.diagnostics.event(live.record.agentId, 'session released', `${live.id}: ${why}`)
          await this.parts.failures.detachStale(live)
          if (cancelledBeforePrompt()) return
        }
        const hadConnectionBeforeConnect = live.connection !== null
        connection = await this.parts.connection.connect(
          live,
          undefined,
          allowRecoverGoneWorktree ? { recoverGoneWorktree: true, worktreeHintText } : undefined,
        )
        if (cancelledBeforePrompt()) return
        // Evict a poisoned native Antigravity process before prompting so the turn starts clean.
        if (
          attempt === 0 &&
          !prePromptEvicted &&
          !live.record.provider &&
          harnessOf(live.record.agentId) === 'antigravity' &&
          this.parts.failures.hasConfirmedPrePromptAgyPoison(
            live,
            connection,
            hadConnectionBeforeConnect,
          ) &&
          !turn.cancelRequested &&
          !live.closing &&
          !live.removing &&
          !this.core.stopped &&
          this.parts.failures.canEvictPoisonedAgyNow(live)
        ) {
          prePromptEvicted = true
          await this.parts.failures.evictPoisonedAgySession(live, 'pre-prompt poisoned agy process')
          if (this.core.stopped || cancelledBeforePrompt()) {
            return
          }
          if (!live.connection) {
            connection = await this.parts.connection.connect(
              live,
              undefined,
              allowRecoverGoneWorktree
                ? { recoverGoneWorktree: true, worktreeHintText }
                : undefined,
            )
            if (cancelledBeforePrompt()) return
          }
        }
      } catch (error) {
        if (!turn.ended && live.turn === turn) {
          if (attempt > 0) this.failTurn(live, turn, error)
          else this.parts.failures.failConnect(live, turn, error)
        }
        return
      }
      if (cancelledBeforePrompt()) return
      try {
        const resolved = await this.parts.prompts.resolveAttachments(live, turn.content)
        if (cancelledBeforePrompt()) return
        if (!promptPrepared) {
          promptPrepared = true
          // A message given back goes to a composer, which sends an image with its bytes.
          turn.written = resolved.written
          if (resolved.ids.length > 0) {
            const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
            if (entry?.kind === 'user') {
              this.core.emit(live, [
                { op: 'entry.update', id: entry.id, changes: { content: resolved.shown } },
              ])
            }
          }
        }
        const carry = live.record.carry
        const carried = carry
          ? await this.parts.switching.withCarried(
              live,
              connection,
              carry,
              resolved.wire,
              turn.entryId,
            )
          : resolved.wire
        if (cancelledBeforePrompt()) return
        // A slash command must open the prompt to be one, so what goes ahead waits for the next.
        const slash = opensWithSlash(resolved.wire)
        const ahead = slash ? null : await this.parts.switching.aheadText(live, connection)
        if (cancelledBeforePrompt()) return
        const opening = turn.entryId ? live.thread.byId[turn.entryId] : undefined
        const isUserMessage =
          opening?.kind === 'user' &&
          !opening.approval &&
          !opening.kettu &&
          !opening.from &&
          !turn.interSession &&
          turn.autoCompact === undefined
        const mentionHandles = slash
          ? null
          : this.parts.botContext.mentionedBotHandlesFor(live, resolved.shown, isUserMessage)
        const botMentionGuidance = mentionHandles
          ? await this.parts.botContext.botMentionGuidanceFor(live, mentionHandles)
          : null
        if (cancelledBeforePrompt()) return
        let wire = carried
        if (ahead) {
          live.record.memorySentTo = live.record.acpSessionId
          if (
            harnessOf(live.record.agentId) === 'antigravity' &&
            live.record.origin !== 'subagent' &&
            live.record.suggestRoute === undefined
          ) {
            live.record.suggestRoute = this.parts.suggestions.wantsPromptSuggestions(live.record)
              ? agySuggestMode()
              : 'off'
          }
          if (turn.entryId) live.record.memorySentAt = turn.entryId
          else delete live.record.memorySentAt
          this.parts.botContext.botContextSent(live.id)
          this.core.persist(live)
          const preamble = botMentionGuidance ? `${ahead}\n\n${botMentionGuidance}` : ahead
          wire = [{ type: 'text', text: `${preamble}\n\n` }, ...carried]
        } else {
          if (!slash && this.parts.botContext.needsBotContext(live.id)) {
            const botContext = await this.parts.botContext.botMainContextFor(live.id, live.record)
            if (cancelledBeforePrompt()) return
            this.parts.botContext.botContextSent(live.id)
            if (botContext) {
              wire = [{ type: 'text', text: `${botContext}\n\n` }, ...wire]
            }
          }
          if (botMentionGuidance) {
            wire = [{ type: 'text', text: `${botMentionGuidance}\n\n` }, ...wire]
          }
        }
        if (!pluginAttachmentsLoaded) {
          pluginAttachmentsLoaded = true
          cachedPluginAttachments = await this.pluginAttachments(live, turn, resolved.wire)
        }
        if (cancelledBeforePrompt()) return
        if (cachedPluginAttachments.length > 0) wire = [...wire, ...cachedPluginAttachments]
        // Someone else's message the owner replied to in a chat channel goes as data after theirs.
        if (opening?.kind === 'user') {
          wire = this.parts.queue.appendQuotedChannelBlock(wire, opening.channel)
        }
        if (cancelledBeforePrompt()) return
        const runtimeConnection = this.deps.agents.runtime(expectedAgentId)?.connection
        if (
          live.connection !== connection ||
          (live.connectionAgentId !== undefined &&
            live.connectionAgentId !== null &&
            live.connectionAgentId !== expectedAgentId) ||
          (runtimeConnection !== undefined && runtimeConnection !== connection) ||
          live.record.acpSessionId === ''
        ) {
          if (!turn.ended && live.turn === turn) {
            this.failTurn(
              live,
              turn,
              new HostError('busy', 'Session agent connection changed before prompt dispatch'),
            )
          }
          return
        }
        turn.promptDispatched = true
        turn.lastActivityAt = this.core.now()
        this.parts.waits.armModelWait(live, turn)
        const entryId = turn.entryId
        const sent = (ref: string): void => {
          if (!entryId || live.thread.byId[entryId]?.kind !== 'user') return
          this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { agentRef: ref } }])
        }
        let triggerStall: (() => void) | null = null
        const stalledPromise =
          live.record.origin === 'bot_main' && !turn.byAgent && turn.autoCompact === undefined
            ? new Promise<'stalled'>((resolve) => {
                triggerStall = () => resolve('stalled')
              })
            : null
        if (triggerStall && (attempt > 0 || this.parts.waits.isBotWakeupTurn(live, turn))) {
          // 必须在调用 connection.prompt 前武装，防止同步流式事件被后置状态覆盖。
          this.parts.waits.armSilentStall(live, turn, triggerStall)
        } else if (triggerStall) {
          // 非汇报首段暂不启动计时，仅保留回调供后续后台等待态被汇报 steer 唤醒时接管监测。
          turn.silentStall = {
            timer: null,
            active: true,
            retries: turn.silentStall?.retries ?? 0,
            onStall: triggerStall,
          }
        }
        const sending = (
          turn.interSession
            ? connection.prompt(live.record.acpSessionId, wire, sent, { interSession: true })
            : connection.prompt(live.record.acpSessionId, wire, sent)
        )
          .then(
            (res) => {
              if (turn.cancelTrace && turn.cancelTrace.promptExitedAt === null) {
                turn.cancelTrace.promptExitedAt = performance.now()
                turn.cancelTrace.promptOutcome = res.stopReason
              }
              return res
            },
            (err: unknown) => {
              if (turn.cancelTrace && turn.cancelTrace.promptExitedAt === null) {
                turn.cancelTrace.promptExitedAt = performance.now()
                turn.cancelTrace.promptOutcome = 'error'
              }
              throw err
            },
          )
          .finally(() => {
            if (live.unansweredCancel === turn) live.unansweredCancel = null
          })
        this.parts.context.refreshContext(live)
        if (!attachmentsCommitted) {
          attachmentsCommitted = true
          // Sent: a retry after a failed sign-in sends what the thread shows, and the records stay
          // until the turn ends, in case its message is given back.
          this.parts.prompts.commitAttachments(live, resolved)
          turn.attachments = resolved.ids
          turn.content = resolved.shown
        }
        let result: PromptResult
        if (stalledPromise) {
          const outcome = await Promise.race([
            sending.then((value) => ({ kind: 'result' as const, result: value })),
            stalledPromise.then(() => ({ kind: 'stalled' as const })),
          ])
          if (outcome.kind === 'stalled') {
            // 吸收被放弃请求的延迟拒绝，避免产生未捕获异常。
            void sending.catch(() => {})
            this.parts.waits.disarmSilentStallTimer(turn)
            if (turn.ended || live.turn !== turn || live.closing || live.removing) return
            if (turn.cancelRequested) {
              await sending.then(
                () => {
                  if (!turn.ended && live.turn === turn) {
                    this.endTurn(live, turn, 'cancelled', null)
                  }
                },
                (error: unknown) => {
                  if (!turn.ended && live.turn === turn) {
                    this.failTurn(live, turn, error)
                  }
                },
              )
              return
            }
            const aborted = await this.parts.waits.abortStalledAttempt(
              live,
              turn,
              connection,
              sending,
            )
            if (turn.ended || live.turn !== turn || live.closing || live.removing) return
            if (turn.cancelRequested) {
              if (aborted.settled || aborted.detached || !live.connection) {
                this.endTurn(live, turn, 'cancelled', null)
              } else {
                await sending.then(
                  () => {
                    if (!turn.ended && live.turn === turn) {
                      this.endTurn(live, turn, 'cancelled', null)
                    }
                  },
                  (error: unknown) => {
                    if (!turn.ended && live.turn === turn) {
                      this.failTurn(live, turn, error)
                    }
                  },
                )
              }
              return
            }
            const retries = turn.silentStall?.retries ?? 0
            if (retries < MAX_BOT_REPORT_SILENT_STALL_RETRIES) {
              if (turn.silentStall) turn.silentStall.retries = retries + 1
              attempt++
              this.deps.diagnostics.log(
                'warn',
                `Bot main session ${live.id} (${live.record.agentId}) stalled silently after report wakeup; retrying once`,
              )
              this.deps.diagnostics.event(
                live.record.agentId,
                'bot report stall retry',
                `${live.id}: attempt=${attempt}`,
              )
              continue
            }
            this.deps.diagnostics.log(
              'warn',
              `Bot main session ${live.id} (${live.record.agentId}) stayed silent after wakeup retry; failing turn`,
            )
            this.deps.diagnostics.event(
              live.record.agentId,
              'bot report stall failed',
              `${live.id}: retries=${retries}`,
            )
            this.failTurn(live, turn, this.parts.waits.botReportStallError(live))
            return
          }
          result = outcome.result
        } else {
          result = await sending
        }
        this.parts.waits.disarmSilentStallTimer(turn)
        if (turn.ended || live.turn !== turn) return
        if (
          (turn.silentStall?.retries ?? 0) > 0 &&
          result.stopReason === 'end_turn' &&
          !turn.hadOutput &&
          turn.silentStall?.active !== true
        ) {
          // 经历过静默唤醒重试后若依然空返回无任何输出或活动，必须显式收敛为失败可重试态。
          this.deps.diagnostics.log(
            'warn',
            `Bot main session ${live.id} (${live.record.agentId}) ended without output after silent-stall wakeup retry; failing turn`,
          )
          this.failTurn(live, turn, this.parts.waits.botReportStallError(live))
          return
        }
        turn.markerSuggestion = result.markerSuggestion ?? null
        turn.providerTurnId = result.turnId ?? null
        if (!live.record.provider) {
          this.deps.agents.signedIn(live.record.agentId, { verified: true })
        }
        this.endTurn(live, turn, result.stopReason, result.tokens, result.models)
        return
      } catch (error) {
        this.parts.waits.disarmSilentStallTimer(turn)
        if (turn.ended || live.turn !== turn) return
        if (
          attempt === 0 &&
          !turn.hadOutput &&
          !turn.cancelRequested &&
          !live.closing &&
          !live.removing &&
          !this.core.stopped &&
          harnessOf(live.record.agentId) === 'pi' &&
          isPiResumeStartExit(error)
        ) {
          this.deps.diagnostics.log(
            'warn',
            `Session ${live.id} (${live.record.agentId}): Pi exited before replying while restarting its process; detaching to renew with carried context`,
          )
          await this.parts.failures.detachStale(live)
          if (
            turn.ended ||
            live.turn !== turn ||
            live.closing ||
            live.removing ||
            this.core.stopped
          ) {
            return
          }
          if (turn.cancelRequested) {
            this.endTurn(live, turn, 'cancelled', null)
            return
          }
          attempt++
          continue
        }
        const backoffMs = this.core.timings.agyPoisonRetryBackoffMs
        if (
          !turn.hadOutput &&
          !turn.cancelRequested &&
          !live.closing &&
          !live.removing &&
          !this.core.stopped &&
          agyPoisonRetries < backoffMs.length &&
          this.parts.failures.isPoisonedAgyTurnError(live, error) &&
          this.parts.failures.canEvictPoisonedAgyNow(live)
        ) {
          const delayMs = backoffMs[agyPoisonRetries]!
          agyPoisonRetries++
          this.deps.diagnostics.log(
            'warn',
            `Session ${live.id} (${live.record.agentId}): poisoned agy model error with no output; evicting process and retrying (${agyPoisonRetries}/${backoffMs.length}) in ${delayMs}ms`,
          )
          this.deps.diagnostics.event(
            live.record.agentId,
            'agy poisoned prompt retry',
            `${live.id}: retry=${agyPoisonRetries}/${backoffMs.length} delayMs=${delayMs}`,
          )
          await this.parts.failures.evictPoisonedAgySession(
            live,
            'prompt poisoned agy process retry',
          )
          if (
            turn.ended ||
            live.turn !== turn ||
            live.closing ||
            live.removing ||
            this.core.stopped
          ) {
            return
          }
          if (turn.cancelRequested) {
            this.endTurn(live, turn, 'cancelled', null)
            return
          }
          const waited = await this.parts.failures.waitForAgyPoisonRetry(live, turn, delayMs)
          if (
            !waited ||
            turn.ended ||
            live.turn !== turn ||
            live.closing ||
            live.removing ||
            this.core.stopped
          ) {
            if (turn.cancelRequested && !turn.ended && live.turn === turn) {
              this.endTurn(live, turn, 'cancelled', null)
            }
            return
          }
          attempt++
          continue
        }
        this.failTurn(live, turn, error)
        return
      }
    }
  }

  /**
   * What plugins attach to the message of a turn, as blocks after what the user wrote, which is
   * left as it is; the message shows what each plugin attached. Only a message the user wrote is
   * offered, and not one that is a command of the agent's own.
   */
  private async pluginAttachments(
    live: Live,
    turn: Turn,
    wire: readonly PromptBlock[],
  ): Promise<PromptBlock[]> {
    const plugins = this.deps.plugins
    const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
    if (
      !plugins ||
      live.record.origin !== 'user' ||
      entry?.kind !== 'user' ||
      entry.approval ||
      entry.kettu ||
      entry.from
    ) {
      return []
    }
    const mentioned = entry.content.flatMap((item) =>
      item.type === 'ref' && item.ref.kind === 'plugin' ? [item.ref] : [],
    )
    // Agent control commands are not offered to the hooks, while skill and task-bearing slash
    // invocations still are; anything the user explicitly mentioned always goes.
    const hooked =
      plugins.wants('session.beforeSend') && !opensWithCommand(wire, live.thread.session.commands)
    if (!hooked && mentioned.length === 0) return []
    const text = wire.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n')
    const summary = this.parts.summaries.summary(live.id)
    const [chosen, hooks] = await Promise.all([
      mentioned.length > 0 ? plugins.mentions(summary, mentioned) : [],
      hooked ? plugins.attachments(summary, text) : [],
    ])
    const given = [...chosen, ...hooks]
    if (given.length === 0 || turn.ended) return []
    // What the message already holds counts toward the prompt's limit; what does not fit is left out.
    let bytes = wire.reduce((sum, block) => sum + blockBytes(block), 0)
    const blocks: PromptBlock[] = []
    const kept: PluginAttachment[] = []
    for (const item of given) {
      const block: PromptBlock = { type: 'text', text: attachmentText(item) }
      bytes += blockBytes(block)
      if (bytes > PROMPT_BYTES) break
      blocks.push(block)
      kept.push(item)
    }
    if (kept.length === 0) return []
    const byPlugin = new Map<string, PluginAttached>()
    for (const item of kept) {
      const group = byPlugin.get(item.pluginId) ?? {
        pluginId: item.pluginId,
        plugin: item.plugin,
        items: [],
      }
      group.items.push({
        ...(item.title === undefined ? {} : { title: item.title }),
        text: item.text,
        ...(item.failed === undefined ? {} : { failed: item.failed }),
        ...(item.detail === undefined ? {} : { detail: item.detail }),
      })
      byPlugin.set(item.pluginId, group)
    }
    this.core.emit(live, [
      { op: 'entry.update', id: entry.id, changes: { attached: [...byPlugin.values()] } },
    ])
    return blocks
  }

  /**
   * Ends streaming on open agent and thought entries without touching in-progress tool calls,
   * used when an agent finishes speaking and pauses to wait for background tasks.
   */
  closeStreamingEntries(live: Live): void {
    const now = this.core.now()
    const patches: Patch[] = []
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if ((entry?.kind === 'agent' || entry?.kind === 'thought') && entry.streaming) {
        const startedAt = live.scope.thoughts.get(id)
        patches.push({
          op: 'entry.update',
          id,
          changes:
            entry.kind === 'thought' && startedAt !== undefined
              ? { streaming: false, durationMs: Math.max(0, now - startedAt) }
              : { streaming: false },
        })
      }
    }
    live.scope.thoughts.clear()
    live.scope.thoughtStarts.clear()
    if (patches.length > 0) this.core.emit(live, patches)
  }

  /**
   * Ends streaming on the turn's messages, closes open thoughts and stops unfinished tools, but for
   * the calls of commands that run on past the turn.
   */
  closeOpenEntries(live: Live): void {
    const now = this.core.now()
    const patches: Patch[] = []
    const runningOn = callsRunningOn(live.thread.session)
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress')
      ) {
        if (!runningOn.has(id)) {
          patches.push({ op: 'entry.update', id, changes: { status: 'cancelled' } })
        }
      } else if ((entry?.kind === 'agent' || entry?.kind === 'thought') && entry.streaming) {
        const startedAt = live.scope.thoughts.get(id)
        patches.push({
          op: 'entry.update',
          id,
          changes:
            entry.kind === 'thought' && startedAt !== undefined
              ? { streaming: false, durationMs: Math.max(0, now - startedAt) }
              : { streaming: false },
        })
      }
    }
    live.scope.thoughts.clear()
    live.scope.thoughtStarts.clear()
    if (patches.length > 0) this.core.emit(live, patches)
  }

  /** Settles the turn; returns its `turn_end` entry's id when one is appended. */
  finishTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason | null,
    usage: TurnUsage | null = null,
  ): string | null {
    const first = !turn.ended
    turn.ended = true
    // After the caller sets the session's status, which the plugins read with the summary.
    if (first && this.deps.plugins?.wants('session.turnEnded')) {
      const durationMs = Math.max(0, this.core.now() - turn.startedAt)
      queueMicrotask(() => {
        // A turn that ended in an error has no stop reason.
        this.core.tellPlugins(live, 'session.turnEnded', {
          outcome: stopReason ?? 'error',
          durationMs,
        })
      })
    }
    for (const ended of turn.ends.splice(0)) ended()
    if (turn.fallback) clearTimeout(turn.fallback)
    turn.fallback = null
    this.parts.failures.abortAgyPoisonRetryWait(turn)
    this.parts.waits.disarmSilentStall(turn)
    this.parts.waits.disarmModelWait(turn)
    if (live.turn === turn) live.turn = null
    this.parts.recovery.releaseUpdateAutoResumeSlot(live.id)
    live.sendNext = false
    live.sendNextInterSession = false
    if (turn.attachments.length > 0) void this.deps.attachments?.release(turn.attachments)
    turn.attachments = []
    this.deps.mcp?.turnEnded(live.id)
    this.deps.diagnostics.turnEnded(live.record.agentId, [live.id, live.record.acpSessionId])
    this.parts.reports.reportTurn(live, turn, stopReason)
    // A turn ended by an error has no stop reason; its failure sets the ending.
    if (stopReason) {
      const endedAt = this.core.now()
      const workedMs = Math.max(0, endedAt - turn.startedAt)
      live.record.lastTurn = { reason: stopReason, endedAt, workedMs }
    }
    this.closeOpenEntries(live)
    live.interruptibleWaits.clear()
    if (live.thread.session.waitingBackground || live.thread.session.modelWait) {
      this.core.update(live, {
        ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
        ...(live.thread.session.modelWait ? { modelWait: null } : {}),
      })
    }
    // Re-schedule unload for finished subagents that were kept live while the parent turn waited.
    for (const desc of this.core.descendants(live.id, 'subagent')) {
      const child = this.core.live.get(desc.id)
      if (child) this.parts.subagents.scheduleSubagentUnload(child)
    }
    live.activity.clear()
    this.parts.permissions.clearPermissions(live, 'cancelled', true)
    if (first) this.parts.startTool.endBotTurn(live)
    this.deps.agents.sessionActivityChanged?.(live.record.agentId)
    const byAgent = live.archiveAfterTurn
    if (byAgent !== null) {
      live.archiveAfterTurn = null
      // Respect user auto-archive settings when archiving at turn end.
      const policy = this.parts.viewers.checkAgentArchiveAllowed(live.id)
      if (!policy.allowed && !live.closing) {
        queueMicrotask(() => this.parts.toolSessions.notArchivedPolicyNotice(live, byAgent))
      } else {
        // Nothing but this turn ran when the agent asked; what runs now, the turn started, and the
        // archive would stop it unseen.
        const left = this.parts.toolSessions.workLeft(live)
        // After the turn's own entries, so the notice and the close come once it has ended. A
        // session being closed or deleted already is left as the user asked.
        if (left && !live.closing)
          queueMicrotask(() => this.parts.toolSessions.notArchivedNotice(live, byAgent, left))
        else if (!live.closing) {
          // The archive would cancel the next prompt's turn, so it waits for Resume, as after Stop.
          this.parts.queue.pauseQueue(live)
          queueMicrotask(() => {
            void this.parts.toolSessions
              .archiveByAgent(live.id, byAgent)
              .catch((error: unknown) => {
                this.deps.diagnostics.log(
                  'warn',
                  `Could not archive session ${live.id}: ${(error as Error).message}`,
                )
              })
          })
        }
      }
    }
    if (!stopReason) return null
    // Background notifications can wake an agent turn that emits nothing and settles normally;
    // omit the redundant `turn_end` entry so empty durations do not stack between replies.
    if (turn.byAgent && stopReason === 'end_turn' && !turn.hadOutput) return null
    // When the prompt settled into background wait, its reply segment already recorded `end_turn`;
    // skip adding a second `end_turn` if the prompt later resolves without new wakeup output.
    if (turn.settledByWait && stopReason === 'end_turn') return null
    const id = this.core.nextId(live)
    const currentUsage = live.thread.session.usage
    const used = currentUsage && !currentUsage.pending ? currentUsage.used : undefined
    const durationMs = turn.settledByWait ? 0 : Math.max(0, this.core.now() - turn.segmentStartedAt)
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'turn_end',
          id,
          stopReason,
          durationMs,
          after: agentEntryBefore(live.thread),
          ...(used ? { used } : {}),
          ...(usage ? { usage } : {}),
        },
      },
    ])
    this.parts.computer.maybeAppendFileAccessFallback(live, stopReason)
    return id
  }

  /** 取会话当前有效的模型配置选项；若配置中的模型值为空串，则回退到持久化记录的 model。 */
  modelOptionOf(
    config: readonly ConfigOption[],
    fallbackModel: string | null | undefined,
  ): ConfigOption | undefined {
    const configModel = config.find((option) => option.category === 'model')
    if (typeof configModel?.value === 'string' && configModel.value.trim() !== '') {
      return configModel
    }
    return modelOptionForValue(configModel, fallbackModel ?? null)
  }

  /**
   * The ending of a turn that failed: `limit` when a used-up window of the agent's holds back the
   * session's model, as a plan refusing the request leaves it.
   */
  failedTurn(
    live: Live,
    message: string,
    now: number,
    options: { allowLimit?: boolean } = {},
  ): LastTurn {
    const error = firstLine(message)
    const exitCode = extractExitCode(message)
    // 明确的断网/网络传输、模型参数缺失、鉴权或上下文超限等非限额报错绝不归类为限额耗尽。
    if (options.allowLimit === false || isNonLimitTurnError(message)) {
      return {
        reason: 'failed',
        endedAt: now,
        error,
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    }
    const { agentId } = live.record
    const status = this.deps.agents.has(agentId) ? this.deps.agents.status(agentId) : undefined
    const model = this.modelOptionOf(live.thread.session.config, live.record.model)
    const cachedLimit = reachedLimit(status, model, now)
    const limit =
      cachedLimit ??
      (status && harnessOf(agentId) === 'antigravity' && !live.record.provider
        ? inferredAntigravityQuotaLimit(status.limits, model, message, now)
        : null)
    if (!limit || !status) {
      return {
        reason: 'failed',
        endedAt: now,
        error,
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    }
    if (!cachedLimit && typeof this.deps.agents.refreshLimits === 'function') {
      void this.deps.agents.refreshLimits(agentId).catch(() => {})
    }
    return {
      reason: 'limit',
      endedAt: now,
      error,
      ...(exitCode !== undefined ? { exitCode } : {}),
      limit: lastTurnLimit(status, limit),
    }
  }

  endTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason,
    tokens: TokenTotals | null,
    models: ModelTokens[] = [],
  ): void {
    // When `stop_session` cancelled this turn, preserve an explicit cancelled terminal state even
    // if the agent's prompt response raced and resolved with `end_turn`.
    if (turn.suppressReport) stopReason = 'cancelled'
    if (stopReason !== 'cancelled') this.parts.limits.endRelayChain(live.id)
    // The prompt Send now chose goes next, whether the stop landed or the turn finished first.
    const chosen = live.sendNext && (stopReason === 'cancelled' || stopReason === 'end_turn')
    const chosenInterSession =
      live.sendNextInterSession && (stopReason === 'cancelled' || stopReason === 'end_turn')
    const now = this.core.now()
    const usageModel = usageModelOf(live.thread.session.config)
    const agentStatus = this.deps.agents.has(live.record.agentId)
      ? this.deps.agents.status(live.record.agentId)
      : null
    const subscription = isSubscriptionAccount(
      live.record.agentId,
      agentStatus?.account ?? null,
      agentStatus?.limits ?? null,
    )
    const previewRows = recordRows({
      sessionId: live.id,
      acpSessionId: live.record.acpSessionId,
      agentId: live.record.agentId,
      project: live.record.projectPath,
      turnEntryId: '_',
      at: now,
      tokens,
      models,
      model: usageModel,
    })
    const turnUsage = buildTurnUsage(previewRows, { subscription })
    const turnEntryId = this.finishTurn(live, turn, stopReason, turnUsage)
    const waitingTurnEndId = !turnEntryId ? turn.waitingTurnEndId : null
    if (waitingTurnEndId && turnUsage && live.thread.byId[waitingTurnEndId]?.kind === 'turn_end') {
      this.core.emit(live, [
        { op: 'entry.update', id: waitingTurnEndId, changes: { usage: turnUsage } },
      ])
    }
    const changes: Partial<SessionView> = {
      status: 'ready',
      turnStartedAt: null,
      turnStartUsed: null,
      updatedAt: now,
    }
    const turnTokens = models.length > 0 ? sumModelTokens(models, tokens) : tokens
    if (
      stopReason === 'end_turn' &&
      harnessOf(live.record.agentId) === 'codex' &&
      !live.record.provider &&
      (turn.hadOutput || (turnTokens?.total ?? 0) > 0)
    ) {
      this.deps.agents.noteCodexTurnSucceeded?.(live.record.agentId, {
        model: this.modelOptionOf(live.thread.session.config, live.record.model),
        turnStartedAt: turn.startedAt,
        now,
      })
    }
    if (turnTokens) {
      const usage = live.thread.session.usage
      const pending = usage?.pending === true
      // An agent that reports a turn's tokens only in its response made its last request just
      // before it. A cancelled turn can end long after its last request, as when a command ran.
      const cache = pending
        ? undefined
        : !turn.requested && stopReason !== 'cancelled'
          ? { lastRequestAt: now, ttl: usage?.cache?.ttl ?? null }
          : usage?.cache
      changes.usage = {
        used: usage?.used ?? 0,
        size: usage?.size ?? 0,
        cost: usage?.cost ?? null,
        tokens: addTokenTotals(usage?.tokens ?? null, turnTokens),
        ...(cache ? { cache } : {}),
        ...(pending ? { pending: true } : {}),
      }
    }
    const recordedTurnId = turnEntryId ?? waitingTurnEndId
    if (this.deps.usage && (recordedTurnId || (turnTokens && turnTokens.total > 0))) {
      this.deps.usage.record(
        recordRows({
          sessionId: live.id,
          acpSessionId: live.record.acpSessionId,
          agentId: live.record.agentId,
          project: live.record.projectPath,
          turnEntryId: recordedTurnId ?? `agent-${randomUUID()}`,
          at: now,
          tokens,
          models,
          model: usageModel,
        }),
      )
    }
    if (live.record.origin !== 'subagent' && harnessOf(live.record.agentId) === 'antigravity') {
      this.parts.subagents.syncAntigravitySubagentUsage(live)
    }
    const effectiveUsage = changes.usage ?? live.thread.session.usage
    if (stopReason !== 'cancelled' && !effectiveUsage?.pending) {
      const currentSample = turnCacheSample(turn, live.thread.session, tokens, models, now)
      if (currentSample) {
        const account = this.deps.agents.has(live.record.agentId)
          ? (this.deps.agents.status(live.record.agentId).account ?? null)
          : null
        const known = knownExpiry(
          cacheExpiry({ ...live.thread.session, usage: effectiveUsage }, account),
        )
        const cacheTtlMs = known?.ttl ?? effectiveUsage?.cache?.ttl ?? null
        const drop = detectCacheDrop({
          baseline: live.lastCacheSample,
          current: currentSample,
          knownExpiredBeforeSend: turn.cacheCheck.knownExpiredBeforeSend,
          compacted: turn.cacheCheck.compacted,
          expiredMidTurn: turn.cacheCheck.expiredMidTurn,
          requestCount: turn.cacheCheck.requestCount,
          price: currentSample.model ? priceFor(currentSample.model) : null,
          cacheTtlMs,
        })
        live.lastCacheSample = currentSample
        live.compactedSinceBaseline = false
        changes.cacheDrop = drop
      } else {
        changes.cacheDrop = null
      }
    } else if (effectiveUsage?.pending) {
      changes.cacheDrop = null
    }
    this.core.update(live, changes)
    this.parts.cancel.logCancelCompleted(live, turn, stopReason)
    if (live.thread.session.usage?.cache) this.parts.effects.scheduleCacheRead(live)
    if (harnessOf(live.record.agentId) === 'pi')
      void this.parts.release.noteOutsideTail(live.record)
    const git = this.deps.git()
    if (git) {
      git.turnEnded(workDir(live.record), live.id)
      live.record.branch = git.currentBranch(workDir(live.record)) ?? live.record.branch
    }
    const nowWaiting =
      this.parts.botAccess.waitingCountOf(live, now) + (this.deps.cards?.waiting(live.id) ?? 0) > 0
    const alreadyNotifiedByWait =
      turn.notifiedByWait === true && turn.settledByWait === true && stopReason === 'end_turn'
    const suppressTurnEndUnread =
      turn.markReadOnEnd === true &&
      stopReason === 'end_turn' &&
      !nowWaiting &&
      !live.thread.session.error &&
      live.thread.session.status !== 'failed'
    if (this.parts.viewers.inFrontForUnread(live.id, live.sender) || suppressTurnEndUnread) {
      live.record.lastViewedAt = Math.max(now, live.thread.session.updatedAt, live.record.updatedAt)
      live.unread = false
    } else if (alreadyNotifiedByWait) {
      if (!live.unread) {
        live.record.lastViewedAt = Math.max(
          now,
          live.thread.session.updatedAt,
          live.record.updatedAt,
        )
      }
    } else if (live.record.origin !== 'subagent' && live.record.origin !== 'bot_work') {
      live.unread = true
    }
    if (live.record.branchLeafId !== undefined && (stopReason !== 'cancelled' || turn.hadOutput)) {
      delete live.record.branchLeafId
    }
    const contextFull = isContextWindowFull(effectiveUsage)
    const autoCompact = turn.autoCompact
    const autoCompactFailed =
      autoCompact !== undefined &&
      stopReason === 'end_turn' &&
      (contextFull ||
        this.turnEntries(live, turn).some(
          (entry) => entry.kind === 'compaction' && entry.status === 'failed',
        ))
    if (!autoCompact && stopReason === 'end_turn' && !contextFull) {
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
    } else if (autoCompact && stopReason === 'end_turn' && !autoCompactFailed) {
      live.contextOverflowNoticeShown = false
    }
    const autoCompactContinues =
      autoCompact !== undefined &&
      stopReason === 'end_turn' &&
      !autoCompactFailed &&
      (autoCompact.replay !== undefined ||
        live.pendingInterSession.length > 0 ||
        (live.thread.session.queue.length > 0 &&
          (!live.thread.session.queuePaused || autoCompact.chosen === true)))
    this.core.persist(live)
    this.core.touch(live.id)
    if (suppressTurnEndUnread) this.deps.events.seen(live.id)
    if (!autoCompactContinues) {
      const cancelledStep = stopReason === 'cancelled' && !chosen && !chosenInterSession
      const routineTurn =
        this.parts.reports.reportRun(live, {
          stopReason,
          error: null,
          usage: turnTokens ?? null,
          turn,
        }) || this.parts.reports.reportStep(live, turn, cancelledStep)
      this.parts.reports.resolveAutoFixTurn(live.id, {
        ok: stopReason === 'end_turn',
        error: stopReason === 'end_turn' ? null : `Turn ended with ${stopReason}`,
      })
      // A run's end notifies as the routine's, once, and a step's as its task's, so its session
      // sends nothing here.
      if (!routineTurn) {
        if (stopReason === 'end_turn' && live.record.origin === 'user' && !live.record.startedBy) {
          this.deps.events.completed(live.id)
        }
        const reply = stopReason === 'end_turn' ? replySummary(live.thread) : null
        const changed = stopReason === 'end_turn' ? changedFiles(live.thread) : 0
        if (live.record.lastTurn && live.record.lastTurn.reason === stopReason) {
          if (changed > 0) live.record.lastTurn.changedFiles = changed
          if (reply) live.record.lastTurn.summary = reply.slice(0, 140)
        }
        if (!suppressTurnEndUnread && !alreadyNotifiedByWait) {
          this.parts.waits.emitTurnEndedAttention(live, stopReason, reply, changed)
        }
      }
      this.parts.decisions.maybeEmitAutoTurnEndInbox(live, turn, stopReason)
    }
    if (autoCompact) {
      if (stopReason !== 'end_turn') {
        this.parts.queue.pauseQueue(live)
        if (
          autoCompact.replay?.entryId &&
          agentAddedNothing(live.thread, autoCompact.replay.entryId)
        ) {
          this.giveBack(live, autoCompact.replay)
        }
        this.core.persist(live)
        this.core.touch(live.id)
        this.parts.switching.applyPendingSwitchAfterTurn(live)
      } else if (autoCompactFailed) {
        this.parts.queue.pauseQueue(live)
        this.parts.compact.emitContextOverflowNotice(live, {
          compactFailed: true,
          detail: autoCompact.reason,
          noticeId: autoCompact.noticeId,
        })
        if (
          autoCompact.replay?.entryId &&
          agentAddedNothing(live.thread, autoCompact.replay.entryId)
        ) {
          this.giveBack(live, autoCompact.replay)
        }
        this.core.persist(live)
        this.core.touch(live.id)
        this.parts.switching.applyPendingSwitchAfterTurn(live)
      } else if (autoCompact.replay) {
        const replay = autoCompact.replay
        const startReplay = () => {
          live.used = true
          live.userTurn = replay.userTurn
          live.channelTurn = replay.channelTurn === true
          this.startTurn(
            live,
            replay.content,
            this.core.now(),
            replay.entryId,
            replay.portId,
            replay.interSession,
          )
        }
        if (!this.parts.switching.applyPendingSwitchAfterTurn(live, startReplay)) startReplay()
      } else if (autoCompact.chosenInterSession) {
        const next = () => {
          if (!this.parts.interSession.drainInterSessionSync(live))
            this.parts.queue.drainQueue(live, autoCompact.chosen === true)
        }
        if (!this.parts.switching.applyPendingSwitchAfterTurn(live, next)) next()
      } else if (autoCompact.chosen) {
        const next = () => this.parts.queue.drainQueue(live, true)
        if (!this.parts.switching.applyPendingSwitchAfterTurn(live, next)) next()
      } else {
        const next = () => this.parts.interSession.drainNextAfterTurn(live)
        if (!this.parts.switching.applyPendingSwitchAfterTurn(live, next)) next()
      }
    } else if (contextFull && (stopReason === 'end_turn' || stopReason === 'max_tokens')) {
      const wasManualCompact = isCompactCommand(turn.content)
      const hasInterSession = live.pendingInterSession.length > 0
      const hasQueue =
        live.thread.session.queue.length > 0 && (!live.thread.session.queuePaused || chosen)
      const userFirst = this.parts.interSession.shouldPrioritizeUserQueueOverInterSession(live)
      const nextIsCompact =
        (userFirst || !hasInterSession) &&
        hasQueue &&
        isCompactCommand(live.thread.session.queue[0]!.content)
      if (nextIsCompact) {
        const next = () => this.parts.queue.drainQueue(live, chosen)
        if (!this.parts.switching.applyPendingSwitchAfterTurn(live, next)) next()
      } else if (
        !wasManualCompact &&
        (hasInterSession || hasQueue) &&
        this.parts.compact.canAutoCompact(live)
      ) {
        this.parts.compact.startAutoCompact(live, { chosen, chosenInterSession })
      } else if (hasInterSession || hasQueue || stopReason === 'max_tokens' || wasManualCompact) {
        this.parts.queue.pauseQueue(live)
        this.parts.compact.emitContextOverflowNotice(live, {
          compactFailed: wasManualCompact || live.contextOverflowCompactTried,
        })
        this.core.persist(live)
        this.core.touch(live.id)
        this.parts.switching.applyPendingSwitchAfterTurn(live)
      } else {
        this.parts.switching.applyPendingSwitchAfterTurn(live)
      }
    } else if (chosenInterSession) {
      const next = () => {
        if (!this.parts.interSession.drainInterSessionSync(live))
          this.parts.queue.drainQueue(live, chosen)
      }
      if (!this.parts.switching.applyPendingSwitchAfterTurn(live, next)) next()
    } else if (chosen) {
      const next = () => this.parts.queue.drainQueue(live, true)
      if (!this.parts.switching.applyPendingSwitchAfterTurn(live, next)) next()
    } else if (stopReason === 'end_turn') {
      const next = () => this.parts.interSession.drainNextAfterTurn(live)
      if (!this.parts.switching.applyPendingSwitchAfterTurn(live, next)) next()
    } else {
      this.parts.queue.pauseQueue(live)
      this.parts.switching.applyPendingSwitchAfterTurn(live)
    }
    this.parts.suggestions.suggestNext(live, turn, stopReason)
    this.followAgentTurn(live)
    // An agent that lists its titles sends none in the thread: the turn's end reads the session's.
    this.parts.titles.maybeReadListedTitle(live, this.parts.prompts.userMessages(live) === 1)
    if (live.record.origin === 'bot_main' && stopReason !== 'cancelled') {
      // Bot 个人对话延后到首轮结束再触发自动起名，避免与首轮内派发任务改名竞态或白耗额度。
      this.parts.titles.maybeWriteTitle(live)
    }
    this.parts.checkpoints.checkpoint(live)
    this.parts.context.refreshContext(live, 0, true)
  }

  /** The entries of a turn, after the user entry that opened it. */
  turnEntries(live: Live, turn: Turn): ThreadEntry[] {
    const order = live.thread.order
    const at = turn.entryId ? order.indexOf(turn.entryId) : -1
    const entries: ThreadEntry[] = []
    for (const id of order.slice(at + 1)) {
      const entry = live.thread.byId[id]
      if (entry) entries.push(entry)
    }
    return entries
  }

  /** The turn's answer: its agent messages, joined as the thread folds them. */
  turnAnswer(live: Live, turn: Turn): string | null {
    const parts = this.turnEntries(live, turn).flatMap((entry) =>
      entry.kind === 'agent' && entry.markdown.trim() !== '' ? [entry.markdown] : [],
    )
    return parts.length > 0 ? parts.join('\n\n') : null
  }

  /** The paths a turn's edits touched, relative to the project when they lie inside it. */
  turnChanges(live: Live, turn: Turn): string[] {
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const root = workDir(live.record)
    const paths = new Set<string>()
    for (const entry of this.turnEntries(live, turn)) {
      if (
        entry.kind !== 'tool' ||
        (entry.toolKind !== 'edit' && entry.toolKind !== 'delete' && entry.toolKind !== 'move')
      ) {
        continue
      }
      for (const location of entry.locations) {
        const relative = api.relative(root, location.path)
        paths.add(relative.startsWith('..') ? location.path : relative)
      }
    }
    return [...paths]
  }

  failTurn(
    live: Live,
    turn: Turn,
    error: unknown,
    options: { forceContextOverflow?: boolean; compactFailed?: boolean } = {},
  ): void {
    const mapped = normalizeAgyTransientAuthError(live.record.agentId, error, agentError(error))
    const closed = mapped.code === 'agent_unavailable'
    const processExited =
      closed ||
      (harnessOf(live.record.agentId) === 'antigravity' &&
        (isAgyProcessLostError(error) || /\bThe agent process exited\b/i.test(mapped.message)))
    if (closed && turn.cancelRequested) {
      // The user had stopped it before the agent exited, so it ends stopped, as on the exit event,
      // and a prompt Send now chose waits first in the paused queue.
      live.connection = null
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      this.parts.release.syncIdleRelease()
      live.sendNext = false
      live.sendNextInterSession = false
      this.endTurn(live, turn, 'cancelled', null)
      this.parts.subagents.convergeSubagentsOnProcessExit(live)
      return
    }
    const conversionFailure = this.parts.switching.resolveConversionFailure(live, error)
    // 使用第三方模型服务商的单会话鉴权失败绝不升级为智能体全局登录锁定，仅在当前会话报错可重试。
    const authRequired =
      !conversionFailure && mapped.code === 'auth_required' && !live.record.provider
    const autoCompact = turn.autoCompact
    const contextOverflow =
      !conversionFailure &&
      !authRequired &&
      !closed &&
      !isOutOfCredit(mapped) &&
      !turn.cancelRequested &&
      (options.forceContextOverflow === true ||
        autoCompact !== undefined ||
        isContextOverflowError(mapped) ||
        isContextOverflowError(error))
    if (
      contextOverflow &&
      !autoCompact &&
      !options.forceContextOverflow &&
      !isCompactCommand(turn.content) &&
      this.parts.compact.canAutoCompact(live)
    ) {
      const nothingAdded = agentAddedNothing(live.thread, turn.entryId)
      const replay =
        nothingAdded && turn.content.length > 0
          ? {
              content: turn.content,
              written: turn.written,
              entryId: turn.entryId,
              portId: turn.portId,
              interSession: turn.interSession,
              userTurn: live.userTurn,
              channelTurn: live.channelTurn,
            }
          : undefined
      if (replay) turn.attachments = []
      this.finishTurn(live, turn, null)
      const existingNoticeId = error instanceof AgentRequestError ? error.noticeId : null
      const reuseNotice =
        existingNoticeId !== null && live.thread.byId[existingNoticeId]?.kind === 'notice'
      if (reuseNotice) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: existingNoticeId,
            changes: {
              severity: 'info',
              title: t('notice.contextOverflow.title'),
              description: t('notice.contextOverflow.compacting'),
            },
          },
        ])
      }
      this.parts.compact.startAutoCompact(live, {
        replay,
        noticeId: reuseNotice ? existingNoticeId : null,
        reason: mapped.message,
      })
      return
    }
    // Sign-in and credit have Retry, which sends the message again.
    const hadNoAgentOutput = agentAddedNothing(live.thread, turn.entryId)
    const now = this.core.now()
    const agentName = this.deps.agents.name(live.record.agentId)
    const rawError = error instanceof Error ? error.message : undefined
    const cutNotice = closed
      ? stoppedNotice(
          agentName,
          this.parts.failures.exitDetailOf(live.record.agentId, null, rawError),
        )
      : null
    const conversionDescription = conversionFailure
      ? this.parts.switching.formatConversionFailureDescription(conversionFailure)
      : null
    const failureText =
      conversionFailure && conversionDescription
        ? `${this.parts.switching.conversionFailureTitle(conversionFailure)}: ${conversionDescription}`
        : cutNotice
          ? cutNotice.description
            ? `${cutNotice.title}: ${cutNotice.description}`
            : cutNotice.title
          : mapped.message
    const allowLimit =
      !conversionFailure &&
      !authRequired &&
      !contextOverflow &&
      !(error instanceof BotReportStallError) &&
      !isNonLimitTurnError(failureText) &&
      !(rawError !== undefined && isNonLimitTurnError(rawError))
    if (
      allowLimit &&
      harnessOf(live.record.agentId) === 'codex' &&
      !live.record.provider &&
      isCodexLimitRejectionError(error, mapped)
    ) {
      this.deps.agents.noteCodexLimitRejected?.(live.record.agentId, now)
    }
    const nextLastTurn = this.failedTurn(live, failureText, now, { allowLimit })
    const autoBackup =
      nextLastTurn.reason === 'limit' &&
      !turn.cancelRequested &&
      !authRequired &&
      !contextOverflow &&
      !isOutOfCredit(mapped) &&
      !(error instanceof BotReportStallError)
        ? this.parts.limits.selectAutoSwitchBackup(
            live.record,
            live.thread.session.config,
            live.thread.session.heldOutside === true,
          )
        : null
    if (autoBackup) {
      const canReplayDirect = !turn.byAgent && turn.entryId !== null && hadNoAgentOutput
      if (canReplayDirect) turn.attachments = []
      this.finishTurn(live, turn, null)
      if (processExited) this.parts.subagents.convergeSubagentsOnProcessExit(live)
      live.record.lastTurn = nextLastTurn
      if (closed) {
        live.connection = null
        live.connectionAgentId = null
        this.parts.providers.releaseLiveBridgeLease(live)
        this.parts.release.syncIdleRelease()
      }
      this.core.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
      this.parts.cancel.logCancelCompleted(live, turn, 'failed')
      this.core.persist(live)
      this.core.touch(live.id)
      void this.parts.limits.runInlineAutoSwitchOnLimit(live, autoBackup, {
        turn,
        canReplayDirect,
        limit: nextLastTurn.limit ?? null,
        mapped,
        cutNotice,
      })
      return
    }
    const givenBack =
      !conversionFailure &&
      !authRequired &&
      !isOutOfCredit(mapped) &&
      !turn.cancelRequested &&
      hadNoAgentOutput
    if (givenBack) turn.attachments = []
    this.finishTurn(live, turn, null)
    if (processExited) this.parts.subagents.convergeSubagentsOnProcessExit(live)
    live.record.lastTurn = nextLastTurn
    this.parts.limits.planContinue(live.record)
    const existingNoticeId =
      (error instanceof AgentRequestError ? error.noticeId : null) ?? autoCompact?.noticeId ?? null
    const reuseNotice =
      existingNoticeId !== null && live.thread.byId[existingNoticeId]?.kind === 'notice'
    const currentLimit =
      live.record.lastTurn.reason === 'limit' ? (live.record.lastTurn.limit ?? null) : null
    const previousLimitWindow = turn.priorLimit ?? live.record.cancelledLimit ?? null
    // 后台任务唤醒回合（byAgent）因同一未重置限额窗口再次失败，且线程末尾紧邻上一条可见条目已是同报错的失败卡时，
    // 就地复用原失败卡，确保「重试 / 报告问题」按钮与「自动继续 / 不会自动继续」状态行完整留在同一张卡片上。
    const reusedLimitNotice =
      turn.byAgent &&
      !reuseNotice &&
      !authRequired &&
      !closed &&
      !isOutOfCredit(mapped) &&
      !contextOverflow &&
      !(error instanceof BotReportStallError) &&
      currentLimit !== null &&
      (currentLimit.resetsAt === null || currentLimit.resetsAt > now) &&
      previousLimitWindow !== null &&
      sameTurnLimitWindow(previousLimitWindow, currentLimit)
        ? trailingSameErrorNotice(live.thread, mapped.message)
        : null
    // 用户手动点击「重试」后在未产生新正文输出的情况下再次以普通回合错误失败，
    // 且线程末尾紧邻上一条可见条目仍是触发本次重试的 `turn_failed` 提示卡时，原地复用/更新原卡片，
    // 避免在同一用户消息下方连续堆叠失去操作按钮的重复失败卡。
    const trailingVisible =
      !reusedLimitNotice &&
      !turn.byAgent &&
      !turn.hadOutput &&
      !reuseNotice &&
      turn.retryNoticeId !== null &&
      !conversionFailure &&
      !authRequired &&
      !closed &&
      !isOutOfCredit(mapped) &&
      !contextOverflow
        ? lastVisibleEntry(live.thread)
        : null
    const reusedManualRetryNotice =
      trailingVisible?.id === turn.retryNoticeId &&
      trailingVisible.kind === 'notice' &&
      trailingVisible.severity === 'error' &&
      trailingVisible.cause === 'turn_failed'
        ? trailingVisible
        : null
    const reusedErrorNotice = reusedLimitNotice ?? reusedManualRetryNotice
    const noticeId = reuseNotice
      ? existingNoticeId
      : (reusedErrorNotice?.id ?? this.core.nextId(live))
    if (authRequired) live.signInNotices.push(noticeId)
    live.cutNoticeId = closed ? noticeId : null
    if (contextOverflow) live.contextOverflowNoticeShown = true
    const noticeDetails = conversionFailure
      ? {
          title: this.parts.switching.conversionFailureTitle(conversionFailure),
          description: conversionDescription ?? conversionFailure.detail,
          cause: 'protocol_conversion_failed' as const,
        }
      : authRequired
        ? {
            title: t('notice.signInNeeded', {
              agent: agentName,
            }),
            description: mapped.message,
          }
        : cutNotice
          ? cutNotice
          : isOutOfCredit(mapped)
            ? outOfCreditNotice(agentName, live.thread.session.config, mapped.message)
            : contextOverflow
              ? contextOverflowNotice(agentName, {
                  compactSupported: this.parts.compact.agentSupportsCompact(live),
                  compactFailed:
                    options.compactFailed === true ||
                    autoCompact !== undefined ||
                    isCompactCommand(turn.content) ||
                    live.contextOverflowCompactTried,
                  detail: mapped.message,
                  retryable: !turn.byAgent && !autoCompact && !options.forceContextOverflow,
                })
              : error instanceof BotReportStallError
                ? {
                    title: error.noticeTitle,
                    description: error.noticeDescription,
                    ...(turn.byAgent ? {} : { cause: 'turn_failed' as const }),
                  }
                : {
                    title: t('notice.turnFailed'),
                    description: mapped.message,
                    // A turn of a message has Retry, which sends it again; the agent's own has none.
                    ...(turn.byAgent ? {} : { cause: 'turn_failed' as const }),
                  }
    if (reusedErrorNotice) {
      // 仅当标题或描述文本发生变化时原地更新，且保留原卡片原有的 cause（如 turn_failed）。
      const nextDescription = noticeDetails.description ?? ''
      if (
        reusedErrorNotice.title !== noticeDetails.title ||
        (reusedErrorNotice.description ?? '') !== nextDescription
      ) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: reusedErrorNotice.id,
            changes: {
              severity: 'error',
              title: noticeDetails.title,
              ...(noticeDetails.description !== undefined
                ? { description: noticeDetails.description }
                : {}),
            },
          },
        ])
      }
    } else {
      this.core.emit(live, [
        reuseNotice
          ? {
              op: 'entry.update',
              id: noticeId,
              changes: {
                severity: 'error',
                ...noticeDetails,
              },
            }
          : {
              op: 'entry.add',
              entry: {
                kind: 'notice',
                id: noticeId,
                severity: 'error',
                ...noticeDetails,
                after: agentEntryBefore(live.thread),
              },
            },
      ])
    }
    if (authRequired) {
      // A turn the agent started has no message to send again; Retry reopens the session.
      live.failure = turn.byAgent
        ? null
        : {
            action: 'prompt',
            content: turn.content,
            entryId: turn.entryId,
            ...(turn.interSession ? { interSession: true } : {}),
          }
      this.deps.agents.authRequired(live.record.agentId, { credentialExpired: true })
      this.core.update(live, {
        status: 'auth_required',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
    } else if (closed) {
      // The agent's exit, which follows, closes the session; a send before it attaches anew.
      live.connection = null
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      this.parts.release.syncIdleRelease()
      this.core.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
    } else {
      this.core.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        error: { message: mapped.message },
      })
      if (
        !live.record.provider &&
        harnessOf(live.record.agentId) === 'antigravity' &&
        (live.agyPoisonedProcess ||
          isAgyPoisonedModelError(error) ||
          isAgyPoisonedModelError(mapped.message) ||
          live.connection?.isAgySessionPoisoned?.(live.record.acpSessionId) === true)
      ) {
        void this.parts.failures.evictPoisonedAgySession(live, 'model lookup failure')
      }
    }
    this.parts.cancel.logCancelCompleted(live, turn, 'failed')
    this.parts.queue.pauseQueue(live)
    this.parts.activity.cancelInterSessionTimer(live)
    if (authRequired) {
      this.parts.cancel.clearPendingConfig(live)
    } else {
      this.parts.switching.applyPendingSwitchAfterTurn(live)
    }
    this.core.persist(live)
    this.core.touch(live.id)
    if (live.record.origin !== 'subagent' && harnessOf(live.record.agentId) === 'antigravity') {
      this.parts.subagents.syncAntigravitySubagentUsage(live)
    }
    if (givenBack) this.giveBack(live, turn)
    else if (
      autoCompact?.replay?.entryId &&
      agentAddedNothing(live.thread, autoCompact.replay.entryId)
    ) {
      this.giveBack(live, autoCompact.replay)
    }
    const runError = cutNotice
      ? {
          message: cutNotice.title,
          ...(cutNotice.description ? { detail: cutNotice.description } : {}),
        }
      : mapped
    const stepError =
      'detail' in runError && runError.detail
        ? `${runError.message}: ${runError.detail}`
        : runError.message
    const routineTurn =
      this.parts.reports.reportRun(live, {
        stopReason: null,
        error: runError,
        usage: null,
        turn,
      }) || this.parts.reports.reportStep(live, turn, false, stepError)
    this.parts.reports.resolveAutoFixTurn(live.id, { ok: false, error: runError.message })
    if (!routineTurn) {
      this.deps.events.attention(
        live.id,
        'error',
        this.core.titleOf(live),
        cutNotice?.description ?? cutNotice?.title ?? mapped.message,
      )
    }
    this.parts.decisions.maybeEmitAutoTurnFailedInbox(live, turn, {
      title: noticeDetails.title,
      description: noticeDetails.description,
      error: failureText,
      retryable: !authRequired && !isOutOfCredit(mapped),
    })
    this.followAgentTurn(live)
    this.parts.checkpoints.checkpoint(live, closed ? { final: true } : undefined)
    this.parts.context.refreshContext(live, 0, true)
  }

  /**
   * Keeps a failed turn's message for its session's composer, with the attachments whose records
   * the host still holds; a retried message's were released when it first went.
   */
  giveBack(live: Live, turn: Pick<Turn, 'entryId' | 'written' | 'portId'>): void {
    // Only what the user wrote goes back to a composer: never Kettu's own message, a card's answer
    // or another session's message.
    if (turn.entryId === null) return
    const sent = live.thread.byId[turn.entryId]
    if (sent?.kind === 'user' && (sent.kettu || sent.approval || sent.from)) return
    const held = new Set(this.deps.attachments?.held(attachmentIds(turn.written)) ?? [])
    const content = turn.written.filter(
      (item) =>
        item.type !== 'ref' || item.ref.kind !== 'attachment' || held.has(item.ref.attachment.id),
    )
    // The sender takes it back while it is there; once it has gone, whoever asks next.
    const sender = turn.portId !== null && this.deps.portOpen(turn.portId) ? turn.portId : null
    this.parts.prepared.keepReturned({
      sessionId: live.id,
      content,
      at: this.core.now(),
      ...(sender === null ? {} : { portId: sender }),
    })
    this.deps.events.returned(live.id, sender === null ? undefined : [sender])
  }
}
