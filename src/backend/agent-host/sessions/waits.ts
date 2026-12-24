// Turns that wait. A prompt can stay open while background work runs: the reply ends for the user,
// and queued messages are steered in. A Bot's wake-up turn whose agent has gone silent is given up
// and tried again.

import type { StopReason, TurnWaitState } from '@shared/thread'
import { changedFiles, replySummary, turnEndedSoundScenario } from '../turns/attention'
import type { AgentConnection, PromptResult } from '../connection'
import {
  isCompactCommand,
  isContextOverflowError,
  isContextWindowFull,
} from '../turns/context-overflow'
import { t } from '../i18n'
import { isSleepToolEntry } from '../turns/interruptible-wait'
import type { SessionManagerDeps } from './deps'
import type { Live, SilentStallState, Turn } from './live'
import { BotReportStallError } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { type MapperEffect, sanitizeModelRetryError } from '../session-updates'
import { canSend, callsRunningOn } from './agent-tasks'
import { knownUsed, modelOf } from './usage-values'
import { hasBlockingThreadEntryForModelWait, sameTurnWait } from './thread-activity'
import type { ResponseStep } from '@shared/turn-phase'
import { segmentEnd } from './round-breaks'
import { turnEndText } from './notices'
import { backgroundTaskCount } from '@shared/agent-host'

export class SessionWaits {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'cards' | 'diagnostics' | 'events' | 'onBotWorkActivity'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'compact'
      | 'failures'
      | 'interSession'
      | 'queue'
      | 'recovery'
      | 'runningTurns'
      | 'subagents'
      | 'turns'
      | 'viewers'
    >,
  ) {}

  /**
   * 判断当前回合是否属于 Bot 主会话（含其下各对话）由工作汇报/系统唤醒触发的执行回合。
   * 仅在此类自动唤醒路径启用保守型静默超时探测，不影响普通用户手动消息与系统压缩回合。
   */
  isBotWakeupTurn(
    live: Live,
    turn: Pick<Turn, 'entryId' | 'interSession' | 'byAgent' | 'autoCompact'>,
  ): boolean {
    if (live.record.origin !== 'bot_main') return false
    if (turn.byAgent || turn.autoCompact !== undefined) return false
    if (turn.interSession) return true
    const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
    return entry?.kind === 'user' && (entry.from !== undefined || entry.kettu === true)
  }

  /** 判断当前会话是否正处于合法的交互审批、后台等待或工具/子代理运行中，命中时绝不判定为静默卡死。 */
  private hasSilentStallBlockingActivity(live: Live): boolean {
    return (
      live.thread.session.status === 'awaiting_permission' ||
      live.thread.session.waitingBackground === true ||
      live.permissions.size > 0 ||
      live.origins.size > 0 ||
      live.apps.size > 0 ||
      live.setups.size > 0 ||
      live.fileAccessRequests.size > 0 ||
      live.ask !== null ||
      live.workRequests.size > 0 ||
      live.activity.current(live.thread) !== null ||
      this.parts.activity.workingSubagents(live).length > 0
    )
  }

  /** 武装保守型静默超时计时器；仅在超时全过程保持零流式/工具/交互活动时触发唤醒回调。 */
  armSilentStall(
    live: Live,
    turn: Turn,
    onStall?: () => void,
    options?: { resetRetries?: boolean },
  ): void {
    const existing = turn.silentStall
    const callback = onStall ?? existing?.onStall ?? null
    if (existing?.timer) {
      clearTimeout(existing.timer)
      existing.timer = null
    }
    const state: SilentStallState = {
      timer: null,
      active: false,
      retries: options?.resetRetries ? 0 : (existing?.retries ?? 0),
      onStall: callback,
    }
    turn.silentStall = state
    const timeoutMs = this.core.timings.botReportSilentStallMs
    if (!callback || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    const timer = setTimeout(() => {
      if (state.timer !== timer) return
      state.timer = null
      if (
        this.core.stopped ||
        live.closing ||
        live.removing ||
        turn.ended ||
        live.turn !== turn ||
        turn.cancelRequested ||
        state.active
      ) {
        return
      }
      if (this.hasSilentStallBlockingActivity(live)) {
        state.active = true
        return
      }
      state.onStall?.()
    }, timeoutMs)
    timer.unref?.()
    state.timer = timer
  }

  /** Whether the turn is blocked on active tools, compaction, background wait, or user input rather than waiting silently on the model. */
  private isBlockedFromModelWait(live: Live): boolean {
    return (
      live.thread.session.status !== 'running' ||
      live.thread.session.waitingBackground === true ||
      live.permissions.size > 0 ||
      live.origins.size > 0 ||
      live.apps.size > 0 ||
      live.setups.size > 0 ||
      live.fileAccessRequests.size > 0 ||
      live.ask !== null ||
      live.workRequests.size > 0 ||
      live.interruptibleWaits.size > 0 ||
      live.activity.current(live.thread) !== null ||
      hasBlockingThreadEntryForModelWait(live.thread)
    )
  }

  /** Clears the per-turn silent model-wait timer. */
  disarmModelWait(turn: Turn | null): void {
    if (!turn) return
    if (turn.modelWaitTimer !== null) {
      clearTimeout(turn.modelWaitTimer)
      turn.modelWaitTimer = null
    }
    turn.modelWaitDueAt = 0
  }

  /** Applies an ephemeral `modelWait` update when changed; returns true if the visible state changed. */
  setModelWait(
    live: Live,
    next: TurnWaitState | null,
    options?: { deferTouch?: boolean },
  ): boolean {
    const prev = live.thread.session.modelWait ?? null
    if (sameTurnWait(prev, next)) return false
    this.core.update(live, { modelWait: next })
    if (!options?.deferTouch) this.core.touch(live.id)
    return true
  }

  /** Lazily arms the silence timer that surfaces `waiting_model` after `timings.modelWaitMs`. */
  armModelWait(live: Live, turn: Turn): void {
    const thresholdMs = this.core.timings.modelWaitMs
    if (
      this.core.stopped ||
      live.closing ||
      live.removing ||
      turn.ended ||
      live.turn !== turn ||
      turn.cancelRequested ||
      !turn.promptDispatched ||
      !Number.isFinite(thresholdMs) ||
      thresholdMs <= 0
    ) {
      this.disarmModelWait(turn)
      return
    }
    if (this.isBlockedFromModelWait(live)) {
      this.disarmModelWait(turn)
      return
    }
    const now = this.core.now()
    const dueAt = turn.lastActivityAt + thresholdMs
    const remaining = Math.max(0, dueAt - now)
    // Keep an existing earlier timer so high-frequency streaming chunks never churn setTimeout.
    if (turn.modelWaitTimer !== null && turn.modelWaitDueAt <= dueAt) return
    this.disarmModelWait(turn)
    turn.modelWaitDueAt = now + remaining
    const timer = setTimeout(() => {
      if (turn.modelWaitTimer !== timer) return
      turn.modelWaitTimer = null
      turn.modelWaitDueAt = 0
      if (
        this.core.stopped ||
        live.closing ||
        live.removing ||
        turn.ended ||
        live.turn !== turn ||
        turn.cancelRequested ||
        !turn.promptDispatched
      ) {
        return
      }
      if (this.isBlockedFromModelWait(live)) return
      const currentNow = this.core.now()
      const left = turn.lastActivityAt + this.core.timings.modelWaitMs - currentNow
      if (left > 0) {
        this.armModelWait(live, turn)
        return
      }
      const existing = live.thread.session.modelWait ?? null
      const next: TurnWaitState = existing
        ? { ...existing, since: existing.since || turn.lastActivityAt }
        : turn.lastOutputAt !== null
          ? { since: turn.lastOutputAt, responded: true }
          : { since: turn.lastActivityAt }
      this.setModelWait(live, next)
    }, remaining)
    timer.unref?.()
    turn.modelWaitTimer = timer
  }

  /** Records substantive model/tool activity, clears any active `modelWait`, and re-arms silence tracking when idle-between-steps. */
  noteModelActivity(
    live: Live,
    turn: Turn | null,
    options?: {
      deferTouch?: boolean
      skipBotWorkNotify?: boolean
      /** What the activity was; without it, the next response has yet to start. */
      step?: ResponseStep | null
    },
  ): boolean {
    if (!turn || turn.ended || live.turn !== turn) return false
    this.parts.runningTurns.given(turn)
    turn.lastActivityAt = this.core.now()
    if (options?.step === 'output') turn.lastOutputAt = turn.lastActivityAt
    else if (options?.step !== null) turn.lastOutputAt = null
    const cleared = this.setModelWait(live, null, options)
    if (this.isBlockedFromModelWait(live)) {
      this.disarmModelWait(turn)
    } else {
      this.armModelWait(live, turn)
    }
    if (options?.skipBotWorkNotify !== true && live.record.origin === 'bot_work') {
      this.deps.onBotWorkActivity?.(live.id, 'activity')
    }
    return cleared
  }

  /** Surfaces an upstream model retry/timeout event onto `SessionView.modelWait` and `SessionSummary`. */
  recordModelRetry(live: Live, effect: Extract<MapperEffect, { kind: 'modelRetry' }>): void {
    const turn = live.turn
    if (
      live.replaying ||
      !turn ||
      turn.ended ||
      turn.cancelRequested ||
      !turn.promptDispatched ||
      this.isBlockedFromModelWait(live)
    ) {
      return
    }
    if (effect.observedAt !== undefined && effect.observedAt < turn.lastActivityAt - 2_000) {
      return
    }
    const prev = live.thread.session.modelWait ?? null
    const attempt =
      effect.attempt !== undefined && Number.isInteger(effect.attempt) && effect.attempt > 0
        ? effect.attempt
        : prev?.attempt !== undefined
          ? prev.attempt + 1
          : 1
    const maxAttempts =
      effect.maxAttempts !== undefined &&
      Number.isInteger(effect.maxAttempts) &&
      effect.maxAttempts > 0
        ? effect.maxAttempts
        : undefined
    const cleanedError = effect.error ? sanitizeModelRetryError(effect.error) : ''
    const nextRetryAt =
      effect.nextRetryAt !== undefined &&
      Number.isFinite(effect.nextRetryAt) &&
      effect.nextRetryAt > this.core.now()
        ? Math.round(effect.nextRetryAt)
        : undefined
    const next: TurnWaitState = {
      since: prev?.since ?? turn.lastActivityAt,
      attempt,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(cleanedError ? { error: cleanedError } : {}),
      ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
    }
    this.disarmModelWait(turn)
    this.setModelWait(live, next)
  }

  /** 记录当前回合已产生真实流式输出、工具调用或交互审批活动，并立即解除静默超时监控。 */
  noteTurnStreamActivity(turn: Turn | null): void {
    const state = turn?.silentStall
    if (!state) return
    state.active = true
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
  }

  /** 清理静默超时计时器（保留 `retries` 与状态，供回合内切换尝试或收尾使用）。 */
  disarmSilentStallTimer(turn: Turn): void {
    const state = turn.silentStall
    if (!state?.timer) return
    clearTimeout(state.timer)
    state.timer = null
  }

  /** 彻底解除当前回合的静默超时监控并清理计时器，防止取消/关闭/用户接管后残留触发。 */
  disarmSilentStall(turn: Turn): void {
    const state = turn.silentStall
    if (!state) return
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    state.active = true
    state.onStall = null
  }

  /** 构造 Bot 工作汇报静默超时并重试失败后的标准化可重试错误。 */
  botReportStallError(live: Live): BotReportStallError {
    const agent = this.deps.agents.name(live.record.agentId)
    return new BotReportStallError(
      t('notice.botReportStalled.title', { agent }),
      t('notice.botReportStalled.description'),
    )
  }

  /**
   * 取消已命中静默超时的底层请求并在支持时释放僵死会话连接，确保不留幽灵事件或重复通知。
   * 若会话仍有后台工作或不支持 `closeSession`/`resume`，则仅取消当前请求并按需登记 `unansweredCancel`。
   */
  async abortStalledAttempt(
    live: Live,
    turn: Turn,
    connection: AgentConnection,
    sending: Promise<PromptResult>,
  ): Promise<{ settled: boolean; detached: boolean }> {
    const sendingSettled = sending.then(
      () => true,
      () => true,
    )
    let settled = false
    if (live.connection === connection && !connection.isClosed) {
      void connection.cancel(live.record.acpSessionId).catch(() => {})
      let cancelTimer: ReturnType<typeof setTimeout> | null = null
      let onTurnEnded: (() => void) | null = null
      try {
        const waitEnded = new Promise<boolean>((resolve) => {
          onTurnEnded = () => resolve(false)
          turn.ends.push(onTurnEnded)
        })
        const waitTimeout = new Promise<boolean>((resolve) => {
          cancelTimer = setTimeout(() => resolve(false), this.core.timings.cancelFallbackMs)
          cancelTimer.unref?.()
        })
        settled = await Promise.race([sendingSettled, waitEnded, waitTimeout])
      } finally {
        if (cancelTimer) clearTimeout(cancelTimer)
        if (onTurnEnded) {
          const idx = turn.ends.indexOf(onTurnEnded)
          if (idx >= 0) turn.ends.splice(idx, 1)
        }
      }
    }
    if (turn.ended || live.turn !== turn || live.closing || live.removing || turn.cancelRequested) {
      return { settled, detached: live.connection === null }
    }
    const runtime = this.deps.agents.runtime(live.record.agentId)
    const canDetach =
      live.connection === connection &&
      runtime?.init.capabilities.closeSession === true &&
      this.parts.failures.canReopen(live) &&
      !live.background &&
      live.scheduled === 0 &&
      this.parts.activity.workingSubagents(live).length === 0
    if (canDetach) {
      await this.parts.failures.detachStale(live)
      return { settled, detached: true }
    }
    if (!settled) {
      live.unansweredCancel = turn
    }
    return { settled, detached: false }
  }

  /** Whether the session has active background commands, timers, or running subagents. */
  hasRealBackgroundWork(live: Live): boolean {
    return (
      live.background ||
      live.scheduled > 0 ||
      this.parts.activity.workingSubagents(live).length > 0 ||
      (live.thread.session.background?.some((task) => task.status === 'running') ?? false)
    )
  }

  /**
   * Whether the active turn currently has non-sleep tool calls or compaction in flight, which must
   * not be interrupted to deliver a queued workflow handoff.
   */
  private hasActiveNonSleepWork(live: Live): boolean {
    if (!live.turn || live.turn.ended) return false
    const runningOn = callsRunningOn(live.thread.session)
    for (const entry of this.parts.turns.turnEntries(live, live.turn)) {
      if (entry.kind === 'compaction' && entry.status === 'in_progress') return true
      if (
        entry.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress') &&
        !runningOn.has(entry.id) &&
        !live.interruptibleWaits.has(entry.id) &&
        !isSleepToolEntry(entry) &&
        // An answered user-input question keeps `status: 'pending'` until turn end because Codex
        // sends no item/completed for it; once settled it is no longer active tool work.
        !(
          entry.question !== undefined &&
          entry.permission === null &&
          entry.permissionResult !== null
        )
      ) {
        return true
      }
    }
    return false
  }

  /** Whether the running turn is in an interruptible wait (sleep tool or background wait). */
  private hasInterruptibleWait(live: Live): boolean {
    if (live.thread.session.waitingBackground === true) return true
    if (live.interruptibleWaits.size > 0) return true
    if (!live.turn || live.turn.ended) return false
    return this.parts.turns.turnEntries(live, live.turn).some((entry) => isSleepToolEntry(entry))
  }

  /**
   * Whether a workflow handoff may wake the running turn now: the turn is active, no blocking user
   * card is open, an interruptible wait is active, and no non-sleep work runs alongside it.
   */
  canWakeInterruptible(live: Live): boolean {
    return (
      !live.autoSteering &&
      !live.wakingInterruptible &&
      !live.deliveringInterSession &&
      live.thread.session.status === 'running' &&
      live.turn !== null &&
      !live.turn.ended &&
      live.connection !== null &&
      this.parts.compact.blockingWaitingCount(live) === 0 &&
      this.hasInterruptibleWait(live) &&
      !this.hasActiveNonSleepWork(live)
    )
  }

  /** Closes the active reply segment with an `end_turn` marker before idling on background work. */
  emitWaitingTurnEnd(live: Live, turn: Turn, now: number): void {
    if (turn.settledByWait || !turn.hadOutput) return
    turn.settledByWait = true
    const id = this.core.nextId(live)
    turn.waitingTurnEndId = id
    this.core.emit(live, [segmentEnd(live, turn, id, now)])
  }

  /**
   * Whether `live` still has actively working Swarm workers, running subagents, or non-daemon
   * background tasks expected to finish and report back before the user reviews the reply.
   */
  private hasActiveBackgroundWorkForWait(live: Live): boolean {
    const hasSwarm = Boolean(live.thread.session.swarm)
    if (
      live.thread.session.swarm?.members.some(
        (member) => member.role !== 'coordinator' && member.state === 'working',
      )
    ) {
      return true
    }
    if (this.parts.activity.workingSubagents(live).length > 0) return true
    let listedDaemonScheduled = 0
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.daemon === true || task.schedule?.daemon === true) {
        if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') {
          listedDaemonScheduled++
        }
        continue
      }
      // Once all Swarm workers are idle, an unscheduled shell process (such as a preview dev server)
      // should not suppress the coordinator's delivery notification.
      if (hasSwarm && task.kind === 'shell' && !task.schedule) continue
      return true
    }
    return live.scheduled > listedDaemonScheduled
  }

  /** Emits the `turn-ended` attention event matching `endTurn` formatting and sound routing. */
  emitTurnEndedAttention(
    live: Live,
    stopReason: StopReason,
    reply: string | null,
    changed: number,
  ): void {
    const text = reply ?? turnEndText(stopReason)
    const soundScenario = turnEndedSoundScenario(live.record.origin, live.record.startedBy)
    const backgroundTasks = backgroundTaskCount(this.parts.activity.stillRunning(live))
    const attentionMeta =
      changed > 0 || backgroundTasks > 0 || soundScenario
        ? {
            ...(changed > 0 ? { changedFiles: changed } : {}),
            ...(backgroundTasks > 0 ? { backgroundTasks } : {}),
            ...(soundScenario ? { soundScenario } : {}),
          }
        : undefined
    this.deps.events.attention(
      live.id,
      'turn-ended',
      // With work left in the background the session is not done, and every surface shows this title.
      stopReason === 'end_turn' && backgroundTasks === 0
        ? t('attention.done', { title: this.core.titleOf(live) })
        : this.core.titleOf(live),
      changed > 0 ? t('attention.withChanges', { text, count: changed }) : text,
      undefined,
      undefined,
      attentionMeta,
    )
  }

  /** Updates whether this running turn is idle waiting on background tasks, sub-agents, or timers. */
  setWaitingBackground(live: Live, waiting: boolean): void {
    if (waiting) {
      if (
        !live.turn ||
        live.turn.ended ||
        live.thread.session.status !== 'running' ||
        this.parts.compact.blockingWaitingCount(live) > 0
      ) {
        return
      }
      this.parts.turns.closeStreamingEntries(live)
    }
    if ((live.thread.session.waitingBackground === true) === waiting) return
    const now = this.core.now()
    if (waiting) {
      const turn = live.turn && !live.turn.ended ? live.turn : null
      const hadSegmentOutput = turn?.hadOutput === true
      const hadAutoCompact = turn?.autoCompact !== undefined
      if (turn) {
        if (hadSegmentOutput) this.emitWaitingTurnEnd(live, turn, now)
        if (turn.autoCompact) turn.autoCompact = undefined
        this.disarmModelWait(turn)
      }
      this.core.update(live, {
        waitingBackground: true,
        modelWait: null,
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
      const hasImmediateFollowUp =
        live.pendingInterSession.length > 0 ||
        (!live.thread.session.queuePaused &&
          live.thread.session.queue.length > 0 &&
          this.parts.queue.canAutoSteer(live))
      const reply =
        turn !== null &&
        !turn.notifiedByWait &&
        hadSegmentOutput &&
        !hadAutoCompact &&
        !hasImmediateFollowUp &&
        live.record.origin !== 'subagent' &&
        live.record.origin !== 'routine' &&
        live.record.origin !== 'task' &&
        !this.hasActiveBackgroundWorkForWait(live)
          ? replySummary(live.thread)
          : null
      let suppressTurnEndUnread = false
      if (reply !== null && turn !== null) {
        turn.notifiedByWait = true
        const nowWaiting =
          this.parts.botAccess.waitingCountOf(live, now) +
            (this.deps.cards?.waiting(live.id) ?? 0) >
          0
        suppressTurnEndUnread =
          turn.markReadOnEnd === true &&
          !nowWaiting &&
          !live.thread.session.error &&
          live.thread.session.status !== 'failed'
        if (this.parts.viewers.inFrontForUnread(live.id, live.sender) || suppressTurnEndUnread) {
          live.record.lastViewedAt = Math.max(
            now,
            live.thread.session.updatedAt,
            live.record.updatedAt,
          )
          live.unread = false
        } else {
          live.unread = true
        }
      }
      this.core.persist(live)
      this.core.touch(live.id)
      this.parts.recovery.syncRunningSnapshot()
      this.deps.agents.sessionActivityChanged?.(live.record.agentId)
      if (reply !== null) {
        if (suppressTurnEndUnread) this.deps.events.seen(live.id)
        else this.emitTurnEndedAttention(live, 'end_turn', reply, changedFiles(live.thread))
      }
      if (this.parts.interSession.shouldPrioritizeUserQueueOverInterSession(live)) {
        void this.drainWaitingQueue(live)
      } else if (live.pendingInterSession.length > 0) {
        this.parts.interSession.scheduleInterSessionDelivery(live, true)
      } else {
        void this.drainWaitingQueue(live)
      }
      return
    }
    // While auto-steering a follow-up out of waitingBackground, let `tryAutoSteer` / `steerItem`
    // emit the new user entry and clear `waitingBackground` in the same patch batch so clients
    // never see a running frame before the user message arrives.
    if (live.autoSteering || live.deliveringInterSession) return
    const activeTurn = live.turn !== null && !live.turn.ended
    if (activeTurn && live.turn) {
      live.turn.segmentStartedAt = now
      live.turn.settledByWait = false
      live.turn.notifiedByWait = false
      live.turn.waitingTurnEndId = null
      live.turn.hadOutput = false
    }
    this.core.update(live, {
      waitingBackground: false,
      modelWait: null,
      turnStartedAt: activeTurn ? now : null,
      turnStartUsed: activeTurn ? knownUsed(live.thread.session.usage) : null,
      updatedAt: now,
    })
    if (activeTurn && live.turn) {
      this.noteModelActivity(live, live.turn)
    }
    if (!activeTurn) {
      for (const desc of this.core.descendants(live.id, 'subagent')) {
        const child = this.core.live.get(desc.id)
        if (child) this.parts.subagents.scheduleSubagentUnload(child)
      }
    }
    this.core.touch(live.id)
    this.parts.recovery.syncRunningSnapshot()
  }

  /**
   * Steers the oldest queued message into a turn that is idle waiting on background work so
   * follow-ups are not trapped behind an open prompt.
   */
  async drainWaitingQueue(live: Live): Promise<void> {
    if (live.autoSteering || !this.parts.queue.canAutoSteer(live)) return
    const { queue, queuePaused } = live.thread.session
    if (queuePaused || queue.length === 0) return
    // Drop Kettu's own messages that are no longer due, mirroring drainQueue.
    this.parts.queue.dropStaleKettuPrefix(live)
    const next = live.thread.session.queue[0]
    if (!next) return
    if (!isCompactCommand(next.content) && isContextWindowFull(live.thread.session.usage)) {
      if (this.parts.compact.canAutoCompact(live)) {
        live.autoSteering = true
        try {
          const outcome = await this.parts.compact.steerAutoCompact(live)
          if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
            this.parts.compact.startAutoCompact(live)
          }
        } catch (error) {
          this.parts.compact.settleWedgedOverflowWait(live, error, true)
        } finally {
          live.autoSteering = false
          this.parts.interSession.maybeResumeInterSessionDelivery(live)
        }
        return
      }
      if (!this.hasRealBackgroundWork(live)) {
        this.parts.compact.settleWedgedOverflowWait(live, null, live.contextOverflowCompactTried)
      } else {
        this.parts.queue.pauseQueue(live)
        this.parts.compact.emitContextOverflowNotice(live, {
          compactFailed: live.contextOverflowCompactTried,
        })
        this.core.persist(live)
        this.core.touch(live.id)
      }
      return
    }
    live.autoSteering = true
    try {
      await this.parts.queue.steerItem(live, next.id)
    } catch (error) {
      if (isContextOverflowError(error)) {
        if (this.parts.compact.canAutoCompact(live)) {
          try {
            const outcome = await this.parts.compact.steerAutoCompact(live)
            if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
              this.parts.compact.startAutoCompact(live)
            }
          } catch (compactError) {
            this.parts.compact.settleWedgedOverflowWait(live, compactError, true)
          }
        } else {
          this.parts.compact.settleWedgedOverflowWait(live, error, live.contextOverflowCompactTried)
        }
        return
      }
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept queued message while waiting on background work: ${String(error)}`,
      )
    } finally {
      live.autoSteering = false
      this.parts.interSession.maybeResumeInterSessionDelivery(live)
    }
  }

  /** Resolves the active Codex model selected on `live` (provider model wins over config/record). */
  activeCodexModelOf(live: Live): string | null {
    const fromProvider = live.record.provider?.model?.trim()
    if (fromProvider) return fromProvider
    const fromConfig = modelOf(live.thread.session.config)?.trim()
    if (fromConfig) return fromConfig
    const fromRecord = live.record.model?.trim()
    return fromRecord || null
  }

  /** Scans only the current turn's compaction entries to tell incomplete from completed compaction. */
  currentTurnCompactionState(live: Live, turn: Turn): { incomplete: boolean; completed: boolean } {
    let incomplete = false
    let completed = false
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const id = live.thread.order[i]!
      if (turn.entryId !== null && id === turn.entryId) break
      const entry = live.thread.byId[id]
      if (!entry) continue
      if (turn.entryId === null && (entry.kind === 'turn_end' || entry.kind === 'user')) break
      if (entry.kind === 'compaction') {
        if (entry.status === 'completed') completed = true
        else incomplete = true
      }
    }
    return { incomplete, completed }
  }
}
