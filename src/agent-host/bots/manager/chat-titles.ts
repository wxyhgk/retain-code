// The titles of a Bot's chats: taken from their sessions, or set from a task and rolled back when
// it fails.

import {
  type Bot,
  BOT_CHAT_TITLE_CHARS,
  type BotChat,
  botChatOfSession,
  botChats,
  type BotRequest,
  isBotDefaultCandidate,
} from '@shared/bots'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

/** 派发或返工自动更新对话标题时的回滚令牌与原标题快照。 */
export interface BotChatTitleRollback {
  botId: string
  chatId: string
  sessionId: string | null
  previousTitle: string
  appliedTitle: string
  token: symbol
}

export class BotChatTitles {
  /** 记录每个 Bot 对话最近一次由任务自动改名的令牌，用于失败回滚与并发防覆盖。 */
  private readonly chatTitleTokens = new Map<string, symbol>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions' | 'settings'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'lifecycle' | 'mainSession' | 'records' | 'views'
    >,
  ) {}

  /** 当用户直接通过 `sessions.rename` 重命名 Bot 对话底层会话时，同步标题与手动改名标记。 */
  async syncChatRenamedFromSession(sessionId: string, title: string | null): Promise<void> {
    await this.parts.lifecycle.load()
    if (this.core.disposed) return
    const clean = title?.trim().replace(/\s+/g, ' ').slice(0, BOT_CHAT_TITLE_CHARS) ?? ''
    for (const bot of this.core.bots.values()) {
      const chat = botChatOfSession(bot, sessionId)
      if (!chat) continue
      const now = this.core.now()
      const updatedChat: BotChat = { ...chat, updatedAt: now }
      if (clean) {
        updatedChat.title = clean
        updatedChat.titleManuallySet = true
      } else {
        delete updatedChat.titleManuallySet
      }
      this.chatTitleTokens.delete(this.chatTitleKey(bot.id, chat.id))
      const next = this.parts.chats.withChat(bot, updatedChat)
      next.updatedAt = now
      this.core.bots.set(bot.id, next)
      await this.parts.records.persistBot(bot.id)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? next)
      return
    }
  }

  private chatTitleKey(botId: string, chatId: string): string {
    return `${botId}::${chatId}`
  }

  /** 判断某条 Bot 对话是否满足自动生成/同步标题资格：未归档、非外部渠道且未手动重命名的个人对话。 */
  isAutoTitleEligibleChat(chat: BotChat | null | undefined): chat is BotChat {
    return Boolean(chat && isBotDefaultCandidate(chat) && !chat.titleManuallySet)
  }

  /**
   * 判断某个本地 `bot_main` 会话归属的对话当前是否允许自动生成或同步标题：
   * - 已绑定到 `BotChat` 时，严格要求未归档、非外部渠道（`main`/`user`）、未手动重命名且未被派发/返工任务占用；
   * - 若尚处于 `createMainSession` 内部建连阶段（`sessionId` 尚未回绑到 `chat`），放行该 Bot 正在打开的会话，由 `createBotMainSession` 的 `autoTitle` 标记把关。
   */
  canAutoTitleChatSession(sessionId: string, botId?: string): boolean {
    if (!this.core.loaded || this.core.disposed) return false
    const candidates = botId
      ? [this.core.bots.get(botId)].filter((bot): bot is Bot => Boolean(bot))
      : [...this.core.bots.values()]
    for (const bot of candidates) {
      const chat = botChatOfSession(bot, sessionId)
      if (!chat) continue
      if (!this.isAutoTitleEligibleChat(chat)) return false
      if (this.chatTitleTokens.has(this.chatTitleKey(bot.id, chat.id))) return false
      return true
    }
    if (botId) {
      if (this.parts.mainSession.isOpening(botId)) return true
      if (this.parts.chats.isOpeningChat(botId)) return true
    }
    return false
  }

  /**
   * 将底层 `bot_main` 会话自动生成（或手动 AI 重新生成）的短标题同步回写到对应个人对话的 `chat.title`：
   * - `source === 'auto'`：要求全局「为新会话生成标题」开启，严格排除外部渠道、已归档、已手动重命名（`titleManuallySet`）及已由派发/返工任务命名的对话，且不写入 `titleManuallySet`（保留后续任务自动跟名能力）；
   * - `source === 'regenerate'`：仍排除外部渠道与已归档对话，允许覆盖并清除旧手动标记与任务令牌。
   */
  async syncChatTitleFromSession(
    sessionId: string,
    title: string,
    source: 'auto' | 'regenerate' = 'auto',
  ): Promise<boolean> {
    await this.parts.lifecycle.load()
    if (this.core.disposed) return false
    if (source === 'auto' && !this.deps.settings().sessionTitles) return false
    const clean = title.trim().replace(/\s+/g, ' ').slice(0, BOT_CHAT_TITLE_CHARS)
    if (!clean) return false
    for (const bot of this.core.bots.values()) {
      const chat = botChatOfSession(bot, sessionId)
      if (!chat) continue
      if (!isBotDefaultCandidate(chat)) return false
      if (source === 'auto') {
        if (chat.titleManuallySet) return false
        if (this.chatTitleTokens.has(this.chatTitleKey(bot.id, chat.id))) return false
      }
      if (chat.title === clean && (source === 'auto' || !chat.titleManuallySet)) {
        return false
      }
      const now = this.core.now()
      const updatedChat: BotChat = { ...chat, title: clean, updatedAt: now }
      if (source === 'regenerate') {
        delete updatedChat.titleManuallySet
        this.chatTitleTokens.delete(this.chatTitleKey(bot.id, chat.id))
      }
      const next = this.parts.chats.withChat(bot, updatedChat)
      next.updatedAt = now
      this.core.bots.set(bot.id, next)
      await this.parts.records.persistBot(bot.id)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? next)
      return true
    }
    return false
  }

  /**
   * 解析某次派发/返工任务对应的可自动改名个人对话：
   * - 沿 `parentRequestId` 追溯根任务，仅允许 `source.kind === 'main'` 的任务；
   * - 若根任务携带 `source.sessionId`，仅精确匹配该对话（绝不回落到当前默认对话，避免已归档或外部渠道对话误改他人标题）；
   * - 严格排除外部渠道、已归档以及已被用户手动重命名过（`titleManuallySet`）的对话。
   */
  private resolveAutoTitleChat(bot: Bot, request: BotRequest): BotChat | null {
    if (request.source.kind !== 'main') return null
    let rootRequest = request
    const seen = new Set<string>([request.id])
    while (rootRequest.parentRequestId && !seen.has(rootRequest.parentRequestId)) {
      const parent = this.core.requests.get(rootRequest.parentRequestId)
      if (!parent) break
      seen.add(parent.id)
      rootRequest = parent
    }
    if (rootRequest.source.kind !== 'main') return null
    const chat = rootRequest.source.sessionId
      ? botChatOfSession(bot, rootRequest.source.sessionId)
      : bot.mainSessionId
        ? botChatOfSession(bot, bot.mainSessionId)
        : null
    if (!chat || !chat.sessionId || !isBotDefaultCandidate(chat)) return null
    if (chat.titleManuallySet) return null
    return chat
  }

  /**
   * 根据最新派发或返工的任务标题自动更新归属个人对话名称及底层 `bot_main` 会话标题；
   * 返回最新 Bot 快照与可用于失败回滚的令牌信息。
   */
  async syncChatTitleFromTask(
    bot: Bot,
    request: BotRequest,
  ): Promise<{ bot: Bot; rollback?: BotChatTitleRollback }> {
    const latest = this.core.bots.get(bot.id) ?? bot
    if (this.core.disposed) return { bot: latest }
    const clean = request.title.trim().replace(/\s+/g, ' ').slice(0, BOT_CHAT_TITLE_CHARS)
    if (!clean) return { bot: latest }
    const chat = this.resolveAutoTitleChat(latest, request)
    if (!chat || chat.title === clean) return { bot: latest }
    const token = Symbol('bot-chat-title')
    const key = this.chatTitleKey(latest.id, chat.id)
    const previousTitle = chat.title
    const now = this.core.now()
    const next = this.parts.chats.withChat(latest, { ...chat, title: clean, updatedAt: now })
    next.updatedAt = now
    this.chatTitleTokens.set(key, token)
    this.core.bots.set(latest.id, next)
    await this.parts.records.persistBot(latest.id)
    if (chat.sessionId) {
      try {
        this.deps.sessions.renameSession?.(chat.sessionId, clean)
      } catch {
        // 底层会话记录可能已清理或删除，忽略即可。
      }
    }
    return {
      bot: next,
      rollback: {
        botId: latest.id,
        chatId: chat.id,
        sessionId: chat.sessionId,
        previousTitle,
        appliedTitle: clean,
        token,
      },
    }
  }

  /**
   * 当派发或返工失败时安全回滚本轮自动改写的对话标题；
   * 若期间对话已被归档、手动改名或由后续任务再次改名，则跳过回滚避免覆盖新状态。
   */
  async restoreChatTitleFromTask(
    rollback: BotChatTitleRollback | null | undefined,
  ): Promise<Bot | null> {
    if (!rollback || this.core.disposed) return null
    const key = this.chatTitleKey(rollback.botId, rollback.chatId)
    if (this.chatTitleTokens.get(key) !== rollback.token) return null
    const latestBot = this.core.bots.get(rollback.botId)
    if (!latestBot) return null
    const targetChat = botChats(latestBot).find((c) => c.id === rollback.chatId)
    if (
      !targetChat ||
      targetChat.archived ||
      targetChat.titleManuallySet ||
      targetChat.title !== rollback.appliedTitle
    ) {
      return null
    }
    this.chatTitleTokens.delete(key)
    const now = this.core.now()
    const restored = this.parts.chats.withChat(latestBot, {
      ...targetChat,
      title: rollback.previousTitle,
      updatedAt: now,
    })
    restored.updatedAt = now
    this.core.bots.set(latestBot.id, restored)
    await this.parts.records.persistBot(latestBot.id)
    const sessionId = targetChat.sessionId ?? rollback.sessionId
    if (sessionId) {
      try {
        this.deps.sessions.renameSession?.(sessionId, rollback.previousTitle || null)
      } catch {
        // 底层会话记录可能已删除，忽略即可。
      }
    }
    return restored
  }

  dispose(): void {
    this.chatTitleTokens.clear()
  }

  /** Forgets the title a task gave a chat, so it is neither rolled back nor kept. */
  dropTitleToken(botId: string, chatId: string): void {
    this.chatTitleTokens.delete(this.chatTitleKey(botId, chatId))
  }
}
