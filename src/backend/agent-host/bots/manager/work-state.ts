// How a request follows its work session: the state it moves to, the turns it sees, and the reply
// it reads at the end.

import { type Bot, BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import type { SessionInterrupted, StopReason } from '@shared/thread'
import { HostError, notFound } from '../../errors'
import { isReleased } from './approvals'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { isQueuedResume } from './resumes'
import type { BotRequestReworkBoundary } from './rework'
import { updateTurnFailureError } from './approvals'

export class BotWorkState {
  /** Request IDs currently awaiting `readWorkReply` inside `applySessionState`. */
  private readonly readingWorkReply = new Set<string>()
  /** Rearmed requests waiting to observe the new rework turn enter running or end after rearm. */
  private readonly pendingRework = new Map<string, BotRequestReworkBoundary>()
  /** Requests woken by a resume prompt or child folder report, waiting for a newer turn to finish. */
  private readonly wakeBoundaries = new Map<
    string,
    { wokeAt: number; priorTurnEndedAt: number | null }
  >()
  /** Per-request exponential backoff / permanent-stop state for failed delivery worktree cleanups. */
  readonly deliveryCleanupFailures = new Map<
    string,
    { failures: number; nextRetryAt: number; stopped: boolean }
  >()
  deliverySweepInFlight = false
  private readonly lastWorkTurnEndedAt = new Map<string, number>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'remote' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'deliveries'
      | 'folderReports'
      | 'front'
      | 'handoffState'
      | 'inbound'
      | 'lifecycle'
      | 'queries'
      | 'queue'
      | 'reconcile'
      | 'records'
      | 'reports'
      | 'restarts'
      | 'resumes'
      | 'stops'
      | 'targets'
      | 'views'
      | 'workPermissions'
    >,
  ) {}

  /** Moves work waiting for its computer to another computer the Bot may use the same project on. */
  async moveRequest(requestId: string, hostId: string | null): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    const request = this.core.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    const bot = this.core.bots.get(request.botId)
    if (!bot) throw notFound(`Bot ${request.botId} not found`)
    if (request.status !== 'waiting_host') {
      throw new HostError('conflict', `Request ${requestId} is not waiting for its computer.`)
    }
    if (hostId === request.targetHostId) return request
    const targets = await this.parts.targets.discoverAllTargets()
    const host = targets.find((target) => target.hostId === hostId)
    if (!host) throw notFound(`Computer ${hostId ?? 'this computer'} not found`)
    if (!host.online) throw new HostError('conflict', `${host.name} is offline.`)
    // The grant check when it starts decides whether the Bot may work there.
    const project =
      host.projects.find((p) => p.path === request.projectPath) ??
      host.projects.find((p) => p.name === request.projectName) ??
      null
    const before = {
      targetHostId: request.targetHostId,
      targetHostName: request.targetHostName,
      targetPlatform: request.targetPlatform,
      projectPath: request.projectPath,
      projectName: request.projectName,
    }
    request.targetHostId = hostId
    request.targetHostName = host.name
    request.targetPlatform = host.platform
    if (project) {
      request.projectPath = project.path
      request.projectName = project.name
    }
    try {
      return await this.parts.restarts.restartPending(bot, request, { keepWaiting: false })
    } catch (error) {
      Object.assign(request, before)
      throw error
    }
  }

  async applySessionState(
    request: BotRequest,
    update: {
      status: string
      permissionCount: number
      directPermissionCount?: number
      error?: string | null
      branch?: string | null
      archivedAt?: number | null
      workPending?: boolean
      lastTurnEndedAt?: number | null
      lastTurnReason?: StopReason | 'failed' | 'limit' | null
      interrupted?: SessionInterrupted | null
    },
  ): Promise<void> {
    const bot = this.core.bots.get(request.botId)
    if (!bot) return
    if (
      request.sessionId &&
      this.parts.stops.isStoppingSession(request.targetHostId, request.sessionId)
    ) {
      return
    }
    const cutBefore = request.cutAt
    const prevBranch = request.branch
    const prevArchivedAt = request.archivedAt
    if (update.branch) request.branch = update.branch
    if (update.archivedAt) request.archivedAt = update.archivedAt
    const newlyArchived = prevArchivedAt === null && request.archivedAt !== null
    // 处于终态或已归档的任务绝不因被动会话状态更新重新打开；
    // 仅由 sendToWorkSession 与 rearmForRework 在显式返工发送前重新武装。
    const wasTerminalOrArchived =
      BOT_TERMINAL_STATUSES.has(request.status) || request.archivedAt !== null
    if (wasTerminalOrArchived) {
      this.pendingRework.delete(request.id)
      this.wakeBoundaries.delete(request.id)
      delete request.cutAt
      delete request.reconnectedAt
      if (newlyArchived) {
        delete request.queuedSince
        delete request.queueAt
        this.parts.reports.dropPendingReport(request.botId, request.id)
        if (request.sessionId) {
          this.parts.workPermissions.clearTrackedWorkPermissionsSync(request.sessionId, 'cancelled')
        }
      }
      // Reused delivered work sessions (e.g. follow-up `send_message` running a local merge)
      // never leave terminal status, so recheck delivery convergence when a newer turn ends.
      if (
        request.status === 'delivered' &&
        request.archivedAt === null &&
        (update.status === 'ready' || update.status === 'closed') &&
        update.workPending !== true &&
        update.lastTurnEndedAt != null
      ) {
        const prevEnded = this.lastWorkTurnEndedAt.get(request.id) ?? request.endedAt ?? null
        if (prevEnded === null || update.lastTurnEndedAt > prevEnded) {
          this.lastWorkTurnEndedAt.set(request.id, update.lastTurnEndedAt)
          if (
            request.delivery &&
            request.delivery.cleanedAt === undefined &&
            request.delivery.choice !== 'discard'
          ) {
            void this.parts.deliveries.cleanUpDelivery(request)
          } else if (request.projectPath) {
            void this.parts.deliveries.recheckProjectDeliveries(
              request.projectPath,
              request.targetHostId,
              request.id,
            )
          }
        }
      } else if (
        (request.status === 'failed' || request.status === 'cancelled') &&
        request.archivedAt === null &&
        request.worktree &&
        !request.delivery &&
        (update.status === 'ready' || update.status === 'closed' || update.status === 'failed') &&
        update.workPending !== true
      ) {
        // Retry undelivered worktree cleanup if an earlier attempt was skipped while held (running).
        void this.parts.deliveries.cleanUpUndelivered(
          request,
          request.status === 'failed' ? 'request-failed' : 'session-cancelled',
        )
      }
    } else if (
      (request.cutAt !== undefined || request.reconnectedAt !== undefined) &&
      (await this.parts.resumes.settleCut(request, update))
    ) {
      return
    }
    const turnFailure = updateTurnFailureError(update)
    if (!wasTerminalOrArchived && isReleased(request)) {
      // Work that gave its slot up stays put while its session still waits on the card.
      const stillWaiting =
        update.status === 'awaiting_permission' ||
        update.status === 'running' ||
        update.status === 'starting' ||
        update.permissionCount > 0 ||
        (turnFailure === null && update.workPending === true)
      if (stillWaiting) {
        if (request.branch !== prevBranch || request.archivedAt !== prevArchivedAt) {
          request.updatedAt = this.core.now()
          await this.parts.records.persistRequests()
          this.parts.views.emitRequest(request)
        }
        return
      }
      // Its turn ended without the card: settled as running work would be.
      delete request.releasedAt
      this.parts.approvals.dropHeldAnswer(request.id)
      request.status = 'running'
    }
    // Re-read after any await above so concurrent updates never finish the same request twice.
    const prevStatus = request.status
    const terminalOrArchived = BOT_TERMINAL_STATUSES.has(prevStatus) || request.archivedAt !== null
    if (!wasTerminalOrArchived && terminalOrArchived) return
    if (!terminalOrArchived) {
      const enteredActiveTurn =
        update.status === 'running' ||
        update.status === 'starting' ||
        update.status === 'awaiting_permission' ||
        update.permissionCount > 0 ||
        (turnFailure === null && update.workPending === true)
      const enteredWakeTurn =
        update.status === 'running' ||
        update.status === 'starting' ||
        update.status === 'awaiting_permission' ||
        update.permissionCount > 0
      const wake = this.wakeBoundaries.get(request.id)
      if (wake) {
        if (
          enteredWakeTurn ||
          this.parts.reconcile.isCompletedAfterBoundary(
            { rearmedAt: wake.wokeAt, priorTurnEndedAt: wake.priorTurnEndedAt },
            update.lastTurnEndedAt,
          )
        ) {
          this.wakeBoundaries.delete(request.id)
        } else {
          // Ignore stale pre-wake idle/cancelled/failed summaries arriving before the woken
          // session enters its next turn.
          if (
            request.branch !== prevBranch ||
            request.archivedAt !== prevArchivedAt ||
            request.cutAt !== cutBefore
          ) {
            request.updatedAt = this.core.now()
            await this.parts.records.persistRequests()
            this.parts.deliveries.syncMainDispatchCard(bot, request)
            this.parts.views.emitRequest(request)
          }
          return
        }
      }
      const rework = this.pendingRework.get(request.id)
      if (rework) {
        if (enteredActiveTurn) {
          this.pendingRework.delete(request.id)
        } else {
          const completedAfterRearm = this.parts.reconcile.isCompletedAfterBoundary(
            rework,
            update.lastTurnEndedAt,
          )
          if (completedAfterRearm) {
            this.pendingRework.delete(request.id)
          } else {
            // Ignore stale prior-turn idle/cancelled/failed summaries arriving before openTurn
            // transitions the reworked session into running.
            if (
              request.branch !== prevBranch ||
              request.archivedAt !== prevArchivedAt ||
              request.cutAt !== cutBefore
            ) {
              request.updatedAt = this.core.now()
              await this.parts.records.persistRequests()
              this.parts.deliveries.syncMainDispatchCard(bot, request)
              this.parts.views.emitRequest(request)
            }
            return
          }
        }
      }
      const idle =
        update.status !== 'running' &&
        update.status !== 'starting' &&
        update.status !== 'awaiting_permission' &&
        (turnFailure !== null ||
          (update.workPending !== true && !this.parts.folderReports.hasOpenFolderWork(request.id)))
      // Cut off twice, still carrying an unresolved restart interruption, or idle without a
      // finished turn: keep waiting for the user instead of falsely delivering unfinished work.
      const interruptedIdle =
        request.status === 'waiting_user' &&
        idle &&
        turnFailure === null &&
        (((request.interruptions ?? 0) > 1 &&
          !(
            update.interrupted == null &&
            typeof update.lastTurnEndedAt === 'number' &&
            update.lastTurnEndedAt > request.updatedAt
          )) ||
          update.interrupted != null ||
          update.lastTurnEndedAt === null)
      if (!interruptedIdle) {
        if (update.status === 'awaiting_permission' || update.permissionCount > 0) {
          if (
            (update.directPermissionCount ?? 0) > 0 ||
            this.parts.workPermissions.hasEscalatedWorkPermission(request.sessionId)
          ) {
            request.status = 'waiting_user'
          } else if (this.parts.workPermissions.hasHandlingWorkPermission(request.sessionId)) {
            request.status = 'running'
          } else if (request.targetHostId === null) {
            const pendingSnapshots =
              request.sessionId && this.deps.sessions.pendingWorkPermissions
                ? this.deps.sessions.pendingWorkPermissions(request.sessionId)
                : []
            if (pendingSnapshots.length > 0) {
              request.status = 'running'
              for (const snapshot of pendingSnapshots) {
                await this.parts.workPermissions.onWorkPermissionRequested(snapshot)
              }
              if (this.parts.workPermissions.hasEscalatedWorkPermission(request.sessionId)) {
                request.status = 'waiting_user'
              }
            } else {
              // Fallback when no detailed permission snapshot is wired (e.g. legacy or test stub).
              request.status = 'waiting_user'
            }
          } else if (request.sessionId && this.deps.remote) {
            // Remote work session paused: fetch its pending requests and route through the Bot.
            request.status = 'running'
            void this.parts.workPermissions.syncRemoteWorkPermissions(request)
          } else {
            request.status = 'waiting_user'
          }
        } else if (update.status === 'running' || update.status === 'starting') {
          if (request.sessionId && update.permissionCount === 0) {
            this.parts.workPermissions.clearTrackedWorkPermissionsSync(
              request.sessionId,
              'withdrawn',
            )
            request.waitingTitle = null
            request.escalatedEntryId = null
            request.escalatedSessionId = null
          }
          request.status = 'running'
        } else if (update.status === 'failed') {
          if (request.sessionId) {
            this.parts.workPermissions.clearTrackedWorkPermissionsSync(
              request.sessionId,
              'cancelled',
            )
          }
          request.status = 'failed'
          request.waitingTitle = null
          request.escalatedEntryId = null
          request.escalatedSessionId = null
          request.error = update.error ?? 'Session failed.'
          request.endedAt = this.core.now()
        } else if (
          (update.status === 'ready' || update.status === 'closed') &&
          (prevStatus === 'running' ||
            prevStatus === 'waiting_user' ||
            prevStatus === 'received' ||
            (prevStatus === 'queued' && !isQueuedResume(request) && !isReleased(request)))
        ) {
          if (request.sessionId && update.permissionCount === 0) {
            this.parts.workPermissions.clearTrackedWorkPermissionsSync(
              request.sessionId,
              'withdrawn',
            )
            request.waitingTitle = null
            request.escalatedEntryId = null
            request.escalatedSessionId = null
          }
          if (turnFailure !== null) {
            request.status = 'failed'
            request.error = turnFailure
            request.summary = null
            request.endedAt = this.core.now()
          } else if (update.workPending || this.parts.folderReports.hasOpenFolderWork(request.id)) {
            // Its turn ended but what it started still runs: the work is not done yet.
            request.status = 'running'
          } else if (update.interrupted != null) {
            // Unresolved restart interruption while idle: wait for explicit user recovery.
            request.status = 'waiting_user'
          } else if (update.lastTurnReason === 'cancelled') {
            request.status = 'cancelled'
            request.error = null
            request.summary = null
            request.endedAt = this.core.now()
            this.parts.reports.dropPendingReport(bot.id, request.id)
          } else if (update.status === 'closed' && update.lastTurnEndedAt === null) {
            // 会话在未完成任何一轮的情况下异常关闭，不能误判为已完成交付。
            request.status = 'failed'
            request.error = 'Work session closed before finishing.'
            request.summary = null
            request.endedAt = this.core.now()
          } else if (update.status === 'ready' && update.lastTurnEndedAt === null) {
            // Session became ready before completing any turn (for example during initial setup
            // before the first prompt runs); keep running until a turn finishes.
            request.status = 'running'
          } else {
            request.status = 'delivered'
            request.error = null
            request.endedAt = this.core.now()
            this.readingWorkReply.add(request.id)
            let summary: string | null
            try {
              summary = await this.readWorkReply(request)
            } finally {
              this.readingWorkReply.delete(request.id)
            }
            if (
              request.sessionId !== null &&
              this.parts.stops.isStoppingSession(request.targetHostId, request.sessionId)
            ) {
              this.parts.stops.suppressDelivery(request.id)
              return
            }
            if (this.core.disposed || request.status !== 'delivered') return
            request.summary = summary
            await this.parts.deliveries.markDeliveryStopped(bot, request)
          }
        }
      }
    }

    if (
      request.status === prevStatus &&
      request.branch === prevBranch &&
      request.archivedAt === prevArchivedAt &&
      request.cutAt === cutBefore
    ) {
      return
    }
    request.updatedAt = this.core.now()
    if (
      (request.status === 'delivered' || request.status === 'failed') &&
      prevStatus !== request.status
    ) {
      if (update.lastTurnEndedAt != null) {
        this.lastWorkTurnEndedAt.set(request.id, update.lastTurnEndedAt)
      }
      await this.finishRequest(bot, request, prevStatus)
      return
    }
    if (request.status === 'cancelled' && prevStatus !== 'cancelled') {
      this.pendingRework.delete(request.id)
      this.wakeBoundaries.delete(request.id)
      if (update.lastTurnEndedAt != null) {
        this.lastWorkTurnEndedAt.set(request.id, update.lastTurnEndedAt)
      }
      this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
      await this.parts.records.persistRequests()
      if (request.worktree && !request.delivery) {
        void this.parts.deliveries.cleanUpUndelivered(request, 'session-cancelled')
      }
      this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? bot)
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: true })
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(request.botId) ?? bot, request)
      this.parts.queue.drainAfter(request)
      return
    }
    const releasedStartupSlot =
      (request.status !== 'running' || newlyArchived) &&
      this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? bot)
    if (request.status === 'waiting_user' && prevStatus !== 'waiting_user') {
      void this.core.channels.notifyWaitingApproval(request)
    }
    if (newlyArchived) {
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: true })
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(request.botId) ?? bot, request)
      this.parts.queue.drainAfter(request)
    } else if (request.status !== prevStatus) {
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
    }
    if (releasedStartupSlot && this.parts.resumes.hasQueuedResumeWork()) {
      void this.parts.resumes.drainQueuedResumes()
    }
  }

  /** Records work that ended, done or not, and sends its outcome where it goes. */
  async finishRequest(
    bot: Bot,
    request: BotRequest,
    prevStatus: BotRequest['status'],
  ): Promise<void> {
    this.pendingRework.delete(request.id)
    this.wakeBoundaries.delete(request.id)
    this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
    this.parts.queries.recordBotWork(bot.id, request.endedAt ?? this.core.now())
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    if (request.delivery) void this.parts.deliveries.cleanUpDelivery(request)
    else if (request.worktree) {
      void this.parts.deliveries.cleanUpUndelivered(
        request,
        request.status === 'failed' ? 'request-failed' : 'undelivered',
      )
    }
    if (request.status === 'delivered' && request.projectPath) {
      void this.parts.deliveries.recheckProjectDeliveries(
        request.projectPath,
        request.targetHostId,
        request.id,
      )
    }
    const latestBot = this.core.bots.get(request.botId)
    if (
      latestBot &&
      request.status === 'delivered' &&
      prevStatus !== 'delivered' &&
      !this.parts.front.isBotInFront(latestBot)
    ) {
      await this.parts.front.setBotUnread(latestBot.id, true, { emit: false })
    }
    await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? bot)
    void this.parts.inbound.deliverExternalOutcome(bot, request)
    const scheduled = request.parentRequestId
      ? false
      : this.parts.reports.scheduleMainReport(bot, request)
    await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: !scheduled })
    if (scheduled) {
      if (request.sessionId && request.targetHostId === null) {
        this.deps.sessions.refreshRelease?.(request.sessionId)
      }
    } else {
      // When no debounced main report is scheduled (e.g. paused bot, child folder work, or handoff),
      // release the owning chat and work session holds immediately.
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(request.botId) ?? bot, request)
    }
    this.parts.queue.drainAfter(request)
    if (this.parts.queue.isTriggered(request)) {
      void this.parts.queue
        .trimTriggered(this.core.bots.get(bot.id) ?? bot)
        .catch((error: unknown) => {
          this.deps.log('warn', `Could not trim the sessions of bot ${bot.id}: ${String(error)}`)
        })
    }
  }

  async readWorkReply(request: BotRequest): Promise<string | null> {
    if (!request.sessionId) return null
    try {
      if (request.targetHostId === null) {
        return await this.deps.sessions.readLatestReply(request.sessionId)
      }
      const res = await this.parts.targets.callRemote({
        kind: 'read_session_reply',
        hostId: request.targetHostId,
        sessionId: request.sessionId,
      })
      if (res.ok && typeof res.data === 'string') return res.data
    } catch {
      // Ignore read failures and keep summary empty.
    }
    return null
  }

  dispose(): void {
    this.pendingRework.clear()
    this.wakeBoundaries.clear()
    this.readingWorkReply.clear()
    this.deliveryCleanupFailures.clear()
  }

  /** When the request's work session last ended a turn, as this host saw it. */
  lastTurnEndedAt(requestId: string): number | undefined {
    return this.lastWorkTurnEndedAt.get(requestId)
  }

  /** The rework a request waits to see start or end, if it was sent back. */
  reworkOf(requestId: string): BotRequestReworkBoundary | undefined {
    return this.pendingRework.get(requestId)
  }

  setRework(requestId: string, boundary: BotRequestReworkBoundary): void {
    this.pendingRework.set(requestId, boundary)
  }

  clearRework(requestId: string): void {
    this.pendingRework.delete(requestId)
  }

  /** When a request was woken, and the turn it waits to see end after that. */
  wakeOf(requestId: string): { wokeAt: number; priorTurnEndedAt: number | null } | undefined {
    return this.wakeBoundaries.get(requestId)
  }

  noteWake(requestId: string, boundary: { wokeAt: number; priorTurnEndedAt: number | null }): void {
    this.wakeBoundaries.set(requestId, boundary)
  }

  clearWake(requestId: string): void {
    this.wakeBoundaries.delete(requestId)
  }

  /** Forgets the rework and the wake a request waited on. */
  forgetTurns(requestId: string): void {
    this.pendingRework.delete(requestId)
    this.wakeBoundaries.delete(requestId)
  }

  /** Whether the reply of a request's work is being read right now. */
  isReadingReply(requestId: string): boolean {
    return this.readingWorkReply.has(requestId)
  }

  /** The requests whose reply is being read right now. */
  readingReplies(): IterableIterator<string> {
    return this.readingWorkReply.values()
  }

  /** Forgets the reply read and the last turn of a request that is removed. */
  forgetReply(requestId: string): void {
    this.readingWorkReply.delete(requestId)
    this.lastWorkTurnEndedAt.delete(requestId)
  }
}
