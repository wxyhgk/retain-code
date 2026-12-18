// Replies from a Bot's chats to its channels: sent, or kept for the owner to send.

import {
  type Bot,
  BOT_CHANNEL_REPLY_CHARS,
  type BotChat,
  type BotChatChannel,
  type BotView,
  isBotOutsideChat,
} from '@shared/bots'
import type { BotChannelReplyLength, BotChannelReplySend } from '@shared/plugin-bot-channels'
import type { BotChannelReplyEntry, StopReason } from '@shared/thread'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import { channelReplyText, type ChatTurnOrigin, replyQuoteId } from '../channel-chats'
import type { ChannelReplyTarget } from '../channels/types'
import type { BotRuntimeState, BotStoredChannelReply } from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { byKey, makeId } from './helpers'
import type { BotParts } from './parts'
import { WatchedMap, WatchedSet } from './watched'

export class BotChannelReplies {
  /** Group replies kept for the owner to send, by Bot. */
  private readonly channelReplies = new WatchedMap<string, BotStoredChannelReply[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  /** Chat sessions other than the main one whose turn started and has not ended. */
  private readonly chatTurnArmed = new WatchedSet<string>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  /** Chat sessions whose channel was told this turn that it waits for the owner. */
  private readonly chatWaitNoticed = new WatchedSet<string>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'deliveries' | 'inbound' | 'lifecycle' | 'records' | 'runtime' | 'views' | 'waits'
    >,
  ) {}

  /**
   * A channel chat's turn moved on. While it waits on the owner the channel is told so once; when
   * it ends, a turn a channel message or a report started is answered there. A turn the owner
   * typed in Kettu stays in Kettu.
   */
  async onChannelChatTurn(
    bot: Bot,
    chat: BotChat,
    update: {
      sessionId: string
      status: string
      permissionCount?: number
      error?: string | null
      lastTurnReason?: StopReason | 'failed' | 'limit' | null
    },
    turnEnded: boolean,
  ): Promise<void> {
    const sessionId = update.sessionId
    if (
      update.status === 'running' ||
      update.status === 'starting' ||
      update.status === 'awaiting_permission'
    ) {
      this.chatTurnArmed.add(sessionId)
    }
    if (!turnEnded) {
      const waiting = update.status === 'awaiting_permission' || (update.permissionCount ?? 0) > 0
      if (!waiting || !this.chatTurnArmed.has(sessionId) || this.chatWaitNoticed.has(sessionId)) {
        return
      }
      const turn = this.deps.sessions.chatTurn?.(sessionId) ?? null
      if (!turn || turn.origin.kind === 'kettu') return
      this.chatWaitNoticed.add(sessionId)
      const waitTarget = this.channelTarget(bot, chat, turn.origin)
      const waitSent = await this.core.channels.sendReply(waitTarget, {
        body: t('bot.channel.reply.waitingOwner'),
        status: 'waiting_user',
      })
      if (!waitSent) {
        const detail = this.core.channels.lastReplyError(waitTarget.channelKey, bot.id)
        this.deps.log(
          'warn',
          `Failed to deliver waiting-owner notice (bot=${bot.id} chat=${chat.id} session=${sessionId} channel=${waitTarget.channelKey})${detail ? `: ${detail}` : ''}`,
        )
      }
      return
    }
    if (!this.chatTurnArmed.has(sessionId)) return
    this.chatTurnArmed.delete(sessionId)
    this.chatWaitNoticed.delete(sessionId)
    // Read before anything waits: a queued message may start the next turn right after this one.
    const turn = this.deps.sessions.chatTurn?.(sessionId) ?? null
    if (!turn || turn.origin.kind === 'kettu' || update.lastTurnReason === 'cancelled') return
    await this.replyToChannel(bot, chat, sessionId, turn.origin, {
      failed:
        update.status === 'failed' || update.lastTurnReason === 'failed' || Boolean(update.error),
      text: turn.reply?.trim() ?? '',
    })
  }

  /**
   * Where a channel chat's reply goes: in its forum topic, quoting the message it answers in a
   * group, and in a private chat only when that message is not the latest or was itself a reply.
   */
  private channelTarget(
    bot: Bot,
    chat: BotChat,
    origin: ChatTurnOrigin,
    length?: BotChannelReplyLength,
  ): ChannelReplyTarget {
    const channel = chat.channel!
    const from = origin.kind === 'channel' ? origin.channel : null
    return {
      botId: bot.id,
      channelKey: channel.channelKey,
      chatId: channel.chatId,
      threadId: channel.direct ? null : ((from ? from.topicId : channel.topicId) ?? null),
      messageId: replyQuoteId(from, {
        direct: channel.direct === true,
        latestMessageId: this.parts.inbound.latestMessageOf(chat.id),
      }),
      deliveryId: from?.deliveryId ?? from?.messageId ?? null,
      ...(length ? { replyMode: length } : {}),
    }
  }

  /**
   * Answers a channel chat's turn on its channel. A private chat's reply is sent whole; a group's
   * follows its entry: kept for the owner to send first, sent at once, or kept in Kettu.
   */
  private async replyToChannel(
    bot: Bot,
    chat: BotChat,
    sessionId: string,
    origin: Exclude<ChatTurnOrigin, { kind: 'kettu' }>,
    result: { failed: boolean; text: string },
  ): Promise<void> {
    const channel = chat.channel!
    const binding = bot.channels?.[channel.channelKey]
    const outside = isBotOutsideChat(chat)
    const send: BotChannelReplySend = outside ? (binding?.replyMode ?? 'review_first') : 'auto'
    if (send === 'kettu_only') return
    const length: BotChannelReplyLength = outside ? (binding?.replyLength ?? 'summary') : 'full'
    const target = this.channelTarget(bot, chat, origin, length)
    const now = this.core.now()
    if (result.failed || !result.text) {
      // Nothing to look over first: a group that waits for the owner hears nothing.
      if (send !== 'auto') return
      const noticeSent = await this.core.channels.sendReply(target, {
        body: t(result.failed ? 'bot.channel.reply.failed' : 'bot.channel.reply.done'),
        status: result.failed ? 'failed' : 'done',
      })
      if (!noticeSent) {
        const detail = this.core.channels.lastReplyError(channel.channelKey, bot.id)
        this.deps.log(
          'warn',
          `Failed to deliver turn status notice (bot=${bot.id} chat=${chat.id} session=${sessionId} channel=${channel.channelKey} replyMode=auto)${detail ? `: ${detail}` : ''}`,
        )
      }
      return
    }
    const body = channelReplyText(result.text, length, t('bot.channel.reply.more'))
    const draft: Omit<BotChannelReplyEntry, 'id' | 'after' | 'kind'> = {
      botId: bot.id,
      replyId: makeId('reply'),
      channelKey: channel.channelKey,
      channelTitle: origin.kind === 'channel' ? origin.channel.title : this.channelTitleOf(channel),
      chatTitle: outside ? (channel.chatTitle ?? chat.title) : null,
      sendAs: this.core.channels.connectionLabel(bot.id, channel.channelKey),
      ask:
        origin.kind === 'channel'
          ? { senderLabel: origin.channel.senderLabel ?? null, text: origin.text.slice(0, 2_000) }
          : null,
      body,
      state: 'waiting',
      ...(origin.kind === 'report' ? { report: true as const } : {}),
      ...(origin.at !== null ? { tookMs: Math.max(0, now - origin.at) } : {}),
    }
    if (send === 'auto') {
      const sent = await this.core.channels.sendReply(target, { body, status: 'done' })
      const detail = sent ? null : this.core.channels.lastReplyError(channel.channelKey, bot.id)
      if (!sent) {
        this.deps.log(
          'warn',
          `Failed to deliver channel auto-reply (bot=${bot.id} chat=${chat.id} session=${sessionId} channel=${channel.channelKey} replyMode=auto)${detail ? `: ${detail}` : ''}`,
        )
      }
      const errorText = detail
        ? `${t('bot.channel.reply.notSent')}: ${detail}`
        : t('bot.channel.reply.notSent')
      await this.deps.sessions.addChannelReplyEntry?.(sessionId, {
        ...draft,
        state: sent ? 'sent' : 'failed',
        by: 'auto',
        at: this.core.now(),
        ...(sent ? {} : { error: errorText }),
      })
      return
    }
    const entryId = await this.deps.sessions.addChannelReplyEntry?.(sessionId, draft)
    if (!entryId) return
    const stored: BotStoredChannelReply = {
      id: draft.replyId,
      chatId: chat.id,
      sessionId,
      entryId,
      channelKey: channel.channelKey,
      chatTitle: draft.chatTitle ?? chat.title,
      platformChatId: channel.chatId,
      topicId: target.threadId ?? null,
      messageId: target.messageId ?? null,
      deliveryId: target.deliveryId ?? null,
      length,
      body,
      createdAt: now,
    }
    this.channelReplies.set(bot.id, [...(this.channelReplies.get(bot.id) ?? []), stored])
    const latest = this.core.bots.get(bot.id) ?? bot
    this.parts.waits.notifyBot(
      latest,
      'waiting',
      t('bot.channel.reply.waitingTitle', { chat: stored.chatTitle }),
      body.slice(0, 200),
      sessionId,
    )
    await this.parts.views.emitBotChanged(latest)
  }

  /** The localized title of a channel, from its installed plugin. */
  private channelTitleOf(channel: BotChatChannel): string {
    return (
      this.core.channels.listChannels().find((item) => item.channelKey === channel.channelKey)
        ?.pluginTitle ?? channel.channelKey
    )
  }

  /**
   * The owner's answer to a group reply kept for them: sent, as written or as they changed it, or
   * kept in Kettu. Changing it changes only what is sent, never the chat.
   */
  async answerChannelReply(
    botId: string,
    replyId: string,
    action: 'send' | 'keep',
    text?: string,
  ): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const stored = this.channelReplies.get(botId)?.find((item) => item.id === replyId)
    if (!stored) throw new HostError('conflict', t('bot.channel.reply.answered'))
    const now = this.core.now()
    if (action === 'keep') {
      this.removeChannelReply(botId, replyId)
      await this.deps.sessions.updateChannelReplyEntry?.(stored.sessionId, stored.entryId, {
        state: 'kept',
        by: 'owner',
        at: now,
      })
      return this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? bot)
    }
    const written = text?.trim().slice(0, BOT_CHANNEL_REPLY_CHARS) ?? ''
    const edited = written !== '' && written !== stored.body
    const body = edited ? written : stored.body
    const sent = await this.core.channels.sendReply(
      {
        botId,
        channelKey: stored.channelKey,
        chatId: stored.platformChatId,
        threadId: stored.topicId,
        messageId: stored.messageId,
        deliveryId: stored.deliveryId,
        replyMode: stored.length,
      },
      { body, status: 'done' },
    )
    if (!sent) {
      const detail = this.core.channels.lastReplyError(stored.channelKey, botId)
      this.deps.log(
        'warn',
        `Failed to deliver owner-approved reply ${replyId} (bot=${botId} channel=${stored.channelKey} chat=${stored.platformChatId})${detail ? `: ${detail}` : ''}`,
      )
      const errorText = detail
        ? `${t('bot.channel.reply.notSent')}: ${detail}`
        : t('bot.channel.reply.notSent')
      await this.deps.sessions.updateChannelReplyEntry?.(stored.sessionId, stored.entryId, {
        error: errorText,
      })
      throw new HostError('agent_unavailable', errorText)
    }
    this.removeChannelReply(botId, replyId)
    await this.deps.sessions.updateChannelReplyEntry?.(stored.sessionId, stored.entryId, {
      state: 'sent',
      by: 'owner',
      at: now,
      error: undefined,
      ...(edited ? { body, edited: true } : {}),
    })
    const request = stored.requestId ? this.core.requests.get(stored.requestId) : undefined
    if (request && request.botId === botId) {
      request.source = { ...request.source, repliedAt: now }
      request.updatedAt = now
      await this.parts.records.persistRequests()
      this.parts.deliveries.syncMainDispatchCard(this.core.bots.get(botId) ?? bot, request)
      this.parts.views.emitRequest(request)
    }
    return this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? bot)
  }

  private removeChannelReply(botId: string, replyId: string): void {
    const rest = (this.channelReplies.get(botId) ?? []).filter((item) => item.id !== replyId)
    if (rest.length > 0) this.channelReplies.set(botId, rest)
    else this.channelReplies.delete(botId)
  }

  /** Replies an archived or detached chat kept for the owner stay in Kettu. */
  async dropChannelReplies(botId: string, sessionId: string): Promise<void> {
    this.chatTurnArmed.delete(sessionId)
    this.chatWaitNoticed.delete(sessionId)
    const waiting = (this.channelReplies.get(botId) ?? []).filter(
      (item) => item.sessionId === sessionId,
    )
    for (const item of waiting) {
      this.removeChannelReply(botId, item.id)
      await this.deps.sessions.updateChannelReplyEntry?.(sessionId, item.entryId, {
        state: 'kept',
        at: this.core.now(),
      })
    }
  }

  /** Takes back the replies and chat turns the runtime file kept. */
  restoreRuntime(runtime: BotRuntimeState): void {
    this.channelReplies.clear()
    for (const [botId, replies] of Object.entries(runtime.channelReplies)) {
      if (this.core.bots.has(botId) && replies.length > 0) this.channelReplies.set(botId, replies)
    }
    this.chatTurnArmed.clear()
    for (const sessionId of runtime.chatTurnArmed) this.chatTurnArmed.add(sessionId)
    this.chatWaitNoticed.clear()
    for (const sessionId of runtime.chatWaitNoticed) this.chatWaitNoticed.add(sessionId)
  }

  /** The replies and chat turns the runtime file keeps. */
  runtimeState(): Pick<BotRuntimeState, 'channelReplies' | 'chatTurnArmed' | 'chatWaitNoticed'> {
    return {
      channelReplies: byKey(this.channelReplies, (items) => [...items]),
      chatTurnArmed: [...this.chatTurnArmed],
      chatWaitNoticed: [...this.chatWaitNoticed],
    }
  }

  dispose(): void {
    this.channelReplies.clear()
    this.chatTurnArmed.clear()
    this.chatWaitNoticed.clear()
  }

  /** The replies a Bot keeps for its owner to send. */
  repliesOf(botId: string): readonly BotStoredChannelReply[] {
    return this.channelReplies.get(botId) ?? []
  }

  /** Keeps a reply for the owner to send. */
  holdReply(botId: string, stored: BotStoredChannelReply): void {
    this.channelReplies.set(botId, [...(this.channelReplies.get(botId) ?? []), stored])
  }

  forgetBot(botId: string): void {
    this.channelReplies.delete(botId)
  }
}
