// Which Bot and chat each window shows, so a Bot in front is not marked unread.

import type { Bot } from '@shared/bots'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

export class BotFront {
  /** Bot IDs currently shown in front per connected client port (`portId -> botId`). */
  private readonly shownBots = new Map<string, string>()
  /** The chat session each port shows, when it is not the main chat. */
  private readonly shownChats = new Map<string, string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'lifecycle' | 'reconcile' | 'records' | 'views'
    >,
  ) {}

  /**
   * Reports which Bot workbench a client port currently shows (null when viewing another page),
   * and which of its chats by session ID (the main chat when absent).
   */
  async show(botId: string | null, portId: string, chatSessionId?: string | null): Promise<void> {
    const previous = this.shownSessionOf(portId)
    if (botId === null) {
      this.shownBots.delete(portId)
      this.shownChats.delete(portId)
      if (previous) this.deps.sessions.shownChanged?.(previous)
      return
    }
    this.shownBots.set(portId, botId)
    if (chatSessionId) this.shownChats.set(portId, chatSessionId)
    else this.shownChats.delete(portId)
    await this.parts.lifecycle.load()
    const shown = this.shownSessionOf(portId)
    if (previous && previous !== shown) this.deps.sessions.shownChanged?.(previous)
    const bot = this.core.bots.get(botId)
    if (!bot) return
    if (bot.unread) {
      await this.setBotUnread(botId, false)
    }
    if (shown) {
      this.deps.sessions.markRead?.(shown)
      if (previous !== shown) this.deps.sessions.shownChanged?.(shown)
    }
    // Self-heal any finished local work or stale holds when viewing this Bot.
    void this.parts.reconcile
      .reconcileLocalActiveWork({ botId, treatMissingAsFailed: false })
      .catch(() => {})
  }

  /** The chat session a port shows: the chat it named while open, else the main chat. */
  private shownSessionOf(portId: string): string | null {
    const botId = this.shownBots.get(portId)
    const bot = botId ? this.core.bots.get(botId) : undefined
    if (!bot) return null
    const chat = this.shownChats.get(portId)
    return chat && this.parts.chats.openChatOf(bot, chat) ? chat : bot.mainSessionId
  }

  /** Drops active Bot view tracking for a disconnected client port. */
  portClosed(portId: string): void {
    const previous = this.shownSessionOf(portId)
    this.shownBots.delete(portId)
    this.shownChats.delete(portId)
    if (previous) this.deps.sessions.shownChanged?.(previous)
  }

  /** Returns client ports currently showing the Bot chat whose session is `sessionId`. */
  showingPortsForMainSession(sessionId: string): string[] {
    if (!this.parts.chats.botIdOfChat(sessionId)) return []
    const ports: string[] = []
    for (const portId of this.shownBots.keys()) {
      if (this.shownSessionOf(portId) === sessionId) ports.push(portId)
    }
    return ports
  }

  /** Clears a Bot's unread flag when a client views one of its chats directly. */
  async onSessionSeen(sessionId: string): Promise<void> {
    if (!this.core.loaded) return
    const botId = this.parts.chats.botIdOfChat(sessionId)
    if (!botId) return
    void this.parts.reconcile
      .reconcileLocalActiveWork({ botId, treatMissingAsFailed: false })
      .catch(() => {})
    const bot = this.core.bots.get(botId)
    if (!bot?.unread) return
    await this.setBotUnread(botId, false)
  }

  isBotInFront(bot: Bot): boolean {
    for (const shownId of this.shownBots.values()) {
      if (shownId === bot.id) return true
    }
    return this.parts.chats
      .openChatSessions(bot)
      .some((sessionId) => this.deps.sessions.isSessionInFront?.(sessionId) === true)
  }

  async setBotUnread(
    botId: string,
    unread: boolean,
    options: { emit?: boolean } = {},
  ): Promise<void> {
    const current = this.core.bots.get(botId)
    if (!current || Boolean(current.unread) === unread) return
    const next: Bot = unread ? { ...current, unread: true } : { ...current }
    if (!unread) delete next.unread
    this.core.bots.set(botId, next)
    await this.parts.records.persistBot(botId)
    if (options.emit !== false) {
      const latest = this.core.bots.get(botId)
      if (latest) await this.parts.views.emitBotChanged(latest)
    }
  }

  dispose(): void {
    this.shownBots.clear()
  }

  /** Whether any window shows the Bot. */
  showsBot(botId: string): boolean {
    for (const shownId of this.shownBots.values()) {
      if (shownId === botId) return true
    }
    return false
  }

  /** Stops showing a Bot that is removed; true when a window showed it. */
  forgetBot(botId: string): boolean {
    let hadShownPort = false
    for (const [portId, shownId] of this.shownBots.entries()) {
      if (shownId === botId) {
        this.shownBots.delete(portId)
        hadShownPort = true
      }
    }
    return hadShownPort
  }
}
