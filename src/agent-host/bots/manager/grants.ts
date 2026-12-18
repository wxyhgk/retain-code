// Grants a Bot holds beyond its role: targets and SSH servers allowed once, and MCP tools allowed
// for good.

import {
  addBotMcpToolGrant,
  grantLevelRank,
  hasBotMcpToolGrant,
  removeBotMcpToolGrant,
  sshGrantsAt,
} from '@shared/bot-grants'
import { resolveBotMcpToolTarget } from '@shared/bot-mcp-grants'
import {
  type Bot,
  BOT_MAX_GRANTS,
  type BotGrant,
  type BotSessionRef,
  type BotSshGrantLevel,
  type BotTemporaryGrant,
} from '@shared/bots'
import { invalidParams, notFound } from '../../errors'
import type { BotRuntimeState, BotTemporarySshGrant } from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { WatchedMap } from './watched'
import type { TrackedWorkPermission } from './work-permissions'
import { byKey } from './helpers'

export class BotGrants {
  /** Ephemeral in-memory "Allow once" grants keyed by `${botId}::${sessionId}` (never persisted). */
  private readonly temporaryGrants = new WatchedMap<string, BotTemporaryGrant[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  /** SSH servers allowed just once, keyed by `${botId}::${sessionId}`. */
  private readonly temporarySshGrants = new WatchedMap<string, BotTemporarySshGrant[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'levels' | 'lifecycle' | 'records' | 'runtime' | 'views'
    >,
  ) {}

  temporaryGrantKey(botId: string, sessionId: string): string {
    return `${botId}::${sessionId}`
  }

  /** Returns ephemeral session-scoped grants for a (botId, sessionId) pair. */
  getTemporaryGrants(botId: string, sessionId?: string | null): BotTemporaryGrant[] {
    if (!sessionId) return []
    return this.temporaryGrants.get(this.temporaryGrantKey(botId, sessionId)) ?? []
  }

  clearTemporaryGrantsForBot(botId: string): void {
    const prefix = `${botId}::`
    for (const key of this.temporaryGrants.keys()) {
      if (key.startsWith(prefix)) this.temporaryGrants.delete(key)
    }
    for (const key of this.temporarySshGrants.keys()) {
      if (key.startsWith(prefix)) this.temporarySshGrants.delete(key)
    }
  }

  /** Clears ephemeral target grants scoped to a session when it closes or resets. */
  clearTemporaryGrantsForSession(sessionId: string): void {
    const suffix = `::${sessionId}`
    for (const key of this.temporaryGrants.keys()) {
      if (key.endsWith(suffix)) this.temporaryGrants.delete(key)
    }
    for (const key of this.temporarySshGrants.keys()) {
      if (key.endsWith(suffix)) this.temporarySshGrants.delete(key)
    }
  }

  /**
   * What the user allowed on a Bot's SSH ask: for this session only, or added to the Bot's grants
   * at that level, keeping a wider one it had.
   */
  async grantSsh(
    ref: BotSessionRef,
    sessionId: string,
    grant: { serverId: string; level: BotSshGrantLevel; name: string; permanent: boolean },
  ): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(ref.botId)
    if (!bot) throw notFound(`Bot ${ref.botId} not found`)
    const wider = (a: BotSshGrantLevel, b: BotSshGrantLevel): BotSshGrantLevel =>
      a === 'exec' || b === 'exec' ? 'exec' : 'read'
    if (!grant.permanent) {
      const key = this.temporaryGrantKey(bot.id, sessionId)
      const list = this.temporarySshGrants.get(key) ?? []
      const had = list.find((item) => item.serverId === grant.serverId)
      const level = had ? wider(had.level, grant.level) : grant.level
      this.temporarySshGrants.set(key, [
        ...list.filter((item) => item.serverId !== grant.serverId),
        { serverId: grant.serverId, level },
      ])
      return
    }
    const had = bot.grants.find(
      (item): item is Extract<BotGrant, { kind: 'ssh' }> =>
        item.kind === 'ssh' && item.serverId === grant.serverId,
    )
    const next: Bot = {
      ...bot,
      grants: [
        ...bot.grants.filter((item) => item.kind !== 'ssh' || item.serverId !== grant.serverId),
        {
          kind: 'ssh',
          serverId: grant.serverId,
          name: grant.name,
          level: had ? wider(had.level, grant.level) : grant.level,
        },
      ],
      updatedAt: this.core.now(),
    }
    this.core.bots.set(bot.id, next)
    await this.parts.records.persistBot(bot.id)
    for (const chatSession of this.parts.chats.openChatSessions(next)) {
      this.deps.sessions.markBotContextDirty?.(chatSession)
    }
    await this.parts.views.emitBotChanged(next)
  }

  /** Checks synchronously whether this Bot currently holds a persistent MCP tool grant. */
  hasMcpToolGrant(botId: string, server: string, tool: string): boolean {
    const bot = this.core.bots.get(botId)
    if (!bot) return false
    return hasBotMcpToolGrant(bot.grants, server, tool)
  }

  /** Persists a concrete Bot-scoped MCP tool grant after explicit user approval. */
  async grantMcpTool(botId: string, server: string, tool: string): Promise<boolean> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) return false
    const cleanServer = server.trim()
    const cleanTool = tool.trim()
    if (!cleanServer || !cleanTool) {
      throw invalidParams('MCP server and tool name are required.')
    }
    if (hasBotMcpToolGrant(bot.grants, cleanServer, cleanTool)) return true
    const nextGrants = addBotMcpToolGrant(bot.grants, {
      server: cleanServer,
      tool: cleanTool,
      grantedAt: this.core.now(),
    })
    if (nextGrants.length > BOT_MAX_GRANTS) {
      throw invalidParams(`A Bot can hold at most ${BOT_MAX_GRANTS} grants.`)
    }
    const next: Bot = {
      ...bot,
      grants: nextGrants,
      updatedAt: this.core.now(),
    }
    await this.parts.records.writeBot(bot.id, () => this.core.storage.saveBotConfig(next))
    this.core.bots.set(bot.id, next)
    for (const chatSession of this.parts.chats.openChatSessions(next)) {
      this.deps.sessions.markBotContextDirty?.(chatSession)
    }
    await this.parts.views.emitBotChanged(next)
    return true
  }

  /** Revokes a persisted Bot-scoped MCP tool grant immediately across open and future sessions. */
  async revokeMcpToolGrant(botId: string, server: string, tool: string): Promise<boolean> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    if (!hasBotMcpToolGrant(bot.grants, server, tool)) return false
    const next: Bot = {
      ...bot,
      grants: removeBotMcpToolGrant(bot.grants, server, tool),
      updatedAt: this.core.now(),
    }
    await this.parts.records.writeBot(bot.id, () => this.core.storage.saveBotConfig(next))
    this.core.bots.set(bot.id, next)
    for (const chatSession of this.parts.chats.openChatSessions(next)) {
      this.deps.sessions.markBotContextDirty?.(chatSession)
    }
    await this.parts.views.emitBotChanged(next)
    return true
  }

  /** Persists a Bot MCP tool grant identified on an escalated work permission snapshot. */
  async persistBotMcpGrantFromWorkSnapshot(tracked: TrackedWorkPermission): Promise<void> {
    const target =
      tracked.snapshot.mcpTool ??
      resolveBotMcpToolTarget({
        title: tracked.snapshot.toolTitle,
        toolKind: tracked.snapshot.toolKind,
        rawInput: tracked.snapshot.rawInput,
      })
    if (!target) return
    await this.grantMcpTool(tracked.botId, target.server, target.tool).catch((error: unknown) => {
      this.deps.log(
        'warn',
        `Could not persist Bot MCP tool grant ${target.server} · ${target.tool} for Bot ${tracked.botId}: ${String(error)}`,
      )
    })
  }

  /**
   * The SSH servers a Bot session may use and at what level: its Bot's SSH grants and what the
   * user allowed once in that session, read-only when the session runs below read-write +
   * commands. A chat runs at its own level. A Bot this host does not keep grants none.
   */
  sshGrantsFor(
    ref: BotSessionRef,
    sessionId?: string,
  ): {
    botName: string
    servers: { serverId: string; level: BotSshGrantLevel }[]
    canExec: boolean
  } {
    const bot = this.core.bots.get(ref.botId)
    if (!bot) return { botName: ref.botName ?? ref.botId, servers: [], canExec: false }
    const level = this.parts.levels.sshSessionLevel(bot, ref, sessionId)
    const canExec = grantLevelRank(level) >= grantLevelRank('commands')
    const servers = sshGrantsAt(bot.grants, level)
    const once = sessionId
      ? (this.temporarySshGrants.get(this.temporaryGrantKey(bot.id, sessionId)) ?? [])
      : []
    for (const grant of once) {
      const wanted: BotSshGrantLevel = canExec ? grant.level : 'read'
      const at = servers.findIndex((item) => item.serverId === grant.serverId)
      if (at === -1) servers.push({ serverId: grant.serverId, level: wanted })
      else if (wanted === 'exec') servers[at] = { serverId: grant.serverId, level: 'exec' }
    }
    return { botName: bot.name, servers, canExec }
  }

  /** Takes back the grants the runtime file kept. */
  restoreRuntime(runtime: BotRuntimeState): void {
    this.temporaryGrants.clear()
    for (const [key, grants] of Object.entries(runtime.temporaryGrants)) {
      if (grants.length > 0) this.temporaryGrants.set(key, grants)
    }
    this.temporarySshGrants.clear()
    for (const [key, grants] of Object.entries(runtime.temporarySshGrants)) {
      if (grants.length > 0) this.temporarySshGrants.set(key, grants)
    }
  }

  /** The grants the runtime file keeps. */
  runtimeState(): Pick<BotRuntimeState, 'temporaryGrants' | 'temporarySshGrants'> {
    return {
      temporaryGrants: byKey(this.temporaryGrants, (items) => [...items]),
      temporarySshGrants: byKey(this.temporarySshGrants, (items) => [...items]),
    }
  }

  dispose(): void {
    this.temporaryGrants.clear()
    this.temporarySshGrants.clear()
  }

  /** Allows a target once more for the chat or session the key names. */
  addTemporaryGrant(key: string, grant: BotTemporaryGrant): void {
    this.temporaryGrants.set(key, [...(this.temporaryGrants.get(key) ?? []), grant])
  }
}
