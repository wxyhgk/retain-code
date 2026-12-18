// A Bot's main session: opened once at a time, reset, retired, and the messages sent to it.

import { harnessOf } from '@shared/agents'
import {
  type Bot,
  BOT_CHAT_TITLE_CHARS,
  type BotChat,
  botChatLevel,
  botChats,
  type BotChatStart,
  botDefaultChat,
  type BotView,
  isBotOutsideChat,
  shouldBotChatInheritAgentStartMode,
} from '@shared/bots'
import type { FromDevice, UserContent } from '@shared/thread'
import { notFound } from '../../errors'
import { mainTitleFromText, userBlocksOf } from './chats'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { makeId } from './helpers'
import { WORKSPACE_SCOPED_HARNESSES } from './levels'
import type { BotParts } from './parts'

export class BotMainSession {
  /** Deduplicates concurrent `ensureMainSession` calls per Bot and tracks reset/delete generations. */
  private readonly mainSessionOpening = new Map<string, Promise<string>>()
  private readonly mainSessionGen = new Map<string, number>()
  /** Main sessions currently being retired or deleted by BotManager itself. */
  private readonly retiringMainSessions = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chatTitles'
      | 'chats'
      | 'front'
      | 'grants'
      | 'handoffState'
      | 'lifecycle'
      | 'queries'
      | 'records'
      | 'reports'
      | 'siblings'
      | 'views'
    >,
  ) {}

  /**
   * Clears stale mainSessionId pointers whose sessions were deleted, archived, or detached, and
   * brings the other chats in line with their sessions: one archived elsewhere reads archived,
   * one whose session is gone leaves the list.
   */
  async reconcileMainSessions(): Promise<void> {
    const hasActive = this.deps.sessions.hasActiveMainSession
    const stateOf = this.deps.sessions.chatSessionState
    const staleIds = new Set<string>()
    for (const original of this.core.bots.values()) {
      let bot = original
      if (hasActive && bot.mainSessionId && !hasActive(bot.mainSessionId, bot.id)) {
        this.deps.log(
          'warn',
          `Cleared dangling main session ${bot.mainSessionId} for bot ${bot.id}`,
        )
        const clearedChats = (bot.chats ?? []).map((chat) =>
          chat.sessionId === bot.mainSessionId ? { ...chat, sessionId: null } : chat,
        )
        bot = this.parts.chats.syncDefaultChat({
          ...bot,
          chats: clearedChats,
          mainSessionId: null,
          updatedAt: this.core.now(),
        })
        staleIds.add(bot.id)
      }
      if (stateOf) {
        for (const chat of botChats(bot)) {
          if (!chat.sessionId) continue
          const state = stateOf(chat.sessionId, bot.id)
          if (state === 'missing') {
            bot = this.parts.chats.withoutChat(bot, chat.id)
            staleIds.add(bot.id)
          } else if (state === 'archived' && !chat.archived) {
            bot = this.parts.chats.syncDefaultChat(
              this.parts.chats.withChat(bot, {
                ...chat,
                kind: chat.kind === 'main' ? 'user' : chat.kind,
                archived: true,
              }),
            )
            staleIds.add(bot.id)
          }
        }
      }
      if (bot !== original) this.core.bots.set(bot.id, bot)
    }
    if (staleIds.size > 0) {
      await Promise.all([...staleIds].map((id) => this.parts.records.persistBot(id)))
    }
  }

  /** Archives a non-empty main session for history review, or deletes an empty untouched shell. */
  async retireMainSession(sessionId: string): Promise<void> {
    this.retiringMainSessions.add(sessionId)
    try {
      if (this.deps.sessions.isBotMainNonEmpty?.(sessionId) === false) {
        await this.deps.sessions.deleteSession(sessionId).catch(() => {})
      } else {
        await this.deps.sessions.archiveSession(sessionId).catch(() => {})
      }
    } finally {
      this.retiringMainSessions.delete(sessionId)
    }
  }

  invalidateMainSessionOpening(botId: string): void {
    this.mainSessionGen.set(botId, (this.mainSessionGen.get(botId) ?? 0) + 1)
    this.mainSessionOpening.delete(botId)
  }

  /** Builds an idempotent callback releasing one opening-send hold on `sessionId`. */
  makeOpeningRelease(sessionId: string): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.deps.sessions.releaseOpeningHold?.(sessionId)
    }
  }

  /** Ensures the Bot's physically isolated main conversation session exists. */
  async ensureMainSession(
    botId: string,
    initialTitle?: string,
    options?: { emit?: boolean; start?: BotChatStart; autoTitle?: boolean },
  ): Promise<string> {
    const { sessionId } = await this.ensureMainSessionCore(botId, initialTitle, options, false)
    return sessionId
  }

  /** Opens or fetches the Bot's main session while holding it against idle/account release until send. */
  ensureMainSessionForSend(
    botId: string,
    initialTitle?: string,
    options?: { emit?: boolean; start?: BotChatStart; autoTitle?: boolean },
  ): Promise<{ sessionId: string; release: () => void }> {
    return this.ensureMainSessionCore(botId, initialTitle, options, true)
  }

  private async ensureMainSessionCore(
    botId: string,
    initialTitle: string | undefined,
    options: { emit?: boolean; start?: BotChatStart; autoTitle?: boolean } | undefined,
    holdForSend: boolean,
  ): Promise<{ sessionId: string; release: () => void }> {
    const noop = (): void => {}
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    if (bot.mainSessionId) {
      if (this.deps.sessions.hasActiveMainSession?.(bot.mainSessionId, bot.id) !== false) {
        const held = holdForSend && this.deps.sessions.holdOpening?.(bot.mainSessionId) === true
        return {
          sessionId: bot.mainSessionId,
          release: held ? this.makeOpeningRelease(bot.mainSessionId) : noop,
        }
      }
      this.deps.log(
        'warn',
        `Bot ${bot.id} main session ${bot.mainSessionId} is no longer active; creating a fresh one`,
      )
      const cleared: Bot = { ...bot, mainSessionId: null, updatedAt: this.core.now() }
      this.core.bots.set(botId, cleared)
      await this.parts.records.persistBot(botId)
    }
    const existing = this.mainSessionOpening.get(botId)
    if (existing) {
      const sessionId = await existing
      const held = holdForSend && this.deps.sessions.holdOpening?.(sessionId) === true
      return { sessionId, release: held ? this.makeOpeningRelease(sessionId) : noop }
    }

    const gen = this.mainSessionGen.get(botId) ?? 0
    let createdSessionId: string | null = null
    const opening = (async () => {
      const workspaceDir = await this.core.storage.ensureWorkspace(botId)
      const startBot = this.parts.chats.chatStartBot(bot, options?.start)
      const workspaceScoped = WORKSPACE_SCOPED_HARNESSES.has(harnessOf(startBot.agentId))
      const currentDefaultForStart = botDefaultChat(bot)
      const defaultChat = currentDefaultForStart ?? botChats(bot)[0]!
      const inheritAgentMode = shouldBotChatInheritAgentStartMode(bot, currentDefaultForStart)
      const title = defaultChat.title || mainTitleFromText(initialTitle, bot.name)
      const autoTitle =
        options?.autoTitle !== false &&
        (currentDefaultForStart
          ? this.parts.chatTitles.isAutoTitleEligibleChat(currentDefaultForStart)
          : true)
      const { sessionId } = await this.deps.sessions.createMainSession({
        bot: startBot,
        workspaceDir,
        workspaceScoped,
        title,
        level: botChatLevel(bot, currentDefaultForStart),
        inheritAgentMode,
        ...(options?.start?.mode !== undefined ? { mode: options.start.mode } : {}),
        ...(autoTitle ? { autoTitle: true as const } : {}),
        ...(holdForSend ? { holdOpening: true as const } : {}),
      })
      createdSessionId = sessionId
      try {
        const latest = this.core.bots.get(botId)
        if (!latest || (this.mainSessionGen.get(botId) ?? 0) !== gen) {
          await this.retireMainSession(sessionId).catch(() => {})
          throw notFound(`Bot ${botId} main session was reset while starting`)
        }
        const now = this.core.now()
        const currentDefault = botDefaultChat(latest)
        const targetChat: BotChat =
          currentDefault && !isBotOutsideChat(currentDefault)
            ? {
                ...currentDefault,
                sessionId,
                title: (currentDefault.title || title).slice(0, BOT_CHAT_TITLE_CHARS),
                updatedAt: now,
              }
            : {
                id: makeId('chat'),
                kind: 'user',
                sessionId,
                title: title.slice(0, BOT_CHAT_TITLE_CHARS),
                archived: false,
                createdAt: now,
                updatedAt: now,
              }
        const updated = this.parts.chats.syncDefaultChat({
          ...this.parts.chats.withChat(latest, targetChat),
          defaultChatId: targetChat.id,
          mainSessionId: sessionId,
          updatedAt: now,
        })
        this.core.bots.set(botId, updated)
        const hasShownPort = this.parts.front.showsBot(botId)
        if (hasShownPort) {
          this.deps.sessions.shownChanged?.(sessionId)
        }
        await this.parts.records.persistBot(botId)
        if (options?.emit !== false) {
          await this.parts.views.emitBotChanged(updated)
        }
        return sessionId
      } catch (error) {
        if (holdForSend) this.deps.sessions.releaseOpeningHold?.(sessionId)
        throw error
      }
    })()
    this.mainSessionOpening.set(botId, opening)
    try {
      const sessionId = await opening
      return {
        sessionId,
        release:
          holdForSend && createdSessionId === sessionId ? this.makeOpeningRelease(sessionId) : noop,
      }
    } finally {
      if (this.mainSessionOpening.get(botId) === opening) {
        this.mainSessionOpening.delete(botId)
      }
    }
  }

  /**
   * Starts the main conversation again from a clean context: what was said so far stays a chat
   * that can be carried on. ROLE.md, memory and the main chat's level are kept.
   */
  async resetMain(botId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    this.invalidateMainSessionOpening(botId)
    this.parts.views.forgetMemoryCount(botId)
    const previousMainSessionId = bot.mainSessionId
    let updated: Bot = { ...bot, mainSessionId: null, updatedAt: this.core.now() }
    if (previousMainSessionId) {
      const currentDefault = botDefaultChat(bot)
      // 先将旧默认槽位的 sessionId 清空，再把已有对话内容沉淀为一条普通 user 对话保留下来。
      if (currentDefault && currentDefault.sessionId === previousMainSessionId) {
        this.parts.chatTitles.dropTitleToken(botId, currentDefault.id)
        const clearedDefault: BotChat = { ...currentDefault, sessionId: null, title: '' }
        delete clearedDefault.titleManuallySet
        updated = this.parts.chats.withChat(updated, clearedDefault)
      }
      if (this.deps.sessions.isBotMainNonEmpty?.(previousMainSessionId) === false) {
        this.parts.grants.clearTemporaryGrantsForSession(previousMainSessionId)
        await this.retireMainSession(previousMainSessionId)
      } else {
        const now = this.core.now()
        const main = currentDefault ?? botChats(bot)[0]!
        updated = this.parts.chats.withChat(updated, {
          id: makeId('chat'),
          kind: 'user',
          sessionId: previousMainSessionId,
          title: (
            currentDefault?.title ||
            this.deps.sessions.sessionTitle?.(previousMainSessionId) ||
            ''
          )
            .trim()
            .slice(0, BOT_CHAT_TITLE_CHARS),
          ...(currentDefault?.titleManuallySet ? { titleManuallySet: true as const } : {}),
          archived: false,
          createdAt: now,
          updatedAt: now,
          ...(main.level ? { level: main.level } : {}),
        })
      }
    }
    updated.mainSessionId = null
    delete updated.unread
    this.core.bots.set(botId, this.parts.chats.capChats(updated))
    if (previousMainSessionId) {
      this.deps.sessions.shownChanged?.(previousMainSessionId)
    }
    await this.parts.records.persistBot(botId)
    this.parts.reports.forgetUnattended(botId)
    await this.parts.handoffState.handleMainSessionResetForHandoffs(botId)
    return this.parts.views.emitBotChanged(this.core.bots.get(botId)!)
  }

  /** Sends a user message into the Bot's main conversation (lazily creating & priming it). */
  async sendMain(
    params: {
      botId: string
      text: string
      content?: UserContent[]
      sourceSessionId?: string
      sourceHostId?: string | null
      start?: BotChatStart
    },
    sender?: { portId?: string; device?: FromDevice },
  ): Promise<{ sessionId: string; bot: BotView }> {
    return this.sendMainInternal(params, {
      trackAsOther: true,
      ...(params.start ? { start: params.start } : {}),
      ...(sender ? { sender } : {}),
    })
  }

  async sendMainInternal(
    params: {
      botId: string
      text: string
      content?: UserContent[]
      sourceSessionId?: string
      sourceHostId?: string | null
    },
    options: {
      trackAsOther: boolean
      start?: BotChatStart
      sender?: { portId?: string; device?: FromDevice }
    },
  ): Promise<{ sessionId: string; bot: BotView }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const { blocks, openingText } = userBlocksOf(params)
    const hadMain = Boolean(bot.mainSessionId)
    const { sessionId, release } = await this.ensureMainSessionForSend(bot.id, openingText, {
      emit: false,
      ...(options.start ? { start: options.start } : {}),
    })
    this.parts.reports.resetUnattended(bot.id)
    this.parts.siblings.endOpeningTurn(sessionId)
    this.parts.queries.recordBotWork(bot.id)

    if (options.trackAsOther) {
      this.parts.reports.enqueueMainTurn(bot.id, sessionId, { kind: 'other' })
    }
    this.parts.reports.armMainTurn(bot.id)
    try {
      if (
        options.sender &&
        (options.sender.portId !== undefined || options.sender.device !== undefined)
      ) {
        await this.deps.sessions.sendMessage(sessionId, blocks, options.sender)
      } else {
        await this.deps.sessions.sendMessage(sessionId, blocks)
      }
    } catch (error) {
      if (!hadMain) {
        const latest = this.core.bots.get(bot.id)
        if (latest) await this.parts.views.emitBotChanged(latest).catch(() => {})
      }
      throw error
    } finally {
      release()
    }
    const view = await this.parts.views.emitBotChanged(this.core.bots.get(bot.id)!)
    return { sessionId, bot: view }
  }

  /** Whether the Bot itself is retiring this main session, so its removal is no news. */
  isRetiring(sessionId: string): boolean {
    return this.retiringMainSessions.has(sessionId)
  }

  startRetiring(sessionId: string): void {
    this.retiringMainSessions.add(sessionId)
  }

  doneRetiring(sessionId: string): void {
    this.retiringMainSessions.delete(sessionId)
  }

  /** Whether a Bot's main session is being opened right now. */
  isOpening(botId: string): boolean {
    return this.mainSessionOpening.has(botId)
  }
}
