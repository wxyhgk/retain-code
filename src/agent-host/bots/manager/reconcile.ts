// Bringing requests in line with their sessions: work that ended or went missing while nobody
// watched.

import { BOT_TERMINAL_STATUSES, type BotRequest, type BotWorkSessionState } from '@shared/bots'
import { isReleased } from './approvals'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { isQueuedResume } from './resumes'

export class BotReconcile {
  /** Local request IDs currently being reconciled against live session state to prevent overlap. */
  readonly reconcilingRequestIds = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chats'
      | 'folderReports'
      | 'handoffState'
      | 'queue'
      | 'reports'
      | 'resumes'
      | 'stops'
      | 'targets'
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
        !this.parts.folderReports.hasOpenFolderWork(r.id),
    )
    for (const request of stale) {
      if (this.core.disposed) return
      const bot = this.core.bots.get(request.botId)
      if (!bot || BOT_TERMINAL_STATUSES.has(request.status) || request.archivedAt !== null) continue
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

  /** Drops stale or non-reportable entries from `pendingReports` and restores missing timers/releases. */
  private purgeStalePendingReports(botIdFilter?: string): void {
    for (const [botId, rawItems] of [...this.parts.reports.pendingReports.entries()]) {
      if (botIdFilter && botId !== botIdFilter) continue
      const bot = this.core.bots.get(botId)
      const kept: BotRequest[] = []
      const droppedChats = new Set<string>()
      for (const item of rawItems) {
        const valid =
          bot !== undefined &&
          !bot.paused &&
          this.core.requests.get(item.id) === item &&
          item.archivedAt === null &&
          !item.supersededBy &&
          BOT_TERMINAL_STATUSES.has(item.status) &&
          item.status !== 'cancelled'
        if (valid) {
          kept.push(item)
        } else if (bot) {
          const chatSessionId = this.parts.chats.chatSessionOfRequest(bot, item)
          if (chatSessionId) droppedChats.add(chatSessionId)
        }
      }
      if (kept.length !== rawItems.length) {
        if (kept.length > 0) {
          this.parts.reports.pendingReports.set(botId, kept)
        } else {
          this.parts.reports.pendingReports.delete(botId)
          const timer = this.parts.reports.reportTimers.get(botId)
          if (timer) {
            clearTimeout(timer)
            this.parts.reports.reportTimers.delete(botId)
          }
          if (bot?.mainSessionId) droppedChats.add(bot.mainSessionId)
        }
        for (const sessionId of droppedChats) {
          this.deps.sessions.refreshRelease?.(sessionId)
        }
      }
      if (
        kept.length > 0 &&
        !this.parts.reports.reportTimers.has(botId) &&
        (this.parts.reports.flushingReports.get(botId) ?? 0) === 0 &&
        kept.some(
          (item) =>
            !item.sessionId ||
            !this.parts.stops.isStoppingSession(item.targetHostId, item.sessionId),
        )
      ) {
        this.parts.reports.armReportTimer(botId)
      }
    }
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
      this.parts.resumes.resumingInFlight.has(request.id) ||
      this.parts.queue.launchingWriters.has(request.id) ||
      this.reconcilingRequestIds.has(request.id) ||
      this.parts.stops.isStoppingSession(null, request.sessionId) ||
      this.parts.folderReports.hasOpenFolderWork(request.id)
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
      const activeInState =
        state.status === 'running' ||
        state.status === 'starting' ||
        state.status === 'awaiting_permission' ||
        state.permissionCount > 0 ||
        state.workPending === true

      const rework = this.parts.workState.pendingRework.get(request.id)
      if (rework) {
        if (activeInState || this.isCompletedAfterBoundary(rework, state.lastTurnEndedAt)) {
          await this.parts.workState.applySessionState(request, state)
        }
        return
      }
      const wake = this.parts.workState.wakeBoundaries.get(request.id)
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
              ((request.interruptions ?? 0) <= 1 || state.lastTurnEndedAt > request.updatedAt)))
        if (
          state.status === 'running' ||
          state.status === 'starting' ||
          state.status === 'failed' ||
          Boolean(state.error) ||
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
        if (state.status === 'failed' || Boolean(state.error) || settledIdle) {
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
    this.purgeStalePendingReports(options.botId)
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
    const staleHandoffs = [...this.parts.handoffState.handoffs.values()]
      .filter(
        (h) =>
          (!options.botId || h.botId === options.botId) &&
          h.phase === 'waiting_requests' &&
          !this.parts.handoffState.hasActiveHandoffRequests(h) &&
          !this.parts.reports.hasPendingMainReportForHandoff(h.botId, h),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const handoff of staleHandoffs) {
      if (this.core.disposed) return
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
    this.parts.workState.pendingRework.delete(request.id)
    this.parts.workState.wakeBoundaries.delete(request.id)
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
    if (res.code === 'offline') {
      return { kind: 'offline', message: res.message }
    }
    return { kind: 'failed', message: res.message }
  }
}
