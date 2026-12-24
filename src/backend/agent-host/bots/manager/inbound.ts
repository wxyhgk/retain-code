// Messages from external channels: commands answered, chats found, and work started from them and
// reported back.

import path from 'node:path'
import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  BOT_WORKING_STATUSES,
  type BotRequest,
  countsTowardBotDailyLimit,
} from '@shared/bots'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { sameLocalDay } from '../chat-text'
import type { ChannelInbound } from '../channel-inbound'
import { scopeOfLevel } from '@shared/bot-grants'
import { type ChannelReplies, stillAnswers } from '../channel-replies'

export class BotInbound {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'platform' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelInbound'
      | 'channelReplies'
      | 'chats'
      | 'deliveries'
      | 'deliveryActions'
      | 'dispatch'
      | 'editing'
      | 'handoffState'
      | 'levels'
      | 'lifecycle'
      | 'mainSession'
      | 'queries'
      | 'reconcile'
      | 'records'
      | 'reports'
      | 'runtime'
      | 'siblings'
      | 'stops'
      | 'targetsUnit'
      | 'views'
      | 'waits'
      | 'webhookSessions'
      | 'webhooks'
      | 'workComputer'
      | 'workLevels'
      | 'workMessages'
      | 'workPermissions'
      | 'workState'
    >,
  ) {}

  formatStatusCommand(botId: string, toOwner: boolean): string {
    const bot = this.core.bots.get(botId)
    if (!bot) return t('bot.channel.reply.status.gone')
    const now = this.core.now()
    let active = 0
    let waiting = 0
    let today = this.parts.webhookSessions.todayCount(botId)
    const escalatedChatSessions = new Set<string>()
    const escalatedComputerSessions = new Set<string>()
    for (const item of this.parts.workComputer.asking()) {
      if (item.botId === botId) escalatedComputerSessions.add(item.mainSessionId)
    }
    for (const req of this.core.requests.values()) {
      if (req.botId !== botId) continue
      if (sameLocalDay(req.createdAt, now) && countsTowardBotDailyLimit(req)) today++
      if (req.archivedAt !== null) continue
      // 已被后续重试取代的旧尝试不再计入等待或挂起处理计数。
      if (!req.supersededBy) {
        if (req.status === 'waiting_user') {
          waiting++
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
          waiting++
        }
      }
      if (BOT_WORKING_STATUSES.has(req.status) && !req.supersededBy) {
        active++
      }
    }
    // Others in the chat are not to learn that a reply was held.
    if (toOwner) waiting += this.parts.channelReplies.channelReplies.waitingCount(botId)
    let chatsRunning = 0
    for (const sessionId of this.parts.chats.openChatSessions(bot)) {
      if (this.deps.sessions.isSessionRunning(sessionId)) chatsRunning++
      if (
        this.parts.queries.isOpenChatDirectlyWaiting(
          sessionId,
          escalatedChatSessions,
          escalatedComputerSessions,
        )
      ) {
        waiting++
      }
    }
    const state = bot.paused
      ? 'paused'
      : waiting > 0
        ? 'waiting'
        : active + chatsRunning > 0
          ? 'running'
          : 'idle'
    return [
      t(`bot.channel.reply.status.${state}`),
      t('bot.channel.reply.status.work', { active, chats: chatsRunning, waiting }),
      bot.limits.maxDaily !== null
        ? t('bot.channel.reply.status.today', { count: today, max: bot.limits.maxDaily })
        : t('bot.channel.reply.status.todayUnlimited', { count: today }),
    ].join('\n')
  }

  /** Whether the start of a request's work, or the end of its turn, is still being recorded. */
  isSettling({ id }: BotRequest): boolean {
    return (
      this.parts.webhooks.launching.has(id) ||
      this.parts.webhooks.recordingState.has(id) ||
      this.parts.workState.readingWorkReply.has(id) ||
      this.parts.deliveries.finishingRequests.has(id)
    )
  }

  /** Whether what comes next from outside goes on in this work's session, which is then kept. */
  goesOn(request: BotRequest): boolean {
    return (
      this.parts.webhookSessions.holds(request) || this.parts.channelInbound.waiting.holds(request)
    )
  }

  /** Looks again at every call and message from outside that waits for its work. */
  wakeWaitingMessages(): void {
    this.parts.webhookSessions.wakeWaiting()
    this.parts.channelInbound.waiting.wakeAll()
  }

  /** What the messages waiting for their work need of this manager. */
  private channelWaitingHost(): ConstructorParameters<typeof ChannelInbound>[0]['waiting'] {
    return {
      requests: this.core.requests,
      now: () => this.core.now(),
      disposed: () => this.core.disposed,
      log: (level, message) => this.deps.log(level, message),
      settling: (request) => this.isSettling(request),
      reporting: (request) =>
        (this.parts.reports.reportTimers.has(request.botId) ||
          this.parts.reports.flushingReports.has(request.botId)) &&
        this.parts.deliveryActions.hasPendingMainReport(request),
      probe: async (request) =>
        this.parts.deliveries.isSessionUnreadable(request)
          ? { kind: 'unavailable' }
          : this.parts.reconcile.readWorkStateProbe(request),
      gone: async (request) => {
        if (!this.parts.handoffState.hasOpenChildWork(request))
          await this.parts.reconcile.failMissingWork(request)
      },
      over: (request) => {
        if (request.worktree && !request.delivery && BOT_TERMINAL_STATUSES.has(request.status)) {
          void this.parts.deliveryActions.cleanUpUndelivered(request)
        }
        void this.parts.deliveryActions.maybeAutoArchiveFinishedWork(request)
      },
      changed: () => {
        this.parts.runtime.saveRuntimeSoon()
        if (this.core.loaded) this.parts.waits.armWaitExpiry()
      },
      save: () => this.parts.runtime.saveWaitingMessages(),
    }
  }

  /** What the channels' incoming messages need of this manager. */
  channelInboundHost(): ConstructorParameters<typeof ChannelInbound>[0] {
    return {
      waiting: this.channelWaitingHost(),
      platform: this.deps.platform,
      sessions: this.deps.sessions,
      bots: this.core.bots,
      requests: this.core.requests,
      now: () => this.core.now(),
      disposed: () => this.core.disposed,
      log: (level, message) => this.deps.log(level, message),
      senderNow: (bot, message) => this.core.channels.senderNow(bot, message),
      keepFile: async (botId, name, bytes, mimeType) => {
        const { platform } = this.deps
        const kept = await this.core.storage.addToSpace(botId, name, bytes, platform, mimeType)
        return path.join(this.core.storage.workspaceDir(botId), kept.path)
      },
      recordPaused: (bot, message) =>
        this.parts.editing.recordPausedCall(bot, {
          source: 'channel',
          channelKey: message.channelKey,
          title: message.channelTitle,
          chatTitle: message.isDirect ? null : message.chatTitle?.trim() || null,
          text: message.text,
        }),
      withChat: (bot, chat) => this.parts.chats.withChat(bot, chat),
      persistBot: (botId) => this.parts.records.persistBot(botId),
      persistRequests: () => this.parts.records.persistRequests(),
      changed: async (botId) => {
        const bot = this.core.bots.get(botId)
        if (bot) await this.parts.views.emitBotChanged(bot)
      },
      openChat: (botId, chatId, title, start) =>
        this.parts.chats.ensureChatSessionForSend(botId, chatId, title, start),
      noteLatest: (chatId, messageId) =>
        this.parts.channelReplies.channelReplies.noteLatest(chatId, messageId),
      recordWork: (botId) => this.parts.queries.recordBotWork(botId),
      roleText: async (botId) => (await this.parts.records.refreshRole(botId)).markdown.trim(),
      listTargets: (botId) => this.parts.targetsUnit.listTargets(botId),
      dispatch: (params) => this.parts.dispatch.dispatch(params),
      cancel: (requestId) => this.parts.stops.cancelRequest(requestId),
      levelAs: (bot, request, asked) => this.parts.workLevels.levelAs(bot, request, asked),
      setLevel: (request, level) => {
        request.level = level
        request.scope = scopeOfLevel(level === 'full' ? 'commands' : level)
      },
      workFrom: (bot, request, level) => this.parts.levels.buildWorkFrom(bot, request, level),
      sendToWork: (requestId, text, from) =>
        this.parts.workMessages.sendToWorkSession(requestId, text, { from }),
      answersLater: (bot, message) =>
        this.parts.channelReplies.channelReplies.sendOf(bot, message.channelKey, message) !==
        'auto',
      noteUnanswered: (bot, message, reason) => {
        const tell = () =>
          this.parts.channelReplies.channelReplies.noteUnanswered(
            this.core.bots.get(bot.id) ?? bot,
            message,
            reason,
          )
        if (bot.mainSessionId) return tell()
        // The notice opens the Bot's chat, which one only ever asked in shared threads has none of.
        void this.parts.mainSession
          .ensureMainSession(bot.id)
          .catch(() => null)
          .then(tell)
      },
      tell: async (
        { botId, channelKey, chatId, threadId, messageId, deliveryId },
        body,
        status = 'failed',
      ) => {
        const target = { botId, channelKey, chatId, threadId, messageId, deliveryId }
        await this.core.channels.sendReply(target, { body, status })
      },
      noteNotSent: (bot, request, error) => this.noteChannelMessageNotSent(bot, request, error),
    }
  }

  /** What the replies to channels need of this manager. */
  channelRepliesHost(): ConstructorParameters<typeof ChannelReplies>[0] {
    return {
      platform: this.deps.platform,
      sessions: this.deps.sessions,
      channels: this.core.channels,
      bots: this.core.bots,
      requests: this.core.requests,
      now: () => this.core.now(),
      disposed: () => this.core.disposed,
      log: (level, message) => this.deps.log(level, message),
      load: () => this.parts.lifecycle.load(),
      save: () => this.parts.runtime.saveRuntimeSoon(),
      chatOf: (sessionId) => this.parts.chats.findBotChatBySession(sessionId),
      workOf: (sessionId) => this.parts.deliveries.workRequestOf(sessionId),
      workEmpty: (request) => this.parts.workState.workEmpty(request),
      noticeSession: async (bot, request) =>
        this.parts.chats.chatSessionOfRequest(bot, request) ??
        (await this.parts.mainSession.ensureMainSession(bot.id).catch(() => null)),
      filePlace: (sessionId, botId) => this.parts.siblings.filePlaceOf(sessionId, botId),
      notify: (bot, kind, title, body, sessionId) =>
        this.parts.waits.notifyBot(bot, kind, title, body, sessionId),
      changed: (bot) => this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot),
      replied: async (bot, request, to) => {
        // By now the work may answer a later message, whose own answer is still to come.
        if (!stillAnswers(request.source, to)) return
        const now = this.core.now()
        request.source = { ...request.source, repliedAt: now }
        request.updatedAt = now
        await this.parts.records.persistRequests()
        this.parts.deliveries.syncMainDispatchCard(this.core.bots.get(bot.id) ?? bot, request)
        this.parts.views.emitRequest(request)
      },
    }
  }

  /** Tells the owner in the Bot's chat which computer a channel's message did not reach, and why. */
  private async noteChannelMessageNotSent(
    bot: Bot,
    request: BotRequest,
    error: Error,
  ): Promise<void> {
    this.deps.log(
      'warn',
      `A channel's message to work ${request.id} was not sent: ${error.message}`,
    )
    const sessionId =
      this.parts.chats.chatSessionOfRequest(bot, request) ??
      (await this.parts.mainSession.ensureMainSession(bot.id).catch(() => null))
    if (!sessionId) return
    try {
      await this.deps.sessions.addNotice?.(sessionId, {
        severity: 'warning',
        title: t('notice.channelMessageNotSent.title'),
        description: error.message,
      })
    } catch (failure) {
      this.deps.log('warn', `Could not note it in chat ${sessionId}: ${String(failure)}`)
    }
  }

  /** Sends how work from outside ended to the channel or the webhook's caller it came from. */
  async deliverExternalOutcome(bot: Bot, request: BotRequest): Promise<void> {
    if (this.core.disposed) return
    if (request.source.kind === 'channel')
      await this.parts.channelReplies.channelReplies.answerWork(bot, request)
    else if (request.source.kind === 'webhook' && !request.parentRequestId) {
      await this.parts.webhooks.sendWebhookResult(bot, request)
    }
  }
}
