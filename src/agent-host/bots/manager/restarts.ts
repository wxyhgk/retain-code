// Work started again: retried after a failure, restarted after a host came back, or queued once
// more.

import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  type BotRequest,
  resolveAuthorizedTarget,
} from '@shared/bots'
import { HostError, notFound } from '../../errors'
import { isReleased } from './approvals'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { isQueuedResume, RESUME_PROMPT, resumeFrom } from './resumes'
import { targetPolicy } from './targets'

export class BotRestarts {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'remote' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'deliveries'
      | 'dependencies'
      | 'dispatch'
      | 'handoffState'
      | 'lifecycle'
      | 'queue'
      | 'reconcile'
      | 'records'
      | 'resumes'
      | 'targetAccess'
      | 'targets'
      | 'views'
      | 'waits'
      | 'workState'
    >,
  ) {}

  /** 重启或重新发起任务前，清空旧尝试残留的终态、归档与中断字段，避免脏状态污染新会话。 */
  resetRequestForRestart(request: BotRequest): void {
    request.archivedAt = null
    request.endedAt = null
    request.error = null
    request.summary = null
    request.waitingTitle = null
    request.escalatedEntryId = null
    request.escalatedSessionId = null
    this.parts.approvals.heldAnswers.delete(request.id)
    this.parts.workState.pendingRework.delete(request.id)
    this.parts.workState.wakeBoundaries.delete(request.id)
    this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
    delete request.delivery
    delete request.cutAt
    delete request.reconnectedAt
    delete request.releasedAt
    delete request.waitingUserSince
    delete request.askedAt
    delete request.interruptions
    delete request.workedMs
  }

  /** 重试或恢复任务：支持失败/过期/已停止/等待中重跑，以及审批超时与无审批卡中断态的恢复。 */
  async retryPending(requestId: string): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    const request = this.core.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    const bot = this.core.bots.get(request.botId)
    if (!bot) throw notFound(`Bot ${request.botId} not found`)
    if (request.status === 'approval_timeout') {
      if (bot.paused) throw new HostError('conflict', `Bot "${bot.name}" is paused.`)
      // 若原工作会话已不存在，则直接清理旧状态并干净重新发起新会话，避免续跑报错死循环。
      const probe = await this.parts.reconcile.readWorkStateProbe(request)
      if (probe.kind === 'missing') {
        request.sessionId = null
        return this.restartPending(bot, request, { keepWaiting: false })
      }
      request.archivedAt = null
      const ahead = request.inPlace ? this.parts.queue.writerAhead(request) : null
      if (ahead) this.parts.queue.waitBehind(request, ahead, true)
      if (ahead || !this.parts.queue.hasConcurrencySlot(bot)) return this.queueAgain(bot, request)
      await this.parts.approvals.resumeReleased(bot, request)
      return request
    }
    // 无审批卡的中断待恢复态（重启二次断开/曾暂停）：原会话存活则续跑，失效则直接重开新会话。
    if (request.status === 'waiting_user' && !request.escalatedEntryId) {
      if (bot.paused) throw new HostError('conflict', `Bot "${bot.name}" is paused.`)
      return this.resumeInterruptedWaiting(bot, request)
    }
    if (
      request.status !== 'waiting_host' &&
      request.status !== 'queued' &&
      request.status !== 'failed' &&
      request.status !== 'expired' &&
      request.status !== 'cancelled'
    ) {
      throw new HostError('conflict', `Request ${requestId} is in status ${request.status}.`)
    }
    if (isReleased(request)) {
      if (!this.parts.queue.hasConcurrencySlot(bot)) return request
      if (request.waitsFor && this.parts.dependencies.awaitedState(request).kind === 'wait')
        return request
      this.parts.queue.clearWait(request)
      await this.parts.approvals.resumeReleased(bot, request)
      return request
    }
    // 因启动节流或并发上限排队等待自动续跑的中断任务：允许用户显式手动优先启动，绕过启动冷拉起限流但仍尊重单 Bot/全局并发上限。
    if (isQueuedResume(request)) {
      if (bot.paused) throw new HostError('conflict', `Bot "${bot.name}" is paused.`)
      if (!this.parts.queue.hasConcurrencySlot(bot)) return request
      if (request.waitsFor && this.parts.dependencies.awaitedState(request).kind === 'wait')
        return request
      if (request.inPlace && this.parts.queue.writerAhead(request)) return request
      this.parts.queue.clearWait(request)
      delete request.queuedSince
      delete request.queueAt
      this.parts.resumes.queuedResumeOptions.delete(request.id)
      return this.resumeInterruptedWaiting(bot, request)
    }
    return this.restartPending(bot, request, { keepWaiting: false })
  }

  /** 恢复无审批卡的中断待恢复任务：优先向原工作会话发送继续指令，若原会话已失效则自动重建。 */
  private async resumeInterruptedWaiting(bot: Bot, request: BotRequest): Promise<BotRequest> {
    const probe = await this.parts.reconcile.readWorkStateProbe(request)
    if (probe.kind === 'missing' || !request.sessionId) {
      request.sessionId = null
      return this.restartPending(bot, request, { keepWaiting: false })
    }
    if (probe.kind === 'offline') {
      throw new HostError('conflict', `${request.targetHostName} is still offline.`)
    }
    if (probe.kind === 'failed') {
      const detail = probe.message.trim()
      throw new HostError(
        'unavailable',
        detail
          ? `Could not check work session on ${request.targetHostName}: ${detail}`
          : `Could not check work session on ${request.targetHostName}.`,
      )
    }
    const prevStatus = request.status
    const now = this.core.now()
    request.archivedAt = null
    request.status = 'running'
    request.error = null
    request.endedAt = null
    delete request.cutAt
    delete request.reconnectedAt
    delete request.interruptions
    request.updatedAt = now
    const priorTurnEndedAt =
      request.targetHostId === null
        ? (this.deps.sessions.workState?.(request.sessionId)?.lastTurnEndedAt ??
          this.parts.workState.lastWorkTurnEndedAt.get(request.id) ??
          null)
        : null
    this.parts.workState.wakeBoundaries.set(request.id, { wokeAt: now, priorTurnEndedAt })
    const from = resumeFrom(bot, 'cut')
    try {
      if (request.targetHostId === null) {
        await this.deps.sessions.sendMessage(
          request.sessionId,
          [{ type: 'text', text: RESUME_PROMPT }],
          { kettu: true, from },
        )
      } else {
        const res = await this.parts.targets.callRemote({
          kind: 'send_session',
          hostId: request.targetHostId,
          sessionId: request.sessionId,
          text: RESUME_PROMPT,
          from,
        })
        if (!res.ok) throw new Error(res.message)
      }
    } catch {
      // 原会话已无法接收续跑指令，回退到干净重新发起新会话。
      this.parts.workState.wakeBoundaries.delete(request.id)
      request.status = prevStatus
      return this.restartPending(bot, request, { keepWaiting: false })
    }
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
    return request
  }

  /**
   * Checks the grant again and starts the request, or queues it when no slot is free. An offline
   * computer keeps it waiting with `keepWaiting`, and refuses it otherwise.
   */
  async restartPending(
    bot: Bot,
    request: BotRequest,
    options: { keepWaiting: boolean },
  ): Promise<BotRequest> {
    if (bot.paused) {
      throw new HostError('conflict', `Bot "${bot.name}" is paused.`)
    }
    // 用户手动重启终态任务时，若此前绑定的前置依赖已结束，先清掉过期依赖再重新排队或执行。
    if (request.waitsFor && BOT_TERMINAL_STATUSES.has(request.status)) {
      const wait = this.parts.dependencies.awaitedState(request)
      if (wait.kind !== 'wait') this.parts.queue.clearWait(request)
    }
    if (request.waitsFor) {
      const wait = this.parts.dependencies.awaitedState(request)
      if (wait.kind === 'wait') {
        request.archivedAt = null
        return this.queueAgain(bot, request)
      }
      if (wait.kind === 'fail') {
        await this.parts.dependencies.failAwaited(bot, request, wait.before)
        return request
      }
      if (wait.kind === 'cycle') {
        await this.parts.dependencies.failCyclicWait(bot, request, wait.before)
        return request
      }
      this.parts.queue.clearWait(request)
    }
    if (request.workspace) {
      if (!this.parts.queue.hasConcurrencySlot(bot)) {
        this.resetRequestForRestart(request)
        return this.queueAgain(bot, request)
      }
      return this.parts.queue.launchRequest(bot, request)
    }
    const { targets: allTargets, remoteOk } =
      await this.parts.targets.discoverAllTargetsWithStatus()
    const freshBot = this.core.bots.get(bot.id) ?? bot
    const temporary = this.parts.dispatch.requestTemporaryGrants(freshBot, request)
    const verdict = resolveAuthorizedTarget(
      targetPolicy(freshBot),
      request.targetHostId,
      request.projectPath,
      allTargets,
      temporary,
    )
    if (!verdict.ok) {
      const transientRemoteUnavailable =
        options.keepWaiting &&
        request.targetHostId !== null &&
        (verdict.code === 'host_offline_unknown' ||
          (verdict.code === 'host_not_found' && Boolean(this.deps.remote) && !remoteOk))
      if (transientRemoteUnavailable) {
        if (request.status !== 'waiting_host') {
          this.parts.waits.holdForHost(request)
          await this.parts.records.persistRequests()
          this.parts.deliveries.syncMainDispatchCard(bot, request)
          this.parts.views.emitRequest(request)
        }
        return request
      }
      throw new HostError('forbidden', verdict.reason)
    }
    const authorized = {
      host: verdict.host,
      project: verdict.project,
      source: verdict.source,
      folderAccess: verdict.folderAccess,
    }
    if (request.targetHostId !== null && !authorized.host.online) {
      if (!options.keepWaiting) {
        throw new HostError('conflict', `${request.targetHostName} is still offline.`)
      }
      if (request.status !== 'waiting_host') {
        this.parts.waits.holdForHost(request)
        await this.parts.records.persistRequests()
        this.parts.deliveries.syncMainDispatchCard(bot, request)
        this.parts.views.emitRequest(request)
      }
      return request
    }
    request.projectPath =
      authorized.source === 'extra_folder' && request.targetHostId === null
        ? await this.parts.targetAccess.assertLocalExtraFolderSafeAtDispatch(
            authorized.project.path,
          )
        : authorized.project.path
    request.projectName = authorized.project.name
    request.targetHostName = authorized.host.name
    request.targetPlatform = authorized.host.platform
    if (authorized.source === 'extra_folder') {
      request.extraFolder = true
      request.folderAccess = authorized.folderAccess ?? 'read'
    } else {
      delete request.extraFolder
      delete request.folderAccess
    }
    this.parts.dispatch.capRequestLevel(freshBot, request, authorized, temporary)
    const ahead = this.parts.queue.writerAhead(request)
    if (ahead) this.parts.queue.waitBehind(request, ahead, true)
    if (ahead || !this.parts.queue.hasConcurrencySlot(bot)) {
      this.resetRequestForRestart(request)
      const queued = await this.queueAgain(bot, request)
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
      return queued
    }
    return this.parts.queue.launchRequest(bot, request)
  }

  async queueAgain(bot: Bot, request: BotRequest): Promise<BotRequest> {
    this.parts.queue.markQueued(request)
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(bot)
    return request
  }
}
