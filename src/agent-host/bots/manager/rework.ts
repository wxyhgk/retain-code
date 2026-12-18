// Sending finished work back for rework, and rolling that back when it fails.

import { BOT_TERMINAL_STATUSES, type BotRequest, type BotWorkPermissionAnswer } from '@shared/bots'
import type { FromDevice } from '@shared/thread'
import type { BotChatTitleRollback } from './chat-titles'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

/** 显式返工重新武装任务后的幂等回滚句柄。 */
export interface BotReworkRearmHandle {
  /** 当后续返工消息投递失败时调用，若任务未被其他合法路径推进则完整恢复原状态。 */
  rollback(): Promise<void>
}

/** Boundary recorded when rearming a non-running request so stale prior-turn updates are ignored. */
export interface BotRequestReworkBoundary {
  rearmedAt: number
  priorTurnEndedAt: number | null
  remote: boolean
}

/** 显式返工重新武装前的任务字段快照，用于失败回滚与并发防覆盖。 */
interface BotRequestReworkSnapshot {
  token: symbol
  status: BotRequest['status']
  endedAt: BotRequest['endedAt']
  summary: BotRequest['summary']
  error: BotRequest['error']
  archivedAt: BotRequest['archivedAt']
  updatedAt: BotRequest['updatedAt']
  delivery: BotRequest['delivery']
  cutAt: BotRequest['cutAt']
  reconnectedAt: BotRequest['reconnectedAt']
  releasedAt: BotRequest['releasedAt']
  waitingUserSince: BotRequest['waitingUserSince']
  askedAt: BotRequest['askedAt']
  waitingTitle: BotRequest['waitingTitle']
  escalatedEntryId: BotRequest['escalatedEntryId']
  escalatedSessionId: BotRequest['escalatedSessionId']
  hadFolderReported: boolean
  hadPendingReport: boolean
  hadSuppressedDelivery: boolean
  previousRework: BotRequestReworkBoundary | undefined
  heldAnswer:
    { requestId: string; answer: BotWorkPermissionAnswer; device?: FromDevice } | undefined
  rearmedUpdatedAt: number
  rearmedDelivery: BotRequest['delivery']
}

export class BotRework {
  /** 记录每条任务最近一次显式返工重新武装的令牌，用于并发回滚防覆盖。 */
  private readonly reworkRearmTokens = new WeakMap<BotRequest, symbol>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'chatTitles'
      | 'deliveries'
      | 'folderReports'
      | 'handoffState'
      | 'lifecycle'
      | 'queries'
      | 'records'
      | 'reports'
      | 'resumes'
      | 'stops'
      | 'views'
      | 'workState'
    >,
  ) {}

  /** 将任务原地重新武装为运行中状态，并返回用于发送失败时恢复的完整快照。 */
  applyReworkRearm(
    request: BotRequest,
    options: { clearArchived: boolean },
  ): BotRequestReworkSnapshot {
    const token = Symbol('bot-rework-rearm')
    const hadFolderReported = this.parts.folderReports.folderReported.delete(request.id)
    const hadPendingReport = this.parts.reports.dropPendingReport(request.botId, request.id)
    const hadSuppressedDelivery = this.parts.stops.suppressedDeliveries.delete(request.id)
    const previousRework = this.parts.workState.pendingRework.get(request.id)
    const heldAnswer = this.parts.approvals.heldAnswers.get(request.id)
    this.parts.approvals.heldAnswers.delete(request.id)
    this.parts.workState.pendingRework.delete(request.id)
    this.parts.workState.wakeBoundaries.delete(request.id)
    this.parts.resumes.releaseStartupAutoResumeSlot(request.id)

    const wasRunningUnarchived = request.status === 'running' && request.archivedAt === null
    const knownTurnEndedAt = this.parts.workState.lastWorkTurnEndedAt.get(request.id) ?? null
    const localTurnEndedAt =
      request.targetHostId === null && request.sessionId
        ? (this.deps.sessions.workState?.(request.sessionId)?.lastTurnEndedAt ?? null)
        : null
    const priorCandidates = (
      request.targetHostId === null
        ? [knownTurnEndedAt, request.endedAt, localTurnEndedAt]
        : [knownTurnEndedAt]
    ).filter((ts): ts is number => typeof ts === 'number')
    const priorTurnEndedAt = priorCandidates.length > 0 ? Math.max(...priorCandidates) : null

    const snapshot: BotRequestReworkSnapshot = {
      token,
      status: request.status,
      endedAt: request.endedAt,
      summary: request.summary,
      error: request.error,
      archivedAt: request.archivedAt,
      updatedAt: request.updatedAt,
      delivery: request.delivery,
      cutAt: request.cutAt,
      reconnectedAt: request.reconnectedAt,
      releasedAt: request.releasedAt,
      waitingUserSince: request.waitingUserSince,
      askedAt: request.askedAt,
      waitingTitle: request.waitingTitle,
      escalatedEntryId: request.escalatedEntryId,
      escalatedSessionId: request.escalatedSessionId,
      hadFolderReported,
      hadPendingReport,
      hadSuppressedDelivery,
      previousRework,
      heldAnswer,
      rearmedUpdatedAt: 0,
      rearmedDelivery: undefined,
    }

    // 在发送前同步切换为 running，避免随后迅速到达的 session_update 被 #3681 终态保护忽略。
    request.status = 'running'
    request.endedAt = null
    if (!wasRunningUnarchived) request.summary = null
    request.error = null
    if (options.clearArchived) request.archivedAt = null
    delete request.cutAt
    delete request.reconnectedAt
    delete request.releasedAt
    delete request.waitingUserSince
    delete request.askedAt
    if (request.waitingTitle !== undefined) request.waitingTitle = null
    if (request.escalatedEntryId !== undefined) request.escalatedEntryId = null
    if (request.escalatedSessionId !== undefined) request.escalatedSessionId = null
    // 重新开始运行的回合不再处于停滞交付状态，清除 delivery.stoppedAt。
    if (request.delivery?.stoppedAt !== undefined) {
      const delivery = { ...request.delivery }
      delete delivery.stoppedAt
      request.delivery = delivery
    }
    const rearmedUpdatedAt = this.core.now()
    request.updatedAt = rearmedUpdatedAt
    snapshot.rearmedUpdatedAt = rearmedUpdatedAt
    snapshot.rearmedDelivery = request.delivery
    this.reworkRearmTokens.set(request, token)
    if (!wasRunningUnarchived) {
      this.parts.workState.pendingRework.set(request.id, {
        rearmedAt: rearmedUpdatedAt,
        priorTurnEndedAt,
        remote: request.targetHostId !== null,
      })
    }
    return snapshot
  }

  /** 判断当前任务是否仍停留在本次重新武装后的原始快照，防止回滚覆盖并发新状态。 */
  canRollbackReworkRearm(
    request: BotRequest,
    snapshot: BotRequestReworkSnapshot,
    options: { clearArchived: boolean },
  ): boolean {
    if (this.core.requests.get(request.id) !== request) return false
    if (this.reworkRearmTokens.get(request) !== snapshot.token) return false
    if (request.status !== 'running') return false
    if (
      options.clearArchived
        ? request.archivedAt !== null
        : request.archivedAt !== snapshot.archivedAt
    ) {
      return false
    }
    if (request.updatedAt !== snapshot.rearmedUpdatedAt) return false
    if (request.cutAt !== undefined || request.reconnectedAt !== undefined) return false
    if (request.delivery !== snapshot.rearmedDelivery) return false
    return true
  }

  /** 根据快照原地还原任务字段与关联内存标记。 */
  restoreReworkRearm(request: BotRequest, snapshot: BotRequestReworkSnapshot): void {
    this.reworkRearmTokens.delete(request)
    request.status = snapshot.status
    request.endedAt = snapshot.endedAt
    request.summary = snapshot.summary
    request.error = snapshot.error
    request.archivedAt = snapshot.archivedAt
    request.updatedAt = snapshot.updatedAt
    if (snapshot.delivery === undefined) delete request.delivery
    else request.delivery = snapshot.delivery
    if (snapshot.cutAt === undefined) delete request.cutAt
    else request.cutAt = snapshot.cutAt
    if (snapshot.reconnectedAt === undefined) delete request.reconnectedAt
    else request.reconnectedAt = snapshot.reconnectedAt
    if (snapshot.releasedAt === undefined) delete request.releasedAt
    else request.releasedAt = snapshot.releasedAt
    if (snapshot.waitingUserSince === undefined) delete request.waitingUserSince
    else request.waitingUserSince = snapshot.waitingUserSince
    if (snapshot.askedAt === undefined) delete request.askedAt
    else request.askedAt = snapshot.askedAt
    if (snapshot.waitingTitle === undefined) delete request.waitingTitle
    else request.waitingTitle = snapshot.waitingTitle
    if (snapshot.escalatedEntryId === undefined) delete request.escalatedEntryId
    else request.escalatedEntryId = snapshot.escalatedEntryId
    if (snapshot.escalatedSessionId === undefined) delete request.escalatedSessionId
    else request.escalatedSessionId = snapshot.escalatedSessionId
    if (snapshot.hadFolderReported) this.parts.folderReports.folderReported.add(request.id)
    if (snapshot.hadSuppressedDelivery) this.parts.stops.suppressedDeliveries.add(request.id)
    if (snapshot.previousRework === undefined) this.parts.workState.pendingRework.delete(request.id)
    else this.parts.workState.pendingRework.set(request.id, snapshot.previousRework)
    if (snapshot.heldAnswer !== undefined)
      this.parts.approvals.heldAnswers.set(request.id, snapshot.heldAnswer)
    if (snapshot.hadPendingReport) {
      const bot = this.core.bots.get(request.botId)
      if (bot && !bot.paused && request.archivedAt === null && request.status !== 'cancelled') {
        this.parts.reports.scheduleMainReport(bot, request)
      }
    }
  }

  /**
   * 显式为通过 `send_message` 返工的 Bot 工作会话重新武装任务状态（仅限显式返工发送路径，
   * 保留 `#3681` 对被动 `session_update` 的终态/归档保护）。
   * 若任务处于终态或已归档，则切回 `running`、落盘并刷新主对话派发卡片与前端状态；
   * 返回幂等回滚句柄，供后续消息投递失败时完整恢复。
   */
  async rearmForRework(
    targetHostId: string | null,
    sessionId: string,
  ): Promise<BotReworkRearmHandle | null> {
    await this.parts.lifecycle.load()
    if (this.core.disposed) return null
    const request = this.parts.queries.findLatestRequestForSession(targetHostId, sessionId)
    if (!request) return null
    const bot = this.core.bots.get(request.botId)
    if (!bot) return null
    // 本机工作会话需确认仍归属该 Bot（排除已 detach 转为普通用户会话的历史任务记录）。
    if (targetHostId === null && this.deps.sessions.botRefOf) {
      const ref = this.deps.sessions.botRefOf(sessionId)
      if (!ref || ref.role !== 'work' || ref.botId !== request.botId) return null
    }
    if (!BOT_TERMINAL_STATUSES.has(request.status) && request.archivedAt === null) {
      return null
    }

    const snapshot = this.applyReworkRearm(request, { clearArchived: true })
    if (targetHostId === null) this.deps.sessions.refreshRelease?.(sessionId)
    await this.parts.records.persistRequests()
    let titleRollback: BotChatTitleRollback | undefined
    if (!this.core.disposed) {
      const latestBot = this.core.bots.get(request.botId)
      const titleSync = latestBot
        ? await this.parts.chatTitles.syncChatTitleFromTask(latestBot, request)
        : null
      titleRollback = titleSync?.rollback
      const titledBot = titleSync?.bot ?? latestBot
      if (titledBot) this.parts.deliveries.syncMainDispatchCard(titledBot, request)
      this.parts.views.emitRequest(request)
      if (titledBot)
        await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? titledBot)
      if (!this.core.disposed) {
        await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
      }
    }

    let rolledBack = false
    return {
      rollback: async () => {
        if (rolledBack || this.core.disposed) return
        rolledBack = true
        if (!this.canRollbackReworkRearm(request, snapshot, { clearArchived: true })) return
        this.restoreReworkRearm(request, snapshot)
        if (targetHostId === null) this.deps.sessions.refreshRelease?.(sessionId)
        await this.parts.records.persistRequests()
        const restoredBot = await this.parts.chatTitles.restoreChatTitleFromTask(titleRollback)
        if (this.core.disposed) return
        const latestBot = this.core.bots.get(request.botId) ?? restoredBot ?? undefined
        if (latestBot) this.parts.deliveries.syncMainDispatchCard(latestBot, request)
        this.parts.views.emitRequest(request)
        if (latestBot)
          await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? latestBot)
        if (this.core.disposed) return
        // 回滚仅同步 handoff 视图条目，不重新触发父任务汇报或终态结算。
        for (const handoff of this.parts.handoffState.handoffs.values()) {
          if (handoff.botId === request.botId && handoff.requestIds.includes(request.id)) {
            await this.parts.handoffState.syncHandoffEntry(handoff)
          }
        }
      },
    }
  }
}
