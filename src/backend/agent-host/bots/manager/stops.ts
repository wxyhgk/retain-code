// Cancelling requests and stopping their sessions, with the deliveries a stop interrupts.

import { randomUUID } from 'node:crypto'
import { BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import { notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import type { RemoteStops } from '../../sessions/remote-cascade'

export class BotStops {
  /** Ref-counted `${hostId ?? ''}\0${sessionId}` keys currently inside `stop_session`. */
  private readonly stoppingSessions = new Map<string, number>()
  /** Active `beginSessionStop` guards keyed by stopId for leak-free release. */
  private readonly activeStops = new Map<string, { keys: string[]; requestIds: string[] }>()
  /** Request IDs whose in-flight delivery was interrupted by `beginSessionStop`. */
  readonly suppressedDeliveries = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'chats'
      | 'clocks'
      | 'deliveries'
      | 'deliveryActions'
      | 'folderReports'
      | 'handoffState'
      | 'handoffs'
      | 'lifecycle'
      | 'queries'
      | 'queue'
      | 'reconcile'
      | 'records'
      | 'reports'
      | 'resumes'
      | 'targets'
      | 'views'
      | 'waits'
      | 'workPermissions'
      | 'workState'
    >,
  ) {}

  /** Cancels a queued, waiting_host, or running Bot request. */
  async cancelRequest(requestId: string): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall([requestId])
    return this.cancelRequestInternal(requestId, new Set())
  }

  async cancelRequestInternal(requestId: string, visited: Set<string>): Promise<BotRequest> {
    const request = this.core.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    if (visited.has(requestId)) return request
    visited.add(requestId)
    const bot = this.core.bots.get(request.botId)
    const now = this.core.now()
    // Establish the terminal cancelled state and drop pending reports before stopping the session
    // so synchronous session updates emitted during teardown cannot mark it delivered.
    request.status = 'cancelled'
    request.waitingTitle = null
    request.escalatedEntryId = null
    request.escalatedSessionId = null
    request.summary = null
    request.error = null
    this.parts.approvals.heldAnswers.delete(request.id)
    this.parts.workState.pendingRework.delete(request.id)
    this.parts.workState.wakeBoundaries.delete(request.id)
    const hadChildOutcomes = this.parts.handoffs.requestChildHandoffs.delete(request.id)
    const releasedStartupSlot = this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
    delete request.cutAt
    delete request.reconnectedAt
    delete request.queuedSince
    delete request.queueAt
    request.endedAt = now
    request.updatedAt = now
    this.parts.clocks.syncClock(request)
    this.parts.clocks.clearWorkStallMonitor(request.id)
    this.parts.reports.dropPendingReport(request.botId, request.id)
    const chatSessionId = bot ? this.parts.chats.chatSessionOfRequest(bot, request) : null
    if (request.sessionId) {
      if (bot && chatSessionId) {
        this.parts.reports.dropQueuedMainReports(
          bot.id,
          chatSessionId,
          [request.sessionId],
          request.targetHostId,
        )
      }
      await this.parts.workPermissions.settleAllWorkPermissions(request.sessionId, 'cancelled')
      if (request.targetHostId === null) {
        if (this.deps.sessions.stopSession) {
          await this.deps.sessions.stopSession(request.sessionId).catch(() => {})
        } else {
          await this.deps.sessions.archiveSession(request.sessionId).catch(() => {})
        }
      } else {
        await this.parts.targets
          .callRemote({
            kind: 'stop_session',
            hostId: request.targetHostId,
            sessionId: request.sessionId,
          })
          .catch(() => {})
      }
    }
    await this.parts.records.persistRequests()
    if (hadChildOutcomes) await this.parts.handoffState.persistHandoffs()
    if (request.worktree && !request.delivery) {
      // The turn just stopped ended later than the last one seen from that computer.
      if (request.targetHostId !== null) this.parts.workState.lastWorkTurnEndedAt.delete(request.id)
      void this.parts.deliveryActions.cleanUpUndelivered(request, 'request-cancelled')
    }
    if (bot) {
      this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(bot)
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: true })
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(bot.id) ?? bot, request)
      this.parts.queue.drainAfter(request)
    } else {
      this.parts.views.emitRequest(request)
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: true })
      if (releasedStartupSlot || this.parts.resumes.hasQueuedResumeWork()) {
        void this.parts.resumes.drainQueuedResumes()
      }
    }
    // Cancel any open downstream hand-offs spawned by this cancelled request so they do not
    // continue running orphaned in the background.
    const childHandoffs = [...this.parts.handoffState.handoffs.values()].filter((handoff) =>
      this.parts.handoffState.isChildHandoffOfRequest(handoff, request),
    )
    for (const childHandoff of childHandoffs) {
      for (const childReqId of [...childHandoff.requestIds]) {
        const childReq = this.core.requests.get(childReqId)
        if (childReq && !BOT_TERMINAL_STATUSES.has(childReq.status) && !visited.has(childReqId)) {
          await this.cancelRequestInternal(childReqId, visited).catch(() => {})
        }
      }
      if (this.parts.handoffState.handoffs.has(childHandoff.id)) {
        await this.parts.handoffState.settleHandoff(
          childHandoff,
          'failed',
          'Parent task was cancelled.',
          true,
          false,
        )
      }
    }
    return request
  }

  private stopSessionKey(hostId: string | null, sessionId: string): string {
    return `${hostId ?? ''}\0${sessionId}`
  }

  isStoppingSession(hostId: string | null, sessionId: string): boolean {
    return (this.stoppingSessions.get(this.stopSessionKey(hostId, sessionId)) ?? 0) > 0
  }

  private collectStoppedRequests(
    targetHostId: string | null,
    sessionIds: ReadonlySet<string>,
    cascade: boolean,
  ): BotRequest[] {
    const matched = new Map<string, BotRequest>()
    for (const req of this.core.requests.values()) {
      if (req.targetHostId === targetHostId && req.sessionId && sessionIds.has(req.sessionId)) {
        matched.set(req.id, req)
      }
    }
    if (!cascade || matched.size === 0) return [...matched.values()]
    // Walk child Bot requests linked by parentRequestId and open child hand-offs, deepest first.
    const ordered: BotRequest[] = []
    const visited = new Set<string>()
    const visit = (req: BotRequest): void => {
      if (visited.has(req.id)) return
      visited.add(req.id)
      for (const candidate of this.core.requests.values()) {
        if (candidate.parentRequestId === req.id) visit(candidate)
      }
      for (const handoff of this.parts.handoffState.handoffs.values()) {
        if (!this.parts.handoffState.isChildHandoffOfRequest(handoff, req)) continue
        for (const reqId of handoff.requestIds) {
          const child = this.core.requests.get(reqId)
          if (child) visit(child)
        }
      }
      ordered.push(req)
    }
    for (const req of matched.values()) visit(req)
    return ordered
  }

  /** Marks a session (and cascaded Bot child work) as stopping so racing updates cannot report it. */
  beginSessionStop(params: {
    callerSessionId: string
    targetHostId: string | null
    sessionId: string
    cascade: boolean
  }): string {
    const stopId = randomUUID()
    const keys = new Set<string>([this.stopSessionKey(params.targetHostId, params.sessionId)])
    const requestIds: string[] = []
    const matched = this.collectStoppedRequests(
      params.targetHostId,
      new Set([params.sessionId]),
      params.cascade,
    )
    for (const req of matched) {
      this.parts.clocks.clearWorkStallMonitor(req.id)
      if (req.sessionId) keys.add(this.stopSessionKey(req.targetHostId, req.sessionId))
      if (this.parts.workState.isReadingReply(req.id)) {
        this.suppressedDeliveries.add(req.id)
        requestIds.push(req.id)
      }
    }
    const keyList = [...keys]
    for (const key of keyList) {
      this.stoppingSessions.set(key, (this.stoppingSessions.get(key) ?? 0) + 1)
    }
    this.activeStops.set(stopId, { keys: keyList, requestIds })
    return stopId
  }

  private releaseStopGuard(stopId: string | undefined): {
    requestIds: string[]
    localSessionIds: string[]
  } {
    if (!stopId) return { requestIds: [], localSessionIds: [] }
    const entry = this.activeStops.get(stopId)
    if (!entry) return { requestIds: [], localSessionIds: [] }
    this.activeStops.delete(stopId)
    const localSessionIds: string[] = []
    for (const key of entry.keys) {
      const next = (this.stoppingSessions.get(key) ?? 1) - 1
      if (next > 0) this.stoppingSessions.set(key, next)
      else this.stoppingSessions.delete(key)
      if (key.startsWith('\0')) localSessionIds.push(key.slice(1))
    }
    return { requestIds: entry.requestIds, localSessionIds }
  }

  /** Releases an in-flight stop guard if `stop_session` failed before stopping the target. */
  cancelSessionStop(stopId: string): void {
    const { requestIds, localSessionIds } = this.releaseStopGuard(stopId)
    for (const id of requestIds) this.suppressedDeliveries.delete(id)
    this.parts.reports.rearmReportTimers()
    // Re-check local sessions whose terminal updates may have been ignored while the stop guard was active.
    if (localSessionIds.length > 0) {
      void this.parts.reconcile
        .reconcileLocalActiveWork({
          sessionIds: new Set(localSessionIds),
          treatMissingAsFailed: false,
        })
        .catch(() => {})
    }
  }

  /**
   * Finalizes `stop_session` for matching Bot work requests: establishes a terminal `cancelled`
   * state, cancels pending or queued completion reports, and reconciles handoffs and queues.
   */
  async finishSessionStop(params: {
    stopId?: string
    callerSessionId: string
    targetHostId: string | null
    sessionIds: readonly string[]
    cascade: boolean
  }): Promise<RemoteStops> {
    const elsewhere: RemoteStops = { stopped: [], failed: [] }
    this.releaseStopGuard(params.stopId)
    if (this.core.disposed) return elsewhere
    await this.parts.lifecycle.load()
    if (this.core.disposed) return elsewhere

    const idSet = new Set(params.sessionIds)
    const matched = this.collectStoppedRequests(params.targetHostId, idSet, params.cascade)
    const matchedIds = new Set(matched.map((req) => req.id))
    const touchedBots = new Set<string>()
    const cancelledRequests: BotRequest[] = []
    let clearedChildOutcomes = false

    for (const request of matched) {
      const bot = this.core.bots.get(request.botId)
      const droppedPending = this.parts.reports.dropPendingReport(request.botId, request.id)
      const wasReading = this.parts.workState.isReadingReply(request.id)
      const wasSuppressed = this.suppressedDeliveries.delete(request.id)
      const reportChat = bot ? this.parts.chats.chatSessionOfRequest(bot, request) : null
      const droppedMain =
        bot && reportChat && request.sessionId
          ? this.parts.reports.dropQueuedMainReports(
              bot.id,
              reportChat,
              [request.sessionId],
              request.targetHostId,
            )
          : 0
      const parent = request.parentRequestId
        ? this.core.requests.get(request.parentRequestId)
        : undefined
      const droppedFolder =
        parent?.sessionId && request.sessionId && this.deps.sessions.dropPendingReports
          ? this.deps.sessions.dropPendingReports(
              parent.sessionId,
              [request.sessionId],
              request.targetHostId,
            )
          : 0
      const unReportedChild =
        Boolean(request.parentRequestId) &&
        parent !== undefined &&
        !BOT_TERMINAL_STATUSES.has(parent.status) &&
        !this.parts.folderReports.isReported(request.id)
      const shouldCancel =
        !BOT_TERMINAL_STATUSES.has(request.status) ||
        droppedPending ||
        wasReading ||
        wasSuppressed ||
        droppedMain > 0 ||
        droppedFolder > 0 ||
        unReportedChild

      if (!shouldCancel) continue

      const now = this.core.now()
      const wasOpen = !BOT_TERMINAL_STATUSES.has(request.status)
      request.status = 'cancelled'
      request.waitingTitle = null
      request.escalatedEntryId = null
      request.escalatedSessionId = null
      request.summary = null
      request.error = null
      this.parts.workState.forgetTurns(request.id)
      this.parts.waits.lastWaitingProbeFailure.delete(request.id)
      if (this.parts.handoffs.requestChildHandoffs.delete(request.id)) clearedChildOutcomes = true
      this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
      delete request.cutAt
      delete request.reconnectedAt
      delete request.queuedSince
      delete request.queueAt
      request.endedAt = now
      request.updatedAt = now
      this.parts.clocks.syncClock(request)
      this.parts.clocks.clearWorkStallMonitor(request.id)

      if (request.parentRequestId) {
        const stoppedByParent =
          parent?.sessionId === params.callerSessionId ||
          matchedIds.has(request.parentRequestId) ||
          (parent !== undefined && BOT_TERMINAL_STATUSES.has(parent.status))
        if (stoppedByParent) {
          this.parts.folderReports.markReported(request.id)
        }
      }

      if (request.sessionId) {
        await this.parts.workPermissions.settleAllWorkPermissions(request.sessionId, 'cancelled')
        // Cascaded nested hand-off sessions are not direct sub-sessions of the stopped session,
        // so SessionManager.stopSession did not stop them yet.
        const alreadyStoppedBySessionManager =
          request.targetHostId === params.targetHostId && idSet.has(request.sessionId)
        if (!alreadyStoppedBySessionManager) {
          if (request.targetHostId === null) {
            if (this.deps.sessions.stopSession) {
              await this.deps.sessions.stopSession(request.sessionId).catch(() => {})
            } else {
              await this.deps.sessions.archiveSession(request.sessionId).catch(() => {})
            }
          } else {
            const answer = await this.parts.targets.callRemote({
              kind: 'stop_session',
              hostId: request.targetHostId,
              sessionId: request.sessionId,
            })
            const ref = {
              id: request.sessionId,
              title: request.title,
              hostId: request.targetHostId,
              hostName: request.targetHostName,
            }
            if (!answer.ok) elsewhere.failed.push({ ...ref, reason: answer.message })
            else if (wasOpen) elsewhere.stopped.push(ref)
          }
        }
      }
      if (this.core.disposed) return elsewhere

      cancelledRequests.push(request)
      touchedBots.add(request.botId)
      if (bot) this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
    }

    // Also drop any queued reports in the caller's Bot main session if the stopped session was
    // outside the Bot request ledger.
    const callerBotId = this.parts.chats.botIdOfChat(params.callerSessionId)
    if (callerBotId && params.sessionIds.length > 0) {
      this.parts.reports.dropQueuedMainReports(
        callerBotId,
        params.callerSessionId,
        params.sessionIds,
        params.targetHostId,
      )
    }

    // Re-arm report timers for any unrelated pending reports that were deferred during the stop.
    this.parts.reports.rearmReportTimers()

    if (cancelledRequests.length > 0) {
      await this.parts.records.persistRequests()
      if (clearedChildOutcomes) await this.parts.handoffState.persistHandoffs()
      if (this.core.disposed) return elsewhere
      for (const botId of touchedBots) {
        const bot = this.core.bots.get(botId)
        if (bot) {
          await this.parts.views.emitBotChanged(bot)
        }
      }
      for (const request of cancelledRequests) {
        await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: true })
        this.parts.queries.refreshReleaseForRequest(this.core.bots.get(request.botId), request)
      }
      const drainBotIds = new Set(touchedBots)
      for (const request of cancelledRequests) {
        for (const other of this.core.requests.values()) {
          if (other.status === 'queued' && other.waitsFor === request.id) {
            drainBotIds.add(other.botId)
          }
        }
      }
      this.parts.queue.scheduleDrainForBots(drainBotIds)
    }
    return elsewhere
  }

  dispose(): void {
    this.stoppingSessions.clear()
    this.activeStops.clear()
    this.suppressedDeliveries.clear()
  }

  /** Keeps a request's delivery from going out while its session is stopped. */
  suppressDelivery(requestId: string): void {
    this.suppressedDeliveries.add(requestId)
  }

  /** Lets a request's delivery go out again; true when it had been held. */
  forgetSuppressedDelivery(requestId: string): boolean {
    return this.suppressedDeliveries.delete(requestId)
  }
}
