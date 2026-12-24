// Which Bot and chat each window shows, so a Bot in front is not marked unread.

import { type Bot, botChats } from '@shared/bots'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'

export class BotFront {
  /** Bot IDs currently shown in front per connected client port (`portId -> botId`). */
  readonly shownBots = new Map<string, string>()
  /** The chat session each port shows, when it is not the main chat. */
  readonly shownChats = new Map<string, string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'failures' | 'lifecycle' | 'reconcile' | 'records' | 'views'
    >,
  ) {}

  /**
   * Reports which Bot workbench a client port currently shows (null when viewing another page),
   * and which of its chats by session ID (the main chat when absent). `opened` says whether the
   * user just opened it; an older client does not, so a chat that comes into view was.
   */
  async show(
    botId: string | null,
    portId: string,
    chatSessionId?: string | null,
    opened?: boolean,
  ): Promise<void> {
    const previous = this.shownSessionOf(portId)
    if (botId === null) {
      this.shownBots.delete(portId)
      this.shownChats.delete(portId)
      if (previous) this.deps.sessions.shownChanged?.(previous)
      return
    }
    this.shownBots.set(portId, botId)
    const expectedChat = chatSessionId || undefined
    if (expectedChat) this.shownChats.set(portId, expectedChat)
    else this.shownChats.delete(portId)
    await this.parts.lifecycle.load()
    if (this.shownBots.get(portId) !== botId || this.shownChats.get(portId) !== expectedChat) {
      return
    }
    const shown = this.shownSessionOf(portId)
    if (previous && previous !== shown) this.deps.sessions.shownChanged?.(previous)
    const bot = this.core.bots.get(botId)
    if (!bot) return
    if (bot.unread) {
      await this.setBotUnread(botId, false)
    }
    await this.parts.failures.botSeen(botId)
    if (shown) {
      if (opened ?? previous !== shown) this.deps.sessions.opened?.(shown)
      this.deps.sessions.markRead?.(shown)
      if (previous !== shown) this.deps.sessions.shownChanged?.(shown)
    }
    // Self-heal any finished local work or stale holds when viewing this Bot.
    void this.parts.reconcile
      .reconcileLocalActiveWork({ botId, treatMissingAsFailed: false })
      .catch(() => {})
  }

  /** The chat session a port shows: the chat it named while open, else the first open chat / main. */
  shownSessionOf(portId: string): string | null {
    const botId = this.shownBots.get(portId)
    const bot = botId ? this.core.bots.get(botId) : undefined
    if (!bot) return null
    return this.shownSessionForBot(bot, portId)
  }

  shownSessionForBot(bot: Bot, portId: string): string | null {
    const chat = this.shownChats.get(portId)
    if (chat && this.parts.chats.openChatOf(bot, chat)) return chat
    const open = botChats(bot).find((item) => !item.archived)
    return open ? open.sessionId : bot.mainSessionId
  }

  /** Aligns a port already showing `botId` onto `sessionId` when that port sends into the chat. */
  bindShownChatForPort(botId: string, portId: string | undefined, sessionId: string): void {
    if (!portId || this.shownBots.get(portId) !== botId) return
    const previous = this.shownSessionOf(portId)
    this.shownChats.set(portId, sessionId)
    if (previous && previous !== sessionId) this.deps.sessions.shownChanged?.(previous)
    if (previous !== sessionId) this.deps.sessions.shownChanged?.(sessionId)
  }

  /** Captures the currently resolved shown chat session for every port viewing `botId`. */
  snapshotShownSessionsForBot(botId: string): Map<string, string | null> {
    const snapshot = new Map<string, string | null>()
    for (const [portId, shownId] of this.shownBots.entries()) {
      if (shownId === botId) snapshot.set(portId, this.shownSessionOf(portId))
    }
    return snapshot
  }

  /** Notifies SessionManager for every session whose showing port set changed for `botId`. */
  notifyShownSessionsDiff(
    before: ReadonlyMap<string, string | null>,
    extraSessions: readonly (string | null | undefined)[] = [],
  ): void {
    const changed = new Set<string>()
    for (const sid of extraSessions) {
      if (sid) changed.add(sid)
    }
    for (const [portId, prev] of before) {
      const next = this.shownSessionOf(portId)
      if (prev === next) continue
      if (prev) changed.add(prev)
      if (next) changed.add(next)
    }
    for (const sid of changed) {
      this.deps.sessions.shownChanged?.(sid)
    }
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

  /** The user looked at a session: a Bot's chat shows what failed, a work session its own failure. */
  async onSessionViewed(sessionId: string): Promise<void> {
    if (!this.core.loaded) return
    const botId = this.parts.chats.botIdOfChat(sessionId)
    await (botId
      ? this.parts.failures.botSeen(botId)
      : this.parts.failures.sessionSeen(null, sessionId))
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
    this.shownChats.clear()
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
