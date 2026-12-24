// What the windows show of Bots: their views, the request list and the counts, sent again when
// something changed.

import { botDeliveryWaits } from '@shared/bot-delivery'
import {
  type Bot,
  BOT_PAUSED_CALL_KEEP_MS,
  BOT_WORKING_STATUSES,
  type BotList,
  type BotRequest,
  type BotView,
  computeBotStatus,
  countsTowardBotDailyLimit,
} from '@shared/bots'
import { notFound } from '../../errors'
import { hashRoleMarkdown } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { sameLocalDay } from '../chat-text'
import { isOpenBotRequest } from '../bot-records'
import { legacyView } from '../grants'
import { projectRequestForClient } from '../client-requests'

export class BotViews {
  /** 按 Bot ID 缓存记忆条数及并发单飞请求，避免每次 `toView()` / `bots.list` 同步扫盘读取 `.md` 文件。 */
  readonly memoryCountCache = new Map<string, number>()
  readonly memoryCountInFlight = new Map<string, Promise<number>>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'emit' | 'memoryCount' | 'sessions' | 'webhooks'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelReplies'
      | 'chatViews'
      | 'chats'
      | 'clocks'
      | 'editing'
      | 'failures'
      | 'front'
      | 'handoffState'
      | 'lifecycle'
      | 'pages'
      | 'queries'
      | 'reconcile'
      | 'records'
      | 'webhookCalls'
      | 'webhookSessions'
      | 'webhookTraffic'
      | 'workComputer'
      | 'workPermissions'
      | 'workStall'
    >,
  ) {}

  /** Work of today that counts toward the daily limit, as `toView` shows it. */
  todayCount(botId: string, now: number): number {
    let count = 0
    for (const req of this.core.requests.values()) {
      if (req.botId !== botId || !sameLocalDay(req.createdAt, now)) continue
      if (countsTowardBotDailyLimit(req)) count++
    }
    return count + this.parts.webhookSessions.todayCount(botId)
  }

  /** Builds a client-facing BotView with live counts and channel states. */
  private async toView(bot: Bot, options?: { refreshRole?: boolean }): Promise<BotView> {
    const roleSnapshot = options?.refreshRole
      ? await this.parts.records.refreshRole(bot.id)
      : this.core.roles.get(bot.id)
    const currentBot = this.core.bots.get(bot.id) ?? bot
    const now = this.core.now()
    let activeCount = 0
    let needsYouCount = 0
    let pendingHostCount = 0
    let todayCount = this.parts.webhookSessions.todayCount(currentBot.id)
    let lastActivityAt: number | null =
      typeof currentBot.lastWorkAt === 'number' && currentBot.lastWorkAt > 0
        ? currentBot.lastWorkAt
        : null
    const escalatedChatSessions = new Set<string>()
    const escalatedComputerSessions = new Set<string>()
    /** Chats the view carries whatever their age. */
    const neededChats = new Set<string>()
    for (const item of this.parts.workComputer.asking()) {
      if (item.botId === currentBot.id) escalatedComputerSessions.add(item.mainSessionId)
    }
    for (const req of this.core.requests.values()) {
      if (req.botId !== currentBot.id) continue
      const today = sameLocalDay(req.createdAt, now)
      if (today && countsTowardBotDailyLimit(req)) todayCount++
      if ((today || isOpenBotRequest(req)) && req.source.sessionId) {
        neededChats.add(req.source.sessionId)
      }
      if (lastActivityAt === null || req.updatedAt > lastActivityAt) lastActivityAt = req.updatedAt
      if (req.archivedAt !== null) continue
      // Only active items requiring user input or decision count toward needsYouCount;
      // failed and approval_timeout items remain in Not done without driving the Needs you dot.
      if (!req.supersededBy) {
        if (req.status === 'waiting_user') {
          needsYouCount++
          if (req.escalatedSessionId) escalatedChatSessions.add(req.escalatedSessionId)
        } else if (req.status === 'approval_timeout') {
          if (req.escalatedSessionId) escalatedChatSessions.add(req.escalatedSessionId)
        } else if (
          req.status === 'running' &&
          req.targetHostId === null &&
          req.sessionId !== null &&
          !this.parts.workPermissions.hasHandlingWorkPermission(req.sessionId) &&
          this.deps.sessions.isSessionWaiting?.(req.sessionId) === true
        ) {
          needsYouCount++
        }
        if (req.status === 'delivered' && botDeliveryWaits(req.delivery)) needsYouCount++
      }
      if (req.status === 'waiting_host') pendingHostCount++
      if (BOT_WORKING_STATUSES.has(req.status) && !req.supersededBy) {
        activeCount++
      }
    }
    // Any open chat running or directly waiting counts, without double-counting escalated work cards.
    let mainRunning = false
    const openSessions = new Set(this.parts.chats.openChatSessions(currentBot))
    for (const sessionId of openSessions) {
      const running = this.deps.sessions.isSessionRunning(sessionId)
      if (running) mainRunning = true
      const waiting = this.parts.queries.isOpenChatDirectlyWaiting(
        sessionId,
        escalatedChatSessions,
        escalatedComputerSessions,
      )
      if (waiting) needsYouCount++
      if (running || waiting || this.deps.sessions.isMarkedUnread?.(sessionId)) {
        neededChats.add(sessionId)
      }
    }
    for (const sessionId of this.parts.front.shownChats.values()) neededChats.add(sessionId)
    const channelReplies = this.parts.channelReplies.channelReplies.waitingOf(currentBot.id)
    needsYouCount += channelReplies.length + this.core.channels.askingGroups(currentBot.id)
    const memoryCount = await this.readMemoryCount(currentBot.id)
    const workFailed = this.parts.failures.has(currentBot.id)
    const grantAsks = this.deps.sessions.pendingTargetAsks?.(currentBot.id) ?? []
    needsYouCount += grantAsks.filter((ask) => !openSessions.has(ask.sessionId)).length
    for (const { sessionId } of [...channelReplies, ...grantAsks]) neededChats.add(sessionId)
    return {
      ...currentBot,
      ...this.parts.chatViews.chatsOf(currentBot, neededChats),
      channelReplies,
      grantAsks,
      ...legacyView(currentBot),
      roleMarkdown: roleSnapshot?.markdown ?? '',
      roleHash: roleSnapshot?.hash ?? hashRoleMarkdown(''),
      status: computeBotStatus(currentBot, { needsYouCount, activeCount, mainRunning }),
      unread: currentBot.unread === true || workFailed,
      workFailed,
      activeCount,
      needsYouCount,
      pendingHostCount,
      todayCount,
      memoryCount,
      lastActivityAt,
      webhookBaseUrl: this.deps.webhooks?.baseUrl() ?? null,
      webhookSource: this.deps.webhooks?.source?.() ?? null,
      webhookUnavailable: this.deps.webhooks?.unavailable?.() ?? null,
      webhookDeliveries: this.parts.webhookCalls.latest(currentBot.id),
      webhookBursts: this.parts.webhookTraffic.bursts(currentBot.webhooks ?? [], this.core.now()),
      handoffs: this.parts.handoffState.handoffViewsFor(currentBot.id),
      pausedCalls: this.parts.editing
        .pausedCallsOf(currentBot.id)
        .filter((item) => this.core.now() - item.at < BOT_PAUSED_CALL_KEEP_MS),
    }
  }

  /** Sends a Bot's view again after something it shows changed elsewhere, such as a grant card. */
  async viewChanged(botId: string): Promise<void> {
    const bot = this.core.bots.get(botId)
    if (bot && !this.core.disposed) await this.emitBotChanged(bot)
  }

  async emitBotChanged(bot: Bot, options?: { refreshRole?: boolean }): Promise<BotView> {
    for (const sessionId of this.parts.chats.openChatSessions(bot)) {
      this.deps.sessions.refreshRelease?.(sessionId)
    }
    const view = await this.toView(bot, options)
    this.deps.emit({ type: 'bot.changed', bot: view })
    return view
  }

  /** 带内存缓存与并发单飞的 Bot 记忆条数读取；记忆变更或 Bot 删除时显式失效。 */
  private readMemoryCount(botId: string): Promise<number> {
    if (!this.deps.memoryCount) return Promise.resolve(0)
    const cached = this.memoryCountCache.get(botId)
    if (cached !== undefined) return Promise.resolve(cached)
    const existing = this.memoryCountInFlight.get(botId)
    if (existing) return existing
    const read = this.deps.memoryCount(botId).then(
      (count) => {
        if (this.memoryCountInFlight.get(botId) === read) {
          this.memoryCountInFlight.delete(botId)
          if (this.core.bots.has(botId)) this.memoryCountCache.set(botId, count)
        }
        return count
      },
      (error) => {
        if (this.memoryCountInFlight.get(botId) === read) {
          this.memoryCountInFlight.delete(botId)
        }
        throw error
      },
    )
    this.memoryCountInFlight.set(botId, read)
    return read
  }

  /**
   * Refreshes a Bot's live memory count and marks its main thread context dirty when
   * Bot-scoped memory changes (including undo or edits outside a turn end).
   */
  async onBotMemoryChanged(botId: string): Promise<void> {
    this.memoryCountCache.delete(botId)
    this.memoryCountInFlight.delete(botId)
    if (!this.core.loaded) return
    const bot = this.core.bots.get(botId)
    if (!bot) return
    for (const sessionId of this.parts.chats.openChatSessions(bot)) {
      this.deps.sessions.markBotContextDirty?.(sessionId)
    }
    void this.deps.sessions.dropPreparedForBot?.(botId).catch(() => {})
    await this.emitBotChanged(bot)
  }

  /** Marks every open Bot chat dirty so its next turn refreshes hidden `<kettu-bot-context>`. */
  markAllBotContextsDirty(): void {
    if (!this.core.loaded) return
    for (const bot of this.core.bots.values()) {
      for (const sessionId of this.parts.chats.openChatSessions(bot)) {
        this.deps.sessions.markBotContextDirty?.(sessionId)
      }
      void this.deps.sessions.dropPreparedForBot?.(bot.id).catch(() => {})
    }
  }

  emitRequest(request: BotRequest): void {
    this.parts.clocks.syncClock(request)
    this.parts.workStall.syncWorkStallMonitor(request)
    this.deps.emit({ type: 'bot.request', request: projectRequestForClient(request) })
  }

  /** Lists all Bots, recent dispatch requests, and installed plugin Bot channels. */
  async list(): Promise<BotList> {
    await this.parts.lifecycle.load()
    await this.parts.reconcile.reconcileLocalActiveWork({ treatMissingAsFailed: false })
    const bots = await Promise.all(
      [...this.core.bots.values()].map((bot) => this.toView(bot, { refreshRole: true })),
    )
    const { requests, older } = this.core.requests.listed(this.core.now())
    return {
      bots,
      requests: requests.map(projectRequestForClient),
      olderRequests: older,
      channels: this.core.channels.listChannels(),
    }
  }

  /** Returns IDs of loaded Bots whose project work sessions default to shown in project lists. */
  shownProjectBotIds(): Set<string> {
    const ids = new Set<string>()
    for (const bot of this.core.bots.values()) {
      if (bot.showWorkInProjects === true) ids.add(bot.id)
    }
    return ids
  }

  /** Returns a single BotView by ID. */
  async get(botId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    await this.parts.reconcile.reconcileLocalActiveWork({ botId, treatMissingAsFailed: false })
    return this.toView(this.core.bots.get(botId) ?? bot, { refreshRole: true })
  }

  /** Counts historical sessions associated with a Bot (work + non-empty main conversations). */
  async countSessions(botId: string): Promise<number> {
    const ran = await this.parts.pages.workSessions(botId)
    const localWorkCount = this.deps.sessions.countBotWorkSessions(botId)
    const localMainCount = this.deps.sessions.countBotMainSessions?.(botId) ?? 0
    let localWorkRequests = 0
    let remoteWorkRequests = 0
    for (const { hostId } of ran) {
      if (hostId === null) localWorkRequests++
      else remoteWorkRequests++
    }
    return Math.max(localWorkCount, localWorkRequests) + remoteWorkRequests + localMainCount
  }

  /** Forgets every memory count, so each is read again. */
  forgetMemoryCounts(): void {
    this.memoryCountCache.clear()
    this.memoryCountInFlight.clear()
  }

  /** Forgets a Bot's memory count, so it is read again. */
  forgetMemoryCount(botId: string): void {
    this.memoryCountCache.delete(botId)
    this.memoryCountInFlight.delete(botId)
  }
}
