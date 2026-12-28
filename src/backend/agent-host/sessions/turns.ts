// A turn from its start to its end: what is sent ahead of and with the prompt, the turns the agent
// starts by itself, and what a turn that finished, was cancelled or failed leaves behind and starts
// next.

import { isQuotaLimitLastTurn } from '@shared/at-limit'
import type { LastTurn } from '@shared/agent-host'
import { isWorktreeUnreadable } from '@shared/git'
import { firstLine } from '@shared/outline'
import {
  isNonLimitTurnError,
  modelOptionForValue,
  inferredAntigravityQuotaLimit,
  classifyTurnError,
} from '@shared/plan-limits'
import {
  CACHE_NOTICE_MIN_TOKENS,
  cacheExpiry,
  detectCacheDrop,
  knownExpiry,
} from '@shared/prompt-cache'
import { reachedLimit } from '@shared/session-groups'
import {
  harnessOf,
  lastVisibleEntry,
  trailingSameErrorNotice,
  type ConfigOption,
  type Patch,
  type SessionView,
  type StopReason,
  type ThreadEntry,
  type TokenTotals,
  type UserContent,
  type InterSessionKind,
  threadEntries,
} from '@shared/thread'
import { isSubscriptionAccount, type TurnUsage } from '@shared/turn-usage'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isAgyProcessLostError } from '../acp/agy-access'
import { isAgyPoisonedModelError } from '../acp/agy-model'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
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
import { fallbackTitle } from '../small-model/session-titles'
import {
  addTokenTotals,
  newTurnScope,
  type MapperEffect,
  sanitizeModelRetryError,
} from '../session-updates'
import { priceFor } from '../usage/model'
import { buildTurnUsage, recordRows } from '../usage/record'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import { BotReportStallError } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isCodexLimitRejectionError } from '../codex/account'
import { workDir } from './worktree-records'
import { attachmentIds } from './stored-entries'
import { callsRunningOn } from './agent-tasks'
import { knownUsed, usageModelOf, sumModelTokens, turnCacheSample } from './usage-values'
import { lastTurnLimit, limitWindowOf, sameTurnLimitWindow } from './limit-windows'
import { opensWithSlash } from './prompt-queue'
import { agentAddedNothing } from './thread-activity'
import {
  contextOverflowNotice,
  isPiResumeStartExit,
  outOfCreditNotice,
  stoppedNotice,
  normalizeTransientAuthError,
  providerKeyNotice,
} from './notices'
import { RECOVERED_CARRY_ID } from './fork-values'
import { asWritten, type SentMessage, type Offered } from './plugin-messages'
import { MAX_BOT_REPORT_SILENT_STALL_RETRIES, MAX_CONCURRENCY_LIMIT_RETRIES } from './constants'
import type { HeldMessage } from './plugin-messages'
import type { SessionEndedFailure } from '@shared/session-failure'
import { turnUsageOf } from './plugin-sessions'
import { endOfTurn } from './question-ends'
import { cursorTurnOutcome } from '../vendor-usage/cursor'
import { latestTurnReply } from '../turns/carried-context'
import { cutText } from '@shared/whole-text'
import {
  effectiveAgyContextUsage,
  observeAgyAutoCompactUsage,
  isAgyContextAboveAutoCompactThreshold,
} from '../acp/agy-compact'
import { classifySessionFailure } from '../session-failure'
import type { PreSendAccountSwitchReason } from '@shared/limit-account-fallback'
import { isProviderKeyError } from '../claude/request-errors'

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
      | 'onBotWorkActivity'
      | 'platform'
      | 'plugins'
      | 'portDevice'
      | 'portOpen'
      | 'providerUsed'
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
      | 'decisionsUnit'
      | 'effects'
      | 'failures'
      | 'idleCompacts'
      | 'interSession'
      | 'limits'
      | 'outsideTurns'
      | 'ownerTurns'
      | 'permissions'
      | 'pluginMessages'
      | 'pluginRouting'
      | 'prepared'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'recovery'
      | 'refresh'
      | 'release'
      | 'reports'
      | 'restoreConfig'
      | 'rewind'
      | 'runningTurns'
      | 'startTool'
      | 'subagents'
      | 'suggestions'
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
    interSession: false | InterSessionKind = false,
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
    this.parts.pluginRouting.turnStarted(live.id)
    this.deps.agentInbox?.resolveOpenForSessions?.([live.id], {
      kinds: ['report', 'failed'],
      excludeTurnId: turn.turnId,
      label: 'Handled in session',
      outcome: 'Continued in session',
    })
    if (!interSession && live.userTurn) {
      this.parts.decisionsUnit.resolveBotWorkAutoInboxForContinuation(live.id, {
        label: 'Handled in session',
        outcome: 'Continued in session',
      })
    }
    if (live.record.origin === 'routine' && !live.routineTurnStarted) {
      live.routineTurnStarted = true
      this.deps.routine?.current?.turnStarted(live.id)
    }
    if (
      live.record.origin !== 'bot_main' &&
      !this.parts.titles.defersFallbackTitleToTurnEnd(live)
    ) {
      this.parts.titles.maybeWriteTitle(live)
    }
    void this.runTurn(live, turn)
  }

  openTurn(
    live: Live,
    now: number,
    content: UserContent[],
    entryId: string | null,
    portId: string | null,
    byAgent: boolean,
    interSession: false | InterSessionKind = false,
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
      lastOutputAt: null,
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
    this.parts.ownerTurns.refresh(live)
    this.parts.subagents.recordTurnReportEntry(live, turn, entryId)
    live.agyAutoCompact.eligibleTurn = null
    this.parts.idleCompacts.disarm(live.id)
    if (live.proactiveCompact) this.parts.compact.cancelProactiveCompact(live)
    live.planProgressDirty = true
    live.cutNoticeId = null
    this.parts.suggestions.stopSuggesting(live.id)
    live.sender =
      portId === null ? null : { portId, device: this.deps.portDevice?.(portId) ?? null }
    if (live.sender !== null) {
      live.lastBrowserSender = live.sender
    }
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
      delete live.record.manualContinue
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
    this.parts.limits.clearTimer(live.id)
    this.parts.limits.nonLimitFailedTurns.delete(live.id)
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
      ...(live.thread.session.rewound ? { rewound: null } : {}),
      ...(clearedInterrupted ? { interrupted: null } : {}),
      ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
    })
    if (byAgent) this.parts.waits.armModelWait(live, turn)
    this.parts.outsideTurns.opened(live, turn)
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
      this.followAgentTurn(live, effect.phase === 'started' ? effect : undefined)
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
    if (effect.at !== undefined) turn.endedAt = effect.at
    this.endTurn(live, turn, stopReason, tokens, models)
  }

  /**
   * Shows the agent's own turn once no other runs: it can start just as the host's turn ends,
   * before the host has heard that turn's answer.
   */
  private followAgentTurn(live: Live, from?: { at?: number; goesOn?: true }): void {
    if (!live.agentTurn || live.turn || live.closing) return
    const turn = this.openTurn(live, from?.at ?? this.core.now(), [], null, null, true)
    if (from?.goesOn) turn.hadOutput = true
  }

  async runTurn(live: Live, turn: Turn): Promise<void> {
    const expectedAgentId = live.record.agentId
    const expectedGeneration = live.handoffGeneration ?? 0
    const isSessionStale = (): boolean =>
      live.closing ||
      live.removing ||
      this.core.live.get(live.id) !== live ||
      live.record.agentId !== expectedAgentId ||
      (live.handoffGeneration ?? 0) !== expectedGeneration
    const isTurnStale = (): boolean => turn.ended || live.turn !== turn || isSessionStale()
    const cancelledBeforePrompt = (): boolean => {
      if (isTurnStale()) return true
      if (turn.cancelRequested || live.startSignal?.aborted) {
        this.endTurn(live, turn, 'cancelled', null)
        return true
      }
      return false
    }
    if (live.proactiveCompact) {
      await this.parts.compact.abortProactiveCompact(live)
    }
    const cancelledEarly = cancelledBeforePrompt()
    if (live.record.rewound) {
      if (cancelledEarly) {
        // The new prompt is already appended to the thread; if the session is still alive and idle
        // (not torn down, archived, or taken over by a newer turn), still commit the pending rewind
        // so the agent's history matches the thread instead of stranding `record.rewound`.
        if (
          !isSessionStale() &&
          !this.core.stopped &&
          !this.core.isArchived(live.record) &&
          live.turn === null
        ) {
          try {
            await this.parts.rewind.applyRewind(live)
          } catch {
            this.parts.rewind.syncPendingRewoundView(live)
          }
        }
        return
      }
      // An edit waits to be sent: the agent's session is cut there before the message goes.
      try {
        await this.parts.rewind.applyRewind(live)
      } catch (error) {
        if (!turn.ended && live.turn === turn) this.failTurn(live, turn, error)
        else this.parts.rewind.syncPendingRewoundView(live)
        return
      }
      if (cancelledBeforePrompt()) return
    } else if (cancelledEarly) {
      return
    }
    const forPlugins = this.offeredEntry(live, turn)
    const offered = forPlugins ? await this.offerToPlugins(live, turn, forPlugins) : null
    if (offered === false || (forPlugins && cancelledBeforePrompt())) return
    let attempt = 0
    let prePromptEvicted = false
    let agyPoisonRetries = 0
    let concurrencyRetries = 0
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
          attempt === 0 &&
          harnessOf(live.record.agentId) === 'codex' &&
          live.record.origin !== 'subagent' &&
          live.record.acpSessionId !== '' &&
          live.record.codexStuckCompactionModel !== undefined
        ) {
          const activeModel = this.parts.waits.activeCodexModelOf(live)
          if (activeModel !== null && activeModel !== live.record.codexStuckCompactionModel) {
            this.deps.diagnostics.log(
              'info',
              `Session ${live.id}: renewing Codex thread to switch from stuck compaction model ${live.record.codexStuckCompactionModel} to ${activeModel}`,
            )
            if (live.connection) {
              await this.parts.switching.letGo(live)
              if (cancelledBeforePrompt()) return
            }
            const hasTurns =
              live.partial ||
              live.thread.order.some(
                (id) => id !== turn.entryId && live.thread.byId[id]?.kind === 'user',
              )
            live.record.acpSessionId = ''
            delete live.record.codexStuckCompactionModel
            delete live.record.cache
            live.codexLastCompletedModel = null
            live.lastCacheSample = null
            live.compactedSinceBaseline = false
            this.parts.promptPrefixes.clearPromptPrefix(live.record)
            if (hasTurns) {
              live.record.carry = live.record.carry
                ? { ...live.record.carry, fromTurn: 1 }
                : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
            }
            this.core.update(live, {
              acpSessionId: '',
              usage: null,
              turnStartUsed: null,
            })
            this.core.save(live)
          }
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
      if (live.outsideTurn || live.record.botTurnRestore) {
        const unheld = await this.parts.outsideTurns.apply(live)
        if (cancelledBeforePrompt()) return
        if (unheld) {
          this.failTurn(live, turn, unheld)
          return
        }
        connection = live.connection ?? connection
      }
      try {
        const resolved = await this.parts.prompts.resolveAttachments(live, turn.content)
        if (cancelledBeforePrompt()) return
        if (!promptPrepared) {
          promptPrepared = true
          // A message given back goes to a composer, which sends an image with its bytes.
          turn.written = offered?.rewritten
            ? asWritten(resolved.written, offered.rewritten)
            : resolved.written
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
          const added =
            opening?.kind === 'user'
              ? await this.parts.pluginMessages.attachments(live, opening, resolved.wire, offered)
              : null
          if (added && opening && !turn.ended) {
            cachedPluginAttachments = added.blocks
            this.core.emit(live, [
              { op: 'entry.update', id: opening.id, changes: { attached: added.attached } },
            ])
          }
        }
        if (cancelledBeforePrompt()) return
        if (cachedPluginAttachments.length > 0) wire = [...wire, ...cachedPluginAttachments]
        // Someone else's message the owner replied to in a chat channel goes as data after theirs.
        if (opening?.kind === 'user') {
          wire = this.parts.queue.withChannelBlocks(wire, opening.channel)
        }
        if (cancelledBeforePrompt()) return
        if (turn.ready) {
          await turn.ready
          if (cancelledBeforePrompt()) return
        }
        if (turn.handover === undefined && !turn.byAgent) {
          await this.parts.runningTurns.give(live, turn)
          if (cancelledBeforePrompt()) return
        }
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
        if (harnessOf(live.record.agentId) === 'codex') {
          turn.codexModel = this.parts.waits.activeCodexModelOf(live)
        }
        turn.lastActivityAt = this.core.now()
        turn.lastOutputAt = null
        this.parts.waits.armModelWait(live, turn)
        if (live.record.origin === 'bot_work') {
          this.deps.onBotWorkActivity?.(live.id, 'activity')
        }
        const entryId = turn.entryId
        const sent = (ref: string): void => {
          if (entryId && live.thread.byId[entryId]?.kind === 'user') {
            this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { agentRef: ref } }])
          }
          if (
            live.turn === turn &&
            !turn.ended &&
            live.pendingInterSession.length > 0 &&
            this.parts.interSession.canSteerInterSession(live) &&
            !this.parts.interSession.shouldPrioritizeUserQueueOverInterSession(live)
          ) {
            this.parts.interSession.scheduleInterSessionDelivery(live, true)
          }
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
            ? connection.prompt(live.record.acpSessionId, wire, sent, {
                interSession: true,
                interSessionKind: turn.interSession,
              })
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
        if (
          live.turn === turn &&
          !turn.ended &&
          live.pendingInterSession.length > 0 &&
          this.parts.interSession.canSteerInterSession(live) &&
          !this.parts.interSession.shouldPrioritizeUserQueueOverInterSession(live)
        ) {
          this.parts.interSession.scheduleInterSessionDelivery(live)
        }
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
        if (result.stopReason !== 'cancelled') delete live.record.folderMoved
        this.endTurn(live, turn, result.stopReason, result.tokens, result.models)
        return
      } catch (error) {
        this.parts.waits.disarmSilentStallTimer(turn)
        if (turn.ended || live.turn !== turn) return
        const moved =
          turn.hadOutput ||
          turn.cancelRequested ||
          live.closing ||
          live.removing ||
          this.core.stopped
            ? null
            : this.parts.connection.movedResume(live, error)
        if (moved && moved !== 'temporary') {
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
          const checked = this.parts.restoreConfig.otherConfig(live, error)
          if (moved === 'missing' && checked === error && attempt === 0) {
            live.startOver = true
            attempt++
            continue
          }
          this.parts.failures.failConnect(live, turn, checked)
          return
        }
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
          this.parts.failures.clearAgyPoisonRetryNotice(live, turn, error)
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
        const mappedForRetry = normalizeTransientAuthError(
          live.record.agentId,
          error,
          agentError(error),
          this.deps.agents.isProxyUnreachable?.(live.record.agentId) === true,
        )
        const retryClass = classifyTurnError({
          message: mappedForRetry.message,
          code: mappedForRetry.code,
          data:
            mappedForRetry.data ?? (error instanceof AgentRequestError ? error.data : undefined),
          rawMessage: error instanceof Error ? error.message : undefined,
        })
        if (
          !turn.hadOutput &&
          !turn.cancelRequested &&
          !live.closing &&
          !live.removing &&
          !this.core.stopped &&
          retryClass.kind === 'concurrency_limit' &&
          concurrencyRetries < MAX_CONCURRENCY_LIMIT_RETRIES &&
          live.record.agentId === expectedAgentId
        ) {
          const delayMs = this.core.timings.concurrencyRetryBackoffMs
          concurrencyRetries++
          this.parts.failures.clearAgyPoisonRetryNotice(live, turn, error)
          const cleanedError = sanitizeModelRetryError(mappedForRetry.message)
          const retryNow = this.core.now()
          this.core.update(live, {
            modelWait: {
              since: retryNow,
              attempt: concurrencyRetries,
              maxAttempts: MAX_CONCURRENCY_LIMIT_RETRIES,
              ...(cleanedError ? { error: cleanedError } : {}),
              ...(delayMs > 0 ? { nextRetryAt: retryNow + delayMs } : {}),
            },
          })
          this.deps.diagnostics.log(
            'warn',
            `Session ${live.id} (${live.record.agentId}): concurrency/transient rate limit with no output; waiting ${delayMs}ms before retrying once on same account`,
          )
          const waited = await this.parts.failures.waitForAgyPoisonRetry(live, turn, delayMs)
          if (
            this.parts.switching.isLiveCurrent(live.id, live) &&
            live.turn === turn &&
            !turn.ended
          ) {
            this.core.update(live, { modelWait: null })
          }
          if (
            !waited ||
            turn.ended ||
            live.turn !== turn ||
            live.closing ||
            live.removing ||
            this.core.stopped ||
            live.record.agentId !== expectedAgentId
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

  /** The turn's message, when plugins that may change it are shown it first. */
  private offeredEntry(live: Live, turn: Turn): SentMessage | null {
    const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
    return entry?.kind === 'user' &&
      turn.interSession === false &&
      turn.autoCompact === undefined &&
      !turn.byAgent &&
      this.parts.pluginMessages.offers(live, entry)
      ? entry
      : null
  }

  /**
   * Shows the turn's message to the plugins that may change it, before anything of it goes. The
   * thread and the agent get the text they made of it, and a turn that fails gives the user back
   * what they wrote. False once a plugin held the message, which ended the turn.
   */
  private async offerToPlugins(
    live: Live,
    turn: Turn,
    entry: SentMessage,
  ): Promise<Offered | null | false> {
    const offered = await this.parts.pluginMessages.offer(live, entry)
    if (!offered || turn.ended || live.turn !== turn) return null
    if ('held' in offered) {
      this.holdTurn(live, turn, offered.held)
      return false
    }
    if (offered.rewritten) {
      const changes = { content: offered.content, rewritten: offered.rewritten }
      turn.content = offered.content
      this.core.emit(live, [{ op: 'entry.update', id: entry.id, changes }])
      this.parts.prompts.keepOrigin(live, { ...entry, ...changes })
    }
    return offered
  }

  /** Ends a turn a plugin held before its message went: the message leaves the thread for the composer. */
  private holdTurn(live: Live, turn: Turn, held: HeldMessage['held']): void {
    const { entryId } = turn
    this.giveBack(live, turn)
    this.endTurn(live, turn, 'cancelled', null)
    if (live.turn === null && entryId !== null && entryId in live.thread.byId) {
      this.cutThread(live, entryId)
      delete live.record.lastTurn
    }
    this.noteHeld(live, held)
  }

  cutThread(live: Live, entryId: string): void {
    const cutPos = live.positions.get(entryId)
    this.core.emit(live, [{ op: 'thread.truncate', id: entryId }])
    if (cutPos !== undefined) this.parts.checkpoints.rewriteFrom(live, cutPos)
  }

  noteHeld(live: Live, held: HeldMessage['held']): void {
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'warning',
          title: t('notice.pluginHeld', { plugin: held.plugin }),
          description: held.reason,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.core.persist(live)
    this.core.touch(live.id)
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
  closeOpenEntries(live: Live, stopReason: StopReason | null = null): void {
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
      } else if (
        entry?.kind === 'compaction' &&
        entry.status === 'in_progress' &&
        (stopReason === 'cancelled' || stopReason === null)
      ) {
        patches.push({
          op: 'entry.update',
          id,
          changes: { status: stopReason === 'cancelled' ? 'cancelled' : 'failed' },
        })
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
    failure: SessionEndedFailure | null = null,
    compactionError = false,
  ): string | null {
    const first = !turn.ended
    turn.ended = true
    // After the caller sets the session's status, which the plugins read with the summary.
    if (first && this.deps.plugins?.wants('session.turnEnded')) {
      const durationMs = Math.max(0, (turn.endedAt ?? this.core.now()) - turn.startedAt)
      const spent = turnUsageOf(live, turn, usage, this.deps.agents)
      queueMicrotask(() => {
        // A turn that ended in an error has no stop reason.
        const payload = { outcome: stopReason ?? 'error', durationMs }
        this.core.tellPlugins(live, 'session.turnEnded', payload, undefined, {
          'usage.read': { usage: spent },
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
    // After the caller queued or paused what comes next.
    this.parts.refresh.restartSoon(live)
    this.parts.refresh.fillRestartLine(live)
    this.parts.recovery.releaseUpdateAutoResumeSlot(live.id)
    live.sendNext = false
    live.sendNextInterSession = false
    if (turn.attachments.length > 0) void this.deps.attachments?.release(turn.attachments)
    turn.attachments = []
    if (first && live.record.provider) this.deps.providerUsed?.(live.record.provider.providerId)
    this.deps.mcp?.turnEnded(live.id)
    this.deps.diagnostics.turnEnded(live.record.agentId, [live.id, live.record.acpSessionId])
    this.parts.reports.reportTurn(live, turn, stopReason, failure)
    // A turn ended by an error has no stop reason; its failure sets the ending.
    if (stopReason) {
      const endedAt = turn.endedAt ?? this.core.now()
      const workedMs = Math.max(0, endedAt - turn.startedAt)
      live.record.lastTurn = { reason: stopReason, endedAt, workedMs }
    }
    if (harnessOf(live.record.agentId) === 'codex' && live.record.origin !== 'subagent') {
      const compactionState = this.parts.waits.currentTurnCompactionState(live, turn)
      const turnModel = turn.codexModel ?? this.parts.waits.activeCodexModelOf(live)
      const failedOrInterruptedCompaction =
        stopReason !== 'end_turn' &&
        (compactionState.incomplete ||
          (isCompactCommand(turn.content) && !compactionState.completed) ||
          compactionError)
      if (stopReason === 'end_turn' && !compactionState.incomplete) {
        if (turnModel) live.codexLastCompletedModel = turnModel
        delete live.record.codexStuckCompactionModel
      } else if (failedOrInterruptedCompaction) {
        const stuckModel = live.codexLastCompletedModel ?? turnModel
        if (stuckModel) live.record.codexStuckCompactionModel = stuckModel
      }
    }
    this.closeOpenEntries(live, stopReason)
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
    this.parts.permissions.clearPermissions(
      live,
      'cancelled',
      true,
      endOfTurn(live, stopReason, this.core.stopped),
    )
    if (first) {
      this.parts.outsideTurns.ended(live)
      this.parts.startTool.endBotTurn(live)
    }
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
    const endedAt = turn.endedAt ?? this.core.now()
    const durationMs = turn.settledByWait ? 0 : Math.max(0, endedAt - turn.segmentStartedAt)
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
    this.maybeNoticeAgyMcpBlocked(live, stopReason)
    return id
  }

  /**
   * Surfaces a one-time warning when Google Antigravity completes a turn without ever connecting
   * to the local Kettu HTTP MCP server it was handed (e.g. when Google Workspace Admin Controls
   * silently disable MCP servers for the signed-in account).
   */
  private maybeNoticeAgyMcpBlocked(live: Live, stopReason: StopReason | null): void {
    if (stopReason !== 'end_turn' && stopReason !== 'max_tokens') return
    if (live.closing || this.core.stopped) return
    if (live.record.origin === 'subagent') return
    const { agentId } = live.record
    if (harnessOf(agentId) !== 'antigravity') return
    if (live.agyMcpNoticeAgentId === agentId) return
    if (this.deps.mcp?.hasConnected?.(live.id) !== false) return

    live.agyMcpNoticeAgentId = agentId
    const agent = this.deps.agents.name(agentId)
    this.deps.diagnostics.log(
      'warn',
      `Session ${live.id} (${agentId}): Antigravity completed a turn without connecting to Kettu HTTP MCP`,
    )
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'warning',
          title: t('antigravity.mcpBlocked.title', { agent }),
          description: t('antigravity.mcpBlocked.description', { agent }),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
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
    else if (turn.endedFromWait && stopReason === 'cancelled') stopReason = 'end_turn'
    if (stopReason !== 'cancelled') this.parts.limits.clearRelayChain(live.id)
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
    const archivingAfterTurn = live.archiveAfterTurn !== null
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
    if (
      stopReason === 'end_turn' &&
      harnessOf(live.record.agentId) === 'cursor' &&
      !live.record.provider &&
      turn.hadOutput
    ) {
      this.core.flushPatches(live)
      const outcome = cursorTurnOutcome(latestTurnReply(threadEntries(live.thread)))
      if (outcome === 'limited') {
        this.deps.agents.noteCursorLimitRejected?.(live.record.agentId, now)
      } else if (outcome === 'answered') {
        this.deps.agents.noteCursorTurnSucceeded?.(live.record.agentId, {
          model: this.modelOptionOf(live.thread.session.config, live.record.model),
          turnStartedAt: turn.startedAt,
          now,
        })
      }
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
        ...(usage?.autoCompactWindow !== undefined
          ? { autoCompactWindow: usage.autoCompactWindow }
          : {}),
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
    if (this.parts.release.usesTailBaseline(harnessOf(live.record.agentId)))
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
    } else if (live.record.origin !== 'subagent') {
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
          if (reply) live.record.lastTurn.summary = cutText(reply, 140)
        }
        if (!suppressTurnEndUnread && !alreadyNotifiedByWait) {
          this.parts.waits.emitTurnEndedAttention(live, stopReason, reply, changed)
        }
      }
      this.parts.decisionsUnit.maybeEmitAutoTurnEndInbox(live, turn, stopReason)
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
    if (live.turn === null) {
      this.parts.idleCompacts.arm(live.id)
      this.parts.compact.rescheduleIdleCompact(live.id)
    }
    this.followAgentTurn(live)
    let startedProactiveCompact = false
    if (harnessOf(live.record.agentId) === 'antigravity') {
      const observedUsage = effectiveAgyContextUsage(
        effectiveUsage,
        live.thread.session.context?.breakdown,
      )
      observeAgyAutoCompactUsage(live.agyAutoCompact, observedUsage)
      const isCleanNonCompactTurn =
        !autoCompact && stopReason === 'end_turn' && !isCompactCommand(turn.content)
      if (isCleanNonCompactTurn) {
        live.agyAutoCompact.cleanTurnCount++
        live.agyAutoCompact.eligibleTurn =
          !archivingAfterTurn && live.turn === null && live.thread.session.status === 'ready'
            ? live.agyAutoCompact.cleanTurnCount
            : null
      } else {
        live.agyAutoCompact.eligibleTurn = null
        if (
          (autoCompact || (stopReason === 'end_turn' && isCompactCommand(turn.content))) &&
          observedUsage &&
          (autoCompactFailed || isAgyContextAboveAutoCompactThreshold(observedUsage))
        ) {
          live.agyAutoCompact.lastAttempt = {
            turnCount: live.agyAutoCompact.cleanTurnCount,
            baselineUsed: observedUsage.used,
            baselineSize: observedUsage.size,
            outcome: autoCompactFailed ? 'failed' : 'succeeded',
          }
        }
      }
    }
    // An agent that lists its titles sends none in the thread: the turn's end reads the session's.
    this.parts.titles.maybeReadListedTitle(live, this.parts.prompts.userMessages(live) === 1)
    if (
      stopReason !== 'cancelled' &&
      (live.record.origin === 'bot_main' ||
        this.parts.titles.defersFallbackTitleToTurnEnd(live) ||
        this.parts.titles.needsPostTurnTitle(live))
    ) {
      // Defer personal Bot chats, own-titling fallback sessions, and textless (image/media-only)
      // opening prompts until the turn settles so upstream hooks or in-turn renames win and
      // assistant reply context is available without racing or spawning redundant hidden sessions.
      this.parts.titles.maybeWriteTitle(live, { afterTurn: true })
    }
    const suggestionDone = this.parts.suggestions.suggestNext(live, turn, stopReason, {
      localOnly: true,
    })
    this.parts.checkpoints.checkpoint(live)
    if (harnessOf(live.record.agentId) === 'antigravity') {
      startedProactiveCompact = this.parts.compact.maybeStartProactiveAgyAutoCompact(live)
    }
    if (!startedProactiveCompact) {
      if (!suggestionDone) this.parts.suggestions.suggestNext(live, turn, stopReason)
      this.parts.context.refreshContext(live, 0, true)
    }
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
    live.agyAutoCompact.eligibleTurn = null
    this.deps.agents.noteNetworkError?.(live.record.agentId, error)
    const mapped = normalizeTransientAuthError(
      live.record.agentId,
      error,
      agentError(error),
      this.deps.agents.isProxyUnreachable?.(live.record.agentId) === true,
    )
    const closed = mapped.code === 'agent_unavailable'
    const processExited =
      closed ||
      (harnessOf(live.record.agentId) === 'antigravity' &&
        (isAgyProcessLostError(error) || /\bThe agent process exited\b/i.test(mapped.message)))
    if (closed && turn.cancelRequested) {
      // The user had stopped it before the agent exited, so it ends stopped, as on the exit event,
      // and a prompt Send now chose waits first in the paused queue.
      if (live.connection && !live.connection.isClosed && live.record.acpSessionId !== '') {
        live.connection.unregister(live.record.acpSessionId, live.target)
      }
      live.connection = null
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      this.parts.release.syncIdleRelease()
      live.sendNext = false
      live.sendNextInterSession = false
      this.endTurn(live, turn, 'cancelled', null)
      this.parts.rewind.syncPendingRewoundView(live)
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
      this.finishTurn(live, turn, null, null, { reason: 'context_overflow' })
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
    const errorClass = classifyTurnError({
      message: failureText,
      code: mapped.code,
      data: mapped.data ?? (error instanceof AgentRequestError ? error.data : undefined),
      rawMessage: rawError,
    })
    const allowLimit =
      !conversionFailure &&
      !authRequired &&
      !contextOverflow &&
      !(error instanceof BotReportStallError) &&
      errorClass.kind !== 'content_restricted' &&
      errorClass.kind !== 'concurrency_limit' &&
      errorClass.kind !== 'account_disabled_or_revoked' &&
      !isNonLimitTurnError(failureText) &&
      !(rawError !== undefined && isNonLimitTurnError(rawError))
    if (allowLimit && !live.record.provider && isCodexLimitRejectionError(error, mapped)) {
      const harness = harnessOf(live.record.agentId)
      if (harness === 'codex') {
        this.deps.agents.noteCodexLimitRejected?.(live.record.agentId, now)
      } else if (harness === 'cursor') {
        this.deps.agents.noteCursorLimitRejected?.(live.record.agentId, now)
      }
    }
    const rawLastTurn = this.failedTurn(live, failureText, now, { allowLimit })
    const classifiedFailure = classifySessionFailure({
      error,
      mapped,
      lastTurn: rawLastTurn,
      conversionFailure: Boolean(conversionFailure),
      contextOverflow,
      stalled: error instanceof BotReportStallError,
      agentStopped: closed,
      now,
    })
    const nextLastTurn: LastTurn = classifiedFailure
      ? {
          ...rawLastTurn,
          failureReason: classifiedFailure.reason,
          ...(classifiedFailure.retryAt !== undefined
            ? { retryAt: classifiedFailure.retryAt }
            : {}),
        }
      : rawLastTurn
    const canAutoSwitchBase =
      !turn.cancelRequested &&
      !conversionFailure &&
      !contextOverflow &&
      !isOutOfCredit(mapped) &&
      !(error instanceof BotReportStallError)
    const autoSwitchReason: PreSendAccountSwitchReason | null = !canAutoSwitchBase
      ? null
      : isQuotaLimitLastTurn(nextLastTurn)
        ? 'limit'
        : !live.record.provider && errorClass.kind === 'account_disabled_or_revoked'
          ? (errorClass.accountIssue ?? (authRequired ? 'revoked' : 'disabled'))
          : null
    const autoTakeover =
      autoSwitchReason !== null
        ? this.parts.limits.selectTakeover(
            live.record,
            live.thread.session.config,
            live.thread.session.heldOutside === true,
          )
        : null
    const compactionError =
      harnessOf(live.record.agentId) === 'codex' &&
      /\b(?:remote compact|context compaction|pre-sampling compact|compaction)\b/i.test(
        rawError ? `${failureText}\n${rawError}` : failureText,
      )
    if (autoTakeover?.target && autoSwitchReason !== null) {
      if (authRequired) {
        this.deps.agents.authRequired(live.record.agentId, { credentialExpired: true })
      }
      const canReplayDirect = !turn.byAgent && turn.entryId !== null && hadNoAgentOutput
      if (canReplayDirect) turn.attachments = []
      this.finishTurn(live, turn, null, null, classifiedFailure, compactionError)
      if (processExited) this.parts.subagents.convergeSubagentsOnProcessExit(live)
      live.record.lastTurn = nextLastTurn
      if (!allowLimit) this.parts.limits.nonLimitFailedTurns.add(live.id)
      if (closed) {
        if (live.connection && !live.connection.isClosed && live.record.acpSessionId !== '') {
          live.connection.unregister(live.record.acpSessionId, live.target)
        }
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
      void this.parts.limits.runInlineAutoSwitchOnLimit(
        live,
        autoTakeover.target,
        autoTakeover.skipped,
        autoTakeover.home,
        {
          turn,
          canReplayDirect,
          reason: autoSwitchReason,
          limit: nextLastTurn.limit ?? null,
          mapped,
          cutNotice,
          authRequired,
        },
      )
      return
    }
    const givenBack =
      !conversionFailure &&
      !authRequired &&
      !isOutOfCredit(mapped) &&
      !turn.cancelRequested &&
      hadNoAgentOutput
    if (givenBack) turn.attachments = []
    this.finishTurn(live, turn, null, null, classifiedFailure, compactionError)
    if (
      harnessOf(live.record.agentId) === 'antigravity' &&
      (autoCompact || isCompactCommand(turn.content))
    ) {
      const failedUsage = effectiveAgyContextUsage(
        live.thread.session.usage,
        live.thread.session.context?.breakdown,
      )
      if (failedUsage) {
        live.agyAutoCompact.lastAttempt = {
          turnCount: live.agyAutoCompact.cleanTurnCount,
          baselineUsed: failedUsage.used,
          baselineSize: failedUsage.size,
          outcome: 'failed',
        }
      }
    }
    if (processExited) this.parts.subagents.convergeSubagentsOnProcessExit(live)
    live.record.lastTurn = nextLastTurn
    if (!allowLimit) this.parts.limits.nonLimitFailedTurns.add(live.id)
    const atLimitOutcome = this.parts.limits.planContinue(live.record, { notify: true })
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
      trailingVisible.cause === 'turn_failed' &&
      Boolean(trailingVisible.providerKey) === isProviderKeyError(error)
        ? trailingVisible
        : null
    const reusedErrorNotice = reusedLimitNotice ?? reusedManualRetryNotice
    const noticeId = reuseNotice
      ? existingNoticeId
      : (reusedErrorNotice?.id ?? this.core.nextId(live))
    if (authRequired) live.signInNotices.push(noticeId)
    live.cutNoticeId = closed ? noticeId : null
    if (contextOverflow) live.contextOverflowNoticeShown = true
    const sanitizedErrorDetail = sanitizeModelRetryError(mapped.message)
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
                : errorClass.kind === 'content_restricted'
                  ? {
                      title: t('notice.contentRestricted.title'),
                      description: sanitizedErrorDetail
                        ? t('notice.contentRestricted.description', {
                            agent: agentName,
                            detail: sanitizedErrorDetail,
                          })
                        : t('notice.contentRestricted.descriptionNoDetail', { agent: agentName }),
                      ...(turn.byAgent ? {} : { cause: 'turn_failed' as const }),
                    }
                  : errorClass.kind === 'concurrency_limit'
                    ? {
                        title: t('notice.concurrencyLimit.title'),
                        description: sanitizedErrorDetail
                          ? t('notice.concurrencyLimit.description', {
                              agent: agentName,
                              detail: sanitizedErrorDetail,
                            })
                          : t('notice.concurrencyLimit.descriptionNoDetail', { agent: agentName }),
                        ...(turn.byAgent ? {} : { cause: 'turn_failed' as const }),
                      }
                    : {
                        ...(isProviderKeyError(error)
                          ? providerKeyNotice(live.record, mapped.message)
                          : { title: t('notice.turnFailed'), description: mapped.message }),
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
    const pendingRewound = this.parts.rewind.pendingRewoundView(live)
    if (authRequired) {
      // A turn the agent started has no message to send again; Retry reopens the session.
      live.failure = turn.byAgent
        ? null
        : {
            action: 'prompt',
            content: turn.content,
            entryId: turn.entryId,
            ...(turn.interSession ? { interSession: turn.interSession } : {}),
          }
      this.deps.agents.authRequired(live.record.agentId, { credentialExpired: true })
      this.core.update(live, {
        status: 'auth_required',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        ...(pendingRewound ? { rewound: pendingRewound } : {}),
      })
    } else if (closed) {
      // The agent's exit, which follows, closes the session; a send before it attaches anew.
      if (live.connection && !live.connection.isClosed && live.record.acpSessionId !== '') {
        live.connection.unregister(live.record.acpSessionId, live.target)
      }
      live.connection = null
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      this.parts.release.syncIdleRelease()
      this.core.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        ...(pendingRewound ? { rewound: pendingRewound } : {}),
      })
    } else {
      this.core.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        error: { message: mapped.message },
        ...(pendingRewound ? { rewound: pendingRewound } : {}),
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
    if (
      turn.promptDispatched &&
      this.parts.release.usesTailBaseline(harnessOf(live.record.agentId))
    ) {
      void this.parts.release.noteOutsideTail(live.record)
    }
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
    if (!routineTurn && atLimitOutcome === 'none') {
      this.deps.events.attention(
        live.id,
        'error',
        this.core.titleOf(live),
        cutNotice?.description ?? cutNotice?.title ?? mapped.message,
      )
    }
    this.parts.decisionsUnit.maybeEmitAutoTurnFailedInbox(live, turn, {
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
    this.returnToComposer(live, turn.written, turn.portId)
  }

  /** Hands what the user wrote back to the session's composer, in the window it came from. */
  returnToComposer(live: Live, written: readonly UserContent[], from: string | null): void {
    const held = new Set(this.deps.attachments?.held(attachmentIds(written)) ?? [])
    const content = written.filter(
      (item) =>
        item.type !== 'ref' || item.ref.kind !== 'attachment' || held.has(item.ref.attachment.id),
    )
    // The sender takes it back while it is there; once it has gone, whoever asks next.
    const sender = from !== null && this.deps.portOpen(from) ? from : null
    this.parts.prepared.keepReturned({
      sessionId: live.id,
      content,
      at: this.core.now(),
      ...(sender === null ? {} : { portId: sender }),
    })
    this.deps.events.returned(live.id, sender === null ? undefined : [sender])
  }
}
