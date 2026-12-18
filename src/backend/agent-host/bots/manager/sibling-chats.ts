// Chats a Bot opens beside the one it talks in, with a brief and an opening turn of their own.

import {
  type Bot,
  BOT_CHAT_TITLE_CHARS,
  BOT_MAX_CHATS,
  type BotChat,
  botChatOfSession,
  botChats,
} from '@shared/bots'
import { HostError, invalidParams } from '../../errors'
import type { BotRuntimeState, BotSiblingBrief } from '../storage'
import { OPEN_BOT_CHAT_BRIEF_CHARS } from '../tools'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { byKey, makeId } from './helpers'
import type { BotParts } from './parts'
import { WatchedMap, WatchedSet } from './watched'

export class BotSiblingChats {
  /** Pre-seeded handoff briefs for sibling chats created via `open_bot_chat`, keyed by session id. */
  private readonly siblingBriefs = new WatchedMap<string, BotSiblingBrief>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  /** Sibling chat sessions currently running the auto-started opening turn from `open_bot_chat`. */
  private readonly siblingOpeningTurns = new WatchedSet<string>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'handoffs' | 'lifecycle' | 'records' | 'runtime' | 'views'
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
    const cleanTitle = params.title.trim().replace(/\s+/g, ' ').slice(0, BOT_CHAT_TITLE_CHARS)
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
    const withNewChat = this.parts.chats.capChats({
      ...this.parts.chats.withChat(bot, newChat),
      updatedAt: now,
    })
    if (botChats(withNewChat).length > BOT_MAX_CHATS) {
      throw new HostError('conflict', `A Bot keeps at most ${BOT_MAX_CHATS} chats.`)
    }
    this.core.bots.set(bot.id, withNewChat)
    await this.parts.records.persistBot(bot.id)

    let sessionId: string
    let releaseOpening: (() => void) | null = null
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
    } catch (error) {
      const current = this.core.bots.get(bot.id)
      if (current) {
        this.core.bots.set(bot.id, this.parts.chats.withoutChat(current, newChat.id))
        await this.parts.records.persistBot(bot.id).catch(() => {})
      }
      throw error
    }

    const sourceTitle = (
      sourceChat.title ||
      this.deps.sessions.sessionTitle?.(params.callerSessionId) ||
      ''
    ).trim()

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
      this.siblingBriefs.set(sessionId, {
        ...(sourceTitle ? { sourceTitle } : {}),
        brief: cleanBrief,
      })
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

  /** Takes back the briefs and opening turns the runtime file kept. */
  restoreRuntime(runtime: BotRuntimeState): void {
    this.siblingBriefs.clear()
    for (const [sessionId, brief] of Object.entries(runtime.siblingBriefs)) {
      this.siblingBriefs.set(sessionId, brief)
    }
    this.siblingOpeningTurns.clear()
    for (const sessionId of runtime.siblingOpeningTurns) {
      this.siblingOpeningTurns.add(sessionId)
    }
  }

  /** The briefs and opening turns the runtime file keeps. */
  runtimeState(): Pick<BotRuntimeState, 'siblingBriefs' | 'siblingOpeningTurns'> {
    return {
      siblingBriefs: byKey(this.siblingBriefs, (value) => ({ ...value })),
      siblingOpeningTurns: [...this.siblingOpeningTurns],
    }
  }

  dispose(): void {
    this.siblingBriefs.clear()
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
