// Work cut off by a stop of the host: found at startup, classified, and resumed a few at a time.

import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  botQueueKey,
  type BotRequest,
  compareBotQueue,
  holdsBotSlot,
} from '@shared/bots'
import type {
  FromSession,
  SessionInterrupted,
  StopReason,
  SessionInterruptedReason,
} from '@shared/thread'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import {
  updateTurnFailureError,
  DEFAULT_STARTUP_AUTO_RESUME_CONCURRENCY,
  isQueuedResume,
  compareAutoResumeCandidates,
  continuesOnlyByUser,
  isResumedOut,
  LEFT_TO_USER,
  CUT_TOO_OFTEN,
  RESUME_BACKGROUND_PROMPT,
  RESUME_PROMPT,
} from '../resume-order'
import {
  resumeArrived,
  sendRemoteResume,
  RESUME_ARRIVED_MS,
  RESUME_AGAIN_MS,
  ResumeUnsure,
} from '../remote-resume'
import { CUT_GRACE_MS } from '../manager-timings'
import { setWorkError } from '../outside-reasons'

export class BotResumes {
  /** 启动自动恢复阶段已拉起且仍在运行的本机 bot_work 请求 ID，用于限制冷启动并发度。 */
  readonly startupAutoResuming = new Set<string>()
  /** 正在执行探测/发送续跑指令的中断任务 ID，防止并发重复恢复。 */
  private readonly resumingInFlight = new Set<string>()
  /** 因启动节流或并发上限暂缓排队的中断任务恢复元数据（如后台等待提示与是否受启动节流约束）。 */
  readonly queuedResumeOptions = new Map<
    string,
    {
      waitingBackground?: boolean
      throttledAtStartup: boolean
      interruptedReason?: SessionInterruptedReason | null
    }
  >()
  /** 标记当前是否正处于启动恢复统一扫描分类阶段，防止外部会话事件抢跑打乱优先级排序。 */
  private startupSettling = false
  /** 串行化跨 Bot 待恢复中断任务队列的补位拉起流程。 */
  private drainingQueuedResumes: Promise<void> | null = null
  private drainQueuedResumesAgain = false

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'log' | 'sessions' | 'startupAutoResumeConcurrency'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'channelInbound'
      | 'deliveries'
      | 'dependencies'
      | 'handoffState'
      | 'queue'
      | 'reconcile'
      | 'records'
      | 'restarts'
      | 'targets'
      | 'views'
      | 'waits'
      | 'workLevels'
      | 'workState'
    >,
  ) {}

  /**
   * Work this host recorded as running when it stopped was cut off, here or because nothing
   * reached its computer since; each is settled once its session's state can be read.
   */
  markCutAtStart(): void {
    const now = this.core.now()
    const taken = this.parts.channelInbound.waiting.settleLast((request, id) =>
      request.targetHostId === null
        ? (this.deps.sessions.messageState?.(request.sessionId!, id) ?? null)
        : 'unknown',
    )
    for (const request of taken) {
      if (request.status === 'cancelled') continue
      Object.assign(request, { status: 'running', endedAt: null, summary: null, error: null })
    }
    for (const request of this.core.requests.values()) {
      const { sessionId, targetHostId } = request
      if (sessionId && targetHostId === null && this.deps.sessions.gotFurther?.(sessionId)) {
        delete request.interruptions
      }
      if (
        request.status !== 'running' ||
        request.archivedAt !== null ||
        request.cutAt !== undefined ||
        !request.sessionId ||
        this.parts.workState.wakeBoundaries.has(request.id) ||
        this.parts.handoffState.hasOpenChildWork(request)
      ) {
        continue
      }
      request.cutAt = now
    }
  }

  /** 返回本机启动自动恢复允许的最大并发数，默认 DEFAULT_STARTUP_AUTO_RESUME_CONCURRENCY。 */
  private startupAutoResumeConcurrency(): number {
    const configured = this.deps.startupAutoResumeConcurrency
    if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 1) {
      return Math.floor(configured)
    }
    return DEFAULT_STARTUP_AUTO_RESUME_CONCURRENCY
  }

  /** 同步修剪已终结、取消、归档、删除或离开 running 态的启动恢复槽位，彻底避免槽位泄露。 */
  private activeStartupAutoResumeCount(): number {
    for (const id of [...this.startupAutoResuming]) {
      const req = this.core.requests.get(id)
      if (
        !req ||
        req.targetHostId !== null ||
        req.archivedAt !== null ||
        req.status !== 'running'
      ) {
        this.startupAutoResuming.delete(id)
      }
    }
    return this.startupAutoResuming.size
  }

  /** 当前是否还有可用的本机启动自动恢复并发槽位。 */
  private hasStartupAutoResumeSlot(): boolean {
    return this.activeStartupAutoResumeCount() < this.startupAutoResumeConcurrency()
  }

  /** 是否存在正在排队等待自动续跑的中断任务。 */
  hasQueuedResumeWork(): boolean {
    for (const req of this.core.requests.values()) {
      if (req.archivedAt === null && isQueuedResume(req)) return true
    }
    return false
  }

  /** 释放指定请求占用的启动恢复槽位与待恢复元数据；返回是否曾占用启动恢复槽位。 */
  releaseStartupAutoResumeSlot(requestId: string): boolean {
    this.queuedResumeOptions.delete(requestId)
    return this.startupAutoResuming.delete(requestId)
  }

  /** Marks the work running on a computer that went away; it is not a failure yet. */
  async markCut(hostId: string | null): Promise<void> {
    const now = this.core.now()
    const cut: BotRequest[] = []
    for (const request of this.core.requests.values()) {
      if (request.targetHostId !== hostId || request.cutAt !== undefined) continue
      if (request.status !== 'running' || request.archivedAt !== null || !request.sessionId) {
        continue
      }
      request.cutAt = now
      delete request.reconnectedAt
      request.updatedAt = now
      cut.push(request)
    }
    if (cut.length === 0) return
    await this.parts.records.persistRequests()
    for (const request of cut) this.parts.views.emitRequest(request)
  }

  /**
   * 恢复或结算因重启/断连中断的任务：覆盖本机与远端会话丢失、建会话前崩溃遗留的半成品请求，以及等待中的本机任务。
   * 启动阶段（options.startup）对本机可自动恢复任务施加并发上限与按最近活跃优先的有序排队节流。
   */
  async settleCutWork(hostId?: string | null, options?: { startup?: boolean }): Promise<void> {
    if (this.core.disposed) return
    const startupThrottle = options?.startup === true
    if (startupThrottle) this.startupSettling = true
    const inFlightReserved: string[] = []
    try {
      // 启动时若存在卡在 received 或无 sessionId 的 running 僵尸请求（建会话中途进程崩溃），直接结算为失败。
      if (hostId === undefined) {
        await this.parts.reconcile.reconcileStaleUnstartedWork()
      }
      const cut = [...this.core.requests.values()].filter(
        (r) =>
          r.cutAt !== undefined &&
          r.sessionId !== null &&
          (hostId === undefined || r.targetHostId === hostId),
      )
      const autoResumable: {
        request: BotRequest
        waitingBackground: boolean
        interruptedReason: SessionInterruptedReason | null
        wasQueued: boolean
      }[] = []
      // 阶段 1：探测全部待结算任务，立即结算已结束/仍在运行/丢失/需等用户的任务，并收集可自动恢复候选。
      for (const request of cut) {
        if (this.core.disposed) return
        if (request.archivedAt !== null || BOT_TERMINAL_STATUSES.has(request.status)) {
          delete request.cutAt
          delete request.reconnectedAt
          this.releaseStartupAutoResumeSlot(request.id)
          continue
        }
        const probe = await this.parts.reconcile.readWorkStateProbe(request)
        if (this.core.disposed) return
        if (request.cutAt === undefined) continue
        if (probe.kind === 'missing') {
          if (!this.parts.handoffState.hasOpenChildWork(request)) {
            await this.parts.reconcile.failMissingWork(request)
          }
          continue
        }
        if (probe.kind !== 'found') {
          if (probe.kind === 'failed') {
            this.deps.log(
              'warn',
              `Could not probe remote Bot work ${request.id} on ${request.targetHostName}: ${probe.message}`,
            )
          }
          continue
        }
        const verdict = this.classifyCutProbe(request, probe.state)
        if (verdict.kind === 'settle') {
          await this.parts.workState.applySessionState(request, probe.state)
          continue
        }
        if (verdict.kind === 'wait_user') {
          await this.interrupt(request, {
            requireUser: verdict.requireUser,
            waitingBackground: verdict.waitingBackground,
            interruptedReason: verdict.interruptedReason,
          })
          continue
        }
        autoResumable.push({
          request,
          waitingBackground: verdict.waitingBackground,
          interruptedReason: verdict.interruptedReason,
          wasQueued: isQueuedResume(request),
        })
      }

      // 阶段 2：按最近活跃优先排序可自动恢复任务，在单 Bot/全局/启动并发上限（取更严者）下同步分组并执行。
      const activeCandidates = autoResumable
        .filter(
          (item) =>
            this.core.requests.get(item.request.id) === item.request &&
            item.request.archivedAt === null &&
            !BOT_TERMINAL_STATUSES.has(item.request.status) &&
            item.request.cutAt !== undefined &&
            !this.resumingInFlight.has(item.request.id),
        )
        .sort(compareAutoResumeCandidates)

      const toResumeNow: typeof activeCandidates = []
      const toQueue: typeof activeCandidates = []
      const pausedCandidates: typeof activeCandidates = []

      if (activeCandidates.length > 0) {
        const pendingIds = new Set(activeCandidates.map((item) => item.request.id))
        const botRunningMap = new Map<string, number>()
        let globalRunning = 0
        const activeInPlaceFolders = new Set<string>()
        for (const r of this.core.requests.values()) {
          if (pendingIds.has(r.id) || r.archivedAt !== null || r.supersededBy) continue
          if (holdsBotSlot(r)) {
            globalRunning++
            botRunningMap.set(r.botId, (botRunningMap.get(r.botId) ?? 0) + 1)
          }
          if (this.parts.queue.holdsFolder(r)) {
            activeInPlaceFolders.add(this.parts.queue.folderKey(r))
          }
        }
        const globalLimit = this.core.globalSettings().maxConcurrent
        const startupLimit = this.startupAutoResumeConcurrency()
        let startupSlotsUsed = this.activeStartupAutoResumeCount()

        for (const candidate of activeCandidates) {
          const { request } = candidate
          const bot = this.core.bots.get(request.botId)
          if (!bot || bot.paused) {
            pausedCandidates.push(candidate)
            continue
          }
          const isLocal = request.targetHostId === null
          const botLimit = bot.limits.maxConcurrent
          const botRunning = botRunningMap.get(bot.id) ?? 0
          const hasBotSlot = botLimit === null || botRunning < botLimit
          const hasGlobalSlot = globalLimit === null || globalRunning < globalLimit
          // Update restarts intentionally stop and resume already-running Bot work sessions;
          // never demote them into the cold-start crash recovery throttle queue.
          const throttledByStartup =
            startupThrottle && isLocal && candidate.interruptedReason !== 'update'
          const hasStartupSlot = !throttledByStartup || startupSlotsUsed < startupLimit
          const folderBusy =
            request.inPlace === true &&
            activeInPlaceFolders.has(this.parts.queue.folderKey(request))

          if (hasBotSlot && hasGlobalSlot && hasStartupSlot && !folderBusy) {
            toResumeNow.push(candidate)
            globalRunning++
            botRunningMap.set(bot.id, botRunning + 1)
            if (throttledByStartup) startupSlotsUsed++
            if (request.inPlace === true)
              activeInPlaceFolders.add(this.parts.queue.folderKey(request))
          } else {
            toQueue.push(candidate)
          }
        }

        // 在任何 await 前同步更新内存状态，确保队列与槽位对并发事件完全一致。
        const toQueueIds = new Set(toQueue.map((item) => item.request.id))
        let minQueuedKey = Infinity
        for (const r of this.core.requests.values()) {
          if (r.status === 'queued' && !toQueueIds.has(r.id)) {
            minQueuedKey = Math.min(minQueuedKey, botQueueKey(r))
          }
        }
        const baseQueueAt =
          (Number.isFinite(minQueuedKey) ? minQueuedKey : this.core.now()) - toQueue.length

        for (let i = 0; i < toQueue.length; i++) {
          const candidate = toQueue[i]!
          const { request } = candidate
          this.parts.queue.markQueued(request)
          request.queueAt = baseQueueAt + i
          // 保留 cutAt 且绝不递增 interruptions：尚未拉起的排队任务在再次重启时不会被误判为二次中断。
          this.queuedResumeOptions.set(request.id, {
            waitingBackground: candidate.waitingBackground,
            throttledAtStartup:
              startupThrottle &&
              request.targetHostId === null &&
              candidate.interruptedReason !== 'update',
            interruptedReason: candidate.interruptedReason,
          })
          this.deps.log(
            'info',
            `Bot work ${request.id} deferred in startup recovery queue (position ${i + 1}/${toQueue.length})`,
          )
        }

        for (const candidate of toResumeNow) {
          const { request } = candidate
          request.status = 'running'
          this.resumingInFlight.add(request.id)
          inFlightReserved.push(request.id)
          this.queuedResumeOptions.delete(request.id)
          if (
            startupThrottle &&
            request.targetHostId === null &&
            candidate.interruptedReason !== 'update'
          ) {
            this.startupAutoResuming.add(request.id)
          }
        }
      }

      if (startupThrottle) this.startupSettling = false

      if (pausedCandidates.length > 0) {
        for (const { request, waitingBackground, interruptedReason } of pausedCandidates) {
          if (this.core.disposed) return
          if (
            this.core.requests.get(request.id) !== request ||
            request.archivedAt !== null ||
            BOT_TERMINAL_STATUSES.has(request.status) ||
            request.cutAt === undefined
          ) {
            continue
          }
          await this.interrupt(request, { waitingBackground, interruptedReason })
        }
      }

      if (toQueue.length > 0) {
        await this.parts.records.persistRequests()
        if (this.core.disposed) return
        const touchedBots = new Set<string>()
        for (const { request } of toQueue) {
          const bot = this.core.bots.get(request.botId)
          if (bot) {
            this.parts.deliveries.syncMainDispatchCard(bot, request)
            touchedBots.add(bot.id)
          }
          this.parts.views.emitRequest(request)
        }
        for (const botId of touchedBots) {
          const bot = this.core.bots.get(botId)
          if (bot) await this.parts.views.emitBotChanged(bot)
        }
        for (const { request } of toQueue) {
          await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
        }
      }

      for (const candidate of toResumeNow) {
        if (this.core.disposed) return
        const { request, waitingBackground, interruptedReason } = candidate
        const bot = this.core.bots.get(request.botId)
        try {
          if (!bot) {
            this.releaseStartupAutoResumeSlot(request.id)
            continue
          }
          await this.resumeCutRequest(bot, request, {
            waitingBackground,
            interruptedReason,
            trackStartupSlot:
              startupThrottle && request.targetHostId === null && interruptedReason !== 'update',
            requireCutAt: true,
          })
        } finally {
          this.resumingInFlight.delete(request.id)
        }
      }

      if (hostId === undefined || hostId === null) {
        await this.parts.reconcile.reconcileLocalActiveWork({ treatMissingAsFailed: true })
      }
    } finally {
      if (startupThrottle) this.startupSettling = false
      for (const id of inFlightReserved) this.resumingInFlight.delete(id)
    }
  }

  /** 分析中断任务探测结果，区分正常结算、需等用户或可自动恢复，供批量启动扫描与单条中断复用。 */
  private classifyCutProbe(
    request: BotRequest,
    update: {
      status: string
      permissionCount: number
      error?: string | null
      archivedAt?: number | null
      workPending?: boolean
      lastTurnEndedAt?: number | null
      lastTurnReason?: StopReason | 'failed' | 'limit' | null
      interrupted?: SessionInterrupted | null
    },
  ):
    | { kind: 'settle' }
    | {
        kind: 'wait_user'
        requireUser: boolean
        waitingBackground: boolean
        interruptedReason: SessionInterruptedReason | null
      }
    | {
        kind: 'auto_resume'
        waitingBackground: boolean
        interruptedReason: SessionInterruptedReason | null
      } {
    if (
      BOT_TERMINAL_STATUSES.has(request.status) ||
      request.archivedAt !== null ||
      update.archivedAt != null
    ) {
      return { kind: 'settle' }
    }
    resumeArrived(request, update)
    const cutAt = request.cutAt
    if (cutAt === undefined) return { kind: 'settle' }
    const failed = updateTurnFailureError(update) !== null
    const working =
      update.status === 'running' ||
      update.status === 'starting' ||
      update.status === 'awaiting_permission' ||
      (!failed && update.workPending === true)
    const sessionInterrupted = update.interrupted ?? null
    if (working || update.lastTurnReason === 'cancelled') return { kind: 'settle' }
    if (!failed && this.parts.handoffState.hasOpenChildWork(request)) return { kind: 'settle' }
    const ended = update.lastTurnEndedAt
    // An unknown end (an older computer) counts as cut only when the turn failed.
    const cutOff =
      failed ||
      sessionInterrupted !== null ||
      ended === null ||
      (ended !== undefined &&
        ended < cutAt &&
        (request.status === 'running' || isQueuedResume(request)))
    if (!cutOff) return { kind: 'settle' }

    const bot = this.core.bots.get(request.botId)
    const requireUser = continuesOnlyByUser(sessionInterrupted)
    const waitingBackground = sessionInterrupted?.waitingBackground === true
    const interruptedReason = sessionInterrupted?.reason ?? null
    const waitForUser =
      !bot ||
      requireUser ||
      bot.paused ||
      !request.sessionId ||
      (interruptedReason !== 'update' && isResumedOut(request))
    if (waitForUser) {
      return { kind: 'wait_user', requireUser, waitingBackground, interruptedReason }
    }
    return { kind: 'auto_resume', waitingBackground, interruptedReason }
  }

  /**
   * Settles work whose computer went away against its session's state. Returns true when it was
   * handled here, false when the update goes on as an ordinary one.
   */
  async settleCut(
    request: BotRequest,
    update: {
      status: string
      permissionCount: number
      error?: string | null
      workPending?: boolean
      lastTurnEndedAt?: number | null
      lastTurnReason?: StopReason | 'failed' | 'limit' | null
      interrupted?: SessionInterrupted | null
    },
  ): Promise<boolean> {
    const failed = updateTurnFailureError(update) !== null
    const working =
      update.status === 'running' ||
      update.status === 'starting' ||
      update.status === 'awaiting_permission' ||
      (!failed && update.workPending === true)
    const sessionInterrupted = update.interrupted ?? null
    if (request.cutAt !== undefined) {
      const cutAt = request.cutAt
      const queuedResume = isQueuedResume(request)
      if (working) {
        delete request.cutAt
        if (queuedResume) {
          delete request.queuedSince
          delete request.queueAt
          this.queuedResumeOptions.delete(request.id)
        }
        request.reconnectedAt = this.core.now()
        return false
      }
      if (update.lastTurnReason === 'cancelled') {
        delete request.cutAt
        if (queuedResume) {
          delete request.queuedSince
          delete request.queueAt
          this.queuedResumeOptions.delete(request.id)
          request.status = 'running'
        }
        return false
      }
      if (!failed && this.parts.handoffState.hasOpenChildWork(request)) {
        delete request.cutAt
        if (queuedResume) {
          delete request.queuedSince
          delete request.queueAt
          this.queuedResumeOptions.delete(request.id)
          request.status = 'running'
        }
        return false
      }
      const ended = update.lastTurnEndedAt
      // An unknown end (an older computer) counts as cut only when the turn failed.
      const cutOff =
        failed ||
        sessionInterrupted !== null ||
        ended === null ||
        (ended !== undefined && ended < cutAt && (request.status === 'running' || queuedResume))
      if (!cutOff) {
        delete request.cutAt
        if (queuedResume) {
          delete request.queuedSince
          delete request.queueAt
          this.queuedResumeOptions.delete(request.id)
          request.status = 'running'
        }
        return false
      }
      // 仅在仍判定为中断时抑制并发重入，绝不吞掉已恢复运行、已取消或已完成的状态更新。
      if (this.resumingInFlight.has(request.id)) return true
      // 启动统一扫描分类期间，可自动恢复任务交由 settleCutWork 按最近活跃度统一分配配额，避免抢跑乱序。
      if (this.startupSettling && this.classifyCutProbe(request, update).kind === 'auto_resume') {
        return true
      }
      // 已在有序待恢复队列中排队的任务收到持续中断态更新时保持排队，仅在明确需要用户审批时转为 waiting_user。
      if (queuedResume) {
        if (sessionInterrupted?.waitingForUser === true) {
          await this.interrupt(request, {
            requireUser: true,
            waitingBackground: sessionInterrupted.waitingBackground === true,
            interruptedReason: sessionInterrupted.reason,
          })
        }
        return true
      }
      await this.interrupt(request, {
        requireUser: continuesOnlyByUser(sessionInterrupted),
        waitingBackground: sessionInterrupted?.waitingBackground === true,
        interruptedReason: sessionInterrupted?.reason ?? null,
      })
      return true
    }
    if (request.reconnectedAt !== undefined) {
      if (this.core.now() - request.reconnectedAt > CUT_GRACE_MS) {
        delete request.reconnectedAt
        return false
      }
      if (!failed) return false
      await this.interrupt(request)
      return true
    }
    return false
  }

  /**
   * Work its computer cut off resumes on its own unless the Bot is paused or the turn was waiting
   * for user approval; cut off again and again without getting any further, it stops and says so
   * where a shared app asked for it, and waits for the user anywhere else.
   */
  async interrupt(
    request: BotRequest,
    options: {
      requireUser?: boolean
      waitingBackground?: boolean
      interruptedReason?: SessionInterruptedReason | null
      /** What to tell the user, who alone can say whether the work goes on there already. */
      unsure?: string
    } = {},
  ): Promise<void> {
    const bot = this.core.bots.get(request.botId)
    if (!bot) return
    if (options.unsure !== undefined) {
      setWorkError(request, options.unsure, 'interrupted')
      request.interruptions = LEFT_TO_USER
      options = { requireUser: true }
    } else if (this.resumingInFlight.has(request.id)) return
    const prevStatus = request.status
    const interruptedReason = options.interruptedReason ?? null
    const waitForUser =
      options.requireUser === true ||
      bot.paused ||
      !request.sessionId ||
      (interruptedReason !== 'update' && isResumedOut(request))
    const goesOnByUser = options.requireUser === true || bot.paused
    if (waitForUser && !goesOnByUser && request.sessionId && request.source.kind === 'channel') {
      await this.stopCutWork(bot, request)
      return
    }
    if (waitForUser) {
      const releasedStartupSlot = this.releaseStartupAutoResumeSlot(request.id)
      delete request.cutAt
      delete request.reconnectedAt
      delete request.queuedSince
      delete request.queueAt
      if (options.requireUser !== true && !bot.paused) {
        request.interruptions = (request.interruptions ?? 0) + 1
      }
      request.updatedAt = this.core.now()
      request.status = 'waiting_user'
      this.deps.log(
        'info',
        options.requireUser
          ? `Bot work ${request.id} was waiting for the user or its next scheduled run when cut off; it waits for the user`
          : bot.paused
            ? `Bot work ${request.id} was cut off while Bot is paused; it waits for the user`
            : `Bot work ${request.id} was cut off again; it waits for the user`,
      )
      await this.parts.records.persistRequests()
      this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? bot)
      if (request.status === 'waiting_user' && prevStatus !== 'waiting_user') {
        void this.core.channels.notifyWaitingApproval(request)
      }
      if (request.status !== prevStatus) {
        await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
      }
      if (releasedStartupSlot && this.hasQueuedResumeWork()) {
        void this.drainQueuedResumes()
      }
      return
    }

    // 校验单 Bot / 全局并发上限与同目录原地写互斥；超限时平滑转入待恢复队列，不递增 interruptions。
    const excludeSelf = new Set([request.id])
    const folderBusy = request.inPlace === true && this.parts.queue.writerAhead(request) !== null
    if (!this.parts.queue.hasConcurrencySlot(bot, { excludeIds: excludeSelf }) || folderBusy) {
      request.cutAt ??= this.core.now()
      delete request.reconnectedAt
      this.parts.queue.markQueued(request)
      let minQueuedKey = Infinity
      for (const r of this.core.requests.values()) {
        if (r.status === 'queued' && r.id !== request.id && !isQueuedResume(r)) {
          minQueuedKey = Math.min(minQueuedKey, botQueueKey(r))
        }
      }
      let maxQueuedResumeKey = -Infinity
      for (const r of this.core.requests.values()) {
        if (r.id !== request.id && isQueuedResume(r)) {
          maxQueuedResumeKey = Math.max(maxQueuedResumeKey, botQueueKey(r))
        }
      }
      request.queueAt = Number.isFinite(maxQueuedResumeKey)
        ? maxQueuedResumeKey + 1
        : (Number.isFinite(minQueuedKey) ? minQueuedKey : this.core.now()) - 1
      this.queuedResumeOptions.set(request.id, {
        waitingBackground: options.waitingBackground === true,
        throttledAtStartup: false,
        interruptedReason,
      })
      await this.parts.records.persistRequests()
      this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? bot)
      if (request.status !== prevStatus) {
        await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
      }
      return
    }

    this.resumingInFlight.add(request.id)
    try {
      await this.resumeCutRequest(bot, request, {
        waitingBackground: options.waitingBackground === true,
        interruptedReason,
        trackStartupSlot: false,
      })
    } finally {
      this.resumingInFlight.delete(request.id)
    }
  }

  /** Ends work that was cut off too often, which its thread hears; a new message goes on in it. */
  private async stopCutWork(bot: Bot, request: BotRequest): Promise<void> {
    const { status } = request
    const now = this.core.now()
    delete request.cutAt
    delete request.reconnectedAt
    delete request.queuedSince
    delete request.queueAt
    delete request.interruptions
    Object.assign(request, { status: 'failed', summary: null, endedAt: now, updatedAt: now })
    setWorkError(request, CUT_TOO_OFTEN, 'interrupted')
    this.deps.log('info', `Bot work ${request.id} was cut off too often in a row; it stopped`)
    await this.parts.workState.finishRequest(bot, request, status)
    if (this.hasQueuedResumeWork()) void this.drainQueuedResumes()
  }

  /**
   * Has the session on another computer go on. False without its answer: the work keeps its
   * session, whose state is looked at when that computer is back, or in a while.
   */
  async resumeRemote(request: BotRequest, text: string, from: FromSession): Promise<boolean> {
    const sent = await sendRemoteResume(
      {
        callRemote: (call) => this.parts.targets.callRemote(call),
        readState: async (item) => {
          const probe = await this.parts.reconcile.readWorkStateProbe(item)
          return probe.kind === 'found' ? probe.state : null
        },
        persist: () => this.parts.records.persistRequests(),
      },
      request,
      text,
      from,
    )
    if (sent || this.core.disposed || request.status !== 'running') return sent
    this.parts.workState.wakeBoundaries.delete(request.id)
    request.cutAt = this.core.now()
    const waitMs = request.resume?.arrived ? RESUME_ARRIVED_MS : RESUME_AGAIN_MS
    setTimeout(() => void this.settleCutWork(request.targetHostId), waitMs).unref?.()
    return false
  }

  /** 真正向已中断的工作会话发送续跑指令：仅在真正拉起时递增 interruptions 并按需登记本机启动恢复槽位。 */
  private async resumeCutRequest(
    bot: Bot,
    request: BotRequest,
    options: {
      waitingBackground: boolean
      trackStartupSlot: boolean
      requireCutAt?: boolean
      interruptedReason?: SessionInterruptedReason | null
    },
  ): Promise<void> {
    if (
      this.core.disposed ||
      this.core.requests.get(request.id) !== request ||
      request.archivedAt !== null ||
      BOT_TERMINAL_STATUSES.has(request.status) ||
      !request.sessionId ||
      (options.requireCutAt === true && request.cutAt === undefined)
    ) {
      if (this.releaseStartupAutoResumeSlot(request.id) && this.hasQueuedResumeWork()) {
        void this.drainQueuedResumes()
      }
      return
    }
    const prevStatus = request.status
    delete request.cutAt
    delete request.reconnectedAt
    delete request.queuedSince
    delete request.queueAt
    this.queuedResumeOptions.delete(request.id)
    const countedInterruption = options.interruptedReason !== 'update'
    if (countedInterruption) {
      request.interruptions = (request.interruptions ?? 0) + 1
    }
    request.status = 'running'
    request.updatedAt = this.core.now()
    if (options.trackStartupSlot && request.targetHostId === null) {
      this.startupAutoResuming.add(request.id)
    }
    const priorTurnEndedAt =
      request.targetHostId === null
        ? (this.deps.sessions.workState?.(request.sessionId)?.lastTurnEndedAt ??
          this.parts.workState.lastTurnEndedAt(request.id) ??
          null)
        : null
    this.parts.workState.noteWake(request.id, {
      wokeAt: request.updatedAt,
      priorTurnEndedAt,
    })

    const resumeText = options.waitingBackground ? RESUME_BACKGROUND_PROMPT : RESUME_PROMPT
    try {
      await this.parts.workLevels.capResumed(bot, request)
      const reason = options.waitingBackground ? 'background' : 'cut'
      const from = await this.parts.approvals.resumeOrigin(bot, request, reason)
      // Counted before it goes, or the app's next end could lose that it resumed.
      await this.parts.records.persistRequests()
      if (request.targetHostId === null) {
        await this.deps.sessions.sendMessage(
          request.sessionId,
          [{ type: 'text', text: resumeText }],
          { kettu: true, from },
        )
      } else {
        const sent = await this.resumeRemote(request, resumeText, from)
        if (!sent && countedInterruption) {
          request.interruptions = Math.max(0, (request.interruptions ?? 1) - 1)
          if (request.interruptions === 0) delete request.interruptions
        }
      }
      this.deps.log('info', `Bot work ${request.id} was cut off and resumed`)
    } catch (error) {
      if (error instanceof ResumeUnsure) {
        this.parts.workState.wakeBoundaries.delete(request.id)
        await this.interrupt(request, { unsure: error.message })
        return
      }
      // 自动续跑失败说明原会话已不可用，直接结算为失败释放名额，避免死锁在无审批卡的 waiting_user。
      const now = this.core.now()
      this.parts.workState.clearWake(request.id)
      this.releaseStartupAutoResumeSlot(request.id)
      request.status = 'failed'
      setWorkError(request, error)
      request.summary = null
      request.endedAt = now
      request.updatedAt = now
      await this.parts.workState.finishRequest(bot, request, prevStatus)
      return
    }

    if (this.core.disposed) return
    // 若发送续跑指令期间底层会话已同步推进为非 running 状态，保留最新状态并释放启动恢复槽位。
    if (request.status !== 'running') {
      if (this.releaseStartupAutoResumeSlot(request.id) && this.hasQueuedResumeWork()) {
        void this.drainQueuedResumes()
      }
      return
    }
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? bot)
    if (request.status !== prevStatus) {
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
    }
  }

  /** 跨 Bot 按全局排队优先级顺序补位拉起待恢复的中断任务，串行执行防止竞态重复拉起。 */
  drainQueuedResumes(): Promise<void> {
    if (this.drainingQueuedResumes) {
      this.drainQueuedResumesAgain = true
      return this.drainingQueuedResumes
    }
    const pass = (async () => {
      try {
        do {
          this.drainQueuedResumesAgain = false
          await this.drainQueuedResumesOnce()
        } while (this.drainQueuedResumesAgain && !this.core.disposed)
      } finally {
        this.drainingQueuedResumes = null
        this.drainQueuedResumesAgain = false
      }
    })()
    this.drainingQueuedResumes = pass
    return pass
  }

  private async drainQueuedResumesOnce(): Promise<void> {
    if (this.core.disposed) return
    const candidates = [...this.core.requests.values()]
      .filter((r) => r.archivedAt === null && isQueuedResume(r) && !this.resumingInFlight.has(r.id))
      .sort((a, b) => compareBotQueue(a, b) || a.id.localeCompare(b.id))
    if (candidates.length === 0) return

    for (const next of candidates) {
      if (this.core.disposed) return
      if (
        this.core.requests.get(next.id) !== next ||
        next.archivedAt !== null ||
        !isQueuedResume(next) ||
        this.resumingInFlight.has(next.id)
      ) {
        continue
      }
      const bot = this.core.bots.get(next.botId)
      if (!bot) continue
      const due = this.parts.waits.expiryDue(next)
      if (due !== null && this.core.now() >= due) {
        await this.parts.waits.expireInLine(bot, next)
        continue
      }
      if (bot.paused) continue
      if (next.waitsFor) {
        const wait = this.parts.dependencies.awaitedState(next)
        if (wait.kind === 'wait') continue
        if (wait.kind === 'fail') {
          await this.parts.dependencies.failAwaited(bot, next, wait.before)
          continue
        }
        if (wait.kind === 'cycle') {
          await this.parts.dependencies.failCyclicWait(bot, next, wait.before)
          continue
        }
        this.parts.queue.clearWait(next)
      }
      if (!this.parts.queue.hasConcurrencySlot(bot)) continue
      const isLocal = next.targetHostId === null
      const meta = this.queuedResumeOptions.get(next.id)
      const localInterruptedReason =
        isLocal && next.sessionId
          ? (this.deps.sessions.workState?.(next.sessionId)?.interrupted?.reason ?? null)
          : null
      const knownUpdateResume =
        meta?.interruptedReason === 'update' || localInterruptedReason === 'update'
      const throttledAtStartup = knownUpdateResume
        ? false
        : meta
          ? meta.throttledAtStartup
          : isLocal
      if (throttledAtStartup && isLocal && !this.hasStartupAutoResumeSlot()) continue
      const ahead = next.inPlace ? this.parts.queue.writerAhead(next) : null
      if (ahead) {
        this.parts.queue.waitBehind(next, ahead, true)
        await this.parts.restarts.queueAgain(bot, next)
        continue
      }

      this.resumingInFlight.add(next.id)
      try {
        const probe = await this.parts.reconcile.readWorkStateProbe(next)
        if (this.core.disposed) return
        if (
          this.core.requests.get(next.id) !== next ||
          next.archivedAt !== null ||
          !isQueuedResume(next)
        ) {
          continue
        }
        if (probe.kind === 'missing') {
          this.resumingInFlight.delete(next.id)
          if (!this.parts.handoffState.hasOpenChildWork(next)) {
            await this.parts.reconcile.failMissingWork(next)
          }
          continue
        }
        if (probe.kind === 'offline' || probe.kind === 'failed') continue
        let probedInterruptedReason: SessionInterruptedReason | null =
          meta?.interruptedReason ?? localInterruptedReason
        if (probe.kind === 'found') {
          const verdict = this.classifyCutProbe(next, probe.state)
          if (verdict.kind === 'settle') {
            this.resumingInFlight.delete(next.id)
            await this.parts.workState.applySessionState(next, probe.state)
            continue
          }
          if (verdict.kind === 'wait_user') {
            this.resumingInFlight.delete(next.id)
            await this.interrupt(next, {
              requireUser: verdict.requireUser,
              waitingBackground: verdict.waitingBackground,
              interruptedReason: verdict.interruptedReason,
            })
            continue
          }
          probedInterruptedReason = verdict.interruptedReason ?? probedInterruptedReason
        }
        const effectiveThrottled = throttledAtStartup && probedInterruptedReason !== 'update'
        const freshBot = this.core.bots.get(next.botId)
        if (
          !freshBot ||
          freshBot.paused ||
          !this.parts.queue.hasConcurrencySlot(freshBot) ||
          (effectiveThrottled && isLocal && !this.hasStartupAutoResumeSlot())
        ) {
          continue
        }
        const waitingBackground =
          (probe.kind === 'found' && probe.state.interrupted?.waitingBackground === true) ||
          meta?.waitingBackground === true
        await this.resumeCutRequest(freshBot, next, {
          waitingBackground,
          interruptedReason: probedInterruptedReason,
          trackStartupSlot: effectiveThrottled && isLocal,
          requireCutAt: true,
        })
      } finally {
        this.resumingInFlight.delete(next.id)
      }
    }
  }

  dispose(): void {
    this.startupAutoResuming.clear()
    this.resumingInFlight.clear()
    this.queuedResumeOptions.clear()
    this.startupSettling = false
    this.drainQueuedResumesAgain = false
  }

  /** Forgets how a queued resume of a request was to run. */
  forgetQueuedResume(requestId: string): void {
    this.queuedResumeOptions.delete(requestId)
  }

  /** Whether a request is being resumed right now. */
  isResuming(requestId: string): boolean {
    return this.resumingInFlight.has(requestId)
  }
}
