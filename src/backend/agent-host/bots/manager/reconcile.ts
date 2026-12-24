// Bringing requests in line with their sessions: work that ended or went missing while nobody
// watched.

import { BOT_TERMINAL_STATUSES, type BotRequest, type BotWorkSessionState } from '@shared/bots'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { isReleased, isQueuedResume, updateTurnFailureError, isLeftToUser } from '../resume-order'
import type { BotManagerDeps } from '../manager-deps'

export class BotReconcile {
  /** Local request IDs currently being reconciled against live session state to prevent overlap. */
  private readonly reconcilingRequestIds = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'remote' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'deliveries'
      | 'handoffState'
      | 'handoffs'
      | 'queue'
      | 'records'
      | 'reports'
      | 'restarts'
      | 'resumes'
      | 'stops'
      | 'targets'
      | 'views'
      | 'waits'
      | 'workPermissions'
      | 'workState'
    >,
  ) {}

  /** 启动恢复：将在建会话阶段意外中断（仍停留在 received 或无 sessionId 的 running）的僵尸请求结算为失败。 */
  async reconcileStaleUnstartedWork(): Promise<void> {
    if (this.core.disposed) return
    const stale = [...this.core.requests.values()].filter(
      (r) =>
        r.archivedAt === null &&
        (r.status === 'received' || (r.status === 'running' && r.sessionId === null)) &&
        !this.parts.handoffState.hasOpenChildWork(r),
    )
    for (const request of stale) {
      if (this.core.disposed) return
      const bot = this.core.bots.get(request.botId)
      if (!bot || BOT_TERMINAL_STATUSES.has(request.status) || request.archivedAt !== null) continue
      if (request.targetHostId !== null && request.sessionId === null && this.deps.remote) {
        const probe = await this.parts.restarts.findExistingRemoteSession(request)
        if (this.core.disposed) return
        if (
          this.core.requests.get(request.id) !== request ||
          BOT_TERMINAL_STATUSES.has(request.status) ||
          request.archivedAt !== null ||
          request.sessionId !== null
        ) {
          continue
        }
        if (probe.kind === 'found') {
          const adopted = await this.parts.restarts.adoptRemoteSession(bot, request, probe.match)
          if (adopted) continue
        }
        if (probe.kind === 'offline' || probe.kind === 'failed') {
          if (probe.kind === 'failed') {
            this.deps.log(
              'warn',
              `Could not probe existing remote Bot work ${request.id} on ${request.targetHostName}: ${probe.message}`,
            )
          }
          delete request.cutAt
          delete request.reconnectedAt
          if (request.waitingSince === undefined) {
            request.waitingSince =
              Number.isFinite(request.updatedAt) && request.updatedAt > 0
                ? request.updatedAt
                : this.core.now()
          }
          this.parts.waits.holdForHost(request)
          await this.parts.records.persistRequests()
          if (this.core.disposed) return
          const latestBot = this.core.bots.get(bot.id) ?? bot
          this.parts.deliveries.syncMainDispatchCard(latestBot, request)
          this.parts.views.emitRequest(request)
          await this.parts.views.emitBotChanged(latestBot)
          await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
          continue
        }
      }
      const prevStatus = request.status
      const now = this.core.now()
      delete request.cutAt
      delete request.reconnectedAt
      request.status = 'failed'
      request.error = 'Task was interrupted before its work session started.'
      request.summary = null
      request.endedAt = now
      request.updatedAt = now
      await this.parts.workState.finishRequest(bot, request, prevStatus)
    }
  }

  /** Returns whether `lastTurnEndedAt` proves a turn completed after a rework or wake boundary. */
  isCompletedAfterBoundary(
    boundary: { rearmedAt: number; priorTurnEndedAt: number | null; remote?: boolean },
    lastTurnEndedAt: number | null | undefined,
  ): boolean {
    if (typeof lastTurnEndedAt !== 'number') return false
    if (boundary.remote) {
      return boundary.priorTurnEndedAt !== null && lastTurnEndedAt > boundary.priorTurnEndedAt
    }
    return (
      lastTurnEndedAt >= boundary.rearmedAt &&
      (boundary.priorTurnEndedAt !== null ? lastTurnEndedAt > boundary.priorTurnEndedAt : true)
    )
  }

  /** Reconciles one local unfinished request against its live SessionManager snapshot. */
  async reconcileLocalRequestState(
    request: BotRequest,
    options: { treatMissingAsFailed: boolean },
  ): Promise<void> {
    if (this.core.disposed || typeof this.deps.sessions.workState !== 'function') return
    if (
      this.core.requests.get(request.id) !== request ||
      request.targetHostId !== null ||
      request.archivedAt !== null ||
      request.supersededBy ||
      BOT_TERMINAL_STATUSES.has(request.status) ||
      !request.sessionId ||
      request.cutAt !== undefined ||
      this.parts.resumes.isResuming(request.id) ||
      this.parts.queue.isLaunching(request.id) ||
      this.reconcilingRequestIds.has(request.id) ||
      this.parts.stops.isStoppingSession(null, request.sessionId) ||
      this.parts.handoffState.hasOpenChildWork(request)
    ) {
      return
    }
    this.reconcilingRequestIds.add(request.id)
    try {
      const state = this.deps.sessions.workState(request.sessionId)
      if (!state) {
        if (options.treatMissingAsFailed) {
          await this.failMissingWork(request)
        }
        return
      }
      if (state.archivedAt != null) {
        await this.parts.workState.applySessionState(request, state)
        return
      }
      const stateFailed = updateTurnFailureError(state) !== null
      const activeInState =
        state.status === 'running' ||
        state.status === 'starting' ||
        state.status === 'awaiting_permission' ||
        state.permissionCount > 0 ||
        (!stateFailed && state.workPending === true)

      const rework = this.parts.workState.reworkOf(request.id)
      if (rework) {
        if (activeInState || this.isCompletedAfterBoundary(rework, state.lastTurnEndedAt)) {
          await this.parts.workState.applySessionState(request, state)
        }
        return
      }
      const wake = this.parts.workState.wakeOf(request.id)
      if (wake) {
        if (
          activeInState ||
          this.isCompletedAfterBoundary(
            { rearmedAt: wake.wokeAt, priorTurnEndedAt: wake.priorTurnEndedAt },
            state.lastTurnEndedAt,
          )
        ) {
          await this.parts.workState.applySessionState(request, state)
        }
        return
      }

      if (request.status === 'waiting_user' || isReleased(request)) {
        const settledIdle =
          (state.status === 'ready' || state.status === 'closed') &&
          state.permissionCount === 0 &&
          state.workPending !== true &&
          state.interrupted == null &&
          (state.lastTurnReason === 'cancelled' ||
            (state.lastTurnEndedAt !== null &&
              (!isLeftToUser(request) || state.lastTurnEndedAt > request.updatedAt)))
        if (
          state.status === 'running' ||
          state.status === 'starting' ||
          stateFailed ||
          settledIdle
        ) {
          await this.parts.workState.applySessionState(request, state)
        }
        return
      }

      if (
        request.status === 'running' ||
        request.status === 'received' ||
        (request.status === 'queued' && !isQueuedResume(request))
      ) {
        const waiting =
          this.deps.sessions.isSessionWaiting?.(request.sessionId) === true ||
          state.status === 'awaiting_permission' ||
          state.permissionCount > 0
        if (waiting) {
          if (!this.parts.workPermissions.hasHandlingWorkPermission(request.sessionId)) {
            await this.parts.workState.applySessionState(request, state)
          }
          return
        }
        if (this.deps.sessions.isSessionRunning(request.sessionId)) {
          return
        }
        const settledIdle =
          (state.status === 'ready' || state.status === 'closed') &&
          state.permissionCount === 0 &&
          state.workPending !== true &&
          state.interrupted == null &&
          (state.lastTurnReason === 'cancelled' ||
            state.lastTurnEndedAt !== null ||
            state.status === 'closed')
        if (stateFailed || settledIdle) {
          await this.parts.workState.applySessionState(request, state)
        }
      }
    } finally {
      this.reconcilingRequestIds.delete(request.id)
    }
  }

  /**
   * Reconciles local unfinished work, stale pending reports, and settled handoffs on startup or
   * when viewing/querying a Bot so completed or vanished work sessions never leak `bot work` holds.
   */
  async reconcileLocalActiveWork(options: {
    botId?: string
    treatMissingAsFailed: boolean
    sessionIds?: ReadonlySet<string>
  }): Promise<void> {
    if (this.core.disposed) return
    this.parts.reports.purgeStalePendingReports(options.botId)
    if (typeof this.deps.sessions.workState === 'function') {
      const candidates = [...this.core.requests.values()].filter(
        (r) =>
          r.targetHostId === null &&
          r.archivedAt === null &&
          !r.supersededBy &&
          !BOT_TERMINAL_STATUSES.has(r.status) &&
          r.sessionId !== null &&
          r.cutAt === undefined &&
          (!options.botId || r.botId === options.botId) &&
          (!options.sessionIds || options.sessionIds.has(r.sessionId)),
      )
      for (const request of candidates) {
        if (this.core.disposed) return
        await this.reconcileLocalRequestState(request, {
          treatMissingAsFailed: options.treatMissingAsFailed,
        })
      }
    }
    if (this.core.disposed) return
    const staleHandoffs = [...this.parts.handoffState.inFlight()]
      .filter(
        (h) =>
          (!options.botId || h.botId === options.botId) &&
          !this.parts.handoffs.startingHandoffs.has(h.id) &&
          h.phase === 'waiting_requests' &&
          !this.parts.handoffState.hasActiveHandoffRequests(h) &&
          !this.parts.reports.hasPendingMainReportForHandoff(h.botId, h) &&
          !this.parts.handoffState.hasActiveChildHandoffs(h),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const handoff of staleHandoffs) {
      if (this.core.disposed) return
      if (
        this.parts.handoffs.startingHandoffs.has(handoff.id) ||
        !this.parts.handoffState.handoffs.has(handoff.id) ||
        handoff.phase !== 'waiting_requests' ||
        this.parts.handoffState.hasActiveHandoffRequests(handoff) ||
        this.parts.reports.hasPendingMainReportForHandoff(handoff.botId, handoff) ||
        this.parts.handoffState.hasActiveChildHandoffs(handoff)
      ) {
        continue
      }
      await this.parts.handoffState.settleHandoffFromRequests(handoff)
    }
  }

  /** 将底层工作会话已丢失（本机或远端）的未终结任务结算为失败，并清空失效 sessionId 释放并发槽位。 */
  async failMissingWork(request: BotRequest): Promise<void> {
    const bot = this.core.bots.get(request.botId)
    if (!bot || BOT_TERMINAL_STATUSES.has(request.status) || request.archivedAt !== null) return
    const prevStatus = request.status
    const now = this.core.now()
    if (request.sessionId) {
      this.parts.workPermissions.clearTrackedWorkPermissionsSync(request.sessionId, 'cancelled')
    }
    this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
    this.parts.workState.forgetTurns(request.id)
    delete request.cutAt
    delete request.reconnectedAt
    delete request.releasedAt
    delete request.queuedSince
    delete request.queueAt
    delete request.waitingUserSince
    delete request.askedAt
    request.waitingTitle = null
    request.escalatedEntryId = null
    request.escalatedSessionId = null
    this.parts.queue.rememberIgnoredRemoteSession(request)
    request.sessionId = null
    request.status = 'failed'
    request.error = 'Work session no longer exists.'
    request.summary = null
    request.endedAt = now
    request.updatedAt = now
    await this.parts.workState.finishRequest(bot, request, prevStatus)
  }

  /** 探测工作会话状态，明确区分「已读取」「明确不存在」「目标离线」「非离线失败」「本机探测不可用」。 */
  async readWorkStateProbe(
    request: BotRequest,
  ): Promise<
    | { kind: 'found'; state: BotWorkSessionState }
    | { kind: 'missing' }
    | { kind: 'offline'; message: string }
    | { kind: 'failed'; message: string }
    | { kind: 'unavailable' }
  > {
    if (!request.sessionId) return { kind: 'missing' }
    if (request.targetHostId === null) {
      if (typeof this.deps.sessions.workState !== 'function') return { kind: 'unavailable' }
      const state = this.deps.sessions.workState(request.sessionId)
      return state ? { kind: 'found', state } : { kind: 'missing' }
    }
    const res = await this.parts.targets.callRemote({
      kind: 'session_state',
      hostId: request.targetHostId,
      sessionId: request.sessionId,
    })
    if (res.ok) {
      if (res.data && typeof res.data === 'object') {
        return { kind: 'found', state: res.data as BotWorkSessionState }
      }
      return {
        kind: 'failed',
        message: `Invalid session state response from ${request.targetHostName}.`,
      }
    }
    if (res.code === 'not_found' || /session not found/i.test(res.message)) {
      return { kind: 'missing' }
    }
    if (res.code === 'offline' || res.code === 'timeout') {
      return { kind: 'offline', message: res.message }
    }
    return { kind: 'failed', message: res.message }
  }

  dispose(): void {
    this.reconcilingRequestIds.clear()
  }
}
