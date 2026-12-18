// Questions a session puts to the user: decision cards, whose answer goes out after a moment in
// which it can be undone, and the cards of the inbox with the answers delivered back.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import {
  buildDecisionFallbackMarkdown,
  DECISION_FORMAT,
  DECISION_LIMITS,
  DECISION_WAIT_MS,
  decisionOptionHeading,
  formatDecisionResumePrompt,
  formatDecisionUndoPrompt,
  type DecisionAnswer,
  type DecisionAnswerKind,
  type DecisionSnapshot,
} from '@shared/decision'
import {
  harnessOf,
  type DecisionEntry,
  type FromDevice,
  type FromKettuEvent,
  type QueuedPrompt,
  type StopReason,
  type ThreadEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { shouldSuppressBotWorkAttention } from '../turns/attention'
import type {
  DecisionCreateRequest,
  DecisionCreateResult,
  DecisionUpdateRequest,
  DecisionUpdateResult,
  DecisionWaitOutcome,
} from '../decision/tools'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import {
  buildAutoTurnFailure,
  isUnattendedInboxSession,
  type InboxSessionMeta,
} from '../inbox/auto-report'
import type { StoredBlob } from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionDecisions {
  private readonly decisionWaits = new Map<string, (outcome: DecisionWaitOutcome) => void>()
  private readonly decisionDispatches = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>
      answer: DecisionAnswer
      portId?: string
      device?: FromDevice
    }
  >()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentInbox'
      | 'agents'
      | 'botMainReportedWorkSessions'
      | 'diagnostics'
      | 'events'
      | 'settings'
      | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'activity' | 'botAccess' | 'checkpoints' | 'permissions' | 'queue' | 'release' | 'viewers'
    >,
  ) {}

  /** Reads an existing decision card's title and context so v2+ updates can omit unchanged fields. */
  decisionTitleAndContext(
    sessionId: string,
    entryId: string,
  ): { title: string; context: string } | null {
    const entry = this.core.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'decision') return null
    return { title: entry.title, context: entry.context }
  }

  /** Creates a visual decision card in the session thread; non-blocking by default. */
  decisionCreated(
    sessionId: string,
    req: DecisionCreateRequest,
    waitMs = DECISION_WAIT_MS,
  ): DecisionCreateResult | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    for (const blob of req.blobs) live.blobs.set(blob.hash, blob)
    const entry: DecisionEntry = {
      kind: 'decision',
      id: this.core.nextId(live),
      format: DECISION_FORMAT,
      version: 1,
      title: req.title,
      context: req.context,
      options: req.options,
      compare: req.compare,
      blocking: req.blocking,
      status: 'waiting',
      answer: null,
      fallbackMarkdown: req.fallbackMarkdown,
      ...(req.fallbackImages.length > 0 ? { fallbackImages: req.fallbackImages } : {}),
      after: agentEntryBefore(live.thread),
      at: this.core.now(),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    let answer: Promise<DecisionWaitOutcome> | undefined
    if (req.blocking) {
      answer = this.armDecisionWait(live, entry.id, entry.title, waitMs)
    } else {
      live.origins.set(`decision:${entry.id}`, entry.id)
      live.lateCards.add(entry.id)
      this.syncWaitingDecisionsRecord(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
      this.deps.events.attention(
        live.id,
        'permission',
        this.core.titleOf(live),
        t('attention.decision', { title: entry.title }),
        { id: entry.id },
      )
    }
    this.core.persist(live)
    return {
      entryId: entry.id,
      version: entry.version,
      status: entry.status,
      ...(answer ? { answer } : {}),
    }
  }

  /** Posts version +1 of an existing decision card, archiving the previous snapshot into `history`. */
  decisionUpdated(
    sessionId: string,
    entryId: string,
    req: DecisionUpdateRequest,
    waitMs = DECISION_WAIT_MS,
  ): DecisionUpdateResult | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const current = live.thread.byId[entryId]
    if (current?.kind !== 'decision') return null
    this.cancelDecisionDispatch(sessionId, entryId)
    this.dropQueuedDecisionEvents(live, new Set([entryId]))
    for (const blob of req.blobs) live.blobs.set(blob.hash, blob)

    const snapshot: DecisionSnapshot = {
      version: current.version,
      title: current.title,
      context: current.context,
      options: current.options,
      compare: current.compare,
      status: current.status,
      answer: current.answer,
      fallbackMarkdown: current.fallbackMarkdown,
      at: current.at,
    }
    const history = [...(current.history ?? []), snapshot].slice(-DECISION_LIMITS.maxHistory)
    const nextVersion = current.version + 1
    const nextTitle = req.title ?? current.title
    const nextContext = req.context ?? current.context

    // Settle any prior blocking waiter before re-arming or switching to non-blocking.
    const priorWait = this.decisionWaits.get(entryId)
    if (priorWait) {
      this.decisionWaits.delete(entryId)
      priorWait({ kind: 'withdrawn' })
    }

    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          version: nextVersion,
          title: nextTitle,
          context: nextContext,
          options: req.options,
          compare: req.compare,
          blocking: req.blocking,
          status: 'waiting',
          answer: null,
          history,
          fallbackMarkdown: req.fallbackMarkdown,
          fallbackImages: req.fallbackImages.length > 0 ? req.fallbackImages : undefined,
          at: this.core.now(),
        },
      },
    ])

    let answer: Promise<DecisionWaitOutcome> | undefined
    if (req.blocking) {
      live.lateCards.delete(entryId)
      answer = this.armDecisionWait(live, entryId, nextTitle, waitMs)
      this.syncWaitingDecisionsRecord(live)
    } else {
      live.origins.set(`decision:${entryId}`, entryId)
      live.lateCards.add(entryId)
      this.syncWaitingDecisionsRecord(live)
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
      this.deps.events.attention(
        live.id,
        'permission',
        this.core.titleOf(live),
        t('attention.decision', { title: nextTitle }),
        { id: entryId },
      )
    }
    this.core.persist(live)
    return {
      entryId,
      version: nextVersion,
      status: 'waiting',
      ...(answer ? { answer } : {}),
    }
  }

  /** Snapshot of session metadata for posting a non-blocking inbox item (`post_inbox` or auto-report). */
  inboxSessionMeta(sessionId: string): InboxSessionMeta | null {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record) return null
    const taskTitle = live
      ? this.core.titleOf(live)
      : (record.customTitle ?? record.title ?? t('session.untitled'))
    const turnId = live?.turn && !live.turn.ended ? live.turn.turnId : undefined
    return {
      sessionId: record.id,
      ...(record.task?.taskId ? { taskId: record.task.taskId } : {}),
      ...(record.projectPath ? { projectPath: record.projectPath } : {}),
      agentId: record.agentId,
      agentName: this.deps.agents.name(record.agentId),
      harness: harnessOf(record.agentId),
      ...(record.bot?.botId ? { botId: record.bot.botId } : {}),
      taskTitle,
      ...(turnId !== undefined ? { turnId } : {}),
    }
  }

  /** Stores preview image/HTML blobs on the session so `sessions.blob` serves them across restarts. */
  storeSessionBlobs(sessionId: string, blobs: readonly StoredBlob[]): boolean {
    if (blobs.length === 0) return true
    const live = this.core.live.get(sessionId)
    if (!live) return false
    for (const blob of blobs) live.blobs.set(blob.hash, blob)
    this.parts.checkpoints.scheduleCheckpoint(live)
    return true
  }

  /**
   * Injects a Kettu follow-up turn into `sessionId` for an answered inbox item (queued if a turn
   * is currently running). Returns false without throwing if the session is gone or archived.
   */
  async deliverInboxAnswer(
    sessionId: string,
    prompt: string,
    event: FromKettuEvent,
    portId?: string,
    device?: FromDevice,
  ): Promise<boolean> {
    const record = this.core.records.get(sessionId)
    if (!record || record.archivedAt !== undefined || record.origin === 'subagent') return false
    try {
      await this.parts.queue.queue(
        sessionId,
        [{ type: 'text', text: prompt }],
        portId,
        device,
        undefined,
        {
          kettu: true,
          from: { sessionId: '', title: '', report: false, event },
        },
      )
      return true
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not deliver inbox answer to ${sessionId}: ${(error as Error).message}`,
      )
      return false
    }
  }

  maybeEmitAutoTurnEndInbox(live: Live, turn: Turn, stopReason: StopReason): void {
    const inbox = this.deps.agentInbox
    if (!inbox) return
    if (stopReason !== 'end_turn') return
    if (turn.autoCompact !== undefined) return
    if (live.closing || live.removing || live.record.archivedAt !== undefined) return
    if (live.record.origin === 'subagent' || live.record.startedBy !== undefined) return
    // Normal turn completions no longer auto-post `report` cards into Overview; clear any
    // lingering auto-generated `failed` item once the session recovers with a clean turn.
    inbox.resolveOpenForSessions?.([live.id], {
      kinds: ['failed'],
      autoGeneratedOnly: true,
      excludeTurnId: turn.turnId,
      label: 'Superseded',
      outcome: 'Superseded by a newer turn',
    })
  }

  maybeEmitAutoTurnFailedInbox(
    live: Live,
    turn: Turn,
    info: { title: string; description?: string; error: string; retryable: boolean },
  ): void {
    const inbox = this.deps.agentInbox
    if (!inbox) return
    if (turn.cancelRequested) return
    if (live.closing || live.removing || live.record.archivedAt !== undefined) return
    if (!isUnattendedInboxSession(live.record)) return
    const isBotWork = live.record.origin === 'bot_work' || live.record.bot?.role === 'work'
    if (
      shouldSuppressBotWorkAttention(
        'error',
        isBotWork,
        this.deps.settings().botWorkNotifications === true,
      )
    ) {
      return
    }
    if (inbox.hasTurnItem(live.id, turn.turnId, ['failed'])) return
    const meta = this.inboxSessionMeta(live.id)
    if (!meta) return
    inbox.resolveOpenForSessions?.([live.id], {
      kinds: ['report', 'failed'],
      autoGeneratedOnly: true,
      excludeTurnId: turn.turnId,
      label: 'Superseded',
      outcome: 'Superseded by a newer turn',
    })
    inbox.add(
      buildAutoTurnFailure({
        meta: { ...meta, turnId: turn.turnId },
        title: info.title,
        ...(info.description !== undefined ? { description: info.description } : {}),
        error: info.error,
        retryable: info.retryable,
        branch: live.record.branch,
        unread: this.parts.viewers.showing(live.id).length === 0,
      }),
    )
  }

  /**
   * Resolves any residual open auto-generated `report`/`failed` inbox cards owned by settled
   * `bot_work` sessions linked to `sessionId` when the user continues or archives `sessionId`.
   */
  resolveBotWorkAutoInboxForContinuation(
    sessionId: string,
    options: { label: string; outcome: string },
  ): void {
    const resolve = this.deps.agentInbox?.resolveOpenForSessions
    if (!resolve) return
    const workIds = this.deps.botMainReportedWorkSessions?.(sessionId) ?? []
    if (workIds.length === 0) return
    resolve(workIds, {
      kinds: ['report', 'failed'],
      autoGeneratedOnly: true,
      label: options.label,
      outcome: options.outcome,
    })
  }

  /** Marks a decision card withdrawn on behalf of the agent. */
  decisionWithdrawn(
    sessionId: string,
    entryId: string,
  ): { entryId: string; status: 'withdrawn' } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision') return null
    this.cancelDecisionDispatch(sessionId, entryId)
    this.dropQueuedDecisionEvents(live, new Set([entryId]))
    if (this.decisionWaits.has(entryId)) {
      this.settleDecisionWait(sessionId, entryId, { kind: 'withdrawn' })
    } else {
      live.origins.delete(`decision:${entryId}`)
      live.lateCards.delete(entryId)
      if (entry.status !== 'withdrawn') {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { status: 'withdrawn', blocking: false } },
        ])
      }
      this.syncWaitingDecisionsRecord(live)
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    this.core.persist(live)
    return { entryId, status: 'withdrawn' }
  }

  /**
   * Records the user's answer to a decision card (first answer wins) and schedules dispatch after
   * the undo grace window (`decisionUndoGraceMs`).
   */
  async answerDecision(
    params: {
      sessionId: string
      entryId: string
      kind: DecisionAnswerKind
      optionId?: string
      note?: string
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<{ answeredAt: number; undoUntil: number }> {
    this.core.recordOf(params.sessionId)
    const live = await this.parts.release.revive(params.sessionId)
    const entry = live.thread.byId[params.entryId]
    if (entry?.kind !== 'decision') throw notFound(t('session.waiting.decision.gone'))

    if (entry.status !== 'waiting') {
      throw new HostError('not_found', t('session.waiting.decision.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.answer?.device ?? null,
      })
    }

    const note = params.note?.trim() || undefined
    let optionId: string | undefined
    let optionLabel: string | undefined
    if (params.kind === 'pick') {
      const picked = entry.options.find((opt) => opt.id === params.optionId)
      if (!picked) throw invalidParams(t('session.waiting.decision.invalidOption'))
      optionId = picked.id
      optionLabel = decisionOptionHeading(picked, entry.options)
    } else if (params.kind === 'revise') {
      if (!note) throw invalidParams(t('session.waiting.decision.noteRequired'))
    }

    const answeredAt = this.core.now()
    const graceMs = Math.max(0, this.core.timings.decisionUndoGraceMs)
    const undoUntil = answeredAt + graceMs
    const answer: DecisionAnswer = {
      kind: params.kind,
      ...(optionId !== undefined ? { optionId } : {}),
      ...(optionLabel !== undefined ? { optionLabel } : {}),
      ...(note !== undefined ? { note } : {}),
      answeredAt,
      ...(device ? { device } : {}),
      pendingDispatch: true,
    }
    const fallbackMarkdown = buildDecisionFallbackMarkdown(
      entry.title,
      entry.context,
      entry.options,
      answer,
    )

    live.origins.delete(`decision:${entry.id}`)
    live.lateCards.delete(entry.id)
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entry.id,
        changes: {
          status: 'answered',
          answer,
          fallbackMarkdown,
        },
      },
    ])
    this.syncWaitingDecisionsRecord(live)
    this.parts.permissions.stopWaiting(live)
    this.core.persist(live)
    this.core.touch(live.id)
    this.parts.activity.updateBadge()

    const key = this.decisionDispatchKey(params.sessionId, params.entryId)
    this.cancelDecisionDispatch(params.sessionId, params.entryId)
    const timer = setTimeout(() => {
      this.decisionDispatches.delete(key)
      void this.commitDecisionAnswer(params.sessionId, params.entryId, answer, portId, device)
    }, graceMs)
    this.decisionDispatches.set(key, { timer, answer, portId, device })
    return { answeredAt, undoUntil }
  }

  /**
   * Undoes the last decision answer: within the 1.2 s grace window nothing is sent and the card
   * returns to waiting; after dispatch, sends a hold-on undo notice to the session and reopens it.
   */
  async undoDecision(
    sessionId: string,
    entryId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ dispatched: boolean }> {
    this.core.recordOf(sessionId)
    const live = await this.parts.release.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision') throw notFound(t('session.waiting.decision.gone'))
    if (entry.status !== 'answered') {
      throw new HostError('conflict', t('session.waiting.decision.cannotUndo'))
    }

    const key = this.decisionDispatchKey(sessionId, entryId)
    const pending = this.decisionDispatches.get(key)
    const fallbackMarkdown = buildDecisionFallbackMarkdown(
      entry.title,
      entry.context,
      entry.options,
      null,
    )

    if (pending) {
      clearTimeout(pending.timer)
      this.decisionDispatches.delete(key)
      const stillBlocking = entry.blocking && this.decisionWaits.has(entryId)
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: entryId,
          changes: {
            status: 'waiting',
            answer: null,
            blocking: stillBlocking,
            fallbackMarkdown,
          },
        },
      ])
      live.origins.set(`decision:${entryId}`, entryId)
      if (stillBlocking) {
        live.lateCards.delete(entryId)
        const status = live.thread.session.status
        if (status === 'running' || status === 'ready') {
          this.core.update(live, { status: 'awaiting_permission' })
        }
      } else {
        live.lateCards.add(entryId)
      }
      this.syncWaitingDecisionsRecord(live)
      this.core.persist(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
      return { dispatched: false }
    }

    // Already dispatched: reopen the card (non-blocking since any blocking wait already resolved)
    // and tell the session to pause before carrying out the undone choice.
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          status: 'waiting',
          answer: null,
          blocking: false,
          fallbackMarkdown,
        },
      },
    ])
    live.origins.set(`decision:${entryId}`, entryId)
    live.lateCards.add(entryId)
    this.syncWaitingDecisionsRecord(live)
    this.core.persist(live)
    this.core.touch(live.id)
    this.parts.activity.updateBadge()

    const undoText = formatDecisionUndoPrompt(entry)
    await this.parts.queue.queue(
      sessionId,
      [{ type: 'text', text: undoText }],
      portId,
      device,
      undefined,
      {
        kettu: true,
        from: {
          sessionId: '',
          title: '',
          report: false,
          event: {
            kind: 'decision_undo',
            decisionId: entry.id,
            title: entry.title,
          },
        },
      },
    )
    return { dispatched: true }
  }

  private decisionDispatchKey(sessionId: string, entryId: string): string {
    return `${sessionId}:${entryId}`
  }

  private cancelDecisionDispatch(sessionId: string, entryId: string): void {
    const key = this.decisionDispatchKey(sessionId, entryId)
    const pending = this.decisionDispatches.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    this.decisionDispatches.delete(key)
  }

  /** Drops queued `decision_answer` / `decision_undo` prompts targeting any of `entryIds`. */
  private dropQueuedDecisionEvents(live: Live, entryIds: ReadonlySet<string>): boolean {
    if (entryIds.size === 0) return false
    const { queue } = live.thread.session
    if (queue.length === 0) return false
    const kept: QueuedPrompt[] = []
    const dropped: QueuedPrompt[] = []
    for (const item of queue) {
      const event = item.from?.event
      if (
        (event?.kind === 'decision_answer' || event?.kind === 'decision_undo') &&
        entryIds.has(event.decisionId)
      ) {
        dropped.push(item)
      } else {
        kept.push(item)
      }
    }
    if (dropped.length === 0) return false
    for (const item of dropped) {
      this.parts.queue.cancelPreparingSteer(live, item.id)
      live.queuedBy.delete(item.id)
      live.queuedLanguages.delete(item.id)
      const meta = live.kettuQueued.get(item.id)
      live.kettuQueued.delete(item.id)
      meta?.onDropped?.()
    }
    this.core.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
    return true
  }

  /**
   * Withdraws waiting decision cards superseded by a new prompt entering the session:
   * - Blocking decisions (`wait: true`) settle on any incoming prompt/steer so the blocked tool
   *   call unblocks instead of deadlocking behind the message;
   * - Non-blocking decisions (`wait: false`) withdraw when the user personally sends or steers a
   *   message (`includeNonBlocking = true`), clearing `permissionCount` and the waiting badge
   *   immediately and across restarts without disturbing other waiting cards on automated turns.
   */
  settleWaitingDecisionsForPrompt(
    live: Live,
    includeNonBlocking: boolean,
    options?: { notify?: boolean },
  ): boolean {
    const withdrawnIds = new Set<string>()
    let changed = false
    const withdrawOne = (entryId: string): void => {
      withdrawnIds.add(entryId)
      changed = true
      this.cancelDecisionDispatch(live.id, entryId)
      if (this.decisionWaits.has(entryId)) {
        this.settleDecisionWait(live.id, entryId, { kind: 'withdrawn' })
        return
      }
      live.origins.delete(`decision:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'decision' && entry.status === 'waiting') {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { status: 'withdrawn', blocking: false } },
        ])
      }
    }

    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'decision' || entry.status !== 'waiting') continue
      const isBlocking = this.decisionWaits.has(entry.id) || entry.blocking
      if (!includeNonBlocking && !isBlocking) continue
      withdrawOne(entry.id)
    }

    for (const [requestId, entryId] of [...live.origins]) {
      if (!requestId.startsWith('decision:') || withdrawnIds.has(entryId)) continue
      const entry = live.thread.byId[entryId]
      const isBlocking =
        this.decisionWaits.has(entryId) || (entry?.kind === 'decision' && entry.blocking)
      if (!includeNonBlocking && !isBlocking) continue
      withdrawOne(entryId)
    }

    if (withdrawnIds.size > 0 && this.dropQueuedDecisionEvents(live, withdrawnIds)) {
      changed = true
    }

    if (includeNonBlocking && live.record.waitingDecisions?.length) {
      this.syncWaitingDecisionsRecord(live)
      changed = true
    } else if (changed) {
      this.syncWaitingDecisionsRecord(live)
    }

    if (!changed) return false
    if (options?.notify !== false) {
      this.parts.permissions.stopWaiting(live)
      this.core.persist(live)
      this.core.touch(live.id)
    } else if (live.thread.session.status === 'awaiting_permission') {
      this.parts.permissions.stopWaiting(live)
    }
    this.parts.activity.updateBadge()
    return true
  }

  private async commitDecisionAnswer(
    sessionId: string,
    entryId: string,
    answer: DecisionAnswer,
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    const record = this.core.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    const live =
      this.core.live.get(sessionId) ??
      (await this.parts.release.revive(sessionId).catch(() => null))
    if (!live) return
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision' || entry.status !== 'answered') return

    const committedAnswer: DecisionAnswer = { ...answer }
    delete committedAnswer.pendingDispatch
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          answer: committedAnswer,
          blocking: false,
        },
      },
    ])
    this.core.persist(live)

    const waitResolve = this.decisionWaits.get(entryId)
    if (waitResolve) {
      this.decisionWaits.delete(entryId)
      const picked =
        committedAnswer.kind === 'pick'
          ? entry.options.find((opt) => opt.id === committedAnswer.optionId)
          : undefined
      waitResolve({
        kind: 'answered',
        answer: committedAnswer,
        ...(picked ? { optionThen: picked.then } : {}),
      })
      return
    }

    const prompt = formatDecisionResumePrompt(entry, committedAnswer)
    const event: FromKettuEvent = {
      kind: 'decision_answer',
      decisionId: entry.id,
      answer: committedAnswer.kind,
      ...(committedAnswer.optionId !== undefined ? { optionId: committedAnswer.optionId } : {}),
      ...(committedAnswer.optionLabel !== undefined
        ? { optionLabel: committedAnswer.optionLabel }
        : {}),
      ...(committedAnswer.note !== undefined ? { note: committedAnswer.note } : {}),
    }
    try {
      await this.parts.queue.queue(
        sessionId,
        [{ type: 'text', text: prompt }],
        portId,
        device,
        undefined,
        {
          kettu: true,
          from: { sessionId: '', title: '', report: false, event },
        },
      )
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not deliver decision answer for ${sessionId}/${entryId}: ${(error as Error).message}`,
      )
    }
  }

  private armDecisionWait(
    live: Live,
    entryId: string,
    title: string,
    waitMs: number,
  ): Promise<DecisionWaitOutcome> {
    live.origins.set(`decision:${entryId}`, entryId)
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.core.titleOf(live),
      t('attention.decision', { title }),
      { id: entryId },
    )
    return new Promise<DecisionWaitOutcome>((resolve) => {
      const timer = setTimeout(
        () => this.settleDecisionWait(live.id, entryId, { kind: 'expired' }),
        waitMs,
      )
      this.decisionWaits.set(entryId, (outcome) => {
        clearTimeout(timer)
        resolve(outcome)
      })
    })
  }

  private settleDecisionWait(
    sessionId: string,
    entryId: string,
    outcome: DecisionWaitOutcome,
  ): void {
    const resolve = this.decisionWaits.get(entryId)
    this.decisionWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`decision:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'decision' && entry.status === 'waiting') {
        const nextStatus = outcome.kind === 'withdrawn' ? 'withdrawn' : 'expired'
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { status: nextStatus, blocking: false },
          },
        ])
      }
      this.syncWaitingDecisionsRecord(live)
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(outcome)
  }

  /** Keeps `record.waitingDecisions` synced with non-blocking waiting decisions for cold summaries. */
  private syncWaitingDecisionsRecord(live: Live): void {
    const waiting: string[] = []
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'decision' && entry.status === 'waiting' && !entry.blocking) {
        waiting.push(entry.id)
      }
    }
    const prev = live.record.waitingDecisions ?? []
    const same = prev.length === waiting.length && prev.every((id, i) => id === waiting[i])
    if (same) return
    if (waiting.length > 0) live.record.waitingDecisions = waiting
    else delete live.record.waitingDecisions
    this.core.syncRecordWaitingDecision(live.record)
    this.core.syncSessionBusy(live.id)
    if (this.core.records.has(live.id)) this.core.saveIndex(live.id)
  }

  /** Withdraws all waiting decision cards of a session (used on archive and delete). */
  async withdrawSessionDecisions(sessionId: string): Promise<void> {
    const prefix = `${sessionId}:`
    for (const [key, pending] of [...this.decisionDispatches]) {
      if (!key.startsWith(prefix)) continue
      clearTimeout(pending.timer)
      this.decisionDispatches.delete(key)
    }

    const record = this.core.records.get(sessionId)
    const live = this.core.live.get(sessionId)
    if (live) {
      const withdrawnIds = new Set<string>()
      let changed = false
      for (const id of live.thread.order) {
        const entry = live.thread.byId[id]
        if (entry?.kind !== 'decision' || entry.status !== 'waiting') continue
        withdrawnIds.add(entry.id)
        changed = true
        if (this.decisionWaits.has(entry.id)) {
          this.settleDecisionWait(live.id, entry.id, { kind: 'withdrawn' })
        } else {
          live.origins.delete(`decision:${entry.id}`)
          live.lateCards.delete(entry.id)
          this.core.emit(live, [
            { op: 'entry.update', id: entry.id, changes: { status: 'withdrawn', blocking: false } },
          ])
        }
      }
      if (withdrawnIds.size > 0 && this.dropQueuedDecisionEvents(live, withdrawnIds)) {
        changed = true
      }
      if (live.record.waitingDecisions) {
        delete live.record.waitingDecisions
        this.core.syncRecordWaitingDecision(live.record)
        this.core.syncSessionBusy(live.id)
        changed = true
      }
      if (changed) {
        this.core.persist(live)
        this.parts.activity.updateBadge()
      }
      return
    }

    if (!record?.waitingDecisions?.length) return
    const pendingIds = new Set(record.waitingDecisions)
    delete record.waitingDecisions
    this.core.syncRecordWaitingDecision(record)
    this.core.syncSessionBusy(record.id)
    if (this.deps.threads) {
      const stored = await this.parts.checkpoints.readThread(record).catch(() => null)
      if (stored) {
        const updated: { pos: number; entry: ThreadEntry }[] = []
        for (const item of stored.entries) {
          if (
            item.entry.kind === 'decision' &&
            item.entry.status === 'waiting' &&
            pendingIds.has(item.entry.id)
          ) {
            updated.push({
              pos: item.pos,
              entry: { ...item.entry, status: 'withdrawn', blocking: false },
            })
          }
        }
        if (updated.length > 0) {
          await this.deps.threads
            .write(sessionId, {
              head: stored.head,
              session:
                record.origin !== 'subagent' && stored.session.subagent != null
                  ? { ...stored.session, subagent: null }
                  : stored.session,
              entries: updated,
            })
            .catch(() => {})
        }
      }
    }
    this.parts.activity.updateBadge()
  }

  /** Number of waiting requests on `live` excluding non-blocking decision cards. */
  nonDecisionWaitingCount(live: Live, now = this.core.now()): number {
    let nonBlockingDecisions = 0
    for (const [requestId, entryId] of live.origins) {
      if (!requestId.startsWith('decision:')) continue
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'decision' && !entry.blocking) nonBlockingDecisions++
    }
    return Math.max(0, this.parts.botAccess.waitingCountOf(live, now) - nonBlockingDecisions)
  }

  /**
   * Stopping or ending a turn cancels only blocking decisions; non-blocking decisions stay
   * waiting until answered, withdrawn by the agent, or the session is archived/deleted. False for
   * a card of another part.
   */
  endCard(live: Live, requestId: string, entryId: string): boolean {
    if (!requestId.startsWith('decision:')) return false
    const entry = live.thread.byId[entryId]
    const isBlocking =
      this.decisionWaits.has(entryId) || (entry?.kind === 'decision' && entry.blocking)
    if (isBlocking) this.settleDecisionWait(live.id, entryId, { kind: 'ended' })
    return true
  }
}
