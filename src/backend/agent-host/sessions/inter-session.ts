// Messages and reports sessions send each other. They wait in a channel of their own, beside the
// user's queue and not held by its pause, and reach a session as a new turn or steered into the
// running one. Reports that arrive together go as one.

import { PRODUCT_NAME } from '@shared/product'
import {
  samePendingInterSessionTasks,
  stripLegacyBotContext,
  summarizePendingInterSessionContent,
  toPendingInterSessionTasks,
  type FromSession,
  type PendingInterSessionTask,
  type QueuedPrompt,
  type ThreadEntry,
  type ThreadState,
  type UserContent,
  type InterSessionKind,
  sessionReportFrom,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import type { PromptBlock } from '../connection'
import { isContextOverflowError, isContextWindowFull } from '../turns/context-overflow'
import { HostError, invalidParams, notFound } from '../errors'
import { currentLocale, t } from '../i18n'
import { sanitizedTitle } from '../small-model/session-titles'
import { combineReportTexts, type ToolDelivery } from '../session-tools'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { canSend } from './agent-tasks'
import { knownUsed } from './usage-values'
import { notQueued, steerRequeueContent } from './prompt-queue'
import { busyError } from './notices'
import { mayShareTurn } from './outside-turns'
import { droppedNotice } from './bot-turn-plan'
import { harnessOf } from '@shared/agents'

export class InterSessionMessages {
  /** The messages on their way into a running turn, which nobody can take back any more. */
  private readonly steering = new Set<string>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'attachments' | 'diagnostics'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'botContext'
      | 'botCopies'
      | 'botEntries'
      | 'botLevels'
      | 'botSessions'
      | 'cancel'
      | 'compact'
      | 'followedBrowser'
      | 'outsideTurns'
      | 'plans'
      | 'prompts'
      | 'queue'
      | 'recovery'
      | 'refresh'
      | 'release'
      | 'removal'
      | 'reports'
      | 'startTool'
      | 'subagents'
      | 'suggestions'
      | 'summaries'
      | 'switching'
      | 'toolSessions'
      | 'turns'
      | 'waits'
      | 'worktrees'
    >,
  ) {}

  /** Returns a shallow copy of pending inter-session messages/reports for diagnostics and tests. */
  pendingInterSessionOf(sessionId: string): readonly QueuedPrompt[] {
    const live = this.core.live.get(sessionId)
    if (live) return [...live.pendingInterSession]
    return [...(this.core.records.get(sessionId)?.pendingInterSession ?? [])]
  }

  /** Projects queued inter-session items into read-only task previews for SessionView. */
  pendingInterSessionTasksFor(
    items: readonly QueuedPrompt[] | undefined,
  ): PendingInterSessionTask[] {
    if (!items || items.length === 0) return []
    return toPendingInterSessionTasks(items, (sessionId) => {
      const live = this.core.live.get(sessionId)
      const record = live?.record ?? this.core.records.get(sessionId)
      if (!record) return null
      return sanitizedTitle(live?.thread.session.title ?? record.title)
    })
  }

  /** Emits a live `session.update` patch whenever the read-only pending task list changes. */
  syncPendingInterSessionView(live: Live): void {
    const next = this.pendingInterSessionTasksFor(live.pendingInterSession)
    if (samePendingInterSessionTasks(live.thread.session.pendingInterSession, next)) return
    this.core.update(live, { pendingInterSession: next })
  }

  /**
   * Classifies a stored user entry for retry replay:
   * - `'notification'` for passive completion reports, handoff reports, and session-attributed events
   * - `'directive'` for inter-session follow-up instructions (e.g. `send_message`) after round 1
   * - `false` for human prompts, Kettu event markers without a sender session, and a child's initial prompt
   */
  interSessionKindOfEntry(thread: ThreadState, entry: ThreadEntry): false | InterSessionKind {
    if (entry.kind !== 'user' || !entry.from) return false
    if (entry.from.ended !== undefined || entry.from.handoff !== undefined) return 'notification'
    if (entry.from.event !== undefined) {
      // Kettu-authored event markers (resumes, retries, decisions) carry no sender session.
      return entry.from.sessionId === '' ? false : 'notification'
    }
    if (sessionReportFrom(entry) !== null) return 'notification'
    const firstUserId = thread.order.find((id) => thread.byId[id]?.kind === 'user')
    return entry.id === firstUserId ? false : 'directive'
  }

  /** Resolves explicit or inferred inter-session delivery semantics for a queued item. */
  interSessionKindOfItem(item: QueuedPrompt): InterSessionKind {
    if (item.interSessionKind) return item.interSessionKind
    if (
      item.from?.ended !== undefined ||
      item.from?.handoff !== undefined ||
      item.from?.event !== undefined ||
      sessionReportFrom(item) !== null
    ) {
      return 'notification'
    }
    return 'directive'
  }

  /** Resolves inter-session delivery semantics for a coalesced batch. */
  private interSessionKindOfBatch(batch: readonly QueuedPrompt[]): InterSessionKind {
    return batch.some((item) => this.interSessionKindOfItem(item) === 'notification')
      ? 'notification'
      : 'directive'
  }

  /** Whether the running turn currently has an active context compaction entry. */
  hasActiveCompaction(live: Live): boolean {
    if (!live.turn || live.turn.ended) return false
    return this.parts.turns
      .turnEntries(live, live.turn)
      .some((entry) => entry.kind === 'compaction' && entry.status === 'in_progress')
  }

  /**
   * Whether an inter-session message or report can be steered directly into the active turn
   * without blocking on user queue state (`queuePaused` or queued user drafts) and without
   * colliding with pending blocking approvals or context compaction.
   */
  canSteerInterSession(live: Live): boolean {
    return (
      !this.core.stopped &&
      !live.closing &&
      !live.removing &&
      !live.autoSteering &&
      !live.wakingInterruptible &&
      !live.deliveringInterSession &&
      !this.parts.switching.hasActiveTransition(live) &&
      !this.parts.switching.isTeardownPending(live.id) &&
      live.thread.session.status === 'running' &&
      live.turn !== null &&
      !live.turn.ended &&
      // A message that stops the turn starts the next one; it must not join the one it stops.
      !(live.turn.cancelRequested && live.sendNextInterSession) &&
      live.turn.promptDispatched === true &&
      !live.turn.autoCompact &&
      live.connection !== null &&
      this.parts.compact.blockingWaitingCount(live) === 0 &&
      !this.hasActiveCompaction(live) &&
      !this.parts.botLevels.isChatAboveCeiling(live) &&
      this.deps.agents.has(live.record.agentId) &&
      !this.deps.agents.isDisabled(live.record.agentId) &&
      this.deps.agents.status(live.record.agentId).capabilities.steering
    )
  }

  /** Whether a queued prompt is an automatic child/subtask completion report. */
  isAutoReportItem(item: QueuedPrompt | undefined): boolean {
    return item?.from?.ended !== undefined
  }

  /** Whether the user's composer queue has an unpaused, runnable prompt waiting. */
  hasRunnableUserQueue(live: Live): boolean {
    const { queue, queuePaused } = live.thread.session
    if (queuePaused || queue.length === 0) return false
    return queue.some((item) => live.kettuQueued.get(item.id)?.due?.() !== false)
  }

  /**
   * User-initiated queued prompts take priority over automatic completion reports buffered in
   * `pendingInterSession`, while explicit caller `send_message` tasks keep FIFO priority.
   */
  shouldPrioritizeUserQueueOverInterSession(live: Live): boolean {
    return this.hasRunnableUserQueue(live) && this.isAutoReportItem(live.pendingInterSession[0])
  }

  /** Drains the next waiting turn after a normal turn end, prioritizing user prompts over auto-reports. */
  drainNextAfterTurn(live: Live): void {
    if (this.shouldPrioritizeUserQueueOverInterSession(live)) {
      this.parts.queue.drainQueue(live, false)
      if (canSend(live.thread.session.status)) this.drainInterSessionSync(live)
      return
    }
    if (!this.drainInterSessionSync(live)) this.parts.queue.drainQueue(live, false)
  }

  /**
   * Takes the next batch from `pendingInterSession`: consecutive child-session completion reports
   * (`from.ended`) are coalesced into one batch so N parallel children wake the caller in a single
   * model turn/steer, while explicit `send_message` prompts are delivered individually in FIFO order.
   */
  private takeInterSessionBatch(live: Live): QueuedPrompt[] {
    const pending = live.pendingInterSession
    if (pending.length === 0) return []
    const first = pending[0]!
    if (!first.from?.ended) return [first]
    const batch: QueuedPrompt[] = []
    for (const item of pending) {
      if (!item.from?.ended || !mayShareTurn(live.record, first, item)) break
      batch.push(item)
    }
    return batch
  }

  /** Builds the wire prompt sent to the agent for an inter-session batch. */
  private interSessionWireContent(batch: readonly QueuedPrompt[]): UserContent[] {
    if (batch.length === 1) return batch[0]!.content
    const texts = batch.map((item) =>
      item.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
        .trim(),
    )
    return [{ type: 'text', text: combineReportTexts(texts) }]
  }

  /** Appends (or prepends) an item to the independent inter-session channel and persists it. */
  enqueueInterSession(live: Live, queued: QueuedPrompt, front = false): void {
    const item = queued.from
      ? { ...queued, from: this.parts.botSessions.withOrigin(queued.from) }
      : queued
    live.pendingInterSession = front
      ? [item, ...live.pendingInterSession]
      : [...live.pendingInterSession, item]
    this.syncPendingInterSessionView(live)
    this.core.persist(live)
    this.core.touch(live.id)
  }

  /** Schedules delivery of pending inter-session items with short micro-batch coalescing. */
  scheduleInterSessionDelivery(live: Live, immediate = false): void {
    if (
      this.core.stopped ||
      live.closing ||
      live.removing ||
      live.pendingInterSession.length === 0
    ) {
      return
    }
    if (immediate) {
      if (live.interSessionTimer) {
        clearTimeout(live.interSessionTimer)
        live.interSessionTimer = null
      }
      queueMicrotask(() => {
        void this.flushInterSession(live)
      })
      return
    }
    if (live.interSessionTimer) return
    const delayMs = canSend(live.thread.session.status) ? 25 : 80
    live.interSessionTimer = setTimeout(() => {
      live.interSessionTimer = null
      void this.flushInterSession(live)
    }, delayMs)
    live.interSessionTimer.unref?.()
    this.parts.release.refreshRelease(live)
  }

  /**
   * Starts a new turn from the next pending inter-session batch when the session is idle,
   * independent of `queuePaused` or user-queued prompts. Returns true if a turn was started.
   */
  drainInterSessionSync(live: Live): boolean {
    if (
      this.core.stopped ||
      this.parts.worktrees.runsHeld() ||
      this.parts.refresh.restartHoldsTurns(live) ||
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      live.applyingPendingSwitch !== null ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(live.id) ||
      live.deliveringInterSession ||
      live.pendingInterSession.length === 0 ||
      !this.deps.agents.has(live.record.agentId) ||
      this.deps.agents.isDisabled(live.record.agentId) ||
      !canSend(live.thread.session.status) ||
      this.parts.worktrees.waitsForWorktree(live)
    ) {
      return false
    }
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    if (this.parts.botLevels.isChatAboveCeiling(live)) {
      void this.parts.botLevels.capChatThenDeliver(live)
      return false
    }
    const batch = this.takeInterSessionBatch(live)
    if (batch.length === 0 || this.parts.outsideTurns.waitsForHelpers(live, batch[0]!)) return false
    if (isContextWindowFull(live.thread.session.usage) && this.parts.compact.canAutoCompact(live)) {
      this.parts.compact.startAutoCompact(live, { chosenInterSession: true })
      return true
    }
    const batchIds = new Set(batch.map((item) => item.id))
    const bot = batch[0]!.from?.bot
    // A Bot's own read-only (`bot_private`) work session already runs under the Bot's own scope;
    // carrying `from.bot` for attribution must not trigger user-session mode clamping.
    const needsBotClamp =
      bot !== undefined &&
      this.parts.outsideTurns.levelFor(live, batch[0]!) === null &&
      !(
        live.record.origin === 'bot_work' &&
        live.record.bot?.botId === bot.id &&
        this.parts.botSessions.isBotWorkReadOnly(live.id)
      )
    const plan = needsBotClamp
      ? this.parts.startTool.botTurnPlan(live, bot.level, batch[0]!.from?.outside === true)
      : null
    if (needsBotClamp ? plan === null : this.parts.outsideTurns.refuses(live, batch[0]!)) {
      // The agent or its modes changed since the Bot sent it: nothing can hold it to its level.
      live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
      this.syncPendingInterSessionView(live)
      this.core.persist(live)
      this.deps.diagnostics.log(
        'warn',
        `Dropped a Bot's message to session ${live.id}: its agent has no mode narrow enough.`,
      )
      for (const item of batch) this.parts.botSessions.noteDroppedCall(live, item)
      const notice = droppedNotice(batch, this.deps.agents.name(live.record.agentId))
      if (notice) void this.parts.botEntries.addBotNotice(live.id, notice)
      const started = this.drainInterSessionSync(live)
      if (!started) this.core.touch(live.id)
      return started
    }
    live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
    this.syncPendingInterSessionView(live)
    if (plan && plan.mode !== null) {
      live.deliveringInterSession = true
      this.core.persist(live)
      void this.parts.startTool.startBotTurn(live, batch[0]!, plan)
      return true
    }
    live.used = true
    live.userTurn = false
    live.channelTurn = false
    this.parts.botSessions.noteTurnOrigin(
      live,
      batch.map((item) => ({ ...item, own: false })),
    )
    const now = this.core.now()
    const sent = batch.map((item) => ({
      item,
      entryId: this.parts.prompts.addPrompt(
        live,
        item.content,
        now,
        item.from,
        undefined,
        undefined,
        item.kettu,
        undefined,
        undefined,
        { deferTouch: true },
      ),
    }))
    const wireContent = this.interSessionWireContent(batch)
    const interSessionKind = this.interSessionKindOfBatch(batch)
    this.core.persist(live)
    this.parts.turns.startTurn(live, wireContent, now, sent.at(-1)!.entryId, null, interSessionKind)
    if (live.turn) Object.assign(live.turn, { took: [...batchIds], batch: sent })
    this.parts.recovery.syncRunningSnapshot()
    return true
  }

  /**
   * Waits for a steer's answer, but not for long once its turn has ended: an agent that hangs may
   * never answer, and the delivery lock its caller holds would keep every later message queued.
   */
  async steerUntilTurnEnds(
    turn: Turn,
    sent: Promise<'injected' | 'promptRequired'>,
  ): Promise<'injected' | 'promptRequired'> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onTurnEnded = (): void => {}
    const abandoned = new Promise<'promptRequired'>((resolve) => {
      onTurnEnded = () => {
        timer = setTimeout(() => resolve('promptRequired'), this.core.timings.steerSettleMs)
        timer.unref?.()
      }
    })
    turn.ends.push(onTurnEnded)
    try {
      return await Promise.race([sent, abandoned])
    } finally {
      clearTimeout(timer)
      const index = turn.ends.indexOf(onTurnEnded)
      if (index >= 0) turn.ends.splice(index, 1)
    }
  }

  /**
   * Steers an inter-session batch directly into a running turn. Keeps each report/message as its
   * own thread entry while sending a single coalesced wire prompt, and never skips user questions.
   */
  private async steerInterSessionBatch(
    live: Live,
    batch: readonly QueuedPrompt[],
  ): Promise<'injected' | 'promptRequired'> {
    for (const { id } of batch) this.steering.add(id)
    try {
      return await this.steerBatch(live, batch)
    } finally {
      for (const { id } of batch) this.steering.delete(id)
    }
  }

  private async steerBatch(
    live: Live,
    batch: readonly QueuedPrompt[],
  ): Promise<'injected' | 'promptRequired'> {
    if (!live.turn || live.turn.ended || !live.connection) return 'promptRequired'
    const fromWaiting = live.thread.session.waitingBackground === true
    const wireContent = this.interSessionWireContent(batch)
    const interSessionKind = this.interSessionKindOfBatch(batch)
    const resolved = await this.parts.prompts.resolveAttachments(live, wireContent)
    const botContext = this.parts.botContext.steerNeedsBotContext(live, resolved.wire)
      ? await this.parts.botContext.botMainContextFor(live.id, live.record)
      : null
    if (!(await this.parts.outsideTurns.join(live, batch[0]!))) return 'promptRequired'
    if (!live.turn || live.turn.ended || !live.connection) return 'promptRequired'
    // A question asked while this was prepared would take the report for its answer.
    if (this.parts.compact.blockingWaitingCount(live) > 0) return 'promptRequired'
    if (fromWaiting && !live.turn.settledByWait) {
      this.parts.waits.emitWaitingTurnEnd(live, live.turn, this.core.now())
    }
    const steerWire: PromptBlock[] = botContext
      ? [{ type: 'text', text: `${botContext}\n\n` }, ...resolved.wire]
      : resolved.wire
    const requeueContent = steerRequeueContent(resolved.shown)
    const outcome = await this.steerUntilTurnEnds(
      live.turn,
      live.connection.steer(live.record.acpSessionId, steerWire, {
        interSession: true,
        interSessionKind,
        ...(requeueContent ? { requeueContent } : {}),
      }),
    )
    if (outcome === 'promptRequired') return 'promptRequired'
    if (botContext) this.parts.botContext.botContextSent(live.id)
    const batchIds = new Set(batch.map((item) => item.id))
    live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
    this.syncPendingInterSessionView(live)
    const now = this.core.now()
    if (fromWaiting && live.turn && !live.turn.ended) {
      this.parts.subagents.recordTurnReportEntry(live, live.turn, live.turn.entryId)
    }
    let lastEntryId: string | null = null
    for (const item of batch) {
      const entry: ThreadEntry = {
        kind: 'user',
        id: this.core.nextId(live),
        content: item.content,
        at: now,
        ...(fromWaiting ? {} : { steered: true as const }),
        ...(item.from ? { from: item.from } : {}),
        ...(item.kettu ? { kettu: item.kettu } : {}),
      }
      this.core.emit(live, [{ op: 'entry.add', entry }])
      this.parts.prompts.keepOrigin(live, entry)
      lastEntryId = entry.id
      if (live.turn && !live.turn.ended) {
        this.parts.subagents.recordTurnReportEntry(live, live.turn, entry.id)
      }
    }
    this.parts.prompts.commitAttachments(live, resolved)
    if (resolved.ids.length > 0) void this.deps.attachments?.release(resolved.ids)
    live.interruptibleWaits.clear()
    // 人工或排队消息插话进当前轮次时，取消本轮结束保持已读的预约。
    if (live.turn && !live.turn.ended) live.turn.markReadOnEnd = false
    this.parts.botSessions.noteTurnOrigin(
      live,
      batch.map((item) => ({ ...item, own: false })),
      { joins: !fromWaiting },
    )
    if (fromWaiting && live.turn && !live.turn.ended) {
      live.turn.entryId = lastEntryId
      live.turn.content = wireContent
      live.turn.written = resolved.written
      live.turn.segmentStartedAt = now
      live.turn.settledByWait = false
      live.turn.notifiedByWait = false
      live.turn.waitingTurnEndId = null
      live.turn.hadOutput = false
      live.userTurn = false
      live.channelTurn = false
      if (this.parts.waits.isBotWakeupTurn(live, live.turn)) {
        this.parts.waits.armSilentStall(live, live.turn, undefined, { resetRetries: true })
      }
    }
    this.parts.suggestions.stopSuggesting(live.id)
    this.core.update(live, {
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
      ...(fromWaiting
        ? {
            waitingBackground: false,
            modelWait: null,
            turnStartedAt: now,
            turnStartUsed: knownUsed(live.thread.session.usage),
            updatedAt: now,
          }
        : live.thread.session.waitingBackground
          ? { waitingBackground: false, modelWait: null }
          : live.thread.session.modelWait
            ? { modelWait: null }
            : {}),
    })
    if (live.turn && !live.turn.ended) {
      this.parts.waits.noteModelActivity(live, live.turn, { deferTouch: true })
    }
    this.core.persist(live)
    this.core.touch(live.id)
    return 'injected'
  }

  /**
   * Whether OMP finished its reply and holds the prompt open only for background jobs. It refuses
   * to steer then, and only a new prompt wakes it. Other agents refuse as their turn is ending.
   */
  private isIdleOmpWait(live: Live): boolean {
    return (
      harnessOf(live.record.agentId) === 'omp' &&
      live.thread.session.status === 'running' &&
      live.thread.session.waitingBackground === true &&
      live.turn !== null &&
      !live.turn.ended &&
      !live.turn.cancelRequested &&
      this.parts.compact.blockingWaitingCount(live) === 0
    )
  }

  /** Ends OMP's held prompt, whose jobs run on, so the pending inter-session items go next. */
  private async endOmpWaitForInterSession(live: Live, item: QueuedPrompt): Promise<ToolDelivery> {
    const turn = live.turn
    if (turn) turn.endedFromWait = true
    const delivery = await this.interruptForInterSession(live, item, "a session's")
    if (turn && delivery.delivered !== 'interrupted') turn.endedFromWait = false
    return delivery
  }

  /**
   * Whether the message may go into the turn that runs. A Bot's never joins the user's; it waits
   * for a turn of its own.
   */
  private mayJoinTurn(live: Live, item: QueuedPrompt): boolean {
    const bot = item.from?.bot
    const waitsForOwnTurn =
      bot !== undefined &&
      this.parts.outsideTurns.levelFor(live, item) === null &&
      !(
        live.record.origin === 'bot_work' &&
        live.record.bot?.botId === bot.id &&
        this.parts.botSessions.isBotWorkReadOnly(live.id)
      )
    return !waitsForOwnTurn && this.parts.outsideTurns.mayJoin(live, item)
  }

  /** The waiting message the user sees as a row, or an error when it has gone. */
  private waitingTask(live: Live, itemId: string): QueuedPrompt {
    const item = live.pendingInterSession.find((pending) => pending.id === itemId)
    if (!item || this.steering.has(itemId) || toPendingInterSessionTasks([item]).length === 0) {
      throw notQueued()
    }
    return item
  }

  /** The user sends a waiting message ahead of the others: into the running turn, or after it. */
  async sendPendingNow(sessionId: string, itemId: string): Promise<void> {
    const live = await this.parts.release.revive(sessionId)
    const item = this.waitingTask(live, itemId)
    const waits = (): boolean => live.pendingInterSession.some((pending) => pending.id === itemId)
    live.pendingInterSession = [
      item,
      ...live.pendingInterSession.filter((pending) => pending.id !== itemId),
    ]
    this.syncPendingInterSessionView(live)
    this.core.persist(live)
    this.core.touch(live.id)
    if (canSend(live.thread.session.status)) {
      this.drainInterSessionSync(live)
      return
    }
    let reason: string | undefined
    if (this.canSteerInterSession(live) && this.mayJoinTurn(live, item)) {
      live.deliveringInterSession = true
      try {
        await this.steerInterSessionBatch(live, [item])
      } catch (error) {
        reason = (error as Error).message
      } finally {
        live.deliveringInterSession = false
      }
      if (!waits()) {
        if (live.pendingInterSession.length > 0) this.scheduleInterSessionDelivery(live)
        return
      }
    }
    await this.interruptForInterSession(live, item, "a session's", reason)
  }

  /**
   * The user takes a waiting message out, to drop it or to write it anew. The session that sent it
   * may wait for a report on it, so it is told that none will come.
   */
  async takePending(sessionId: string, itemId: string): Promise<{ text: string }> {
    const live = await this.parts.release.revive(sessionId)
    const item = this.waitingTask(live, itemId)
    live.pendingInterSession = live.pendingInterSession.filter(({ id }) => id !== itemId)
    this.parts.botSessions.noteDroppedCall(live, item)
    this.syncPendingInterSessionView(live)
    this.core.persist(live)
    this.core.touch(live.id)
    this.tellSenderTaken(live, item)
    const text = item.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
    return { text: stripLegacyBotContext(text).trim() }
  }

  private tellSenderTaken(live: Live, item: QueuedPrompt): void {
    const { from } = item
    // Another computer's sender hears of the session's turns from its own host.
    if (!from || from.report === false || from.hostId || from.plugin || from.bot) return
    if (from.sessionId === live.id || !this.core.has(from.sessionId)) return
    const title = this.parts.toolSessions.toolName(live.id)
    void this.parts.reports
      .deliverTaken(
        from.sessionId,
        `The user took your message to session ${live.id} out of its queue before it ran, so no ` +
          `report on it will come. The message was: ${summarizePendingInterSessionContent(item.content)}`,
        { sessionId: live.id, title, report: false },
      )
      .catch((error: unknown) =>
        this.deps.diagnostics.log(
          'warn',
          `Could not tell session ${from.sessionId} its message was taken: ${(error as Error).message}`,
        ),
      )
  }

  /** Flushes pending inter-session reports/messages via idle turn start or live steering. */
  private async flushInterSession(live: Live): Promise<void> {
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    if (
      this.core.stopped ||
      this.parts.refresh.restartHoldsTurns(live) ||
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(live.id) ||
      live.deliveringInterSession ||
      live.pendingInterSession.length === 0
    ) {
      return
    }
    if (this.shouldPrioritizeUserQueueOverInterSession(live)) {
      if (canSend(live.thread.session.status)) {
        this.parts.queue.drainQueue(live, false)
        if (!canSend(live.thread.session.status)) return
      } else {
        // Keep automatic completion reports buffered while a user prompt is queued to go next.
        return
      }
    }
    if (this.drainInterSessionSync(live)) return
    if (!this.canSteerInterSession(live)) return
    const batch = this.takeInterSessionBatch(live)
    if (batch.length === 0 || !this.mayJoinTurn(live, batch[0]!)) return
    live.deliveringInterSession = true
    let outcome: 'injected' | 'promptRequired' = 'promptRequired'
    try {
      outcome = await this.steerInterSessionBatch(live, batch)
    } catch (error) {
      if (isContextOverflowError(error)) {
        if (this.parts.compact.canAutoCompact(live)) {
          try {
            const compactOutcome = await this.parts.compact.steerAutoCompact(live)
            if (compactOutcome === 'promptRequired' && canSend(live.thread.session.status)) {
              this.parts.compact.startAutoCompact(live, { chosenInterSession: true })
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
        `Could not steer inter-session batch into ${live.id}: ${(error as Error).message}`,
      )
    } finally {
      live.deliveringInterSession = false
    }
    if (live.pendingInterSession.length === 0) return
    if (outcome === 'promptRequired') {
      if (canSend(live.thread.session.status)) this.drainInterSessionSync(live)
      else if (this.isIdleOmpWait(live)) await this.endOmpWaitForInterSession(live, batch[0]!)
      return
    }
    if (canSend(live.thread.session.status) || this.canSteerInterSession(live)) {
      this.scheduleInterSessionDelivery(live)
    } else {
      this.parts.release.refreshRelease(live)
    }
  }

  /**
   * Prompts a session the caller started via the independent inter-session channel:
   * sends immediately when idle, steers directly into a running turn when the agent supports
   * steering (without touching the user's composer queue or blocking on `queuePaused`), and
   * otherwise buffers in `pendingInterSession` (interrupting when `now` is set).
   * Unlike a message from the user, this brings an archived session back.
   */
  async sendFromTool(
    sessionId: string,
    text: string,
    from: FromSession | undefined,
    now: boolean,
  ): Promise<ToolDelivery> {
    const targetRecord = this.core.recordOf(sessionId)
    if (this.parts.worktrees.isProjectArchived(targetRecord)) {
      throw new HostError('restricted', t('session.projectArchived'))
    }
    if (targetRecord.worktree?.removed === 'branch') {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const content: UserContent[] = [{ type: 'text', text }]
    // A question of a session this one started wakes it as a report does, so it counts as one.
    const asker = from && !from.hostId ? this.core.records.get(from.sessionId) : undefined
    if (asker?.startedBy === sessionId && !this.parts.reports.countWake(sessionId)) {
      throw new HostError(
        'restricted',
        'The user limits how often sessions it started may wake that session, and the limit is reached until they write there again.',
      )
    }
    await this.parts.removal.unarchive(sessionId)
    const live = await this.parts.release.reviveForSend(sessionId)
    if (live.record.worktree?.removed === 'branch') {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const tokenLimit = this.parts.plans.tokenLimitReached(live)
    if (tokenLimit !== null) {
      throw new HostError(
        'restricted',
        t('session.startedTokens', { limit: tokenLimit.toLocaleString(currentLocale()) }),
      )
    }
    const givenFrom =
      from ??
      (live.record.origin === 'bot_work' && live.record.bot
        ? this.parts.botCopies.botWorkFromSession(live.record.bot)
        : undefined)
    const effectiveFrom = givenFrom && this.parts.botSessions.withOrigin(givenFrom)
    this.parts.followedBrowser.refresh(live, givenFrom)
    if (canSend(live.thread.session.status)) await this.parts.botLevels.capChat(sessionId)
    const { status } = live.thread.session
    const working = status === 'running' || status === 'awaiting_permission'
    if (!canSend(status) && !working) {
      throw busyError(status, this.parts.summaries.sessionErrorForTool(live.record, live))
    }
    const busyTransition =
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(sessionId)
    if (
      canSend(status) &&
      !busyTransition &&
      !this.parts.worktrees.waitsForWorktree(live) &&
      live.pendingInterSession.length === 0 &&
      !this.parts.outsideTurns.waitsForHelpers(live, { from: effectiveFrom })
    ) {
      this.parts.botSessions.refuseUnheld(live, { from: effectiveFrom }, true)
      this.parts.prompts.sendPrompt(
        live,
        content,
        effectiveFrom,
        undefined,
        undefined,
        undefined,
        undefined,
        'directive',
      )
      return { delivered: 'sent' }
    }
    const item: QueuedPrompt = {
      id: randomUUID(),
      content,
      at: this.core.now(),
      ...(effectiveFrom ? { from: effectiveFrom } : {}),
      interSessionKind: 'directive',
    }
    if (canSend(status) && !this.parts.worktrees.waitsForWorktree(live)) {
      this.enqueueInterSession(live, item, now)
      if (!busyTransition && this.drainInterSessionSync(live)) {
        const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
        return stillPending ? { delivered: 'queued' } : { delivered: 'sent' }
      }
      return { delivered: 'queued' }
    }
    // Working session: try direct steering on the independent inter-session channel first.
    if (this.canSteerInterSession(live) && this.parts.outsideTurns.mayJoin(live, item)) {
      this.enqueueInterSession(live, item, now)
      live.deliveringInterSession = true
      let outcome: 'injected' | 'promptRequired' | 'error' = 'error'
      let steerReason: string | undefined
      try {
        outcome = await this.steerInterSessionBatch(live, [item])
      } catch (error) {
        steerReason = (error as Error).message
        this.deps.diagnostics.log('warn', `Could not send a session's message now: ${steerReason}`)
      } finally {
        live.deliveringInterSession = false
      }
      if (outcome === 'injected') {
        if (live.pendingInterSession.length > 0) this.scheduleInterSessionDelivery(live)
        return { delivered: 'steered' }
      }
      // The turn ended right as we tried to steer; send immediately if the session is now idle.
      if (canSend(live.thread.session.status) && this.drainInterSessionSync(live)) {
        const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
        if (!stillPending) return { delivered: 'sent' }
      }
      if (
        outcome === 'promptRequired' &&
        this.isIdleOmpWait(live) &&
        live.pendingInterSession.some((pending) => pending.id === item.id)
      ) {
        return this.endOmpWaitForInterSession(live, item)
      }
      if (!now) {
        return { delivered: 'queued' }
      }
      if (!live.pendingInterSession.some((pending) => pending.id === item.id)) {
        return { delivered: 'queued', reason: steerReason ?? 'its turn was ending' }
      }
      if (outcome === 'promptRequired' && live.turn && !live.turn.ended) {
        this.deps.diagnostics.log(
          'warn',
          `Inter-session steer returned promptRequired while turn is still running on ${live.id}; falling back to cancel`,
        )
      }
      return this.interruptForInterSession(live, item, "a session's", steerReason)
    }
    this.enqueueInterSession(live, item, now)
    if (!now) {
      if (live.deliveringInterSession || live.autoSteering || live.wakingInterruptible) {
        this.scheduleInterSessionDelivery(live)
      }
      return { delivered: 'queued' }
    }
    return this.interruptForInterSession(live, item, "a session's")
  }

  /** Resumes deferred inter-session delivery once a transient steering lock clears. */
  maybeResumeInterSessionDelivery(live: Live): void {
    if (
      this.core.stopped ||
      live.closing ||
      live.removing ||
      live.pendingInterSession.length === 0 ||
      this.core.live.get(live.id) !== live
    ) {
      return
    }
    if (canSend(live.thread.session.status) || this.canSteerInterSession(live)) {
      this.scheduleInterSessionDelivery(live, true)
    }
  }

  /**
   * Interrupts a running turn so an urgent (`now: true`) inter-session message runs first next.
   * Logs clearly whenever the turn could not be interrupted so callers never see silent loss.
   */
  private async interruptForInterSession(
    live: Live,
    item: QueuedPrompt,
    label: "a session's" | "a Bot's",
    priorReason?: string,
  ): Promise<ToolDelivery> {
    // Stopping the turn would take the question from the user, which no plugin may answer.
    if (item.from?.plugin && this.parts.compact.blockingWaitingCount(live) > 0) {
      return { delivered: 'queued', reason: "it waits for the user's answer" }
    }
    if (!live.turn || live.turn.ended) {
      if (canSend(live.thread.session.status) && this.drainInterSessionSync(live)) {
        const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
        if (!stillPending) return { delivered: 'sent' }
      }
      // Keep the urgent message first if the ending turn resolves as cancelled.
      live.sendNextInterSession = true
      const reason = priorReason ?? 'its turn was ending'
      this.deps.diagnostics.log(
        'warn',
        `Could not send ${label} message now on ${live.id}: ${reason}`,
      )
      return { delivered: 'queued', reason }
    }
    live.sendNextInterSession = true
    try {
      await this.parts.cancel.cancel(live.id)
      return { delivered: 'interrupted' }
    } catch (error) {
      live.sendNextInterSession = false
      const reason = (error as Error).message
      this.deps.diagnostics.log('warn', `Could not send ${label} message now: ${reason}`)
      return { delivered: 'queued', reason }
    }
  }

  /**
   * A Bot's message to one of the user's own sessions (or its own collaborative `project` work
   * session). Each turn runs at the lower of the Bot's level and the session's mode, which Kettu
   * holds by switching the session to an asking mode for that turn and putting the user's mode
   * back after it. When `options.now` is true (owner-direct non-read Bot), interrupts or steers a
   * running turn without bypassing lowered-mode clamping.
   */
  async sendFromBot(
    sessionId: string,
    text: string,
    from: FromSession,
    options?: { now?: boolean },
  ): Promise<ToolDelivery> {
    const bot = from.bot
    if (!bot) throw invalidParams('A Bot message needs its Bot.')
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record) throw notFound(`Session ${sessionId} was not found.`)
    const ownWork = record.origin === 'bot_work' && record.bot?.botId === bot.id
    if (!ownWork && (record.bot || record.origin !== 'user')) {
      throw new HostError('restricted', "A Bot can write only into the user's own sessions.")
    }
    if (this.core.isArchived(record)) {
      throw new HostError('restricted', 'A Bot cannot write into an archived session.')
    }
    if (record.worktree?.removed === 'branch') {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const live = await this.parts.release.revive(sessionId)
    if (live.record.worktree?.removed === 'branch') {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const { status } = live.thread.session
    const working = status === 'running' || status === 'awaiting_permission'
    if (!canSend(status) && !working) {
      throw busyError(status, this.parts.summaries.sessionErrorForTool(live.record, live))
    }
    const plan = this.parts.startTool.botTurnPlan(
      live,
      bot.level,
      this.parts.botSessions.isFromOutside(from),
    )
    if (plan === null) {
      throw new HostError(
        'restricted',
        `${PRODUCT_NAME} cannot hold ${this.deps.agents.name(record.agentId)} to this Bot's level in this session, since its mode goes further than the Bot may. The user can lower the session's mode or widen the Bot's grant.`,
        { botGrantTooNarrow: true },
      )
    }
    const now = options?.now === true
    const item: QueuedPrompt = {
      id: randomUUID(),
      content: [{ type: 'text', text }],
      at: this.core.now(),
      from,
      interSessionKind: 'directive',
    }
    if (now && working) {
      // Only steer directly when no mode lowering is needed; otherwise interrupt and run a fresh
      // lowered-mode Bot turn so the Bot never executes inside the user's wider permission mode.
      if (plan.mode === null && this.canSteerInterSession(live)) {
        this.enqueueInterSession(live, item, true)
        live.deliveringInterSession = true
        let outcome: 'injected' | 'promptRequired' | 'error' = 'error'
        let steerReason: string | undefined
        try {
          outcome = await this.steerInterSessionBatch(live, [item])
        } catch (error) {
          steerReason = (error as Error).message
          this.deps.diagnostics.log('warn', `Could not send a Bot's message now: ${steerReason}`)
        } finally {
          live.deliveringInterSession = false
        }
        if (outcome === 'injected') {
          if (live.pendingInterSession.length > 0) this.scheduleInterSessionDelivery(live)
          return { delivered: 'steered' }
        }
        if (canSend(live.thread.session.status) && this.drainInterSessionSync(live)) {
          const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
          if (!stillPending) return { delivered: 'sent' }
        }
        if (!live.pendingInterSession.some((pending) => pending.id === item.id)) {
          return { delivered: 'queued', reason: steerReason ?? 'its turn was ending' }
        }
        if (outcome === 'promptRequired' && live.turn && !live.turn.ended) {
          this.deps.diagnostics.log(
            'warn',
            `Inter-session Bot steer returned promptRequired while turn is still running on ${live.id}; falling back to cancel`,
          )
        }
        return this.interruptForInterSession(live, item, "a Bot's", steerReason)
      }
      this.enqueueInterSession(live, item, true)
      return this.interruptForInterSession(live, item, "a Bot's")
    }
    this.enqueueInterSession(live, item, now)
    if (this.drainInterSessionSync(live)) {
      const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
      return stillPending ? { delivered: 'queued' } : { delivered: 'sent' }
    }
    return { delivered: 'queued' }
  }
}
