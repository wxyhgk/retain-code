// A Bot's main session: opened once at a time, reset, retired, and the messages sent to it.

import { harnessOf, START_MODE_CHARS } from '@shared/agents'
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
  normalizeBotCollab,
} from '@shared/bots'
import type { FromDevice, UserContent } from '@shared/thread'
import { notFound, HostError, invalidParams } from '../../errors'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { mainTitleFromText, userBlocksOf, makeId } from '../chat-text'
import type { BotManagerDeps, BotHandoffParams, BotTargetAccessCardDraft } from '../manager-deps'
import { WORKSPACE_SCOPED_HARNESSES } from '../grants'
import { cutText } from '@shared/whole-text'
import { t } from '../../i18n'
import type { BotManager } from '../manager'
import { requestedModeGrantLevel } from '@shared/bot-grants'
import { handoffCard } from '../handoff-card'

export class BotMainSession {
  /** Deduplicates concurrent `ensureMainSession` calls per Bot and tracks reset/delete generations. */
  private readonly mainSessionOpening = new Map<string, Promise<string>>()
  private readonly mainSessionGen = new Map<string, number>()
  /** Main sessions currently being retired or deleted by BotManager itself. */
  readonly retiringMainSessions = new Set<string>()

  /** Single-flight sync promises for external `bot_main` session archival, keyed by sessionId. */
  readonly syncingArchivedChatSessions = new Map<string, Promise<boolean>>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'platform' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chatTitles'
      | 'chats'
      | 'front'
      | 'grants'
      | 'handoffState'
      | 'handoffs'
      | 'lifecycle'
      | 'mainTurns'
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
      const mainUnreadable =
        bot.mainSessionId !== null && stateOf?.(bot.mainSessionId, bot.id) === 'unreadable'
      if (
        hasActive &&
        bot.mainSessionId &&
        !mainUnreadable &&
        !hasActive(bot.mainSessionId, bot.id)
      ) {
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
          } else if (state !== 'active' && !chat.archived) {
            // One whose session did not read stays too, out of the way until it does.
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
    const opening = this.mainSessionOpening.get(botId)
    this.mainSessionOpening.delete(botId)
    for (const [key, other] of this.parts.chats.chatSessionOpening) {
      if (other === opening) this.parts.chats.chatSessionOpening.delete(key)
    }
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
    options?: {
      emit?: boolean
      start?: BotChatStart
      autoTitle?: boolean
      portId?: string
      preparedId?: string
    },
  ): Promise<string> {
    const { sessionId } = await this.ensureMainSessionCore(botId, initialTitle, options, false)
    return sessionId
  }

  /** Opens or fetches the Bot's main session while holding it against idle/account release until send. */
  ensureMainSessionForSend(
    botId: string,
    initialTitle?: string,
    options?: {
      emit?: boolean
      start?: BotChatStart
      autoTitle?: boolean
      portId?: string
      preparedId?: string
    },
  ): Promise<{ sessionId: string; release: () => void }> {
    return this.ensureMainSessionCore(botId, initialTitle, options, true)
  }

  private async ensureMainSessionCore(
    botId: string,
    initialTitle: string | undefined,
    options:
      | {
          emit?: boolean
          start?: BotChatStart
          autoTitle?: boolean
          portId?: string
          preparedId?: string
        }
      | undefined,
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
    const currentDefaultForStart = botDefaultChat(bot)
    const startChatId =
      currentDefaultForStart && !isBotOutsideChat(currentDefaultForStart)
        ? currentDefaultForStart.id
        : undefined
    // Another chat may take over while this one opens, which then keeps its own session.
    const chatKey = startChatId === undefined ? null : `${botId}::${startChatId}`
    const existing =
      chatKey === null
        ? this.mainSessionOpening.get(botId)
        : this.parts.chats.chatSessionOpening.get(chatKey)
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
        ...(startChatId ? { chatId: startChatId } : {}),
        title,
        level: botChatLevel(bot, currentDefaultForStart),
        inheritAgentMode,
        ...(options?.start?.mode !== undefined ? { mode: options.start.mode } : {}),
        ...(autoTitle ? { autoTitle: true as const } : {}),
        ...(holdForSend ? { holdOpening: true as const } : {}),
        ...(options?.portId !== undefined ? { portId: options.portId } : {}),
        ...(options?.preparedId !== undefined ? { preparedId: options.preparedId } : {}),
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
        const own = startChatId && botChats(latest).find((item) => item.id === startChatId)
        const free = own && !own.archived && own.sessionId === currentDefaultForStart!.sessionId
        const targetChat: BotChat = free
          ? {
              ...own,
              sessionId,
              title: cutText(own.title || title, BOT_CHAT_TITLE_CHARS),
              updatedAt: now,
            }
          : {
              id: makeId('chat'),
              kind: 'user',
              sessionId,
              title: cutText(title, BOT_CHAT_TITLE_CHARS),
              archived: false,
              createdAt: now,
              updatedAt: now,
            }
        const placed = { ...this.parts.chats.withChat(latest, targetChat), updatedAt: now }
        const takenOver =
          startChatId !== undefined && currentDefault !== null && currentDefault.id !== startChatId
        const updated = takenOver
          ? placed
          : this.parts.chats.syncDefaultChat({
              ...placed,
              defaultChatId: targetChat.id,
              mainSessionId: sessionId,
            })
        this.core.bots.set(botId, updated)
        let hasShownPort = false
        for (const [portId, shownId] of this.parts.front.shownBots.entries()) {
          if (shownId === botId && this.parts.front.shownSessionOf(portId) === sessionId) {
            hasShownPort = true
            break
          }
        }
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
    if (chatKey !== null) this.parts.chats.chatSessionOpening.set(chatKey, opening)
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
      if (chatKey !== null && this.parts.chats.chatSessionOpening.get(chatKey) === opening) {
        this.parts.chats.chatSessionOpening.delete(chatKey)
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
    await this.deps.sessions.dropPreparedForBot?.(botId).catch(() => {})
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
          title: cutText(
            (
              currentDefault?.title ||
              this.deps.sessions.sessionTitle?.(previousMainSessionId) ||
              ''
            ).trim(),
            BOT_CHAT_TITLE_CHARS,
          ),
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
    const beforeShown = this.parts.front.snapshotShownSessionsForBot(botId)
    if (previousMainSessionId) {
      for (const [portId, shownId] of this.parts.front.shownBots.entries()) {
        if (
          shownId === botId &&
          this.parts.front.shownChats.get(portId) === previousMainSessionId
        ) {
          this.parts.front.shownChats.delete(portId)
        }
      }
    }
    this.core.bots.set(botId, updated)
    this.parts.front.notifyShownSessionsDiff(beforeShown, [previousMainSessionId])
    await this.parts.records.persistBot(botId)
    this.parts.chats.resetUnattendedRounds(botId, 'delete')
    this.parts.reports.unattendedLimitNoticed.delete(botId)
    await this.parts.handoffState.handleMainSessionResetForHandoffs(botId, previousMainSessionId)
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
      preparedId?: string
    },
    sender?: { portId?: string; device?: FromDevice },
  ): Promise<{ sessionId: string; bot: BotView }> {
    return this.sendMainInternal(params, {
      trackAsOther: true,
      ...(params.start ? { start: params.start } : {}),
      ...(params.preparedId !== undefined ? { preparedId: params.preparedId } : {}),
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
      preparedId?: string
      sender?: { portId?: string; device?: FromDevice }
      /** The chat it goes to although another may be the main one by now. */
      into?: string
    },
  ): Promise<{ sessionId: string; bot: BotView }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const { blocks, openingText } = userBlocksOf(params)
    const hadMain = Boolean(bot.mainSessionId)
    const into = options.into && this.parts.chats.openChatOf(bot, options.into)?.id
    if (options.into && !into) {
      throw new HostError('conflict', t('bot.handoff.chatClosed', { name: bot.name }))
    }
    const { sessionId, release } = into
      ? await this.parts.chats.ensureChatSessionForSend(bot.id, into, openingText, undefined)
      : await this.ensureMainSessionForSend(bot.id, openingText, {
          emit: false,
          ...(options.start ? { start: options.start } : {}),
          ...(options.sender?.portId !== undefined ? { portId: options.sender.portId } : {}),
          ...(options.preparedId !== undefined ? { preparedId: options.preparedId } : {}),
        })
    this.parts.front.bindShownChatForPort(bot.id, options.sender?.portId, sessionId)
    if (options.sender) this.deps.sessions.messaged?.(sessionId)
    this.parts.chats.resetUnattendedRounds(bot.id, 'zero')
    this.parts.reports.unattendedLimitNoticed.delete(bot.id)
    this.parts.siblings.siblingOpeningTurns.delete(sessionId)
    this.parts.queries.recordBotWork(bot.id)

    if (options.trackAsOther) {
      this.parts.mainTurns.enqueue(sessionId, { kind: 'other' })
    }
    this.parts.mainTurns.arm(sessionId)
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

  /** What every hand-off must pass, before the owner is asked about it as well as when it starts. */
  async admitHandoff(params: BotHandoffParams): Promise<{
    bot: Bot
    trail: ReturnType<BotManager['handoffTrailOf']>
    requestedMode: string | undefined
  }> {
    await this.parts.lifecycle.load()
    await this.parts.queries.recallWorkOf(params.sessionId)
    const bot = this.core.bots.get(params.botId)
    if (!bot || (!params.byUser && !this.parts.queries.canSeeBot(params.sessionId, bot.id))) {
      throw notFound(`Bot ${params.botId} not found`)
    }
    const trail = this.parts.handoffs.handoffTrailOf(params.sessionId)
    const sourceBotId = trail.botId
    if (sourceBotId === bot.id) {
      throw new HostError('conflict', 'A Bot cannot hand off work to itself.')
    }
    if (trail.chain.includes(bot.id)) {
      const names = trail.chain.map((id) => this.core.bots.get(id)?.name ?? id).join(' → ')
      throw new HostError(
        'forbidden',
        `${bot.name} is already on this job's chain (${names}), so it cannot be handed back to ` +
          'it. Finish it here, or hand it to a Bot not on the chain.',
      )
    }
    const collab = normalizeBotCollab(bot.collab)
    if (sourceBotId !== null) {
      // A private Bot takes work only from its exceptions, which its switch does not govern.
      if (collab.private) {
        const allowed = collab.exceptions.includes(sourceBotId) && trail.origin === 'owner'
        if (!allowed) throw notFound(`Bot ${params.botId} not found`)
      } else if (!collab.acceptHandoffs) {
        throw new HostError(
          'forbidden',
          `${bot.name} does not take work from other Bots; the user turned that off in its ` +
            'settings. Do it here, or tell the user.',
        )
      }
    }
    if (!params.byUser && bot.paused) {
      throw new HostError(
        'conflict',
        `${bot.name} is paused and takes no new work. Do it here, or tell the user.`,
      )
    }
    let requestedMode: string | undefined
    if (params.mode !== undefined) {
      const trimmedMode = typeof params.mode === 'string' ? params.mode.trim() : ''
      if (!trimmedMode || trimmedMode.length > START_MODE_CHARS) {
        throw invalidParams(
          `mode must be a non-empty string (at most ${START_MODE_CHARS} characters).`,
        )
      }
      if (requestedModeGrantLevel(bot.agentId, trimmedMode) === null) {
        throw invalidParams(
          `Unrecognized permission mode "${trimmedMode}" for agent "${bot.agentId}".`,
        )
      }
      requestedMode = trimmedMode
    }
    return { bot, trail, requestedMode }
  }

  /**
   * The card the owner answers before an agent's hand-off starts, for work from outside that may
   * only read; null when it needs none. Throws what the hand-off itself would.
   */
  async handoffAsk(params: BotHandoffParams): Promise<BotTargetAccessCardDraft | null> {
    const { bot, trail } = await this.admitHandoff(params)
    const from = trail.botId === null ? undefined : this.core.bots.get(trail.botId)
    if (!from || this.parts.queries.outsideLevelOf(params.sessionId) !== 'read') return null
    return handoffCard(from, bot, params, this.deps.platform)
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
