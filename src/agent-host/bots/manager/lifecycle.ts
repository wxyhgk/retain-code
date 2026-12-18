// Loading the Bots at startup and letting them go at shutdown: the stored state is read and
// reconciled once, and disposal stops every part and waits for the last writes.

import { BOT_CHAT_TITLE_CHARS, BOT_MAX_CHATS, botChatOfSession, botChats } from '@shared/bots'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { makeId } from './helpers'
import type { BotParts } from './parts'

export class BotLifecycle {
  private disposePromise: Promise<void> | null = null

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'projects' | 'sessions' | 'webhooks'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'channelReplies'
      | 'chatTitles'
      | 'chats'
      | 'clocks'
      | 'editing'
      | 'front'
      | 'grants'
      | 'handoffState'
      | 'mainSession'
      | 'queries'
      | 'queue'
      | 'reconcile'
      | 'records'
      | 'reports'
      | 'resumes'
      | 'runtime'
      | 'sessionEvents'
      | 'siblings'
      | 'stops'
      | 'targetAccess'
      | 'targets'
      | 'views'
      | 'waits'
      | 'webhooks'
      | 'workPermissions'
      | 'workState'
      | 'workspace'
    >,
  ) {}

  /** Loads persisted Bots, dispatch ledger, in-flight handoffs, and external channel adapters. */
  async load(): Promise<void> {
    if (this.core.loaded || this.core.disposed) return
    const [storedBots, storedRequests, handoffLedger, runtime] = await Promise.all([
      this.core.storage.loadAllBots(),
      this.core.storage.loadRequests(),
      this.core.storage.loadHandoffLedger(),
      this.core.storage.loadRuntime(),
    ])
    const storedHandoffs = handoffLedger.handoffs
    this.parts.handoffState.handoffHistory = handoffLedger.history
    if (this.core.disposed) return
    this.core.bots.clear()
    this.core.roles.clear()
    this.parts.views.memoryCountCache.clear()
    this.parts.views.memoryCountInFlight.clear()
    for (const item of storedBots) {
      this.core.bots.set(item.bot.id, item.bot)
      this.core.roles.set(item.bot.id, item.roleSnapshot)
    }
    this.core.requests.clear()
    for (const req of storedRequests) {
      this.core.requests.set(req.id, req)
    }
    this.parts.handoffState.handoffs.clear()
    this.parts.reports.mainTurnQueues.clear()
    this.parts.reports.mainTurnArmed.clear()
    for (const handoff of storedHandoffs) {
      this.parts.handoffState.handoffs.set(handoff.id, handoff)
    }
    this.parts.runtime.restoreRuntime(runtime)
    this.core.loaded = true
    await this.parts.mainSession.reconcileMainSessions()
    if (this.core.disposed) return
    await this.parts.targetAccess.reconcileRegisteredProjects(this.deps.projects(), {
      silent: true,
    })
    if (this.core.disposed) return
    await this.moveTopicsIntoChats(
      storedBots.filter((item) => item.legacyTopics).map((item) => item.bot.id),
    )
    if (this.core.disposed) return
    // 将旧版强制设限的存量 Bot 一次性回写为 limitsVersion: 2（默认无限制），仅写 bot.json 不触碰 ROLE.md。
    for (const item of storedBots) {
      if (!item.legacyLimits) continue
      const current = this.core.bots.get(item.bot.id)
      if (!current) continue
      await this.parts.records
        .writeBot(item.bot.id, () => this.core.storage.saveBotConfig(current))
        .catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not persist migrated limits for Bot ${item.bot.id}: ${String(error)}`,
          )
        })
      if (this.core.disposed) return
    }
    if (this.core.disposed) return
    await this.parts.handoffState.reconcileLoadedHandoffs()
    if (this.core.disposed) return
    this.parts.targets.syncRemoteEventsNeeded()
    await this.core.channels.load()
    if (this.core.disposed) return
    this.parts.resumes.markCutAtStart()
    for (const request of this.core.requests.values()) this.parts.clocks.syncClock(request)
    this.parts.queries.cancelSupersededContinuations()
    this.parts.waits.armWaitExpiry()
    this.parts.approvals.armApprovalTimer()
    this.parts.workspace.startTempSweep()
    for (const botId of this.parts.reports.pendingReports.keys())
      this.parts.reports.armReportTimer(botId)
    void this.runStartupRecovery().catch((error: unknown) => {
      this.deps.log('warn', `Could not settle interrupted Bot work: ${String(error)}`)
    })
    this.deps.webhooks?.changed()
  }

  /** 启动恢复主入口：先统一探测并限流恢复中断任务，再按序放行各 Bot 排队中的普通任务。 */
  private async runStartupRecovery(): Promise<void> {
    if (this.core.disposed) return
    await this.parts.resumes.settleCutWork(undefined, { startup: true })
    if (this.core.disposed) return
    if (this.parts.resumes.hasQueuedResumeWork()) {
      await this.parts.resumes.drainQueuedResumes().catch((error: unknown) => {
        this.deps.log('warn', `Could not resume queued interrupted Bot work: ${String(error)}`)
      })
    }
    if (this.core.disposed) return
    for (const botId of this.core.bots.keys()) {
      void this.parts.queue.drainQueue(botId).catch((error: unknown) => {
        this.deps.log('warn', `Could not start queued work of bot ${botId}: ${String(error)}`)
      })
    }
  }

  /**
   * A Bot saved before chats existed had one main chat and earlier topics it could only read:
   * each topic with a conversation becomes a chat that carries on, and its session leaves the
   * archive. Runs once, since the Bot is saved with its chats.
   */
  private async moveTopicsIntoChats(botIds: readonly string[]): Promise<void> {
    for (const botId of botIds) {
      if (this.core.disposed) return
      let bot = this.core.bots.get(botId)
      if (!bot) continue
      const topics = (this.deps.sessions.botMainSessions?.(botId) ?? [])
        .filter((item) => item.id !== bot!.mainSessionId && item.nonEmpty)
        .sort((a, b) => a.createdAt - b.createdAt)
      const restore: string[] = []
      for (const topic of topics) {
        if (botChats(bot).length >= BOT_MAX_CHATS) break
        if (botChatOfSession(bot, topic.id)) continue
        bot = this.parts.chats.withChat(bot, {
          id: makeId('chat'),
          kind: 'user',
          sessionId: topic.id,
          title: topic.title.trim().slice(0, BOT_CHAT_TITLE_CHARS),
          archived: false,
          createdAt: topic.createdAt,
          updatedAt: topic.updatedAt,
        })
        if (topic.archivedAt !== null) restore.push(topic.id)
      }
      this.core.bots.set(botId, bot)
      await this.parts.records.persistBot(botId)
      for (const sessionId of restore) {
        await this.deps.sessions.restoreBotChat?.(sessionId).catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not reopen topic ${sessionId} of bot ${botId}: ${String(error)}`,
          )
        })
      }
      if (topics.length > 0) {
        this.deps.log('info', `Moved ${topics.length} earlier topics of bot ${botId} into chats`)
      }
    }
  }

  /** Re-syncs all channel adapters (e.g. after Kettu account sign-in/out). */
  async syncChannels(): Promise<void> {
    if (!this.core.loaded) return
    await this.core.channels.syncAll()
  }

  /** Restarts active/errored channel adapters so updated proxy settings take effect immediately. */
  async reconnectChannels(): Promise<void> {
    if (!this.core.loaded) return
    await this.core.channels.restartRunningChannels()
  }

  /** Clears debounce timers and stops external channel adapters on host shutdown. */
  async dispose(): Promise<void> {
    this.disposePromise ??= this.doDispose()
    return this.disposePromise
  }

  private async doDispose(): Promise<void> {
    this.core.disposed = true
    const flushRuntime = this.parts.runtime.runtimeTimer !== null && this.core.loaded
    if (this.parts.runtime.runtimeTimer) {
      clearTimeout(this.parts.runtime.runtimeTimer)
      this.parts.runtime.runtimeTimer = null
    }
    for (const clock of this.parts.clocks.clocks.values())
      if (clock.timer) clearTimeout(clock.timer)
    this.parts.clocks.clocks.clear()
    if (this.parts.waits.waitTimer) clearTimeout(this.parts.waits.waitTimer)
    this.parts.waits.waitTimer = null
    if (this.parts.approvals.approvalTimer) clearTimeout(this.parts.approvals.approvalTimer)
    this.parts.approvals.approvalTimer = null
    if (this.parts.workspace.tempSweepTimer) clearInterval(this.parts.workspace.tempSweepTimer)
    this.parts.workspace.tempSweepTimer = null
    if (this.parts.workspace.deliverySweepTimer)
      clearInterval(this.parts.workspace.deliverySweepTimer)
    this.parts.workspace.deliverySweepTimer = null
    this.parts.approvals.heldAnswers.clear()
    this.parts.workState.pendingRework.clear()
    this.parts.workState.wakeBoundaries.clear()
    this.parts.reconcile.reconcilingRequestIds.clear()
    this.parts.workPermissions.answeringWorkPermissions.clear()
    this.parts.workPermissions.settlingWorkPermissions.clear()
    for (const timer of this.parts.reports.reportTimers.values()) clearTimeout(timer)
    this.parts.reports.reportTimers.clear()
    this.parts.reports.flushingReports.clear()
    for (const cancel of this.parts.webhooks.retryCancels) cancel()
    this.parts.webhooks.retryCancels.clear()
    if (flushRuntime) {
      void this.parts.runtime.saveRuntimeNow({ force: true })
    }
    this.parts.reports.pendingReports.clear()
    this.parts.channelReplies.channelReplies.clear()
    this.parts.channelReplies.chatTurnArmed.clear()
    this.parts.channelReplies.chatWaitNoticed.clear()
    this.parts.grants.temporaryGrants.clear()
    this.parts.grants.temporarySshGrants.clear()
    this.parts.siblings.siblingBriefs.clear()
    this.parts.siblings.siblingOpeningTurns.clear()
    this.parts.editing.pausedCalls.clear()
    this.parts.sessionEvents.chatUnreadArmed.clear()
    this.parts.reports.unattendedRounds.clear()
    this.parts.reports.unattendedLimitNoticed.clear()
    this.parts.reports.mainTurnQueues.clear()
    this.parts.reports.mainTurnArmed.clear()
    this.parts.front.shownBots.clear()
    this.parts.stops.stoppingSessions.clear()
    this.parts.stops.activeStops.clear()
    this.parts.workState.readingWorkReply.clear()
    this.parts.stops.suppressedDeliveries.clear()
    this.parts.resumes.startupAutoResuming.clear()
    this.parts.resumes.resumingInFlight.clear()
    this.parts.resumes.queuedResumeOptions.clear()
    this.parts.chatTitles.chatTitleTokens.clear()
    this.parts.resumes.startupSettling = false
    this.parts.resumes.drainQueuedResumesAgain = false
    await Promise.all([this.drainWrites(), this.core.channels.dispose()])
  }

  /** Waits until every in-flight state and Bot config write has settled on disk. */
  private async drainWrites(): Promise<void> {
    while (true) {
      const botWrites = [...this.parts.records.botWrites.values()]
      const botWritesSet = new Set(botWrites)
      const requestsWrite = this.parts.records.requestsWrite
      const handoffsWrite = this.parts.handoffState.handoffsWrite
      const runtimeWrite = this.parts.runtime.runtimeWrite
      await Promise.all([
        ...botWrites.map((write) => write.catch(() => {})),
        requestsWrite.catch(() => {}),
        handoffsWrite.catch(() => {}),
        runtimeWrite.catch(() => {}),
      ])
      const unchanged =
        this.parts.records.requestsWrite === requestsWrite &&
        this.parts.handoffState.handoffsWrite === handoffsWrite &&
        this.parts.runtime.runtimeWrite === runtimeWrite &&
        [...this.parts.records.botWrites.values()].every((write) => botWritesSet.has(write))
      if (unchanged) return
    }
  }

  /** The computer slept or woke: work running here is cut off until it is seen again. */
  async power(state: 'suspend' | 'resume'): Promise<void> {
    if (!this.core.loaded) return
    if (state === 'suspend') await this.parts.resumes.markCut(null)
    else await this.parts.resumes.settleCutWork(null)
  }
}
