// Chats a Bot opens beside the one it talks in, with a brief and an opening turn of their own.

import {
  type Bot,
  BOT_CHAT_TITLE_CHARS,
  type BotChat,
  botChatOfSession,
  botChats,
  botChannelChat,
} from '@shared/bots'
import { HostError, invalidParams, notFound } from '../../errors'
import type { BotSiblingBrief } from '../storage'
import { OPEN_BOT_CHAT_BRIEF_CHARS } from '../tools'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { WatchedMap, WatchedSet } from '../manager-state'
import type { BotManagerDeps } from '../manager-deps'
import { makeId } from '../chat-text'
import { cutText } from '@shared/whole-text'
import { isExternalBotSource } from '../../sessions/bot-session-values'
import type { AttachedFiles } from '../reply-files'
import type { FilePlace } from '../channels/local-files'
import type {
  ChannelPairedTarget,
  ChannelOutboundAuditEntry,
  ChannelSendResult,
} from '../channels/types'
import type { BotReplyFile } from '@shared/bot-reply-files'

export class BotSiblingChats {
  /** Pre-seeded handoff briefs for sibling chats created via `open_bot_chat`, keyed by session id. */
  readonly siblingBriefs = new WatchedMap<string, BotSiblingBrief>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )

  /** Pending handoff briefs keyed by `chatId` while `openSiblingChat` creates the initial session. */
  readonly pendingSiblingBriefs = new Map<string, BotSiblingBrief>()
  /** Sibling chat sessions currently running the auto-started opening turn from `open_bot_chat`. */
  readonly siblingOpeningTurns = new WatchedSet<string>(() => this.parts.runtime.saveRuntimeSoon())

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelReplies'
      | 'chats'
      | 'handoffs'
      | 'lifecycle'
      | 'records'
      | 'runtime'
      | 'views'
      | 'workspace'
    >,
  ) {}

  /** Whether `sessionId` is currently running the auto-started first turn created by `open_bot_chat`. */
  isSiblingOpeningTurn(sessionId: string): boolean {
    return this.siblingOpeningTurns.has(sessionId)
  }

  /** Resolves the owning Bot and active personal chat when `sessionId` may open a sibling chat. */
  private resolveSiblingChatCaller(sessionId: string): { bot: Bot; chat: BotChat } | null {
    const botId =
      this.parts.chats.botIdOfChat(sessionId) ?? this.parts.chats.botIdOfMainSession(sessionId)
    if (!botId) return null
    const bot = this.core.bots.get(botId)
    if (!bot) return null
    const chat = botChatOfSession(bot, sessionId)
    if (!chat || chat.archived) return null
    // External channel chats (both groups and DMs) are never eligible to split sibling chats.
    if (chat.kind === 'channel') return null
    if (this.parts.handoffs.isHandoffMainTurn(sessionId)) return null
    if (this.siblingOpeningTurns.has(sessionId)) return null
    return { bot, chat }
  }

  /**
   * Whether `sessionId` is an active personal Bot chat eligible to call `open_bot_chat`
   * (not a channel chat, not archived, not answering a handoff, and not an auto-started opening turn).
   */
  canOpenSiblingChat(sessionId: string): boolean {
    return this.resolveSiblingChatCaller(sessionId) !== null
  }

  /**
   * Opens a sibling `bot_main` conversation under the same Bot as `callerSessionId`, reusing the
   * exact `+` sibling chat creation path. Allowed only from an active personal Bot chat (never a
   * channel chat, archived chat, handed-off turn, or auto-started sibling opening turn).
   */
  async openSiblingChat(params: {
    callerSessionId: string
    title: string
    brief: string
    startTurn?: boolean
  }): Promise<{
    sessionId: string
    chatId: string
    title: string
    botId: string
    started: boolean
  }> {
    await this.parts.lifecycle.load()
    const resolved = this.resolveSiblingChatCaller(params.callerSessionId)
    if (!resolved) {
      throw new HostError(
        'restricted',
        'open_bot_chat is only allowed during a user-initiated turn in a personal Bot conversation.',
      )
    }
    const { bot, chat: sourceChat } = resolved
    const cleanTitle = cutText(params.title.trim().replace(/\s+/g, ' '), BOT_CHAT_TITLE_CHARS)
    if (!cleanTitle) throw invalidParams('title must be a non-empty string.')
    const cleanBrief = params.brief.trim()
    if (!cleanBrief) throw invalidParams('brief must be a non-empty string.')
    if (cleanBrief.length > OPEN_BOT_CHAT_BRIEF_CHARS) {
      throw invalidParams(`brief must be at most ${OPEN_BOT_CHAT_BRIEF_CHARS} characters.`)
    }
    const startTurn = params.startTurn === true
    const now = this.core.now()
    const newChat: BotChat = {
      id: makeId('chat'),
      kind: 'user',
      sessionId: null,
      title: cleanTitle,
      titleManuallySet: true,
      archived: false,
      createdAt: now,
      updatedAt: now,
    }
    this.core.bots.set(bot.id, { ...this.parts.chats.withChat(bot, newChat), updatedAt: now })
    await this.parts.records.persistBot(bot.id)

    const sourceTitle = (
      sourceChat.title ||
      this.deps.sessions.sessionTitle?.(params.callerSessionId) ||
      ''
    ).trim()
    const siblingBrief: BotSiblingBrief = {
      ...(sourceTitle ? { sourceTitle } : {}),
      brief: cleanBrief,
    }

    let sessionId: string
    let releaseOpening: (() => void) | null = null
    // Pre-register the handoff brief by chatId before session creation so initial prompt-prefix
    // freezing sees both sibling framing and the brief on turn 1.
    this.pendingSiblingBriefs.set(newChat.id, siblingBrief)
    try {
      if (startTurn) {
        const opened = await this.parts.chats.ensureChatSessionForSend(
          bot.id,
          newChat.id,
          cleanTitle,
          undefined,
        )
        sessionId = opened.sessionId
        releaseOpening = opened.release
      } else {
        sessionId = await this.parts.chats.ensureChatSession(
          bot.id,
          newChat.id,
          cleanTitle,
          undefined,
        )
      }
      this.siblingBriefs.set(sessionId, siblingBrief)
    } catch (error) {
      const current = this.core.bots.get(bot.id)
      if (current) {
        this.core.bots.set(bot.id, this.parts.chats.withoutChat(current, newChat.id))
        await this.parts.records.persistBot(bot.id).catch(() => {})
      }
      throw error
    } finally {
      this.pendingSiblingBriefs.delete(newChat.id)
    }

    let started = false
    if (startTurn) {
      this.siblingOpeningTurns.add(sessionId)
      try {
        await this.deps.sessions.sendMessage(sessionId, [{ type: 'text', text: cleanBrief }], {
          from: {
            sessionId: params.callerSessionId,
            title: sourceTitle || bot.name,
            report: false,
          },
        })
        started = true
      } catch (error) {
        this.siblingOpeningTurns.delete(sessionId)
        throw error
      } finally {
        releaseOpening?.()
      }
    } else {
      try {
        await this.deps.sessions.addNotice?.(sessionId, {
          severity: 'info',
          title: sourceTitle ? `Handoff from "${sourceTitle}"` : 'Handoff brief',
          description: cleanBrief,
        })
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not seed handoff notice into sibling chat ${sessionId}: ${String(error)}`,
        )
      }
    }

    const latest = this.core.bots.get(bot.id)
    if (latest) {
      await this.parts.views.emitBotChanged(latest)
    }

    return {
      sessionId,
      chatId: newChat.id,
      title: cleanTitle,
      botId: bot.id,
      started,
    }
  }

  /** Whether `sessionId` is tracked as a local Bot work or isolated peer-handoff session. */
  private isKnownBotWorkSession(sessionId: string): boolean {
    for (const req of this.core.requests.values()) {
      if (req.sessionId === sessionId) return true
    }
    return false
  }

  /**
   * Whether `sessionId` passes Bot-side eligibility for proactive outbound channel messaging:
   * allows active personal Bot chats (never external channel chats, archived chats, `bot_work`,
   * webhooks, `handoff_to_bot` turns, or auto-started sibling opening turns) and non-Bot top-level
   * owner sessions (further gated by `Sessions.isUserMessageTurn` + `!isSubOrDerivedSession`).
   */
  canSendProactiveChannelMessage(sessionId: string): boolean {
    const botRef = this.deps.sessions.botRefOf?.(sessionId) ?? null
    if (botRef?.role === 'work') return false
    if (botRef?.sourceKind === 'channel' || isExternalBotSource(botRef?.sourceKind)) return false
    if (this.isKnownBotWorkSession(sessionId)) return false
    const botId =
      this.parts.chats.botIdOfChat(sessionId) ??
      this.parts.chats.botIdOfMainSession(sessionId) ??
      botRef?.botId ??
      null
    if (!botId) return true
    const bot = this.core.bots.get(botId)
    if (!bot) return false
    const chat = botChatOfSession(bot, sessionId)
    if (!chat || chat.archived || chat.kind === 'channel') return false
    if (this.parts.handoffs.isHandoffMainTurn(sessionId)) return false
    if (this.siblingOpeningTurns.has(sessionId)) return false
    return true
  }

  /** Whether a session's reply goes back to a channel, so files may be attached to it. */
  answersChannel(sessionId: string): boolean {
    return this.parts.channelReplies.channelReplies.answers(sessionId)
  }

  /** Attaches files to the reply of a session's running turn. */
  async attachReplyFiles(sessionId: string, paths: readonly string[]): Promise<AttachedFiles> {
    await this.parts.lifecycle.load()
    return this.parts.channelReplies.channelReplies.files.attach(sessionId, paths)
  }

  /** Where the files a session sends may come from. */
  filePlaceOf(sessionId: string, botId: string): FilePlace | null {
    const chat = this.parts.chats.findBotChatBySession(sessionId)
    const folder =
      chat?.bot.id === botId
        ? this.core.storage.workspaceDir(botId)
        : (this.deps.sessions.folderOf?.(sessionId) ?? null)
    return folder === null
      ? null
      : { folder, granted: this.parts.workspace.readRoots(botId, sessionId) }
  }

  /** Lists verified paired/allowlisted external channel targets for one Bot (no secrets or unapproved groups). */
  async listPairedChannelTargets(botId: string): Promise<ChannelPairedTarget[]> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return this.core.channels.listPairedTargets(bot.id, botChats(bot)).map((target) => ({
      ...target,
      outboundFiles: this.core.channels.takesFiles(target.channelKey),
    }))
  }

  /** Returns recent secret-free audit records for proactive outbound channel push attempts. */
  recentChannelOutboundAudit(botId?: string): ChannelOutboundAuditEntry[] {
    return this.core.channels.recentOutboundAudit(botId)
  }

  /**
   * Proactively pushes an outbound message to a verified paired/allowlisted external channel target
   * via `botChannel.send`, enforcing Bot-side caller authorization, allowlist verification, rate
   * limiting, mandatory audit logging, and optional channel-chat transcript recording.
   */
  async sendProactiveChannelMessage(params: {
    callerSessionId: string
    botId: string
    channelKey: string
    chatId: string
    threadId?: string | null
    title?: string
    body: string
    meta?: string
    /** Paths of the files to go with it. */
    files?: readonly string[]
    recordInChannelChat?: boolean
  }): Promise<
    ChannelSendResult & {
      recordedInChannelChat: boolean
      channelChatSessionId: string | null
      files?: BotReplyFile[]
    }
  > {
    await this.parts.lifecycle.load()
    if (!this.canSendProactiveChannelMessage(params.callerSessionId)) {
      throw new HostError(
        'restricted',
        'send_bot_channel_message is only allowed during a direct user-initiated turn in a personal Bot chat or top-level user session.',
      )
    }
    const callerBotId =
      this.parts.chats.botIdOfChat(params.callerSessionId) ??
      this.parts.chats.botIdOfMainSession(params.callerSessionId) ??
      this.deps.sessions.botRefOf?.(params.callerSessionId)?.botId ??
      null
    if (callerBotId && callerBotId !== params.botId) {
      throw new HostError(
        'restricted',
        'A Bot session cannot send proactive channel messages on behalf of another Bot.',
      )
    }
    const bot = this.core.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)

    const files = await this.parts.channelReplies.channelReplies.files.readPaths(
      { sessionId: params.callerSessionId, botId: bot.id, channelKey: params.channelKey },
      params.files ?? [],
    )
    const result = await this.core.channels.sendProactive({
      botId: bot.id,
      channelKey: params.channelKey,
      chatId: params.chatId,
      threadId: params.threadId ?? null,
      payload: {
        ...(params.title !== undefined ? { title: params.title } : {}),
        body: params.body,
        ...(params.meta !== undefined ? { meta: params.meta } : {}),
      },
      ...(files ? { files: files.message } : {}),
      callerSessionId: params.callerSessionId,
      knownChats: botChats(bot),
    })

    let recordedInChannelChat = false
    let channelChatSessionId: string | null = null
    if (result.ok && result.target && params.recordInChannelChat !== false) {
      const latestBot = this.core.bots.get(bot.id) ?? bot
      const channelChat = botChannelChat(latestBot, {
        channelKey: result.target.channelKey,
        chatId: result.target.chatId,
      })
      if (channelChat && !channelChat.archived && channelChat.sessionId) {
        const cleanTitle = params.title?.trim() ?? ''
        const cleanBody = params.body.trim()
        const entryBody = cleanTitle ? `${cleanTitle}\n\n${cleanBody}` : cleanBody
        try {
          const entryId = await this.deps.sessions.addChannelReplyEntry?.(channelChat.sessionId, {
            botId: bot.id,
            replyId: result.auditId ?? makeId('reply'),
            channelKey: result.target.channelKey,
            channelTitle: result.target.channelTitle,
            chatTitle: result.target.isDirect
              ? null
              : (result.target.chatTitle ?? channelChat.title),
            sendAs: result.target.sendAs,
            ask: null,
            body: entryBody,
            ...(files ? { files: files.shown } : {}),
            state: 'sent',
            by: 'owner',
            at: this.core.now(),
          })
          if (entryId) {
            recordedInChannelChat = true
            channelChatSessionId = channelChat.sessionId
          }
        } catch (error) {
          this.deps.log(
            'warn',
            `Could not record proactive channel send in chat ${channelChat.sessionId}: ${(error as Error).message}`,
          )
        }
      }
    }

    return {
      ...result,
      recordedInChannelChat,
      channelChatSessionId,
      ...(files ? { files: files.shown } : {}),
    }
  }

  dispose(): void {
    this.siblingBriefs.clear()
    this.pendingSiblingBriefs.clear()
    this.siblingOpeningTurns.clear()
  }

  /** The brief a sibling chat was opened with, if any. */
  briefOf(sessionId: string): BotSiblingBrief | undefined {
    return this.siblingBriefs.get(sessionId)
  }

  forgetBrief(sessionId: string): void {
    this.siblingBriefs.delete(sessionId)
  }

  /** The chat's opening turn is over, or never will be. */
  endOpeningTurn(sessionId: string): void {
    this.siblingOpeningTurns.delete(sessionId)
  }
}
