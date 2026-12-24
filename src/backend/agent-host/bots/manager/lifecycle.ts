// Loading the Bots at startup and letting them go at shutdown: the stored state is read and
// reconciled once, and disposal stops every part and waits for the last writes.

import { BOT_CHAT_TITLE_CHARS, botChatOfSession } from '@shared/bots'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { makeId } from '../chat-text'
import { cutText } from '@shared/whole-text'
import { settledWithin } from '../../agent-manager/timings'
import { HANDOVER_END_MS } from '../manager-timings'

export class BotLifecycle {
  private disposePromise: Promise<void> | null = null

  /** Singleflight promise for concurrent `load()` callers so startup never runs twice or clears live state. */
  private loadPromise: Promise<void> | null = null

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'projects' | 'sessions' | 'webhooks'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'channelInbound'
      | 'channelReplies'
      | 'channelSettings'
      | 'chatTitles'
      | 'chats'
      | 'clocks'
      | 'deliveries'
      | 'deliveryActions'
      | 'dispatch'
      | 'editing'
      | 'front'
      | 'grants'
      | 'handoffState'
      | 'handoffs'
      | 'mainSession'
      | 'mainTurns'
      | 'moves'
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
      | 'targets'
      | 'targetsUnit'
      | 'views'
      | 'waits'
      | 'webhookCalls'
      | 'webhookSessions'
      | 'webhooks'
      | 'workPermissions'
      | 'workStall'
      | 'workState'
      | 'workspace'
    >,
  ) {}

  /** Loads persisted Bots, dispatch ledger, in-flight handoffs, and external channel adapters. */
  async load(): Promise<void> {
    if (this.core.disposed) return
    if (this.loadPromise) return this.loadPromise
    if (this.core.loaded) return
    const loading = this.loadInternal().finally(() => {
      if (this.loadPromise === loading) this.loadPromise = null
    })
    this.loadPromise = loading
    return loading
  }

  private async loadInternal(): Promise<void> {
    if (this.core.loaded || this.core.disposed) return
    const [storedBots, storedRequests, handoffLedger, runtime, webhookCalls] = await Promise.all([
      this.core.storage.loadAllBots(),
      this.core.storage.requests.load(),
      this.core.storage.loadHandoffLedger(),
      this.core.storage.loadRuntime(),
      this.core.storage.records.recentWebhookCalls(),
    ])
    const storedHandoffs = handoffLedger.handoffs
    this.parts.handoffState.restoreHistory(handoffLedger.history)
    if (this.core.disposed) return
    this.core.bots.clear()
    this.core.roles.clear()
    this.parts.views.forgetMemoryCounts()
    for (const item of storedBots) {
      this.core.bots.set(item.bot.id, item.bot)
      this.core.roles.set(item.bot.id, item.roleSnapshot)
    }
    this.core.requests.restore(storedRequests.requests, storedRequests.tails, storedRequests.starts)
    await this.core.requests.recall([
      ...storedRequests.requests.flatMap((req) => [req.parentRequestId, req.waitsFor]),
      ...storedHandoffs.flatMap((item) => [...item.requestIds, item.sourceRequestId]),
      ...Object.values(runtime.pendingReports).flat(),
      ...Object.values(runtime.channelWaiting).flatMap((kept) => kept.map((m) => m.requestId)),
      ...Object.values(runtime.webhookSessions).flatMap((kept) =>
        kept.sessions.map((s) => s.requestId),
      ),
    ])
    if (this.core.disposed) return
    this.parts.handoffState.handoffs.clear()
    this.parts.handoffs.settlingHandoffs.clear()
    this.parts.handoffs.requestChildHandoffs.clear()
    this.parts.mainTurns.clear()
    for (const handoff of storedHandoffs) {
      this.parts.handoffState.handoffs.set(handoff.id, handoff)
    }
    for (const [reqId, outcomes] of Object.entries(handoffLedger.requestChildHandoffs)) {
      if (outcomes.length > 0) this.parts.handoffs.requestChildHandoffs.set(reqId, outcomes)
    }
    this.parts.runtime.restoreRuntime(runtime, webhookCalls)
    this.parts.handoffState.loadedAt = this.core.now()
    this.core.loaded = true
    this.parts.dispatch.cancelReplacedAtStart()
    await this.parts.moves.bringBack()
    if (this.core.disposed) return
    await this.parts.mainSession.reconcileMainSessions()
    if (this.core.disposed) return
    await this.parts.targetsUnit.reconcileRegisteredProjects(this.deps.projects(), { silent: true })
    if (this.core.disposed) return
    await this.moveTopicsIntoChats(
      storedBots.filter((item) => item.legacyTopics).map((item) => item.bot.id),
    )
    if (this.core.disposed) return
    // 将旧版强制设限的存量 Bot 一次性回写为 limitsVersion: 2（默认无限制），仅写 bot.json 不触碰 ROLE.md。
    // Levels an update raised are written back the same way, with what waits for the user.
    for (const item of storedBots) {
      if (!item.legacyLimits && !item.legacyGrants) continue
      const current = this.core.bots.get(item.bot.id)
      if (!current) continue
      if (item.legacyGrants) await this.parts.channelSettings.lowerHeldChats(current)
      if (this.core.disposed) return
      await this.parts.records
        .writeBot(item.bot.id, () => this.core.storage.saveBotConfig(current))
        .catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not persist the migrated settings of Bot ${item.bot.id}: ${String(error)}`,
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
    for (const request of this.core.requests.values()) {
      this.parts.clocks.syncClock(request)
      this.parts.workStall.syncWorkStallMonitor(request)
    }
    this.parts.queries.cancelSupersededContinuations()
    this.parts.waits.armWaitExpiry()
    this.parts.waits.armWaitingHostReconcile()
    this.parts.approvals.armApprovalTimer()
    this.parts.workspace.startTempSweep()
    this.parts.reports.armReportTimers()
    void this.runStartupRecovery().catch((error: unknown) => {
      this.deps.log('warn', `Could not settle interrupted Bot work: ${String(error)}`)
    })
    this.deps.webhooks?.changed()
  }

  /** 启动恢复主入口：先统一探测并限流恢复中断任务，再按序放行各 Bot 排队中的普通任务。 */
  private async runStartupRecovery(): Promise<void> {
    if (this.core.disposed) return
    await this.parts.moves.finishCutMoves()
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
    if (this.core.disposed) return
    if (this.parts.waits.hasWaitingHostRequests()) {
      void this.parts.waits.reconcileWaitingHosts().catch((error: unknown) => {
        this.deps.log('warn', `Could not reconcile waiting Bot work on startup: ${String(error)}`)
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
        if (botChatOfSession(bot, topic.id)) continue
        bot = this.parts.chats.withChat(bot, {
          id: makeId('chat'),
          kind: 'user',
          sessionId: topic.id,
          title: cutText(topic.title.trim(), BOT_CHAT_TITLE_CHARS),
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
    const olderCalls = this.parts.webhookCalls.forOlder()
    this.parts.runtime.keepLast(olderCalls)
    this.parts.channelInbound.waiting.stop()
    const saveDue = this.parts.runtime.cancelSave()
    const flushRuntime = this.core.loaded && (saveDue || Object.keys(olderCalls).length > 0)
    this.parts.clocks.dispose()
    this.parts.waits.dispose()
    this.parts.approvals.dispose()
    this.parts.workspace.dispose()
    this.parts.deliveryActions.heldCleanups.stop()
    this.parts.targetsUnit.remoteTargetsInFlight = null
    this.parts.workState.dispose()
    this.parts.deliveries.dispose()
    this.parts.handoffs.dispose()
    this.parts.reconcile.dispose()
    this.parts.workPermissions.dispose()
    this.parts.webhooks.dispose()
    if (flushRuntime) {
      void this.parts.runtime.saveRuntimeNow({ force: true, webhookDeliveries: olderCalls })
    }
    // The parts whose state the runtime file keeps let it go only once it was written.
    this.parts.reports.dispose()
    this.parts.channelReplies.dispose()
    this.parts.grants.dispose()
    this.parts.siblings.dispose()
    this.parts.editing.dispose()
    this.parts.sessionEvents.dispose()
    this.parts.mainTurns.clear()
    this.parts.front.dispose()
    this.parts.stops.dispose()
    this.parts.resumes.dispose()
    this.parts.chatTitles.dispose()
    // A message handed over just now leaves the line on disk too, or the next start repeats it.
    const handedOver = settledWithin(
      Promise.all([
        this.parts.channelInbound.waiting.settled(),
        this.parts.webhookSessions.settled(),
      ]).then(() => {}),
      HANDOVER_END_MS,
    )
    await Promise.all([
      this.drainWrites(),
      handedOver.then(() => this.drainWrites()),
      this.core.channels.dispose(),
      this.parts.webhookCalls.settled(),
    ])
    if (this.core.loaded) {
      const requests = [...this.core.requests.values()]
      await this.core.storage.leaveForOlder(
        [...this.core.bots.values()],
        requests,
        this.parts.targets.pinnedRequests(),
      )
    }
    await this.core.storage.close()
  }

  /** Waits until every in-flight state and Bot config write has settled on disk. */
  private async drainWrites(): Promise<void> {
    const { records, handoffState, runtime } = this.parts
    const writes = () => [...records.writes(), ...runtime.writes()]
    while (true) {
      const pending = writes()
      const seen = new Set(pending)
      await Promise.all([
        ...pending.map((write) => write.catch(() => {})),
        records.drain(),
        handoffState.drain(),
      ])
      const unchanged =
        !records.pendingWrites &&
        !handoffState.pendingWrites &&
        writes().every((write) => seen.has(write))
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
