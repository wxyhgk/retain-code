// The queue: Kettu's own, for every agent, since ACP has none. One turn runs at a time, and the
// oldest waiting prompt goes when a turn ends normally. A waiting prompt can also be steered into
// the running turn, sent next, or taken back, with a while to undo that.

import type {
  FromChannel,
  FromDevice,
  FromSession,
  QueuedComments,
  QueuedPrompt,
  ThreadEntry,
  UserContent,
} from '@shared/thread'
import { createHash, randomUUID } from 'node:crypto'
import { agentError } from '../agents'
import { senderBlock, channelDataBlocks } from '../bots/channel-chats'
import type { PromptBlock, RequeuedMessage } from '../connection'
import {
  isCompactCommand,
  isContextOverflowError,
  isContextWindowFull,
} from '../turns/context-overflow'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { StepSendDelivery } from '../workflow/engine'
import type { SessionManagerDeps } from './deps'
import type { Live, HeldUnqueuedPrompt } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { canSend } from './agent-tasks'
import { knownUsed } from './usage-values'
import {
  opensWithSlash,
  promptAttachmentIds,
  steerRequeueContent,
  notQueued,
  HELD_UNQUEUED_TTL_MS,
  restoreQueueIndex,
} from './prompt-queue'
import { busyError } from './notices'
import { isOwnPrompt, mayUseCommands } from './prompt-sender'
import { isAutomatic, REPLACED_ANSWER } from './question-ends'
import { asWritten } from './plugin-messages'

export class SessionQueue {
  /** The most recently removed queued prompt per session held during its undo window. */
  readonly unqueuedUndo = new Map<string, HeldUnqueuedPrompt>()

  /** Queued prompts temporarily held while being restored into a session's composer draft. */
  readonly unqueuedEdits = new Map<string, Map<string, HeldUnqueuedPrompt>>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agentInbox' | 'agents' | 'attachments' | 'diagnostics' | 'onUserPrompt' | 'task'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'botContext'
      | 'botLevels'
      | 'botSessions'
      | 'cancel'
      | 'cards'
      | 'checkpoints'
      | 'compact'
      | 'decisionsUnit'
      | 'interSession'
      | 'limits'
      | 'outsideTurns'
      | 'permissions'
      | 'pluginMessages'
      | 'pluginRouting'
      | 'prompts'
      | 'recovery'
      | 'refresh'
      | 'release'
      | 'removal'
      | 'reports'
      | 'sends'
      | 'startTool'
      | 'subagents'
      | 'suggestions'
      | 'switching'
      | 'turns'
      | 'waits'
      | 'worktrees'
    >,
  ) {}

  /**
   * Queues a prompt behind the running turn, or sends it at once when the session is free and
   * nothing waits, or only a paused queue does. The composer always sends through here, so a
   * prompt sent before it heard that a turn started is queued, not refused.
   */
  async queue(
    sessionId: string,
    input: UserContent[],
    portId?: string,
    device?: FromDevice,
    comments?: QueuedComments,
    options?: {
      kettu?: true
      from?: FromSession
      language?: string
      channel?: FromChannel
      requestId?: string
    },
  ): Promise<{ itemId: string | null }> {
    this.parts.limits.assertRegisteredOrPreSendRescuable(sessionId)
    await this.parts.subagents.assertSubagentCanPrompt(sessionId)
    const itemId = await this.parts.sends.once(
      sessionId,
      options?.requestId,
      async () =>
        (await this.queueOnce(sessionId, input, portId, device, comments, options)).itemId,
    )
    return { itemId }
  }

  private async queueOnce(
    sessionId: string,
    input: UserContent[],
    portId?: string,
    device?: FromDevice,
    comments?: QueuedComments,
    options?: {
      kettu?: true
      from?: FromSession
      language?: string
      channel?: FromChannel
      requestId?: string
    },
  ): Promise<{ itemId: string | null }> {
    this.parts.worktrees.refuseIfCannotSend(sessionId, {
      allowRecoverGoneWorktree: isOwnPrompt(options),
    })
    const kettu = options?.kettu === true ? (true as const) : undefined
    const from = options?.from && this.parts.botSessions.withOrigin(options.from)
    const language = options?.language
    const channel = options?.channel
    if (isOwnPrompt(options)) {
      this.parts.reports.resumeReports(sessionId)
      const active = this.core.live.get(sessionId)
      if (!active?.turn || active.turn.ended) {
        this.parts.limits.clearRelayChain(sessionId)
      }
      // 收到新的用户人工输入时取消本轮结束保持已读的预约，确保后续回复正常提醒用户。
      if (active?.turn && !active.turn.ended) active.turn.markReadOnEnd = false
    }
    this.parts.switching.refuseIfClosing(sessionId)
    const revived = await this.parts.release.reviveForSend(sessionId)
    if (
      revived.record.origin === 'subagent' &&
      !this.parts.subagents.isLiveDirectPromptableSwarmWorker(sessionId)
    ) {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    let heldLive: Live | null = revived
    heldLive.promptSubmitHolds += 1
    const releaseSubmitHold = (): void => {
      if (!heldLive) return
      const target = heldLive
      heldLive = null
      if (target.promptSubmitHolds > 0) target.promptSubmitHolds -= 1
      if (this.core.live.get(target.id) === target) this.parts.release.refreshRelease(target)
    }
    try {
      this.parts.switching.refuseIfClosing(sessionId)
      if (revived.applyingPendingSwitch) {
        await revived.applyingPendingSwitch.catch(() => {})
      }
      const isAutoReportPre = kettu === true && from?.ended !== undefined
      const preState = revived.thread.session
      if (
        (canSend(preState.status) ||
          preState.status === 'auth_required' ||
          preState.status === 'failed') &&
        !this.parts.refresh.restartHoldsTurns(revived) &&
        !this.parts.switching.hasActiveTransition(revived) &&
        this.parts.switching.teardownOver(sessionId) === null &&
        !this.parts.worktrees.waitsForWorktree(revived) &&
        (isAutoReportPre
          ? revived.pendingInterSession.length === 0 &&
            !this.parts.interSession.hasRunnableUserQueue(revived)
          : preState.queue.length === 0 || preState.queuePaused)
      ) {
        await this.parts.limits.tryPreSendAutoSwitch(revived)
      }
      if (!this.parts.switching.isLiveCurrent(sessionId, revived)) {
        throw busyError(revived.thread.session.status)
      }
      if (
        canSend(revived.thread.session.status) ||
        revived.thread.session.status === 'auth_required' ||
        revived.thread.session.status === 'failed'
      ) {
        this.deps.agents.assertEnabled(revived.record.agentId)
      }
      const prepared = mayUseCommands({ kettu, from, channel })
        ? await this.parts.prompts.withCommand(revived, this.parts.prompts.hydrate(input))
        : { live: revived, content: this.parts.prompts.hydrate(input) }
      let live = prepared.live
      const content = prepared.content
      if (live !== heldLive) {
        releaseSubmitHold()
        heldLive = live
        heldLive.promptSubmitHolds += 1
      }
      if (canSend(live.thread.session.status)) await this.parts.botLevels.capChat(sessionId)
      if (isOwnPrompt(options) && live.record.botTurnRestore)
        await this.parts.startTool.restoreBotMode(live)
      if (live.applyingPendingSwitch) {
        await live.applyingPendingSwitch.catch(() => {})
      }
      if (
        live.closing ||
        live.removing ||
        this.parts.release.releasing.has(sessionId) ||
        this.parts.removal.closing.has(sessionId) ||
        this.core.live.get(sessionId) !== live
      ) {
        releaseSubmitHold()
        live = await this.parts.release.revive(sessionId)
        heldLive = live
        heldLive.promptSubmitHolds += 1
      }
      const isAutoReport = kettu === true && from?.ended !== undefined
      const { status, queue, queuePaused } = live.thread.session
      // A prompt queued in a session being archived, closed or deleted would be lost with it.
      this.parts.switching.refuseIfClosing(sessionId)
      if (
        canSend(status) &&
        !this.parts.refresh.restartHoldsTurns(live) &&
        !this.parts.switching.hasActiveTransition(live) &&
        !this.parts.worktrees.waitsForWorktree(live) &&
        (isAutoReport
          ? live.pendingInterSession.length === 0 &&
            !this.parts.interSession.hasRunnableUserQueue(live)
          : queue.length === 0 || queuePaused) &&
        !this.parts.outsideTurns.waitsForHelpers(live, { from, channel, kettu })
      ) {
        this.parts.botSessions.refuseUnheld(live, { from, channel }, true)
        // At once: another prompt waiting on the same revive must see this turn running.
        this.parts.prompts.sendPrompt(
          live,
          content,
          from,
          portId,
          device,
          undefined,
          kettu,
          isAutoReport ? 'notification' : undefined,
          language,
          channel,
        )
        return { itemId: null }
      }
      if (
        !canSend(status) &&
        status !== 'running' &&
        status !== 'awaiting_permission' &&
        !this.parts.refresh.restartHoldsTurns(live)
      ) {
        throw busyError(status, status === 'failed' ? live.thread.session.error?.message : null)
      }
      const item: QueuedPrompt = {
        id: randomUUID(),
        content,
        at: this.core.now(),
        ...(from ? { from } : {}),
        ...(device ? { device } : {}),
        ...(comments ? { comments } : {}),
        ...(kettu ? { kettu } : {}),
        ...(channel ? { channel } : {}),
        ...(isAutoReport ? { interSessionKind: 'notification' as const } : {}),
      }
      // Route automatic completion reports (e.g. Bot subtask reports) into the independent
      // inter-session channel so they coalesce cleanly and never trap user prompts in FIFO order.
      if (isAutoReport) {
        this.parts.interSession.enqueueInterSession(live, item)
        this.parts.interSession.scheduleInterSessionDelivery(live)
        return { itemId: null }
      }
      // While the agent is idle waiting on background work, steer the follow-up straight in instead
      // of flashing it in the queue bar or trapping it behind a prompt held open by background tasks.
      if (queue.length === 0 && !queuePaused && this.canAutoSteer(live)) {
        return await this.tryAutoSteer(live, item, portId, language)
      }
      if (!kettu && !from) {
        this.deps.onUserPrompt?.(sessionId)
        const activeTurnId = live.turn && !live.turn.ended ? live.turn.turnId : undefined
        this.deps.agentInbox?.resolveOpenForSessions?.([sessionId], {
          kinds: ['report', 'failed'],
          ...(activeTurnId !== undefined ? { excludeTurnId: activeTurnId } : {}),
          label: 'Handled in session',
          outcome: 'Continued in session',
        })
        this.parts.decisionsUnit.resolveBotWorkAutoInboxForContinuation(sessionId, {
          label: 'Handled in session',
          outcome: 'Continued in session',
        })
      }
      if (portId !== undefined) live.queuedBy.set(item.id, portId)
      if (language !== undefined) live.queuedLanguages.set(item.id, language)
      this.parts.suggestions.stopSuggesting(live.id)
      const clearedInterrupted = this.parts.recovery.clearInterrupted(live.id, {
        save: false,
        touch: false,
      })
      // Keep user-initiated messages ahead of any legacy completion reports already in queue.
      const insertAt =
        !kettu && !from
          ? queue.findIndex((queued) => this.parts.interSession.isAutoReportItem(queued))
          : -1
      const nextQueue =
        insertAt === -1
          ? [...queue, item]
          : [...queue.slice(0, insertAt), item, ...queue.slice(insertAt)]
      this.core.update(live, {
        queue: nextQueue,
        ...(live.thread.session.suggestion ? { suggestion: null } : {}),
        ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
        ...(clearedInterrupted ? { interrupted: null } : {}),
      })
      this.core.persist(live)
      if (clearedInterrupted) this.core.writeIndexNow()
      this.core.touch(live.id)
      return { itemId: item.id }
    } finally {
      releaseSubmitHold()
    }
  }

  /** A channel message as the agent gets it: who wrote it first, and what it replied to last. */
  withChannelBlocks(wire: PromptBlock[], channel: FromChannel | undefined): PromptBlock[] {
    if (!channel) return wire
    return [
      ...(channel.direct || !channel.role
        ? []
        : [{ type: 'text' as const, text: senderBlock(channel) }]),
      ...wire,
      ...channelDataBlocks(channel).map((text) => ({ type: 'text' as const, text })),
    ]
  }

  /** Whether follow-up messages can be steered straight into an open prompt waiting on background work. */
  canAutoSteer(live: Live): boolean {
    return (
      !live.autoSteering &&
      !live.wakingInterruptible &&
      !live.deliveringInterSession &&
      !this.parts.switching.hasActiveTransition(live) &&
      !this.parts.switching.isTeardownPending(live.id) &&
      live.pendingModelSwitch === null &&
      live.pendingProviderSwitch === null &&
      live.applyingPendingSwitch === null &&
      live.thread.session.waitingBackground === true &&
      live.thread.session.status === 'running' &&
      live.turn !== null &&
      !live.turn.ended &&
      live.turn.promptDispatched === true &&
      !live.turn.autoCompact &&
      !this.parts.interSession.hasActiveCompaction(live) &&
      live.connection !== null &&
      this.parts.compact.blockingWaitingCount(live) === 0 &&
      !this.parts.botLevels.isChatAboveCeiling(live) &&
      this.deps.agents.status(live.record.agentId).capabilities.steering
    )
  }

  /**
   * Steers a new user follow-up directly into an open prompt that is idle waiting on background
   * work, falling back to the front of the queue if the turn just ended or refused steering.
   */
  private async tryAutoSteer(
    live: Live,
    item: QueuedPrompt,
    portId?: string,
    language?: string,
  ): Promise<{ itemId: string | null }> {
    const queueAtFront = (tryDrain = true): { itemId: string | null } => {
      // Archived or deleted while the message was being steered: it is refused, not lost.
      this.parts.switching.refuseIfClosing(live.id)
      if (!this.core.has(live.id) || this.core.isArchived(live.record)) {
        throw busyError(live.thread.session.status)
      }
      if (portId !== undefined) live.queuedBy.set(item.id, portId)
      if (language !== undefined) live.queuedLanguages.set(item.id, language)
      this.core.update(live, { queue: [item, ...live.thread.session.queue] })
      this.core.persist(live)
      this.core.touch(live.id)
      if (tryDrain && canSend(live.thread.session.status) && !live.thread.session.queuePaused) {
        this.drainQueue(live)
        if (!live.thread.session.queue.some((queued) => queued.id === item.id)) {
          return { itemId: null }
        }
      }
      return { itemId: item.id }
    }
    if (!live.turn || live.turn.ended || !live.connection) return queueAtFront()
    if (!isCompactCommand(item.content) && isContextWindowFull(live.thread.session.usage)) {
      queueAtFront(false)
      if (this.parts.compact.canAutoCompact(live)) {
        live.autoSteering = true
        try {
          const outcome = await this.parts.compact.steerAutoCompact(live)
          if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
            this.parts.compact.startAutoCompact(live)
          }
          return { itemId: item.id }
        } catch (compactError) {
          this.parts.compact.settleWedgedOverflowWait(live, compactError, true)
          return { itemId: item.id }
        } finally {
          live.autoSteering = false
          this.parts.interSession.maybeResumeInterSessionDelivery(live)
        }
      }
      if (!this.parts.waits.hasRealBackgroundWork(live)) {
        this.parts.compact.settleWedgedOverflowWait(live, null, live.contextOverflowCompactTried)
      } else {
        this.pauseQueue(live)
        this.parts.compact.emitContextOverflowNotice(live, {
          compactFailed: live.contextOverflowCompactTried,
        })
        this.core.persist(live)
        this.core.touch(live.id)
      }
      return { itemId: item.id }
    }
    live.autoSteering = true
    try {
      const resolved = await this.parts.prompts.resolveAttachments(live, item.content)
      const isUserMessage = !item.approval && !item.kettu && !item.from
      const mentionHandles = opensWithSlash(resolved.wire)
        ? null
        : this.parts.botContext.mentionedBotHandlesFor(live, resolved.shown, isUserMessage)
      const botMentionGuidance = mentionHandles
        ? await this.parts.botContext.botMentionGuidanceFor(live, mentionHandles)
        : null
      const botContext = this.parts.botContext.steerNeedsBotContext(live, resolved.wire)
        ? await this.parts.botContext.botMainContextFor(live.id, live.record)
        : null
      if (!live.turn || live.turn.ended || !live.connection) return queueAtFront()
      if (!(await this.parts.outsideTurns.join(live, item))) return queueAtFront()
      if (!live.turn || live.turn.ended || !live.connection) return queueAtFront()
      if (isAutomatic(item) && this.parts.compact.blockingWaitingCount(live) > 0)
        return queueAtFront()
      // Ensure the prior reply segment is closed before starting the new user turn.
      if (live.turn && !live.turn.ended && !live.turn.settledByWait) {
        this.parts.waits.emitWaitingTurnEnd(live, live.turn, this.core.now())
      }
      let steerWire: PromptBlock[] = resolved.wire
      if (botContext) {
        steerWire = [{ type: 'text', text: `${botContext}\n\n` }, ...steerWire]
      }
      if (botMentionGuidance) {
        steerWire = [{ type: 'text', text: `${botMentionGuidance}\n\n` }, ...steerWire]
      }
      steerWire = this.withChannelBlocks(steerWire, item.channel)
      const requeueContent = steerRequeueContent(resolved.shown)
      const outcome = await live.connection.steer(
        live.record.acpSessionId,
        steerWire,
        requeueContent ? { requeueContent } : undefined,
      )
      if (outcome === 'promptRequired') return queueAtFront()
      if (botContext) this.parts.botContext.botContextSent(live.id)
      const now = this.core.now()
      // A follow-up sent while idle waiting on background work begins a new turn rather than
      // steering mid-reply, so it is emitted as a normal user entry (not `steered: true`).
      const entry: ThreadEntry = {
        kind: 'user',
        id: this.core.nextId(live),
        content: resolved.shown,
        at: now,
        ...(item.from ? { from: item.from } : {}),
        ...(item.device ? { device: item.device } : {}),
        ...(item.approval ? { approval: item.approval } : {}),
        ...(item.kettu ? { kettu: item.kettu } : {}),
        ...(item.channel ? { channel: item.channel } : {}),
      }
      this.core.emit(live, [{ op: 'entry.add', entry }])
      this.parts.prompts.keepOrigin(live, entry)
      this.parts.prompts.commitAttachments(live, resolved)
      if (resolved.ids.length > 0) void this.deps.attachments?.release(resolved.ids)
      live.interruptibleWaits.clear()
      if (live.turn && !live.turn.ended) {
        this.parts.subagents.recordTurnReportEntry(live, live.turn, live.turn.entryId)
        live.turn.entryId = entry.id
        this.parts.subagents.recordTurnReportEntry(live, live.turn, entry.id)
        live.turn.content = resolved.shown
        live.turn.written = resolved.written
        live.turn.segmentStartedAt = now
        live.turn.settledByWait = false
        live.turn.notifiedByWait = false
        live.turn.waitingTurnEndId = null
        live.turn.hadOutput = false
        live.turn.markReadOnEnd = false
        if (this.parts.waits.isBotWakeupTurn(live, live.turn)) {
          this.parts.waits.armSilentStall(live, live.turn, undefined, { resetRetries: true })
        } else {
          this.parts.waits.disarmSilentStall(live.turn)
        }
      }
      live.userTurn = !item.approval && !item.kettu && !item.from
      live.channelTurn = item.channel !== undefined
      this.parts.botSessions.noteTurnOrigin(live, [{ ...item, own: live.userTurn }])
      if (live.userTurn) {
        if (live.record.origin === 'routine' && live.routineTurnEnded) {
          live.routineUserTakenOver = true
        }
        delete live.record.cancelledLimit
        this.deps.onUserPrompt?.(live.id)
        this.parts.decisionsUnit.resolveBotWorkAutoInboxForContinuation(live.id, {
          label: 'Handled in session',
          outcome: 'Continued in session',
        })
      }
      this.parts.suggestions.stopSuggesting(live.id)
      this.core.update(live, {
        waitingBackground: false,
        modelWait: null,
        turnStartedAt: now,
        turnStartUsed: knownUsed(live.thread.session.usage),
        updatedAt: now,
        ...(live.thread.session.suggestion ? { suggestion: null } : {}),
        ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
      })
      if (live.turn && !live.turn.ended) {
        this.parts.waits.noteModelActivity(live, live.turn, { deferTouch: true })
      }
      if (live.userTurn)
        this.parts.decisionsUnit.settleWaitingDecisionsForPrompt(live, true, { notify: false })
      this.core.persist(live)
      this.core.touch(live.id)
      if (!isAutomatic(item)) this.skipQuestions(live, live.userTurn)
      return { itemId: null }
    } catch (error) {
      if (isContextOverflowError(error)) {
        queueAtFront(false)
        if (this.parts.compact.canAutoCompact(live)) {
          try {
            const outcome = await this.parts.compact.steerAutoCompact(live)
            if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
              this.parts.compact.startAutoCompact(live)
            }
            return { itemId: item.id }
          } catch (compactError) {
            this.parts.compact.settleWedgedOverflowWait(live, compactError, true)
            return { itemId: item.id }
          }
        }
        this.parts.compact.settleWedgedOverflowWait(live, error, live.contextOverflowCompactTried)
        return { itemId: item.id }
      }
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept a follow-up queued while waiting on background work: ${String(error)}`,
      )
      return queueAtFront()
    } finally {
      live.autoSteering = false
      this.parts.interSession.maybeResumeInterSessionDelivery(live)
    }
  }

  private steeringInFlightOf(live: Live): Live['steeringInFlight'] {
    if (!live.steeringInFlight) live.steeringInFlight = new Map()
    return live.steeringInFlight
  }

  cancelPreparingSteer(live: Live, itemId?: string, includeSending = false): void {
    const attempts = this.steeringInFlightOf(live)
    if (itemId !== undefined) {
      const attempt = attempts.get(itemId)
      if (!attempt) return
      if (attempt.phase === 'preparing' || includeSending) {
        attempt.cancelled = true
        if (attempt.phase === 'preparing') attempts.delete(itemId)
      }
      return
    }
    for (const [id, attempt] of [...attempts]) {
      if (attempt.phase === 'preparing' || includeSending) {
        attempt.cancelled = true
        if (attempt.phase === 'preparing') attempts.delete(id)
      }
    }
  }

  private hasSendingSteer(live: Live): boolean {
    for (const attempt of this.steeringInFlightOf(live).values()) {
      if (attempt.phase === 'sending') return true
    }
    return false
  }

  async unqueue(
    sessionId: string,
    itemId: string,
    holdForUndo = false,
    holdForEdit = false,
  ): Promise<void> {
    const live = await this.parts.release.revive(sessionId)
    const { queue } = live.thread.session
    const index = queue.findIndex((item) => item.id === itemId)
    if (index === -1) throw notQueued()
    const inFlight = this.steeringInFlightOf(live).get(itemId)
    if (inFlight?.phase === 'sending') throw notQueued()
    if (inFlight) {
      inFlight.cancelled = true
      this.steeringInFlightOf(live).delete(itemId)
    }
    const item = queue[index]!
    const queuedBy = live.queuedBy.get(itemId)
    const queuedLanguage = live.queuedLanguages.get(itemId)
    const meta = live.kettuQueued.get(itemId)
    live.queuedBy.delete(itemId)
    live.queuedLanguages.delete(itemId)
    live.kettuQueued.delete(itemId)
    const rest = queue.filter((queued) => queued.id !== itemId)
    this.core.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    this.core.persist(live)
    this.core.touch(live.id)
    if (holdForUndo) {
      // Replacing an earlier held removal finalizes its attachment cleanup first.
      void this.discardHeldUnqueued(sessionId)
      const held: HeldUnqueuedPrompt = {
        item,
        index,
        beforeId: queue[index + 1]?.id ?? null,
        afterId: queue[index - 1]?.id ?? null,
        ...(queuedBy !== undefined ? { queuedBy } : {}),
        ...(queuedLanguage !== undefined ? { queuedLanguage } : {}),
        ...(meta !== undefined ? { kettuMeta: meta } : {}),
        releaseAttachments: true,
        expiresAt: this.core.now() + HELD_UNQUEUED_TTL_MS,
        timer: null,
      }
      this.unqueuedUndo.set(sessionId, held)
      this.armHeldUnqueuedTimer(sessionId, held, HELD_UNQUEUED_TTL_MS)
      return
    }
    if (holdForEdit) {
      this.discardHeldEdit(sessionId, itemId)
      const held: HeldUnqueuedPrompt = {
        item,
        index,
        beforeId: queue[index + 1]?.id ?? null,
        afterId: queue[index - 1]?.id ?? null,
        ...(queuedBy !== undefined ? { queuedBy } : {}),
        ...(queuedLanguage !== undefined ? { queuedLanguage } : {}),
        ...(meta !== undefined ? { kettuMeta: meta } : {}),
        releaseAttachments: false,
        expiresAt: this.core.now() + HELD_UNQUEUED_TTL_MS,
        timer: null,
      }
      let byItem = this.unqueuedEdits.get(sessionId)
      if (!byItem) {
        byItem = new Map()
        this.unqueuedEdits.set(sessionId, byItem)
      }
      byItem.set(itemId, held)
      this.armHeldEditTimer(sessionId, held, HELD_UNQUEUED_TTL_MS)
      return
    }
    meta?.onDropped?.()
  }

  private armHeldUnqueuedTimer(sessionId: string, held: HeldUnqueuedPrompt, delayMs: number): void {
    if (held.timer) clearTimeout(held.timer)
    const timer = setTimeout(
      () => {
        if (held.timer === timer) held.timer = null
        void this.discardHeldUnqueued(sessionId, held.item.id)
      },
      Math.max(0, delayMs),
    )
    timer.unref?.()
    held.timer = timer
  }

  private armHeldEditTimer(sessionId: string, held: HeldUnqueuedPrompt, delayMs: number): void {
    if (held.timer) clearTimeout(held.timer)
    const timer = setTimeout(
      () => {
        if (held.timer === timer) held.timer = null
        this.discardHeldEdit(sessionId, held.item.id)
      },
      Math.max(0, delayMs),
    )
    timer.unref?.()
    held.timer = timer
  }

  private isHeldStillRegistered(
    sessionId: string,
    held: HeldUnqueuedPrompt,
    source: 'undo' | 'edit',
  ): boolean {
    if (source === 'undo') return this.unqueuedUndo.get(sessionId) === held
    return this.unqueuedEdits.get(sessionId)?.get(held.item.id) === held
  }

  private deleteRegisteredHold(
    sessionId: string,
    held: HeldUnqueuedPrompt,
    source: 'undo' | 'edit',
  ): void {
    if (source === 'undo') {
      if (this.unqueuedUndo.get(sessionId) === held) this.unqueuedUndo.delete(sessionId)
      return
    }
    const byItem = this.unqueuedEdits.get(sessionId)
    if (!byItem || byItem.get(held.item.id) !== held) return
    byItem.delete(held.item.id)
    if (byItem.size === 0) this.unqueuedEdits.delete(sessionId)
  }

  /**
   * Restores a recently removed or edit-held queued prompt to its original position. If the active
   * turn already finished while held, the queue is kept paused so the message is not sent unasked.
   */
  async restoreUnqueued(sessionId: string, itemId: string): Promise<{ restored: boolean }> {
    this.parts.prompts.assertRegistered(sessionId)
    await this.parts.subagents.assertSubagentCanPrompt(sessionId)
    this.parts.worktrees.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    const undoHeld = this.unqueuedUndo.get(sessionId)
    const editHeld = this.unqueuedEdits.get(sessionId)?.get(itemId)
    const source: 'undo' | 'edit' | null =
      undoHeld && undoHeld.item.id === itemId && !undoHeld.discarded
        ? 'undo'
        : editHeld && !editHeld.discarded
          ? 'edit'
          : null
    const held = source === 'undo' ? undoHeld! : source === 'edit' ? editHeld! : null
    if (!held || !source) return { restored: false }
    if (held.restoring) return held.restoring
    const discard = async (): Promise<void> => {
      if (source === 'undo') await this.discardHeldUnqueued(sessionId, itemId)
      else this.discardHeldEdit(sessionId, itemId)
    }
    if (this.core.now() >= held.expiresAt) {
      await discard()
      return { restored: false }
    }
    if (held.kettuMeta?.due && !held.kettuMeta.due()) {
      await discard()
      return { restored: false }
    }
    // Pause the expiry timer while revival runs, but keep the hold registered so a transient
    // revival failure leaves it retryable within its remaining window.
    if (held.timer) {
      clearTimeout(held.timer)
      held.timer = null
    }
    const run = Promise.resolve().then(async (): Promise<{ restored: boolean }> => {
      let consumed = false
      try {
        if (held.discarded || !this.isHeldStillRegistered(sessionId, held, source)) {
          return { restored: false }
        }
        const live = await this.parts.release.revive(sessionId)
        if (held.discarded || !this.isHeldStillRegistered(sessionId, held, source)) {
          return { restored: false }
        }
        if (held.kettuMeta?.due && !held.kettuMeta.due()) {
          consumed = true
          await discard()
          return { restored: false }
        }
        const { status, queue, queuePaused } = live.thread.session
        if (queue.some((item) => item.id === held.item.id)) {
          consumed = true
          this.deleteRegisteredHold(sessionId, held, source)
          return { restored: true }
        }
        if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
          throw busyError(status)
        }
        const insertAt = restoreQueueIndex(queue, held)
        const restoredItem: QueuedPrompt = { ...held.item }
        const nextQueue = [...queue.slice(0, insertAt), restoredItem, ...queue.slice(insertAt)]
        if (held.queuedBy !== undefined) live.queuedBy.set(held.item.id, held.queuedBy)
        if (held.queuedLanguage !== undefined) {
          live.queuedLanguages.set(held.item.id, held.queuedLanguage)
        }
        if (held.kettuMeta !== undefined) live.kettuQueued.set(held.item.id, held.kettuMeta)
        const pause =
          queuePaused || (canSend(status) && !this.parts.worktrees.waitsForWorktree(live))
        this.core.update(live, {
          queue: nextQueue,
          ...(pause ? { queuePaused: true } : {}),
        })
        consumed = true
        this.deleteRegisteredHold(sessionId, held, source)
        this.core.persist(live)
        this.core.touch(live.id)
        return { restored: true }
      } finally {
        if (held.restoring === run) held.restoring = undefined
        if (!consumed && !held.discarded && this.isHeldStillRegistered(sessionId, held, source)) {
          const remaining = held.expiresAt - this.core.now()
          if (remaining > 0) {
            if (source === 'undo') this.armHeldUnqueuedTimer(sessionId, held, remaining)
            else this.armHeldEditTimer(sessionId, held, remaining)
          } else {
            void discard()
          }
        }
      }
    })
    held.restoring = run
    return run
  }

  /** Finalizes a held queued removal or edit once its window closes or draft write completes. */
  async discardUnqueued(sessionId: string, itemId: string): Promise<void> {
    await this.discardHeldUnqueued(sessionId, itemId)
    this.discardHeldEdit(sessionId, itemId)
  }

  async discardHeldUnqueued(sessionId: string, onlyItemId?: string): Promise<void> {
    const held = this.unqueuedUndo.get(sessionId)
    if (!held) return
    if (onlyItemId !== undefined && held.item.id !== onlyItemId) return
    if (held.timer) {
      clearTimeout(held.timer)
      held.timer = null
    }
    held.discarded = true
    this.unqueuedUndo.delete(sessionId)
    const ids = promptAttachmentIds(held.item)
    held.kettuMeta?.onDropped?.()
    if (held.releaseAttachments && ids.length > 0) await this.deps.attachments?.release(ids)
  }

  discardHeldEdit(sessionId: string, onlyItemId?: string): void {
    const byItem = this.unqueuedEdits.get(sessionId)
    if (!byItem) return
    if (onlyItemId !== undefined) {
      const held = byItem.get(onlyItemId)
      if (!held) return
      if (held.timer) {
        clearTimeout(held.timer)
        held.timer = null
      }
      held.discarded = true
      byItem.delete(onlyItemId)
      if (byItem.size === 0) this.unqueuedEdits.delete(sessionId)
      held.kettuMeta?.onDropped?.()
      return
    }
    this.unqueuedEdits.delete(sessionId)
    for (const held of byItem.values()) {
      if (held.timer) {
        clearTimeout(held.timer)
        held.timer = null
      }
      held.discarded = true
      held.kettuMeta?.onDropped?.()
    }
  }

  shutdown(): void {
    for (const sessionId of [...this.unqueuedUndo.keys()]) {
      void this.discardHeldUnqueued(sessionId)
    }
    for (const sessionId of [...this.unqueuedEdits.keys()]) this.discardHeldEdit(sessionId)
  }

  /**
   * Sends a queued prompt into the running turn through `_session/steering`. When the agent
   * answers that no turn is running, the turn is ending: the prompt stays first in the queue.
   */
  async steer(sessionId: string, itemId: string): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    await this.steerItem(await this.parts.release.revive(sessionId), itemId)
  }

  /** Steers a queued prompt; false when the turn was ending or the item was removed before delivery. */
  async steerItem(live: Live, itemId: string): Promise<boolean> {
    return (await this.steerItemWithOutcome(live, itemId)) === 'steered'
  }

  /**
   * Steers a queued prompt with an explicit commit point between async preparation and wire
   * delivery so an item removed or replaced while preparing can never be delivered to the agent.
   */
  private async steerItemWithOutcome(
    live: Live,
    itemId: string,
  ): Promise<'steered' | 'promptRequired' | 'cancelled'> {
    const attempts = this.steeringInFlightOf(live)
    const existing = attempts.get(itemId)
    if (existing && !existing.cancelled) return existing.promise

    const item = live.thread.session.queue.find((i) => i.id === itemId)
    if (!item) throw notQueued()
    const queuedMeta = live.kettuQueued.get(itemId)
    if (queuedMeta?.due && !queuedMeta.due()) {
      this.removeQueuedItem(live, itemId, true)
      return 'cancelled'
    }
    if (!this.deps.agents.status(live.record.agentId).capabilities.steering) {
      throw new HostError(
        'restricted',
        t('session.cannotSteer', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    if (!live.turn || live.turn.ended || !live.connection) {
      throw new HostError('busy', t('session.noTurn'))
    }
    if (
      live.turn.promptDispatched === false ||
      live.turn.autoCompact !== undefined ||
      this.parts.interSession.hasActiveCompaction(live) ||
      this.parts.compact.blocksSteer(live, item) ||
      !this.parts.outsideTurns.mayJoin(live, item)
    ) {
      const { queue } = live.thread.session
      this.core.update(live, { queue: [item, ...queue.filter((i) => i.id !== itemId)] })
      this.core.persist(live)
      if (canSend(live.thread.session.status)) this.drainQueue(live)
      return 'promptRequired'
    }

    const attempt: Live['steeringInFlight'] extends Map<string, infer V> ? V : never = {
      item,
      phase: 'preparing',
      cancelled: false,
      promise: Promise.resolve('cancelled'),
    }
    attempts.set(itemId, attempt)
    const stillQueued = (): boolean =>
      !attempt.cancelled && live.thread.session.queue.find((i) => i.id === itemId) === item

    const run = (async (): Promise<'steered' | 'promptRequired' | 'cancelled'> => {
      try {
        const fromWaiting = live.thread.session.waitingBackground === true
        const offered = this.parts.pluginMessages.offers(live, item)
          ? await this.parts.pluginMessages.offer(live, item)
          : null
        if (!stillQueued()) return 'cancelled'
        if (offered && 'held' in offered) {
          this.removeQueuedItem(live, itemId, true)
          this.parts.turns.returnToComposer(live, item.content, null)
          this.parts.turns.noteHeld(live, offered.held)
          return 'cancelled'
        }
        const resolved = await this.parts.prompts.resolveAttachments(
          live,
          offered?.content ?? item.content,
        )
        if (!stillQueued()) return 'cancelled'
        const isUserMessage = !item.approval && !item.kettu && !item.from
        const mentionHandles = opensWithSlash(resolved.wire)
          ? null
          : this.parts.botContext.mentionedBotHandlesFor(live, resolved.shown, isUserMessage)
        const botMentionGuidance = mentionHandles
          ? await this.parts.botContext.botMentionGuidanceFor(live, mentionHandles)
          : null
        if (!stillQueued()) return 'cancelled'
        const botContext = this.parts.botContext.steerNeedsBotContext(live, resolved.wire)
          ? await this.parts.botContext.botMainContextFor(live.id, live.record)
          : null
        if (!stillQueued()) return 'cancelled'
        const liveMeta = live.kettuQueued.get(itemId)
        if (liveMeta?.beforeDelivery && liveMeta.due?.() !== false) {
          await liveMeta.beforeDelivery()
          if (!stillQueued()) return 'cancelled'
        }
        if (liveMeta?.due && !liveMeta.due()) {
          this.removeQueuedItem(live, itemId, true)
          return 'cancelled'
        }
        const joins = await this.parts.outsideTurns.join(live, item)
        if (!stillQueued()) return 'cancelled'
        if (!live.turn || live.turn.ended || !live.connection) {
          throw new HostError('busy', t('session.noTurn'))
        }
        if (
          !joins ||
          live.turn.promptDispatched === false ||
          live.turn.autoCompact !== undefined ||
          this.parts.interSession.hasActiveCompaction(live) ||
          this.parts.compact.blocksSteer(live, item)
        ) {
          if (attempts.get(itemId) === attempt) attempts.delete(itemId)
          if (!attempt.cancelled) {
            const { queue } = live.thread.session
            this.core.update(live, { queue: [item, ...queue.filter((i) => i.id !== itemId)] })
            this.core.persist(live)
            if (canSend(live.thread.session.status)) this.drainQueue(live)
          }
          return 'promptRequired'
        }
        // Commit point: once sending begins, concurrent unqueue rejects with noQueued.
        attempt.phase = 'sending'
        if (fromWaiting && live.turn && !live.turn.ended && !live.turn.settledByWait) {
          this.parts.waits.emitWaitingTurnEnd(live, live.turn, this.core.now())
        }
        let steerWire: PromptBlock[] = resolved.wire
        if (botContext) {
          steerWire = [{ type: 'text', text: `${botContext}\n\n` }, ...steerWire]
        }
        if (botMentionGuidance) {
          steerWire = [{ type: 'text', text: `${botMentionGuidance}\n\n` }, ...steerWire]
        }
        const added = this.parts.pluginMessages.fitting(steerWire, offered?.attached ?? [])
        if (added) steerWire = [...steerWire, ...added.blocks]
        steerWire = this.withChannelBlocks(steerWire, item.channel)
        const requeueContent = steerRequeueContent(resolved.shown)
        let outcome
        try {
          outcome = await live.connection.steer(
            live.record.acpSessionId,
            steerWire,
            requeueContent ? { requeueContent } : undefined,
          )
        } catch (error) {
          throw agentError(error)
        }
        const { queue } = live.thread.session
        if (outcome === 'promptRequired') {
          if (attempts.get(itemId) === attempt) attempts.delete(itemId)
          if (!attempt.cancelled) {
            this.core.update(live, { queue: [item, ...queue.filter((i) => i.id !== itemId)] })
            this.core.persist(live)
            if (canSend(live.thread.session.status)) this.drainQueue(live)
          }
          return 'promptRequired'
        }
        if (botContext) this.parts.botContext.botContextSent(live.id)
        const now = this.core.now()
        const steered: ThreadEntry = {
          kind: 'user',
          id: this.core.nextId(live),
          content: resolved.shown,
          at: now,
          ...(fromWaiting ? {} : { steered: true as const }),
          ...(item.from ? { from: item.from } : {}),
          ...(item.device ? { device: item.device } : {}),
          ...(item.approval ? { approval: item.approval } : {}),
          ...(item.kettu ? { kettu: item.kettu } : {}),
          ...(item.channel ? { channel: item.channel } : {}),
          ...(offered?.rewritten ? { rewritten: offered.rewritten } : {}),
          ...(added ? { attached: added.attached } : {}),
        }
        this.core.emit(live, [{ op: 'entry.add', entry: steered }])
        this.parts.prompts.keepOrigin(live, steered)
        this.parts.prompts.commitAttachments(live, resolved)
        if (resolved.ids.length > 0) void this.deps.attachments?.release(resolved.ids)
        live.queuedBy.delete(itemId)
        live.queuedLanguages.delete(itemId)
        const deliveredMeta = live.kettuQueued.get(itemId)
        live.kettuQueued.delete(itemId)
        live.interruptibleWaits.clear()
        // 人工或排队消息插话进当前轮次时，取消本轮结束保持已读的预约；用户主动插话同时清除限额取消态。
        if (live.turn && !live.turn.ended) live.turn.markReadOnEnd = false
        if (isUserMessage) delete live.record.cancelledLimit
        if (fromWaiting && live.turn && !live.turn.ended) {
          this.parts.subagents.recordTurnReportEntry(live, live.turn, live.turn.entryId)
          live.turn.entryId = steered.id
          this.parts.subagents.recordTurnReportEntry(live, live.turn, steered.id)
          live.turn.content = resolved.shown
          live.turn.written = offered?.rewritten
            ? asWritten(resolved.written, offered.rewritten)
            : resolved.written
          live.turn.segmentStartedAt = now
          live.turn.settledByWait = false
          live.turn.notifiedByWait = false
          live.turn.waitingTurnEndId = null
          live.turn.hadOutput = false
          live.userTurn = !item.approval && !item.kettu && !item.from
          live.channelTurn = item.channel !== undefined
          this.parts.botSessions.noteTurnOrigin(live, [{ ...item, own: live.userTurn }])
          if (live.userTurn) {
            if (live.record.origin === 'routine' && live.routineTurnEnded) {
              live.routineUserTakenOver = true
            }
            this.deps.onUserPrompt?.(live.id)
          }
          if (this.parts.waits.isBotWakeupTurn(live, live.turn)) {
            this.parts.waits.armSilentStall(live, live.turn, undefined, { resetRetries: true })
          } else {
            this.parts.waits.disarmSilentStall(live.turn)
          }
        } else if (live.turn && !live.turn.ended) {
          this.parts.subagents.recordTurnReportEntry(live, live.turn, steered.id)
          const own = !item.approval && !item.kettu && !item.from
          this.parts.botSessions.noteTurnOrigin(live, [{ ...item, own }], { joins: true })
          if (own) {
            if (item.channel !== undefined) live.channelTurn = true
            // Disarm silent-stall detection when a user steers into an active turn.
            this.parts.waits.disarmSilentStall(live.turn)
          }
        }
        const rest = queue.filter((i) => i.id !== itemId)
        this.parts.suggestions.stopSuggesting(live.id)
        this.core.update(live, {
          queue: rest,
          ...(rest.length === 0 ? { queuePaused: false } : {}),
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
        deliveredMeta?.onDelivered?.()
        if (item.approval || item.kettu) {
          live.userTurn = false
          live.channelTurn = false
          if (live.record.origin === 'task') {
            this.deps.task?.current?.turnStarted(live.id, { byUser: false })
          }
        }
        this.parts.decisionsUnit.settleWaitingDecisionsForPrompt(live, isUserMessage, {
          notify: false,
        })
        this.parts.cards.settleBlockingGenUi(live, { notify: false })
        this.core.persist(live)
        this.core.touch(live.id)
        if (!isAutomatic(item)) this.skipQuestions(live)
        return 'steered'
      } finally {
        if (attempts.get(itemId) === attempt) attempts.delete(itemId)
      }
    })()

    attempt.promise = run
    return run
  }

  /**
   * 清理已由新消息承接的待答提问卡：
   * - 阻塞型提问卡在任意消息进入当前回合时立即跳过，避免卡住智能体读取新消息；
   * - 当用户开启新一轮对话（空闲态 `sendPrompt` 或等待态 `autoSteer`，`includeNonBlocking = true`）时，
   *   一并结案上一回合遗留的非阻塞异步提问卡（如 Codex `request_user_input_async`），避免滞留 `live.permissions`
   *   阻塞工作流 `report_step`（#4270）；
   * - 同一运行回合内的 `steer` 插话以及卡片自身触发的 `approval` 回传保持 `includeNonBlocking = false`，
   *   不误清当前回合尚未作答的非阻塞异步卡。
   */
  skipQuestions(live: Live, includeNonBlocking = false): void {
    for (const [requestId, pending] of [...live.permissions]) {
      if (pending.questions && (includeNonBlocking || !pending.nonBlocking)) {
        this.parts.permissions.settlePermission(live, requestId, 'withdrawn', 'replaced')
        pending.answer(REPLACED_ANSWER)
        if (pending.outsideTurn) this.parts.permissions.afterAnswer(live)
      }
    }
    if (
      live.pendingInterSession.length > 0 &&
      this.parts.compact.blockingWaitingCount(live) === 0
    ) {
      this.parts.interSession.scheduleInterSessionDelivery(live, true)
    }
  }

  /**
   * Sends a queued prompt now: into the running turn where the agent steers; otherwise as the next
   * turn, by moving it to the front of the queue and stopping this one.
   */
  async sendNow(sessionId: string, itemId: string): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    await this.sendItemNow(await this.parts.release.revive(sessionId), itemId)
  }

  /** Send now on a live session; `queued` when the turn was ending and the prompt stays first. */
  private async sendItemNow(
    live: Live,
    itemId: string,
  ): Promise<'steered' | 'interrupted' | 'queued'> {
    if (live.applyingPendingSwitch) {
      await live.applyingPendingSwitch.catch(() => {})
    }
    const hasPendingSwitch = live.pendingModelSwitch !== null || live.pendingProviderSwitch !== null
    if (!hasPendingSwitch && this.deps.agents.status(live.record.agentId).capabilities.steering) {
      const steerOutcome = await this.steerItemWithOutcome(live, itemId)
      if (steerOutcome === 'steered') return 'steered'
      if (steerOutcome === 'cancelled') return 'queued'
      // 当支持 steering 的 Agent（如后台任务等待期间的 OMP）返回 promptRequired，
      // 但当前回合仍在运行且无法直接发送新消息时，回退到中断当前回合以立即发出队首消息，
      // 避免用户主动点击「立即发送」静默失效。
      if (
        !live.turn ||
        live.turn.ended ||
        canSend(live.thread.session.status) ||
        !live.thread.session.queue.some((i) => i.id === itemId)
      ) {
        return 'queued'
      }
      live.sendNext = true
      try {
        await this.parts.cancel.cancel(live.id)
      } catch (error) {
        live.sendNext = false
        throw error
      }
      return 'interrupted'
    }
    const { queue } = live.thread.session
    const item = queue.find((i) => i.id === itemId)
    if (!item) throw notQueued()
    if (!live.turn || live.turn.ended) throw new HostError('busy', t('session.noTurn'))
    this.core.update(live, { queue: [item, ...queue.filter((i) => i.id !== itemId)] })
    this.core.persist(live)
    live.sendNext = true
    try {
      await this.parts.cancel.cancel(live.id)
    } catch (error) {
      // The stop did not go out, so the turn's end pauses the queue as before.
      live.sendNext = false
      throw error
    }
    return 'interrupted'
  }

  async resumeQueue(sessionId: string): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    await this.parts.subagents.assertSubagentCanPrompt(sessionId)
    this.parts.worktrees.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    const live = await this.parts.release.revive(sessionId)
    if (live.applyingPendingSwitch) {
      await live.applyingPendingSwitch.catch(() => {})
    }
    if (live.record.botTurnRestore) await this.parts.startTool.restoreBotMode(live)
    this.core.update(live, { queuePaused: false })
    this.parts.interSession.drainNextAfterTurn(live)
    if (
      live.pendingInterSession.length > 0 &&
      this.parts.interSession.canSteerInterSession(live) &&
      !this.parts.interSession.shouldPrioritizeUserQueueOverInterSession(live)
    ) {
      this.parts.interSession.scheduleInterSessionDelivery(live, true)
    } else if (this.canAutoSteer(live)) {
      void this.parts.waits.drainWaitingQueue(live)
    }
    this.core.persist(live)
    this.core.touch(live.id)
  }

  /**
   * Sends the oldest waiting prompt when the session is free and the queue is not paused, or even
   * when it is, for the prompt Send now chose.
   */
  drainQueue(live: Live, chosen = false): void {
    if (this.parts.refresh.restartHoldsTurns(live)) {
      if (chosen) live.restart!.sendNext = true
      return
    }
    if (
      this.core.stopped ||
      this.parts.worktrees.runsHeld() ||
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      live.applyingPendingSwitch ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(live.id) ||
      this.hasSendingSteer(live)
    ) {
      return
    }
    if (
      live.record.origin === 'subagent' &&
      !this.parts.subagents.isLiveDirectPromptableSwarmWorker(live.id)
    ) {
      return
    }
    if (!this.deps.agents.has(live.record.agentId)) {
      return
    }
    const { status, queue, queuePaused } = live.thread.session
    if (
      queue.length === 0 ||
      (queuePaused && !chosen) ||
      (!canSend(status) && status !== 'auth_required' && status !== 'failed') ||
      this.parts.worktrees.waitsForWorktree(live)
    ) {
      return
    }
    // The answer sends what waits, once it is there.
    if (this.parts.pluginRouting.waiting(live.id)) return
    if (
      this.parts.limits.evaluatePreSendSwitchForLive(live) !== null ||
      this.parts.limits.routesNext(live)
    ) {
      void this.parts.limits.runPreSendSwitchAndDrainQueue(live, chosen)
      return
    }
    if (this.deps.agents.isDisabled?.(live.record.agentId) === true || !canSend(status)) {
      return
    }
    if (this.parts.botLevels.isChatAboveCeiling(live)) {
      void this.parts.botLevels.capChatThenDrain(live, chosen)
      return
    }
    // Kettu's own messages that are no longer due, such as a reminder for a step that reported
    // meanwhile, are dropped as their turn comes.
    const start = queue.findIndex((item) => live.kettuQueued.get(item.id)?.due?.() !== false)
    const dropped = start === -1 ? queue : queue.slice(0, start)
    for (const item of dropped) {
      this.cancelPreparingSteer(live, item.id)
      live.queuedBy.delete(item.id)
      live.queuedLanguages.delete(item.id)
      const meta = live.kettuQueued.get(item.id)
      live.kettuQueued.delete(item.id)
      meta?.onDropped?.()
    }
    const [next, ...rest] = queue.slice(dropped.length)
    if (!next) {
      this.core.update(live, { queue: [], queuePaused: false })
      this.core.persist(live)
      return
    }
    if (this.parts.outsideTurns.waitsForHelpers(live, next)) {
      if (dropped.length > 0) {
        this.core.update(live, { queue: [next, ...rest] })
        this.core.persist(live)
      }
      return
    }
    if (
      !isCompactCommand(next.content) &&
      isContextWindowFull(live.thread.session.usage) &&
      this.parts.compact.canAutoCompact(live)
    ) {
      if (dropped.length > 0) {
        this.core.update(live, { queue: [next, ...rest] })
        this.core.persist(live)
      }
      this.parts.compact.startAutoCompact(live, { chosen })
      return
    }
    this.cancelPreparingSteer(live, next.id)
    this.core.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    const queuedBy = live.queuedBy.get(next.id)
    live.queuedBy.delete(next.id)
    const queuedLanguage = live.queuedLanguages.get(next.id)
    live.queuedLanguages.delete(next.id)
    const meta = live.kettuQueued.get(next.id)
    live.kettuQueued.delete(next.id)
    meta?.onDelivered?.()
    if (this.parts.botSessions.refuseUnheld(live, next)) {
      this.drainQueue(live)
      return
    }
    this.parts.prompts.sendQueued(live, next, queuedBy, queuedLanguage)
    if (meta?.beforeDelivery && live.turn) {
      const ready = meta.beforeDelivery()
      // A turn stopped before its prompt goes never waits for it.
      ready.catch(() => {})
      live.turn.ready = ready
    }
  }

  pauseQueue(live: Live): void {
    if (live.thread.session.queue.length > 0) this.core.update(live, { queuePaused: true })
  }

  hasQueuedWake(live: Live): boolean {
    return live.thread.session.queue.some(
      (item) => live.kettuQueued.get(item.id)?.wakeInterruptible === true,
    )
  }

  /** Drops any leading Kettu-queued items whose `due` predicate has turned false. */
  dropStaleKettuPrefix(live: Live): void {
    const { queue } = live.thread.session
    if (queue.length === 0) return
    const start = queue.findIndex((item) => live.kettuQueued.get(item.id)?.due?.() !== false)
    const dropped = start === -1 ? queue : queue.slice(0, start)
    if (dropped.length === 0) return
    for (const item of dropped) {
      this.cancelPreparingSteer(live, item.id)
      live.queuedBy.delete(item.id)
      live.queuedLanguages.delete(item.id)
      const meta = live.kettuQueued.get(item.id)
      live.kettuQueued.delete(item.id)
      meta?.onDropped?.()
    }
    const kept = queue.slice(dropped.length)
    this.core.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
    this.core.persist(live)
    if (kept.length === 0) this.core.touch(live.id)
  }

  /** Removes a single queued item and notifies its drop hook when requested. */
  private removeQueuedItem(live: Live, itemId: string, notifyDrop: boolean): void {
    const { queue } = live.thread.session
    if (!queue.some((item) => item.id === itemId)) return
    this.cancelPreparingSteer(live, itemId)
    live.queuedBy.delete(itemId)
    live.queuedLanguages.delete(itemId)
    const meta = live.kettuQueued.get(itemId)
    live.kettuQueued.delete(itemId)
    const rest = queue.filter((item) => item.id !== itemId)
    this.core.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    this.core.persist(live)
    this.core.touch(live.id)
    if (notifyDrop) meta?.onDropped?.()
  }

  /**
   * Delivers a queued Kettu prompt into a running turn that is blocked only in an interruptible
   * wait: via steering when supported, otherwise by interrupting the sleep turn so `endTurn`
   * immediately drains the prompt as the next turn.
   */
  async wakeQueuedItem(live: Live, itemId: string, steerOnly: boolean): Promise<StepSendDelivery> {
    const meta = live.kettuQueued.get(itemId)
    if (meta?.due && !meta.due()) {
      this.removeQueuedItem(live, itemId, true)
      return 'dropped'
    }
    if (steerOnly) live.autoSteering = true
    else live.wakingInterruptible = true
    try {
      const supportsSteering = this.deps.agents.status(live.record.agentId).capabilities.steering
      if (supportsSteering) {
        const outcome = await this.steerItemWithOutcome(live, itemId)
        if (outcome === 'steered') return 'steered'
        if (outcome === 'cancelled') {
          return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'dropped'
        }
        if (meta?.due && !meta.due()) return 'dropped'
        return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
      }
      if (steerOnly) return 'queued'
      await this.sendItemNow(live, itemId)
      return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept Kettu message queued while waking interruptible wait: ${String(error)}`,
      )
      return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
    } finally {
      if (steerOnly) live.autoSteering = false
      else live.wakingInterruptible = false
      this.parts.interSession.maybeResumeInterSessionDelivery(live)
    }
  }

  /** Wakes an active interruptible wait when a workflow handoff prompt is waiting at the front. */
  async drainInterruptibleWait(live: Live): Promise<void> {
    if (!this.parts.waits.canWakeInterruptible(live)) return
    this.dropStaleKettuPrefix(live)
    const next = live.thread.session.queue[0]
    if (!next || live.kettuQueued.get(next.id)?.wakeInterruptible !== true) return
    await this.wakeQueuedItem(live, next.id, false)
  }

  /**
   * Messages the agent took back unsent from its own queue, as on a stop: they wait at the front
   * of the session's queue, paused, as the queue does after a stop, so none goes out unseen.
   */
  requeue(live: Live, items: readonly RequeuedMessage[]): void {
    if (this.core.live.get(live.id) !== live || items.length === 0) return
    const at = this.core.now()
    let addedBlob = false
    const queued: QueuedPrompt[] = items.map((entry) => {
      if (typeof entry === 'string') {
        return { id: randomUUID(), content: [{ type: 'text', text: entry }], at }
      }
      if (entry.content && entry.content.length > 0) {
        return { id: randomUUID(), content: [...entry.content], at }
      }
      const content: UserContent[] = []
      if (entry.text !== '') content.push({ type: 'text', text: entry.text })
      for (const image of entry.images ?? []) {
        const bytes = Buffer.from(image.data, 'base64')
        const hash = createHash('sha256').update(bytes).digest('hex')
        if (!live.blobs.has(hash)) {
          live.blobs.set(hash, { hash, mime: image.mimeType, data: new Uint8Array(bytes) })
          addedBlob = true
        }
        content.push({ type: 'ref', ref: { kind: 'image', mimeType: image.mimeType, blob: hash } })
      }
      if (content.length === 0) content.push({ type: 'text', text: '' })
      return { id: randomUUID(), content, at }
    })
    if (addedBlob) this.parts.checkpoints.scheduleCheckpoint(live)
    this.core.update(live, { queue: [...queued, ...live.thread.session.queue], queuePaused: true })
    this.core.persist(live)
    this.core.touch(live.id)
  }
}
