// What the windows show of Bots: their views, the request list and the counts, sent again when
// something changed.

import { botDeliveryWaits } from '@shared/bot-delivery'
import { authorizedHostsFromGrants, highestGrantLevel, scopeOfLevel } from '@shared/bot-grants'
import {
  type Bot,
  BOT_PAUSED_CALL_KEEP_MS,
  BOT_WORKING_STATUSES,
  type BotChannelReplyWait,
  type BotGrant,
  type BotList,
  type BotRequest,
  type BotView,
  computeBotStatus,
  countsTowardBotDailyLimit,
  deriveLegacyTargetsFromAuthorizedHosts,
} from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import { notFound } from '../../errors'
import { hashRoleMarkdown } from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { sameLocalDay } from './helpers'
import type { BotParts } from './parts'
import type { BotRemoteAnswer } from '@shared/bots'

/** The grants' highest level as a Routines-style scope, for clients that still show one. */
export function legacyScopeOf(grants: readonly BotGrant[]): PermissionScope | null {
  const high = highestGrantLevel(grants)
  if (high === null) return null
  return scopeOfLevel(high === 'full' ? 'commands' : high)
}

/** What a client that predates grants reads off a Bot: its grants as hosts, scope and mode. */
export function legacyView(
  bot: Bot,
): Pick<
  BotView,
  | 'authorizedHosts'
  | 'unassignedTargetPolicy'
  | 'targetMode'
  | 'targets'
  | 'scope'
  | 'ownerPermissionMode'
> {
  const authorizedHosts = authorizedHostsFromGrants(bot.grants)
  const derived = deriveLegacyTargetsFromAuthorizedHosts(authorizedHosts)
  return {
    authorizedHosts,
    unassignedTargetPolicy: 'ask',
    targetMode: derived.targetMode,
    targets: derived.targets,
    scope: legacyScopeOf(bot.grants) ?? { level: 'read', web: true },
    ownerPermissionMode: highestGrantLevel(bot.grants) === 'full' ? 'full-access' : null,
  }
}

/** `bots.list` 与 `bot.request` 下发给客户端时的单字段预览上限，防止 500 条历史请求整包膨胀至数 MB；宿主内存与落盘始终保留原文。 */
const CLIENT_PROMPT_PREVIEW_CHARS = 512

const CLIENT_SUMMARY_PREVIEW_CHARS = 1024

const CLIENT_ERROR_PREVIEW_CHARS = 1024

const CLIENT_ASKED_PREVIEW_CHARS = 512

function clipClientText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1)}…`
}

/** 构造面向客户端的轻量 `BotRequest` 视图（结构完全兼容四端，仅裁剪超长文本字段）。 */
function projectRequestForClient(request: BotRequest): BotRequest {
  const prompt = clipClientText(request.prompt, CLIENT_PROMPT_PREVIEW_CHARS)
  const summary =
    request.summary !== null ? clipClientText(request.summary, CLIENT_SUMMARY_PREVIEW_CHARS) : null
  const error =
    request.error !== null ? clipClientText(request.error, CLIENT_ERROR_PREVIEW_CHARS) : null
  const asked =
    typeof request.source.asked === 'string'
      ? clipClientText(request.source.asked, CLIENT_ASKED_PREVIEW_CHARS)
      : request.source.asked
  if (
    prompt === request.prompt &&
    summary === request.summary &&
    error === request.error &&
    asked === request.source.asked
  ) {
    return request
  }
  return {
    ...request,
    prompt,
    summary,
    error,
    source: asked === request.source.asked ? request.source : { ...request.source, asked },
  }
}

export class BotViews {
  /** Coalesces concurrent raw `list_targets` remote probes so callers with different timeouts share one RPC. */
  remoteTargetsInFlight: { epoch: number; promise: Promise<BotRemoteAnswer> } | null = null
  /** Monotonic invalidation epoch bumped on remote host lifecycle/rename events so stale probes never poison freshness. */
  remoteTargetsEpoch = 0
  /** 按 Bot ID 缓存记忆条数及并发单飞请求，避免每次 `toView()` / `bots.list` 同步扫盘读取 `.md` 文件。 */
  private readonly memoryCountCache = new Map<string, number>()
  private readonly memoryCountInFlight = new Map<string, Promise<number>>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'emit' | 'memoryCount' | 'sessions' | 'webhooks'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelReplies'
      | 'chats'
      | 'clocks'
      | 'editing'
      | 'handoffState'
      | 'lifecycle'
      | 'queries'
      | 'reconcile'
      | 'records'
      | 'webhooks'
      | 'workComputer'
      | 'workPermissions'
    >,
  ) {}

  /** Work of today that counts toward the daily limit, as `toView` shows it. */
  todayCount(botId: string, now: number): number {
    let count = 0
    for (const req of this.core.requests.values()) {
      if (req.botId !== botId || !sameLocalDay(req.createdAt, now)) continue
      if (countsTowardBotDailyLimit(req)) count++
    }
    return count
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
    let todayCount = 0
    let lastActivityAt: number | null =
      typeof currentBot.lastWorkAt === 'number' && currentBot.lastWorkAt > 0
        ? currentBot.lastWorkAt
        : null
    const escalatedChatSessions = new Set<string>()
    const escalatedComputerSessions = new Set<string>()
    for (const item of this.parts.workComputer.asking()) {
      if (item.botId === currentBot.id) escalatedComputerSessions.add(item.mainSessionId)
    }
    for (const req of this.core.requests.values()) {
      if (req.botId !== currentBot.id) continue
      if (sameLocalDay(req.createdAt, now) && countsTowardBotDailyLimit(req)) todayCount++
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
    for (const sessionId of this.parts.chats.openChatSessions(currentBot)) {
      if (this.deps.sessions.isSessionRunning(sessionId)) mainRunning = true
      if (
        this.parts.queries.isOpenChatDirectlyWaiting(
          sessionId,
          escalatedChatSessions,
          escalatedComputerSessions,
        )
      ) {
        needsYouCount++
      }
    }
    const channelReplies: BotChannelReplyWait[] = this.parts.channelReplies
      .repliesOf(currentBot.id)
      .map((item) => ({
        id: item.id,
        chatId: item.chatId,
        sessionId: item.sessionId,
        entryId: item.entryId,
        channelKey: item.channelKey,
        chatTitle: item.chatTitle,
        createdAt: item.createdAt,
      }))
    needsYouCount += channelReplies.length + this.core.channels.askingGroups(currentBot.id)
    const memoryCount = await this.readMemoryCount(currentBot.id)
    const grantAsks = this.deps.sessions.pendingTargetAsks?.(currentBot.id) ?? []
    needsYouCount += grantAsks.filter(
      (ask) => !this.parts.chats.openChatSessions(currentBot).includes(ask.sessionId),
    ).length
    return {
      ...currentBot,
      channelReplies,
      grantAsks,
      ...legacyView(currentBot),
      roleMarkdown: roleSnapshot?.markdown ?? '',
      roleHash: roleSnapshot?.hash ?? hashRoleMarkdown(''),
      status: computeBotStatus(currentBot, { needsYouCount, activeCount, mainRunning }),
      unread: currentBot.unread === true,
      activeCount,
      needsYouCount,
      pendingHostCount,
      todayCount,
      memoryCount,
      lastActivityAt,
      webhookBaseUrl: this.deps.webhooks?.baseUrl() ?? null,
      webhookSource: this.deps.webhooks?.source?.() ?? null,
      webhookUnavailable: this.deps.webhooks?.unavailable?.() ?? null,
      webhookDeliveries: this.parts.webhooks.deliveriesOf(currentBot.id),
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
    await this.emitBotChanged(bot)
  }

  /** Marks every open Bot chat dirty so its next turn refreshes hidden `<kettu-bot-context>`. */
  markAllBotContextsDirty(): void {
    if (!this.core.loaded) return
    for (const bot of this.core.bots.values()) {
      for (const sessionId of this.parts.chats.openChatSessions(bot)) {
        this.deps.sessions.markBotContextDirty?.(sessionId)
      }
    }
  }

  emitRequest(request: BotRequest): void {
    this.parts.clocks.syncClock(request)
    this.deps.emit({ type: 'bot.request', request: projectRequestForClient(request) })
  }

  /** Lists all Bots, recent dispatch requests, and installed plugin Bot channels. */
  async list(): Promise<BotList> {
    await this.parts.lifecycle.load()
    await this.parts.reconcile.reconcileLocalActiveWork({ treatMissingAsFailed: false })
    const bots = await Promise.all(
      [...this.core.bots.values()].map((bot) => this.toView(bot, { refreshRole: true })),
    )
    const requests = [...this.core.requests.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(projectRequestForClient)
    return { bots, requests, channels: this.core.channels.listChannels() }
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
  countSessions(botId: string): number {
    const localWorkCount = this.deps.sessions.countBotWorkSessions(botId)
    const localMainCount = this.deps.sessions.countBotMainSessions?.(botId) ?? 0
    let localWorkRequests = 0
    let remoteWorkRequests = 0
    for (const req of this.core.requests.values()) {
      if (req.botId !== botId || !req.sessionId) continue
      if (req.targetHostId === null) localWorkRequests++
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
