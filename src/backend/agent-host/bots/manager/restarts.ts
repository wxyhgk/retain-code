// Work started again: retried after a failure, restarted after a host came back, or queued once
// more.

import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  type BotRequest,
  type BotRemoteAnswer,
  type BotRemoteRequestSessionMatch,
  type BotWorkSessionState,
} from '@shared/bots'
import { HostError, notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import {
  isReleased,
  isQueuedResume,
  RESUME_PROMPT,
  updateTurnFailureError,
  LEFT_TO_USER,
} from '../resume-order'
import type { BotManagerDeps } from '../manager-deps'
import type { StopReason, SessionInterrupted } from '@shared/thread'
import { effectiveBotRequestLevel, botWorktreeForLevel } from '@shared/bot-grants'
import { normalizeWorktreeBaseBranch } from '@shared/branch-name'
import { readHoldOf, holdsReadThere } from '@shared/bot-read-agents'
import { readNotHeld } from '../../sessions/read-hold'
import { assertNotReplaced } from '../replaced-work'
import { resumeArrived, ResumeUnsure, ResumeRefused } from '../remote-resume'
import { isHostOutdated } from '../webhook-fields'

export class BotRestarts {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'agents' | 'log' | 'remote' | 'sessions'>,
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
      | 'targetsUnit'
      | 'views'
      | 'waits'
      | 'workLevels'
      | 'workState'
    >,
  ) {}

  /** 重启或重新发起任务前，清空旧尝试残留的终态、归档与中断字段，避免脏状态污染新会话。 */
  resetRequestForRestart(request: BotRequest): void {
    this.parts.queue.rememberIgnoredRemoteSession(request)
    request.sessionId = null
    request.startedAt = null
    request.archivedAt = null
    request.endedAt = null
    request.error = null
    request.summary = null
    request.waitingTitle = null
    request.escalatedEntryId = null
    request.escalatedSessionId = null
    this.parts.approvals.dropHeldAnswer(request.id)
    this.parts.workState.forgetTurns(request.id)
    this.parts.waits.lastWaitingProbeFailure.delete(request.id)
    this.parts.deliveries.cleanedUndeliveredWorktrees.delete(request.id)
    this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
    delete request.delivery
    delete request.worktreeBase
    delete request.cutAt
    delete request.reconnectedAt
    delete request.releasedAt
    delete request.waitingUserSince
    delete request.askedAt
    delete request.interruptions
    delete request.resume
    delete request.workedMs
  }

  shouldProbeRemoteAfterDispatchError(answer: Extract<BotRemoteAnswer, { ok: false }>): boolean {
    return (
      answer.code === 'offline' ||
      answer.code === 'timeout' ||
      /timed?\s*out|timeout/i.test(answer.message)
    )
  }

  private parseRemoteRequestMatch(
    raw: unknown,
    excluded?: ReadonlySet<string>,
  ): BotRemoteRequestSessionMatch | null {
    if (!raw || typeof raw !== 'object') return null
    const record = raw as Partial<BotRemoteRequestSessionMatch>
    if (typeof record.sessionId !== 'string' || record.sessionId.trim().length === 0) return null
    if (excluded?.has(record.sessionId) || excluded?.has(record.sessionId.trim())) return null
    const rawState =
      record.state && typeof record.state === 'object'
        ? (record.state as Partial<BotWorkSessionState>)
        : null
    const state: BotWorkSessionState = {
      status: typeof rawState?.status === 'string' ? rawState.status : 'running',
      permissionCount: typeof rawState?.permissionCount === 'number' ? rawState.permissionCount : 0,
      error: typeof rawState?.error === 'string' ? rawState.error : null,
      lastTurnEndedAt:
        typeof rawState?.lastTurnEndedAt === 'number' ? rawState.lastTurnEndedAt : null,
      ...(rawState?.lastTurnReason !== undefined
        ? { lastTurnReason: rawState.lastTurnReason }
        : {}),
      workPending: rawState?.workPending === true,
      ...(rawState?.archivedAt !== undefined ? { archivedAt: rawState.archivedAt } : {}),
      ...(rawState?.pinnedAt !== undefined ? { pinnedAt: rawState.pinnedAt } : {}),
      ...(rawState?.interrupted !== undefined ? { interrupted: rawState.interrupted } : {}),
    }
    return {
      sessionId: record.sessionId,
      branch: typeof record.branch === 'string' ? record.branch : null,
      ...(typeof record.worktree === 'boolean' ? { worktree: record.worktree } : {}),
      ...(typeof record.baseBranch === 'string' || record.baseBranch === null
        ? { baseBranch: record.baseBranch }
        : {}),
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
      state,
      ...(typeof record.deliveryAt === 'number' || record.deliveryAt === null
        ? { deliveryAt: record.deliveryAt }
        : {}),
    }
  }

  async findExistingRemoteSession(
    request: BotRequest,
  ): Promise<
    | { kind: 'found'; match: BotRemoteRequestSessionMatch }
    | { kind: 'not_found' }
    | { kind: 'offline'; message: string }
    | { kind: 'failed'; message: string }
  > {
    if (request.targetHostId === null || !this.deps.remote) return { kind: 'not_found' }
    const excluded = this.parts.queue.ignoredRemoteSessionSet(request)
    const res = await this.parts.targets.callRemote({
      kind: 'find_request_session',
      hostId: request.targetHostId,
      botId: request.botId,
      requestId: request.id,
      ...(excluded && excluded.size > 0 ? { excludeSessionIds: [...excluded] } : {}),
    })
    if (!res.ok) {
      if (res.code === 'not_found') return { kind: 'not_found' }
      if (res.code === 'offline' || res.code === 'timeout') {
        return { kind: 'offline', message: res.message }
      }
      return { kind: 'failed', message: res.message }
    }
    if (res.data === null || res.data === undefined) return { kind: 'not_found' }
    if (typeof res.data !== 'object') {
      return {
        kind: 'failed',
        message: `Invalid request session lookup response from ${request.targetHostName}.`,
      }
    }
    const rawSessionId = (res.data as { sessionId?: unknown }).sessionId
    if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
      return {
        kind: 'failed',
        message: `Invalid request session lookup response from ${request.targetHostName}.`,
      }
    }
    if (excluded?.has(rawSessionId) || excluded?.has(rawSessionId.trim())) {
      return { kind: 'not_found' }
    }
    const match = this.parseRemoteRequestMatch(res.data, excluded)
    return match
      ? { kind: 'found', match }
      : {
          kind: 'failed',
          message: `Invalid request session lookup response from ${request.targetHostName}.`,
        }
  }

  /** Applies a reconciled remote session state, settling terminal status before applying `archivedAt`. */
  async applyAdoptedSessionState(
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
    if (update.archivedAt != null && !BOT_TERMINAL_STATUSES.has(request.status)) {
      await this.parts.workState.applySessionState(request, { ...update, archivedAt: null })
      if (!this.core.disposed && request.archivedAt === null) {
        await this.parts.workState.applySessionState(request, update)
      }
      return
    }
    await this.parts.workState.applySessionState(request, update)
  }

  /** Adopts an already-created remote session for a request whose dispatch timed out or dropped. */
  async adoptRemoteSession(
    bot: Bot,
    request: BotRequest,
    match: {
      sessionId: string
      branch?: string | null
      worktree?: boolean
      baseBranch?: string | null
      createdAt?: number
      state?: BotWorkSessionState | null
      deliveryAt?: number | null
    },
    options?: {
      inLaunch?: boolean
      skipApplyState?: boolean
    },
  ): Promise<boolean> {
    if (this.core.disposed) return false
    if (this.core.requests.get(request.id) !== request) return false
    if (
      request.archivedAt !== null ||
      request.supersededBy ||
      BOT_TERMINAL_STATUSES.has(request.status)
    ) {
      return false
    }
    if (request.sessionId !== null) return false
    if (this.parts.queue.isIgnoredRemoteSession(request, match.sessionId)) return false

    const st = match.state ?? null
    const alreadyTerminal =
      st !== null &&
      (st.status === 'failed' ||
        updateTurnFailureError(st) !== null ||
        ((st.status === 'ready' || st.status === 'closed') &&
          st.permissionCount === 0 &&
          st.workPending !== true &&
          st.interrupted == null &&
          (st.lastTurnReason === 'cancelled' ||
            st.lastTurnEndedAt !== null ||
            st.status === 'closed')))
    const now = this.core.now()
    const level = effectiveBotRequestLevel(request)
    const useWorktree = botWorktreeForLevel(level, {
      workspace: request.workspace,
      extraFolder: request.extraFolder,
    })
    request.sessionId = match.sessionId
    this.parts.waits.lastWaitingProbeFailure.delete(request.id)
    request.branch = typeof match.branch === 'string' ? match.branch : null
    request.worktree =
      useWorktree &&
      (typeof match.worktree === 'boolean'
        ? match.worktree
        : request.branch !== null && !request.currentBranch)
    if (request.worktree) this.parts.queue.noteIsolated(request)
    const resolvedBase = normalizeWorktreeBaseBranch(match.baseBranch ?? null)
    if (resolvedBase !== null) request.worktreeBase = resolvedBase
    else delete request.worktreeBase
    request.status = 'running'
    request.startedAt =
      typeof match.createdAt === 'number' &&
      Number.isFinite(match.createdAt) &&
      match.createdAt >= request.createdAt &&
      match.createdAt <= now
        ? match.createdAt
        : now
    request.endedAt = null
    request.error = null
    request.summary = null
    delete request.cutAt
    delete request.reconnectedAt
    if (alreadyTerminal) {
      delete request.waitingSince
    } else {
      this.parts.waits.noteWaitOver(bot, request)
    }
    request.updatedAt = now

    if (options?.inLaunch) return true

    await this.parts.records.persistRequests()
    if (this.core.disposed) return true
    const latestBot = this.core.bots.get(bot.id) ?? bot
    this.parts.deliveries.syncMainDispatchCard(latestBot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(latestBot)
    await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
    if (options?.skipApplyState || this.core.disposed) return true

    if (
      typeof match.deliveryAt === 'number' &&
      match.deliveryAt !== (request.delivery?.reportedAt ?? null)
    ) {
      await this.parts.deliveries.pullRemoteDelivery(request)
    }
    if (this.core.disposed) return true
    if (match.state) {
      await this.applyAdoptedSessionState(request, match.state)
    } else {
      const probe = await this.parts.reconcile.readWorkStateProbe(request)
      if (!this.core.disposed && probe.kind === 'found') {
        await this.applyAdoptedSessionState(request, probe.state)
      }
    }
    return true
  }

  /** Adopts a remote session when its `dispatch_session` response arrives after bridge timeout. */
  async onLateRemoteDispatchResult(params: {
    hostId: string
    botId: string
    requestId: string
    data: {
      sessionId?: unknown
      branch?: unknown
      worktree?: unknown
      baseBranch?: unknown
    }
  }): Promise<void> {
    await this.parts.lifecycle.load()
    if (this.core.disposed) return
    const sessionId = typeof params.data.sessionId === 'string' ? params.data.sessionId.trim() : ''
    if (!sessionId) return
    const request = this.core.requests.get(params.requestId)
    if (
      !request ||
      request.targetHostId !== params.hostId ||
      request.botId !== params.botId ||
      request.sessionId !== null ||
      (request.status !== 'waiting_host' && request.status !== 'received') ||
      request.archivedAt !== null ||
      request.supersededBy ||
      this.parts.waits.activeRequestStarts.has(request.id) ||
      this.parts.waits.dispatchingRemote.has(request.id)
    ) {
      return
    }
    const bot = this.core.bots.get(request.botId)
    if (!bot) return
    await this.adoptRemoteSession(bot, request, {
      sessionId,
      branch: typeof params.data.branch === 'string' ? params.data.branch : null,
      ...(typeof params.data.worktree === 'boolean' ? { worktree: params.data.worktree } : {}),
      ...(typeof params.data.baseBranch === 'string' || params.data.baseBranch === null
        ? { baseBranch: params.data.baseBranch }
        : {}),
    })
  }

  /** Fails when work from outside may only read and its agent cannot be held to that there. */
  assertReadHeld({ agentId, targetHostId }: BotRequest): void {
    const held = targetHostId === null ? readHoldOf(agentId) !== 'none' : holdsReadThere(agentId)
    if (held) return
    throw readNotHeld(this.deps.agents().find((agent) => agent.id === agentId)?.name ?? agentId)
  }

  /** 重试或恢复任务：支持失败/过期/已停止/等待中重跑，以及审批超时与无审批卡中断态的恢复。 */
  async retryPending(requestId: string): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall([requestId])
    this.parts.workState.deliveryCleanupFailures.delete(requestId)
    const request = this.core.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    const bot = this.core.bots.get(request.botId)
    if (!bot) throw notFound(`Bot ${request.botId} not found`)
    assertNotReplaced(request)
    if (request.status === 'approval_timeout') {
      if (bot.paused) throw new HostError('conflict', `Bot "${bot.name}" is paused.`)
      // 若原工作会话已不存在，则直接清理旧状态并干净重新发起新会话，避免续跑报错死循环。
      const probe = await this.parts.reconcile.readWorkStateProbe(request)
      assertNotReplaced(request)
      if (probe.kind === 'missing') {
        this.parts.queue.rememberIgnoredRemoteSession(request)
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
      this.parts.resumes.forgetQueuedResume(request.id)
      return this.resumeInterruptedWaiting(bot, request)
    }
    if (
      request.status === 'waiting_host' &&
      request.targetHostId !== null &&
      request.sessionId === null
    ) {
      this.parts.waits.activeRequestStarts.add(request.id)
      try {
        const existing = await this.findExistingRemoteSession(request)
        if (this.core.disposed) return request
        if (existing.kind === 'found') {
          this.parts.waits.lastWaitingProbeFailure.delete(request.id)
          await this.adoptRemoteSession(bot, request, existing.match)
          return request
        }
        if (existing.kind === 'offline') {
          this.parts.waits.lastWaitingProbeFailure.delete(request.id)
          throw new HostError('conflict', `${request.targetHostName} is still offline.`)
        }
        if (existing.kind === 'failed') {
          const detail = existing.message.trim()
          this.deps.log(
            'warn',
            `Could not probe existing remote Bot work ${request.id} on ${request.targetHostName}: ${existing.message}`,
          )
          throw new HostError(
            'unavailable',
            detail
              ? `Could not check work session on ${request.targetHostName}: ${detail}`
              : `Could not check work session on ${request.targetHostName}.`,
          )
        }
        this.parts.waits.lastWaitingProbeFailure.delete(request.id)
        if (
          this.core.requests.get(request.id) !== request ||
          request.status !== 'waiting_host' ||
          request.sessionId !== null
        ) {
          return request
        }
        return await this.restartPendingInternal(bot, request, { keepWaiting: false })
      } finally {
        this.parts.waits.activeRequestStarts.delete(request.id)
      }
    }
    return this.restartPending(bot, request, { keepWaiting: false })
  }

  /** 恢复无审批卡的中断待恢复任务：优先向原工作会话发送继续指令，若原会话已失效则自动重建。 */
  private async resumeInterruptedWaiting(bot: Bot, request: BotRequest): Promise<BotRequest> {
    const probe = await this.parts.reconcile.readWorkStateProbe(request)
    assertNotReplaced(request)
    if (probe.kind === 'missing' || !request.sessionId) {
      this.parts.queue.rememberIgnoredRemoteSession(request)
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
    if (probe.kind === 'found' && resumeArrived(request, probe.state)) {
      request.cutAt ??= this.core.now()
      await this.parts.workState.applySessionState(request, probe.state)
      return request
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
          this.parts.workState.lastTurnEndedAt(request.id) ??
          null)
        : null
    this.parts.workState.noteWake(request.id, { wokeAt: now, priorTurnEndedAt })
    try {
      await this.parts.workLevels.capResumed(bot, request)
      const from = await this.parts.approvals.resumeOrigin(bot, request, 'cut')
      if (request.targetHostId === null) {
        await this.deps.sessions.sendMessage(
          request.sessionId,
          [{ type: 'text', text: RESUME_PROMPT }],
          { kettu: true, from },
        )
      } else {
        await this.parts.resumes.resumeRemote(request, RESUME_PROMPT, from)
      }
    } catch (error) {
      if (error instanceof ResumeUnsure) {
        this.parts.workState.wakeBoundaries.delete(request.id)
        await this.parts.resumes.interrupt(request, { unsure: error.message })
        return request
      }
      if (isHostOutdated(error)) {
        // A new session there would start over; the user learns which computer to update instead.
        this.parts.workState.wakeBoundaries.delete(request.id)
        await this.parts.approvals.failResumed(bot, request, error)
        return request
      }
      this.parts.workState.wakeBoundaries.delete(request.id)
      if (
        request.targetHostId !== null &&
        error instanceof HostError &&
        error.code === 'unavailable' &&
        !(error instanceof ResumeRefused)
      ) {
        // Its computer could not be asked, which does not say that the session is gone.
        request.interruptions = LEFT_TO_USER
        request.status = 'waiting_user'
        await this.parts.records.persistRequests()
        this.parts.views.emitRequest(request)
        throw error
      }
      // 原会话已无法接收续跑指令，回退到干净重新发起新会话。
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
    this.parts.waits.activeRequestStarts.add(request.id)
    try {
      return await this.restartPendingInternal(bot, request, options)
    } finally {
      this.parts.waits.activeRequestStarts.delete(request.id)
    }
  }

  async restartPendingInternal(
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
      this.parts.workLevels.capToEntry(request)
      if (!this.parts.queue.hasConcurrencySlot(bot)) {
        this.resetRequestForRestart(request)
        return this.queueAgain(bot, request)
      }
      return this.parts.queue.launchRequest(bot, request)
    }
    const { targets: allTargets, remoteOk } =
      await this.parts.targetsUnit.discoverAllTargetsWithStatus({
        skipWaitingTrigger: true,
      })
    const freshBot = this.core.bots.get(bot.id) ?? bot
    const temporary = this.parts.dispatch.requestTemporaryGrants(freshBot, request)
    const verdict = await this.parts.targetsUnit.authorizeTarget(
      freshBot,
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
    const authorized = verdict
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
            this.parts.targetsUnit.localExtraFolderAuthorizingRoots(
              freshBot,
              authorized,
              temporary,
            ),
          )
        : authorized.project.path
    request.projectName = authorized.project.name
    request.targetHostName = authorized.host.name
    request.targetPlatform = authorized.host.platform
    const rawGranted = this.parts.dispatch.capRequestLevel(freshBot, request, authorized, temporary)
    if (authorized.source === 'extra_folder') {
      request.extraFolder = true
      request.folderAccess = authorized.inheritedProjectPath
        ? (request.level ?? 'read') === 'read'
          ? 'read'
          : 'write'
        : (authorized.folderAccess ?? ((request.level ?? 'read') === 'read' ? 'read' : 'write'))
      const authorizedRoots =
        request.targetHostId !== null
          ? this.parts.targetsUnit.remoteAuthorizedRootsForTarget(
              freshBot,
              request.targetHostId,
              authorized,
              rawGranted,
              temporary,
            )
          : undefined
      if (authorizedRoots) request.authorizedRoots = authorizedRoots
      else delete request.authorizedRoots
    } else {
      delete request.extraFolder
      delete request.folderAccess
      delete request.authorizedRoots
    }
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
