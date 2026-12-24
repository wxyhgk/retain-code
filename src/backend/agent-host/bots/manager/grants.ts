// Grants a Bot holds beyond its role: targets and SSH servers allowed once, and MCP tools allowed
// for good.

import {
  addBotMcpToolGrant,
  grantLevelRank,
  hasBotMcpToolGrant,
  removeBotMcpToolGrant,
  sshGrantsAt,
} from '@shared/bot-grants'
import {
  type Bot,
  BOT_MAX_GRANTS,
  type BotSessionRef,
  type BotSshGrantLevel,
  type BotTemporaryGrant,
  activeBotGrants,
} from '@shared/bots'
import { invalidParams, notFound } from '../../errors'
import type { BotTemporarySshGrant } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { WatchedMap } from '../manager-state'
import type { BotManagerDeps } from '../manager-deps'
import { type TrackedWorkPermission, titleMcpToolTarget } from '../work-permissions'
import { withoutGrantHold } from '../grants'

export class BotGrants {
  /** Ephemeral in-memory "Allow once" grants keyed by `${botId}::${sessionId}` (never persisted). */
  readonly temporaryGrants = new WatchedMap<string, BotTemporaryGrant[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  /** SSH servers allowed just once, keyed by `${botId}::${sessionId}`. */
  readonly temporarySshGrants = new WatchedMap<string, BotTemporarySshGrant[]>(() => {
    this.parts.runtime.saveRuntimeSoon()
    this.parts.runtime.sshAccessChanged()
  })

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'levels' | 'lifecycle' | 'onceGrants' | 'records' | 'runtime' | 'views'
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
    this.parts.onceGrants.clearBot(botId)
  }

  /** Clears ephemeral target grants scoped to a session when it closes or resets. */
  clearTemporaryGrantsForSession(sessionId: string): void {
    this.parts.onceGrants.clearSession(sessionId)
  }

  /**
   * What the user allowed on a Bot's SSH ask: for this session only, or added to the Bot's grants.
   * A granted server is full access, so any level asked for is kept as exec.
   */
  async grantSsh(
    ref: BotSessionRef,
    sessionId: string,
    grant: {
      serverId: string
      level: BotSshGrantLevel
      name: string
      permanent: boolean
      /** Someone else's text set off the turn that asked for it. */
      outside?: boolean
    },
  ): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(ref.botId)
    if (!bot) throw notFound(`Bot ${ref.botId} not found`)
    if (!grant.permanent) {
      const key = this.temporaryGrantKey(bot.id, sessionId)
      const list = this.temporarySshGrants.get(key) ?? []
      this.temporarySshGrants.set(key, [
        ...list.filter((item) => item.serverId !== grant.serverId),
        {
          serverId: grant.serverId,
          level: 'exec',
          ...(grant.outside ? { outside: true as const } : {}),
        },
      ])
      return
    }
    let savedBot: Bot | null = null
    await this.parts.records.writeBot(bot.id, async () => {
      const current = this.core.bots.get(bot.id)
      if (!current) throw notFound(`Bot ${ref.botId} not found`)
      const next: Bot = {
        // Approving the server settles a hold on it.
        ...withoutGrantHold(current, { kind: 'ssh', serverId: grant.serverId }),
        grants: [
          ...current.grants.filter(
            (item) => item.kind !== 'ssh' || item.serverId !== grant.serverId,
          ),
          { kind: 'ssh', serverId: grant.serverId, name: grant.name, level: 'exec' },
        ],
        updatedAt: this.core.now(),
      }
      await this.core.storage.saveBotConfig(next)
      this.core.bots.set(current.id, next)
      savedBot = next
    })
    if (savedBot) {
      const changed: Bot = savedBot
      for (const chatSession of this.parts.chats.openChatSessions(changed)) {
        this.deps.sessions.markBotContextDirty?.(chatSession)
      }
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? changed)
    }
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
    const cleanServer = server.trim()
    const cleanTool = tool.trim()
    if (!cleanServer || !cleanTool) {
      throw invalidParams('MCP server and tool name are required.')
    }
    let found = false
    let changedBot: Bot | null = null
    await this.parts.records.writeBot(botId, async () => {
      const current = this.core.bots.get(botId)
      if (!current) return
      found = true
      if (hasBotMcpToolGrant(current.grants, cleanServer, cleanTool)) return
      const nextGrants = addBotMcpToolGrant(current.grants, {
        server: cleanServer,
        tool: cleanTool,
        grantedAt: this.core.now(),
      })
      if (nextGrants.length > BOT_MAX_GRANTS) {
        throw invalidParams(`A Bot can hold at most ${BOT_MAX_GRANTS} grants.`)
      }
      const next: Bot = {
        ...current,
        grants: nextGrants,
        updatedAt: this.core.now(),
      }
      await this.core.storage.saveBotConfig(next)
      this.core.bots.set(current.id, next)
      changedBot = next
    })
    if (!found) return false
    if (changedBot) {
      const updated: Bot = changedBot
      for (const chatSession of this.parts.chats.openChatSessions(updated)) {
        this.deps.sessions.markBotContextDirty?.(chatSession)
      }
      void this.deps.sessions.dropPreparedForBot?.(botId).catch(() => {})
      await this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? updated)
    }
    return true
  }

  /** Revokes a persisted Bot-scoped MCP tool grant immediately across open and future sessions. */
  async revokeMcpToolGrant(botId: string, server: string, tool: string): Promise<boolean> {
    await this.parts.lifecycle.load()
    let found = false
    let changedBot: Bot | null = null
    await this.parts.records.writeBot(botId, async () => {
      const current = this.core.bots.get(botId)
      if (!current) return
      found = true
      if (!hasBotMcpToolGrant(current.grants, server, tool)) return
      const next: Bot = {
        ...current,
        grants: removeBotMcpToolGrant(current.grants, server, tool),
        updatedAt: this.core.now(),
      }
      await this.core.storage.saveBotConfig(next)
      this.core.bots.set(current.id, next)
      changedBot = next
    })
    if (!found) throw notFound(`Bot ${botId} not found`)
    if (!changedBot) return false
    const updated: Bot = changedBot
    for (const chatSession of this.parts.chats.openChatSessions(updated)) {
      this.deps.sessions.markBotContextDirty?.(chatSession)
    }
    void this.deps.sessions.dropPreparedForBot?.(botId).catch(() => {})
    await this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? updated)
    return true
  }

  /** Persists a Bot MCP tool grant identified on an escalated work permission snapshot. */
  async persistBotMcpGrantFromWorkSnapshot(tracked: TrackedWorkPermission): Promise<boolean> {
    const target =
      tracked.snapshot.mcpTool ??
      tracked.snapshot.permission.mcpTool ??
      titleMcpToolTarget(tracked.snapshot)
    if (!target) {
      this.deps.log(
        'warn',
        `Could not resolve concrete MCP tool target for Bot ${tracked.botId} work permission ${tracked.snapshot.requestId} (${tracked.snapshot.toolTitle})`,
      )
      return false
    }
    try {
      const granted = await this.grantMcpTool(tracked.botId, target.server, target.tool)
      if (!granted) {
        this.deps.log(
          'warn',
          `Could not persist Bot MCP tool grant ${target.server} · ${target.tool} for Bot ${tracked.botId}: Bot was not found`,
        )
      }
      return granted
    } catch (error: unknown) {
      this.deps.log(
        'warn',
        `Could not persist Bot MCP tool grant ${target.server} · ${target.tool} for Bot ${tracked.botId}: ${String(error)}`,
      )
      return false
    }
  }

  /**
   * The SSH servers a Bot session may use and at what level: its Bot's SSH grants and what the
   * user allowed once in that session, read-only when the session runs below read-write +
   * commands. A chat runs at its own level. A Bot this host does not keep grants none. With
   * `outside`, for a turn that someone else's text set off, what was allowed once counts only when
   * such a turn asked for it. With `standing`, the level of the turn it runs now does not count.
   */
  sshGrantsFor(
    ref: BotSessionRef,
    sessionId?: string,
    outside = false,
    standing = false,
  ): {
    botName: string
    servers: { serverId: string; level: BotSshGrantLevel }[]
    canExec: boolean
  } {
    const bot = this.core.removing.has(ref.botId) ? undefined : this.core.bots.get(ref.botId)
    if (!bot) return { botName: ref.botName ?? ref.botId, servers: [], canExec: false }
    const level = this.parts.levels.sshSessionLevel(bot, ref, sessionId, standing)
    const canExec = grantLevelRank(level) >= grantLevelRank('commands')
    const servers = sshGrantsAt(activeBotGrants(bot), level)
    const once = sessionId
      ? (this.temporarySshGrants.get(this.temporaryGrantKey(bot.id, sessionId)) ?? [])
      : []
    for (const grant of once) {
      if (outside && !grant.outside) continue
      const wanted: BotSshGrantLevel = canExec ? grant.level : 'read'
      const at = servers.findIndex((item) => item.serverId === grant.serverId)
      if (at === -1) servers.push({ serverId: grant.serverId, level: wanted })
      else if (wanted === 'exec') servers[at] = { serverId: grant.serverId, level: 'exec' }
    }
    return { botName: bot.name, servers, canExec }
  }

  dispose(): void {
    this.temporaryGrants.clear()
    this.temporarySshGrants.clear()
  }
}
