// A Bot's chats: the main one and the others, their sessions, levels and names, opened, archived,
// restored and deleted.

import { harnessOf } from '@shared/agents'
import { grantLevelRank } from '@shared/bot-grants'
import {
  type Bot,
  BOT_CHAT_TITLE_CHARS,
  BOT_MAX_CHATS,
  type BotChat,
  botChatCeiling,
  botChatLevel,
  botChatOfSession,
  botChats,
  type BotChatStart,
  botDefaultChat,
  type BotGrantLevel,
  type BotRequest,
  botRequestChatSession,
  type BotView,
  isBotDefaultCandidate,
  isBotDefaultChat,
  isBotGrantLevel,
  isBotOutsideChat,
  shouldBotChatInheritAgentStartMode,
} from '@shared/bots'
import type { FromDevice, UserContent } from '@shared/thread'
import { HostError, invalidParams, notFound } from '../../errors'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { assertBotAgentUsable, makeId } from './helpers'
import { WORKSPACE_SCOPED_HARNESSES } from './levels'
import type { BotParts } from './parts'

/** The blocks of a message typed into a chat, and the text its title is taken from. */
export function userBlocksOf(params: { text: string; content?: UserContent[] }): {
  blocks: UserContent[]
  openingText: string | undefined
} {
  const blocks: UserContent[] =
    params.content && params.content.length > 0
      ? [...params.content]
      : params.text.trim()
        ? [{ type: 'text', text: params.text }]
        : []
  if (blocks.length === 0) throw invalidParams('Message cannot be empty.')
  const firstText = blocks.find(
    (b): b is Extract<UserContent, { type: 'text' }> => b.type === 'text' && b.text.trim() !== '',
  )?.text
  let firstAttachmentName: string | undefined
  for (const block of blocks) {
    if (
      block.type === 'ref' &&
      block.ref.kind === 'attachment' &&
      block.ref.attachment.name.trim() !== ''
    ) {
      firstAttachmentName = block.ref.attachment.name
      break
    }
  }
  return { blocks, openingText: params.text.trim() || firstText || firstAttachmentName }
}

export function mainTitleFromText(text: string | undefined, fallback: string): string {
  const line = (text ?? '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (!line) return fallback
  const compact = line.replace(/\s+/g, ' ').trim()
  if (!compact) return fallback
  return compact.length <= 60 ? compact : `${compact.slice(0, 59).trimEnd()}…`
}

export class BotChats {
  /** Chats other than the main one whose session is being opened, by `${botId}::${chatId}`. */
  readonly chatSessionOpening = new Map<string, Promise<string>>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'agents' | 'sessions' | 'settings'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelReplies'
      | 'chatTitles'
      | 'dispatch'
      | 'grants'
      | 'lifecycle'
      | 'mainSession'
      | 'queries'
      | 'records'
      | 'reports'
      | 'siblings'
      | 'views'
      | 'workPermissions'
    >,
  ) {}

  /** Resolves the owning Bot ID for a Bot main session. */
  botIdOfMainSession(sessionId: string): string | null {
    for (const bot of this.core.bots.values()) {
      if (bot.mainSessionId === sessionId) return bot.id
    }
    return null
  }

  /** The Bot one of whose open chats, the main chat included, is `sessionId`. */
  botIdOfChat(sessionId: string): string | null {
    for (const bot of this.core.bots.values()) {
      if (this.openChatOf(bot, sessionId)) return bot.id
    }
    return null
  }

  /** The open chat of `bot` whose session is `sessionId`. */
  openChatOf(bot: Bot, sessionId: string | null | undefined): BotChat | null {
    const chat = botChatOfSession(bot, sessionId)
    return chat && !chat.archived ? chat : null
  }

  /** The chat a request reports back to, asks in and delivers to. */
  chatSessionOfRequest(bot: Bot, request: BotRequest): string | null {
    return botRequestChatSession(bot, request)
  }

  /** The open chat sessions of a Bot, the main chat's first. */
  openChatSessions(bot: Bot): string[] {
    const out: string[] = []
    for (const chat of botChats(bot)) {
      if (!chat.archived && chat.sessionId) out.push(chat.sessionId)
    }
    return out
  }

  /** 同步 Bot 的默认对话指针（defaultChatId）与镜像字段 mainSessionId，必要时自动由最近活跃个人对话接棒。 */
  syncDefaultChat(bot: Bot, options?: { dropEmptyMain?: boolean }): Bot {
    const list = (bot.chats ?? []).map((chat) => ({ ...chat }))
    // 仅在显式清理（如归档/删除旧默认对话、恢复归档对话）且仍有其他未归档个人对话时，才移除空白 main 兜底槽位。
    const hasOtherOpenPersonal = list.some(
      (chat) => chat.kind === 'user' && !chat.archived && chat.sessionId !== null,
    )
    const cleaned =
      options?.dropEmptyMain && hasOtherOpenPersonal
        ? list.filter(
            (chat) => !(chat.kind === 'main' && !chat.archived && chat.sessionId === null),
          )
        : list
    const openPersonal = cleaned.filter((chat) => isBotDefaultCandidate(chat))
    if (openPersonal.length === 0) {
      const next: Bot = { ...bot, chats: cleaned, mainSessionId: null }
      delete next.defaultChatId
      return next
    }
    const def = botDefaultChat({ ...bot, chats: cleaned })
    if (!def) {
      const next: Bot = { ...bot, chats: cleaned, mainSessionId: null }
      delete next.defaultChatId
      return next
    }
    return {
      ...bot,
      chats: cleaned,
      defaultChatId: def.id,
      mainSessionId: def.sessionId,
    }
  }

  /** `bot` with `chat` put in place of the chat of the same id, or added. */
  withChat(bot: Bot, chat: BotChat): Bot {
    const chats = botChats(bot)
    const at = chats.findIndex((item) => item.id === chat.id)
    if (at >= 0) chats[at] = chat
    else chats.push(chat)
    const next: Bot = { ...bot, chats }
    if (
      isBotDefaultCandidate(chat) &&
      (bot.defaultChatId === chat.id || (!bot.defaultChatId && chat.kind === 'main'))
    ) {
      next.defaultChatId = chat.id
      next.mainSessionId = chat.sessionId
    }
    return next
  }

  /** 从 Bot 的对话列表彻底移除 `chatId`（平权模型：含默认对话），并自动同步新的默认对话。 */
  withoutChat(bot: Bot, chatId: string): Bot {
    const wasDefault = isBotDefaultChat(bot, { id: chatId })
    const remaining = botChats(bot).filter((chat) => chat.id !== chatId)
    const next: Bot = { ...bot, chats: remaining }
    if (wasDefault) {
      delete next.defaultChatId
      next.mainSessionId = null
    }
    return this.syncDefaultChat(next, { dropEmptyMain: wasDefault })
  }

  /** The level of the Bot's chat whose session is `sessionId`; null when it is not one. */
  chatLevel(botId: string, sessionId: string): BotGrantLevel | null {
    const bot = this.core.bots.get(botId)
    if (!bot || !botChatOfSession(bot, sessionId)) return null
    return this.chatLevelOf(bot, sessionId)
  }

  /** 返回 Bot 对话允许的权限上限（个人对话为 full，外部群聊为对应入口上限）。 */
  chatCeiling(botId: string, sessionId: string): BotGrantLevel {
    const bot = this.core.bots.get(botId)
    const chat = bot ? botChatOfSession(bot, sessionId) : null
    if (!bot || !chat) return 'full'
    return botChatCeiling(bot, chat)
  }

  /**
   * The chat `sessionId` is, as the chat strip names it: the main chat, else the chat's own title;
   * null when it is no chat of the Bot or has no title yet.
   */
  chatName(
    botId: string,
    sessionId: string,
  ): { main: true } | { main: false; title: string } | null {
    const bot = this.core.bots.get(botId)
    const chat = bot ? botChatOfSession(bot, sessionId) : null
    if (!chat) return null
    if (chat.kind === 'main') return { main: true }
    return chat.title ? { main: false, title: chat.title } : null
  }

  /** A chat's level by its session; the main chat's when the session is not one of the chats. */
  chatLevelOf(bot: Bot, sessionId: string | null | undefined): BotGrantLevel {
    const chat = botChatOfSession(bot, sessionId) ?? botChats(bot)[0]!
    return botChatLevel(bot, chat)
  }

  /** The Bot as a chat starts on it: its defaults unless the first message picked its own. */
  chatStartBot(bot: Bot, start: BotChatStart | undefined): Bot {
    if (!start) return bot
    const agentId = start.agentId ?? bot.agentId
    if (agentId !== bot.agentId) {
      assertBotAgentUsable(agentId, this.deps.agents(), this.deps.settings())
    }
    return {
      ...bot,
      agentId,
      model: this.parts.dispatch.modelFor(bot, agentId, start.model),
      effort: this.parts.dispatch.effortFor(bot, agentId, start.effort),
    }
  }

  /** Keeps a Bot's chats under the cap by forgetting the oldest archived ones. */
  capChats(bot: Bot): Bot {
    const chats = botChats(bot)
    if (chats.length <= BOT_MAX_CHATS) return bot
    const archived = chats
      .filter((chat) => chat.archived)
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, chats.length - BOT_MAX_CHATS)
      .map((chat) => chat.id)
    const drop = new Set(archived)
    return { ...bot, chats: chats.filter((chat) => !drop.has(chat.id)) }
  }

  /** Opens a new chat beside the main one; an empty open chat is reused instead. */
  async newChat(botId: string): Promise<{ chatId: string; bot: BotView }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const empty = botChats(bot).find(
      (chat) => chat.kind === 'user' && !chat.archived && chat.sessionId === null,
    )
    if (empty) return { chatId: empty.id, bot: await this.parts.views.emitBotChanged(bot) }
    const now = this.core.now()
    const chat: BotChat = {
      id: makeId('chat'),
      kind: 'user',
      sessionId: null,
      title: '',
      archived: false,
      createdAt: now,
      updatedAt: now,
    }
    const next = this.capChats({ ...this.withChat(bot, chat), updatedAt: now })
    if (botChats(next).length > BOT_MAX_CHATS) {
      throw new HostError('conflict', `A Bot keeps at most ${BOT_MAX_CHATS} chats.`)
    }
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    return { chatId: chat.id, bot: await this.parts.views.emitBotChanged(next) }
  }

  private chatOf(bot: Bot, chatId: string): BotChat {
    const chat = botChats(bot).find((item) => item.id === chatId)
    if (!chat) throw notFound(`Chat ${chatId} of Bot ${bot.id} not found`)
    return chat
  }

  /** Opens the session of a chat other than the main one, on its first message. */
  async ensureChatSession(
    botId: string,
    chatId: string,
    initialTitle: string | undefined,
    start: BotChatStart | undefined,
  ): Promise<string> {
    const { sessionId } = await this.ensureChatSessionCore(
      botId,
      chatId,
      initialTitle,
      start,
      false,
    )
    return sessionId
  }

  /** Opens or fetches a non-main Bot chat while holding it until the caller submits its message. */
  ensureChatSessionForSend(
    botId: string,
    chatId: string,
    initialTitle: string | undefined,
    start: BotChatStart | undefined,
  ): Promise<{ sessionId: string; release: () => void }> {
    return this.ensureChatSessionCore(botId, chatId, initialTitle, start, true)
  }

  private async ensureChatSessionCore(
    botId: string,
    chatId: string,
    initialTitle: string | undefined,
    start: BotChatStart | undefined,
    holdForSend: boolean,
  ): Promise<{ sessionId: string; release: () => void }> {
    const noop = (): void => {}
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const chat = this.chatOf(bot, chatId)
    if (chat.archived) throw new HostError('conflict', 'This chat is archived. Restore it first.')
    if (chat.sessionId) {
      const held = holdForSend && this.deps.sessions.holdOpening?.(chat.sessionId) === true
      return {
        sessionId: chat.sessionId,
        release: held ? this.parts.mainSession.makeOpeningRelease(chat.sessionId) : noop,
      }
    }
    const key = `${botId}::${chatId}`
    const existing = this.chatSessionOpening.get(key)
    if (existing) {
      const sessionId = await existing
      const held = holdForSend && this.deps.sessions.holdOpening?.(sessionId) === true
      return {
        sessionId,
        release: held ? this.parts.mainSession.makeOpeningRelease(sessionId) : noop,
      }
    }
    let createdSessionId: string | null = null
    const opening = (async () => {
      const workspaceDir = await this.core.storage.ensureWorkspace(botId)
      const startBot = this.chatStartBot(bot, start)
      const title = chat.title || mainTitleFromText(initialTitle, bot.name)
      const autoTitle = this.parts.chatTitles.isAutoTitleEligibleChat(chat)
      const inheritAgentMode = shouldBotChatInheritAgentStartMode(bot, chat)
      const { sessionId } = await this.deps.sessions.createMainSession({
        bot: startBot,
        workspaceDir,
        workspaceScoped: WORKSPACE_SCOPED_HARNESSES.has(harnessOf(startBot.agentId)),
        title,
        level: botChatLevel(bot, chat),
        inheritAgentMode,
        ...(start?.mode !== undefined ? { mode: start.mode } : {}),
        ...(isBotOutsideChat(chat) ? { outside: true as const } : {}),
        ...(autoTitle ? { autoTitle: true as const } : {}),
        ...(holdForSend ? { holdOpening: true as const } : {}),
      })
      createdSessionId = sessionId
      try {
        const latest = this.core.bots.get(botId)
        const latestChat = latest ? botChats(latest).find((item) => item.id === chatId) : undefined
        if (!latest || !latestChat || latestChat.archived || latestChat.sessionId) {
          await this.parts.mainSession.retireMainSession(sessionId).catch(() => {})
          throw new HostError('conflict', 'The chat changed while it was starting.')
        }
        const now = this.core.now()
        const updated = this.withChat(latest, {
          ...latestChat,
          sessionId,
          title: title.slice(0, BOT_CHAT_TITLE_CHARS),
          updatedAt: now,
        })
        updated.updatedAt = now
        this.core.bots.set(botId, updated)
        await this.parts.records.persistBot(botId)
        return sessionId
      } catch (error) {
        if (holdForSend) this.deps.sessions.releaseOpeningHold?.(sessionId)
        throw error
      }
    })()
    this.chatSessionOpening.set(key, opening)
    try {
      const sessionId = await opening
      return {
        sessionId,
        release:
          holdForSend && createdSessionId === sessionId
            ? this.parts.mainSession.makeOpeningRelease(sessionId)
            : noop,
      }
    } finally {
      if (this.chatSessionOpening.get(key) === opening) this.chatSessionOpening.delete(key)
    }
  }

  /** Sends the user's message into one of the Bot's chats, opening its session on the first one. */
  async sendChat(
    params: {
      botId: string
      chatId: string
      text: string
      content?: UserContent[]
      start?: BotChatStart
    },
    sender?: { portId?: string; device?: FromDevice },
  ): Promise<{ sessionId: string; bot: BotView }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const chat = this.chatOf(bot, params.chatId)
    if (isBotDefaultChat(bot, chat) && chat.sessionId === bot.mainSessionId) {
      return this.parts.mainSession.sendMainInternal(params, {
        trackAsOther: true,
        start: params.start,
        ...(sender ? { sender } : {}),
      })
    }
    const { blocks, openingText } = userBlocksOf(params)
    const hadSession = Boolean(chat.sessionId)
    const { sessionId, release } = await this.ensureChatSessionForSend(
      bot.id,
      chat.id,
      openingText,
      params.start,
    )
    this.parts.reports.unattendedRounds.set(bot.id, 0)
    this.parts.reports.unattendedLimitNoticed.delete(bot.id)
    this.parts.siblings.siblingOpeningTurns.delete(sessionId)
    this.parts.queries.recordBotWork(bot.id)
    try {
      if (sender && (sender.portId !== undefined || sender.device !== undefined)) {
        await this.deps.sessions.sendMessage(sessionId, blocks, sender)
      } else {
        await this.deps.sessions.sendMessage(sessionId, blocks)
      }
    } catch (error) {
      if (!hadSession) {
        const latest = this.core.bots.get(bot.id)
        if (latest) await this.parts.views.emitBotChanged(latest).catch(() => {})
      }
      throw error
    } finally {
      release()
    }
    const latest = this.core.bots.get(bot.id)!
    const latestChat = botChats(latest).find((item) => item.id === chat.id)
    if (latestChat) {
      this.core.bots.set(
        bot.id,
        this.withChat(latest, { ...latestChat, updatedAt: this.core.now() }),
      )
      await this.parts.records.persistBot(bot.id)
    }
    const view = await this.parts.views.emitBotChanged(this.core.bots.get(bot.id)!)
    return { sessionId, bot: view }
  }

  /**
   * 归档任意对话（平权模型：默认对话同样可归档）。
   * - 空对话直接移除（若为唯一空白槽位则无操作）；
   * - 有内容的对话标记为已归档，若归档的是默认对话则由最近活跃的下一个个人对话自动接任默认；
   * - 已派出的后台工作继续执行，审批卡和回报迁往新的默认对话。
   */
  async archiveChat(botId: string, chatId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const chat = this.chatOf(bot, chatId)
    if (chat.archived) return this.parts.views.emitBotChanged(bot)
    const sessionId = chat.sessionId
    const empty = !sessionId || this.deps.sessions.isBotMainNonEmpty?.(sessionId) === false
    const wasDefault = isBotDefaultChat(bot, chat)
    const openCount = botChats(bot).filter((item) => !item.archived).length
    if (empty && openCount <= 1 && !sessionId) {
      return this.parts.views.emitBotChanged(bot)
    }
    const now = this.core.now()
    this.parts.chatTitles.chatTitleTokens.delete(this.parts.chatTitles.chatTitleKey(botId, chat.id))
    let next: Bot
    if (empty) {
      next = this.withoutChat(bot, chat.id)
    } else {
      const resolvedTitle = (chat.title || this.deps.sessions.sessionTitle?.(sessionId!) || '')
        .trim()
        .slice(0, BOT_CHAT_TITLE_CHARS)
      const archivedChat: BotChat = {
        ...chat,
        kind: chat.kind === 'main' ? 'user' : chat.kind,
        title: resolvedTitle,
        archived: true,
        updatedAt: now,
      }
      const updated = this.withChat(bot, archivedChat)
      if (wasDefault) {
        delete updated.defaultChatId
        updated.mainSessionId = null
      }
      next = this.syncDefaultChat(updated, { dropEmptyMain: wasDefault })
    }
    next.updatedAt = now
    if (wasDefault) {
      this.parts.mainSession.invalidateMainSessionOpening(botId)
      this.parts.views.memoryCountCache.delete(botId)
      this.parts.views.memoryCountInFlight.delete(botId)
      this.parts.reports.unattendedRounds.delete(botId)
      this.parts.reports.unattendedLimitNoticed.delete(botId)
    }
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    if (sessionId) {
      this.parts.grants.clearTemporaryGrantsForSession(sessionId)
      this.parts.siblings.siblingOpeningTurns.delete(sessionId)
      if (empty) this.parts.siblings.siblingBriefs.delete(sessionId)
      await this.parts.mainSession.retireMainSession(sessionId)
      this.deps.sessions.shownChanged?.(sessionId)
      await this.moveChatCardsToMain(botId, sessionId)
      await this.parts.channelReplies.dropChannelReplies(botId, sessionId)
    }
    return this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? next)
  }

  /**
   * 永久删除任意对话（活跃或已归档，含默认对话）。
   * 仅删除该对话及其本地会话记录，不影响 Bot 的记忆、空间、授权和已派出的工作会话。
   */
  async deleteChat(botId: string, chatId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const chat = this.chatOf(bot, chatId)
    const sessionId = chat.sessionId
    const wasDefault = isBotDefaultChat(bot, chat)
    const openCount = botChats(bot).filter((item) => !item.archived).length
    if (!chat.archived && !sessionId && openCount <= 1) {
      return this.parts.views.emitBotChanged(bot)
    }
    const now = this.core.now()
    this.parts.chatTitles.chatTitleTokens.delete(this.parts.chatTitles.chatTitleKey(botId, chat.id))
    const next = this.withoutChat(bot, chat.id)
    next.updatedAt = now
    if (wasDefault) {
      this.parts.mainSession.invalidateMainSessionOpening(botId)
      this.parts.views.memoryCountCache.delete(botId)
      this.parts.views.memoryCountInFlight.delete(botId)
      this.parts.reports.unattendedRounds.delete(botId)
      this.parts.reports.unattendedLimitNoticed.delete(botId)
    }
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    if (sessionId) {
      this.parts.grants.clearTemporaryGrantsForSession(sessionId)
      this.parts.siblings.siblingBriefs.delete(sessionId)
      this.parts.siblings.siblingOpeningTurns.delete(sessionId)
      await this.moveChatCardsToMain(botId, sessionId)
      await this.parts.channelReplies.dropChannelReplies(botId, sessionId)
      await this.deps.sessions.deleteSession(sessionId).catch(() => {})
      this.deps.sessions.shownChanged?.(sessionId)
    }
    return this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? next)
  }

  /** 重命名 Bot 对话并同步更新其底层会话标题，同时记录手动改名标记以防止后续任务覆盖。 */
  async renameChat(botId: string, chatId: string, title: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const chat = this.chatOf(bot, chatId)
    const clean = title.trim().slice(0, BOT_CHAT_TITLE_CHARS)
    const now = this.core.now()
    const updatedChat: BotChat = { ...chat, title: clean, updatedAt: now }
    if (clean) {
      updatedChat.titleManuallySet = true
    } else {
      delete updatedChat.titleManuallySet
    }
    this.parts.chatTitles.chatTitleTokens.delete(this.parts.chatTitles.chatTitleKey(botId, chat.id))
    const next = this.withChat(bot, updatedChat)
    next.updatedAt = now
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    if (chat.sessionId) {
      this.deps.sessions.renameSession?.(chat.sessionId, clean || null)
    }
    return this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? next)
  }

  /** 将指定未归档非群聊对话设为当前默认对话（接收 @mention 与后台汇报）。 */
  async setDefaultChat(botId: string, chatId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const chat = this.chatOf(bot, chatId)
    if (chat.archived) throw new HostError('conflict', 'Cannot set an archived chat as default.')
    if (!isBotDefaultCandidate(chat)) {
      throw new HostError('forbidden', 'Channel chats cannot be set as the default chat.')
    }
    const now = this.core.now()
    const next = this.syncDefaultChat({
      ...bot,
      chats: botChats(bot),
      defaultChatId: chat.id,
      mainSessionId: chat.sessionId,
      updatedAt: now,
    })
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    return this.parts.views.emitBotChanged(next)
  }

  /** Cards and wake-ups of an archived chat's work move to the main chat. */
  async moveChatCardsToMain(botId: string, chatSessionId: string): Promise<void> {
    for (const tracked of [...this.parts.workPermissions.workPermissions.values()]) {
      if (tracked.botId !== botId) continue
      if (tracked.state === 'escalated' && tracked.escalatedSessionId === chatSessionId) {
        this.deps.sessions.settleBotWorkRequestEntry?.(
          chatSessionId,
          tracked.snapshot.requestId,
          'withdrawn',
        )
        if (
          this.parts.workPermissions.escalatedByRequestId.get(tracked.snapshot.requestId) ===
          tracked
        ) {
          this.parts.workPermissions.escalatedByRequestId.delete(tracked.snapshot.requestId)
        }
        tracked.state = 'handling'
        tracked.escalatedEntryId = null
        tracked.escalatedSessionId = null
        tracked.chatSessionId = null
        await this.parts.workPermissions.escalateTrackedPermission(tracked, {
          ...(tracked.waitingTitle ? { title: tracked.waitingTitle } : {}),
        })
      } else if (tracked.state === 'handling' && tracked.chatSessionId === chatSessionId) {
        tracked.chatSessionId = null
        await this.parts.workPermissions.escalateTrackedPermission(tracked)
      }
    }
  }

  /** Restores the archived chat whose session is `sessionId`; false when no Bot keeps it. */
  async restoreChatBySession(sessionId: string): Promise<boolean> {
    await this.parts.lifecycle.load()
    for (const bot of this.core.bots.values()) {
      const chat = botChatOfSession(bot, sessionId)
      if (!chat) continue
      if (!chat.archived) return true
      await this.restoreChat(bot.id, chat.id)
      return true
    }
    return false
  }

  /** Brings an archived chat back so it can be carried on. */
  async restoreChat(botId: string, chatId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const chat = this.chatOf(bot, chatId)
    if (!chat.archived) return this.parts.views.emitBotChanged(bot)
    if (chat.sessionId) await this.deps.sessions.restoreBotChat?.(chat.sessionId)
    const latest = this.core.bots.get(botId) ?? bot
    const now = this.core.now()
    const restored: BotChat = { ...chat, archived: false, updatedAt: now }
    const withRestored = this.withChat(latest, restored)
    // 若恢复前没有非空默认对话，且恢复的是个人对话，则自动由它接任默认（完美支持撤销最后一个对话归档）。
    const promote = isBotDefaultCandidate(restored) && latest.mainSessionId === null
    if (promote) {
      withRestored.defaultChatId = restored.id
      withRestored.mainSessionId = restored.sessionId
    }
    const next = this.syncDefaultChat(withRestored, { dropEmptyMain: promote })
    next.updatedAt = now
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    return this.parts.views.emitBotChanged(next)
  }

  /**
   * Sets how far one chat goes in the Bot's own space, up to full access; in a project it never
   * goes beyond what the Bot's grants give it. The Bot's default for new chats is unchanged.
   */
  async setChatLevel(botId: string, chatId: string, level: BotGrantLevel): Promise<BotView> {
    await this.parts.lifecycle.load()
    if (!isBotGrantLevel(level)) throw invalidParams(`Unknown level ${String(level)}.`)
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const chat = this.chatOf(bot, chatId)
    const ceiling = botChatCeiling(bot, chat)
    if (grantLevelRank(level) > grantLevelRank(ceiling)) {
      throw new HostError('forbidden', t('bot.channel.levelAboveCeiling'))
    }
    const next = this.withChat(bot, { ...chat, level, updatedAt: this.core.now() })
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    const sessionId = botChatOfSession(next, chat.sessionId)?.sessionId ?? null
    if (sessionId && !chat.archived) {
      await this.deps.sessions.setBotChatLevel?.(sessionId, level)
      this.deps.sessions.markBotContextDirty?.(sessionId)
    }
    return this.parts.views.emitBotChanged(next)
  }
}
