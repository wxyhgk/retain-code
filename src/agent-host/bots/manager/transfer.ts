// Moving Bots and their sessions: exported, moved between hosts, detached, or copied into the
// user's own sessions.

import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { SessionSummary } from '@shared/agent-host'
import {
  type Bot,
  BOT_EXPORT_MAX_BYTES,
  BOT_MOVE_MAX_BYTES,
  BOT_ROLE_CHARS,
  BOT_TERMINAL_STATUSES,
  type BotChat,
  botChats,
  type BotMoveBundle,
  type BotMoveFile,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { HostError, invalidParams, notFound } from '../../errors'
import { t } from '../../i18n'
import { botExportName, botExportZip } from '../export'
import {
  type BotRoleSnapshot,
  collectMoveFiles,
  isSafeMovePath,
  parseMovedBot,
  parseMovedRequest,
  writeMoveFiles,
} from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

function mebibytes(bytes: number): number {
  return Math.round(bytes / 1024 / 1024)
}

/** A Bot's main chat alone, without a session, as it starts on another computer. */
function mainChatOnly(bot: Bot): BotChat[] {
  return botChats({ ...bot, mainSessionId: null }).filter((chat) => chat.kind === 'main')
}

export class BotTransfer {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'agents' | 'log' | 'memoryDir' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chats'
      | 'deliveries'
      | 'handoffState'
      | 'lifecycle'
      | 'queue'
      | 'records'
      | 'removal'
      | 'targets'
      | 'views'
      | 'workPermissions'
    >,
  ) {}

  /**
   * A zip of the Bot's definition, ROLE.md, chats, memory and space, for the user to keep before
   * deleting it. Refused once its files or the zip pass `limit`.
   */
  async export(
    botId: string,
    limit = BOT_EXPORT_MAX_BYTES,
  ): Promise<{ fileName: string; bytes: Uint8Array }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    let avatar: BotMoveFile | null = null
    if (bot.avatar.kind === 'image' && isSafeMovePath(bot.avatar.file)) {
      const bytes = await readFile(
        path.join(this.core.storage.botDir(bot.id), bot.avatar.file),
      ).catch(() => null)
      if (bytes) avatar = { path: bot.avatar.file, data: bytes.toString('base64') }
    }
    const budget = { left: limit }
    const memoryDir = this.deps.memoryDir?.(bot.id) ?? null
    let memory: BotMoveFile[]
    let space: BotMoveFile[]
    try {
      memory = memoryDir ? await collectMoveFiles(memoryDir, budget, limit) : []
      space = await collectMoveFiles(this.core.storage.workspaceDir(bot.id), budget, limit)
    } catch {
      throw new HostError(
        'conflict',
        t(limit < BOT_EXPORT_MAX_BYTES ? 'bot.export.tooLargeHere' : 'bot.export.tooLarge', {
          mb: mebibytes(limit),
        }),
      )
    }
    const chats = (await this.deps.sessions.botChatTurns?.(bot.id)) ?? []
    const names = new Map(this.deps.agents().map((agent) => [agent.id, agent.name]))
    const roleSnapshot = await this.parts.records.refreshRole(bot.id)
    const bytes = await botExportZip({
      bot: this.core.bots.get(bot.id) ?? bot,
      roleMarkdown: roleSnapshot.markdown,
      avatar,
      chats,
      memory,
      space,
      agentName: (agentId) => names.get(agentId) ?? agentId,
    })
    if (bytes.byteLength > limit) {
      throw new HostError(
        'conflict',
        t(limit < BOT_EXPORT_MAX_BYTES ? 'bot.export.tooLargeHere' : 'bot.export.tooLarge', {
          mb: mebibytes(limit),
        }),
      )
    }
    return { fileName: botExportName(bot, this.core.now()), bytes }
  }

  /**
   * Moves a Bot to another home computer with its role, memory, folder, grants and work record,
   * once no work of its own still runs; old main sessions are removed and work sessions stay owned
   * by the Bot with their home host updated.
   */
  async moveHome(botId: string, hostId: string): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const unfinished = [...this.core.requests.values()].some(
      (r) => r.botId === botId && !BOT_TERMINAL_STATUSES.has(r.status),
    )
    const mainRunning = this.parts.chats
      .openChatSessions(bot)
      .some((sessionId) => this.deps.sessions.isSessionRunning(sessionId))
    if (unfinished || mainRunning) {
      throw new HostError(
        'conflict',
        `Bot "${bot.name}" still has work running or waiting. Move it once that work has finished or been cancelled.`,
      )
    }
    const targets = await this.parts.targets.discoverAllTargets()
    const target = targets.find((t) => t.hostId === hostId)
    if (!target) throw notFound(`Computer ${hostId} not found`)
    if (!target.online) throw new HostError('conflict', `${target.name} is offline.`)

    const budget = { left: BOT_MOVE_MAX_BYTES }
    let avatar: BotMoveBundle['avatar'] = null
    if (bot.avatar.kind === 'image' && isSafeMovePath(bot.avatar.file)) {
      const bytes = await readFile(
        path.join(this.core.storage.botDir(bot.id), bot.avatar.file),
      ).catch(() => null)
      if (bytes) avatar = { fileName: bot.avatar.file, data: bytes.toString('base64') }
    }
    const memoryDir = this.deps.memoryDir?.(bot.id) ?? null
    const roleSnapshot = await this.parts.records.refreshRole(bot.id)
    const latestBot = this.core.bots.get(bot.id) ?? bot
    const bundle: BotMoveBundle = {
      toHostId: hostId,
      // Chat sessions stay behind on this computer, so only the main chat goes along.
      bot: { ...latestBot, mainSessionId: null, unread: false, chats: mainChatOnly(latestBot) },
      roleMarkdown: roleSnapshot.markdown,
      avatar,
      memory: memoryDir ? await collectMoveFiles(memoryDir, budget) : [],
      workspace: await collectMoveFiles(this.core.storage.workspaceDir(bot.id), budget),
      requests: [...this.core.requests.values()].filter((r) => r.botId === botId),
    }
    const res = await this.parts.targets.callRemote({ kind: 'move_bot', hostId, bundle })
    if (!res.ok) throw new HostError('conflict', res.message)
    await this.parts.removal.removeBotRecord(botId, { kind: 'moved', hostId })
    if (memoryDir) await rm(memoryDir, { recursive: true, force: true })
    this.deps.log('info', `Bot ${botId} moved to ${target.name}`)
  }

  /**
   * Takes in a Bot another computer moved here. `fromHostId` is that computer's id here: what was
   * its own becomes that computer, and what named this one becomes this computer's own.
   */
  async moveIn(bundle: BotMoveBundle, fromHostId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    const parsed = parseMovedBot(bundle.bot)
    if (!parsed) throw invalidParams('The moved Bot is not a valid Bot.')
    if (this.core.bots.has(parsed.id)) {
      throw new HostError('conflict', `Bot "${parsed.name}" already lives on this computer.`)
    }
    if ([...this.core.bots.values()].some((b) => b.handle === parsed.handle)) {
      throw new HostError('conflict', `Another Bot here already uses @${parsed.handle}.`)
    }
    const hostOf = (hostId: string | null): string | null =>
      hostId === bundle.toHostId ? null : hostId === null ? fromHostId : hostId
    const grants = parsed.grants.map((grant) =>
      grant.kind === 'ssh' || grant.kind === 'mcp_tool'
        ? grant
        : { ...grant, hostId: hostOf(grant.hostId) },
    )
    const bot: Bot = {
      ...parsed,
      grants,
      mainSessionId: null,
      chats: mainChatOnly(parsed),
      unread: false,
      homeClaimedAt: this.core.now(),
      updatedAt: this.core.now(),
    }
    delete bot.relocatedTo
    // Their secrets stay in the old computer's key store, so entries are made again here.
    delete bot.webhooks
    const requests = bundle.requests
      .map((raw) => parseMovedRequest(raw))
      .filter((r): r is BotRequest => r !== null && r.botId === bot.id)
      .map((r) => ({ ...r, targetHostId: hostOf(r.targetHostId) }))

    const movedRoleMarkdown = bundle.roleMarkdown.slice(0, BOT_ROLE_CHARS)
    const movedRole: { snapshot: BotRoleSnapshot | null } = { snapshot: null }
    await this.parts.records.writeBot(bot.id, async () => {
      await this.core.storage.saveBotConfig(bot)
      movedRole.snapshot = await this.core.storage.saveRole(bot.id, movedRoleMarkdown)
    })
    await writeMoveFiles(this.core.storage.workspaceDir(bot.id), bundle.workspace)
    const memoryDir = this.deps.memoryDir?.(bot.id)
    if (memoryDir && bundle.memory.length > 0) await writeMoveFiles(memoryDir, bundle.memory)
    if (bundle.avatar && isSafeMovePath(bundle.avatar.fileName)) {
      await writeFile(
        path.join(this.core.storage.botDir(bot.id), bundle.avatar.fileName),
        Buffer.from(bundle.avatar.data, 'base64'),
      )
    }
    this.core.bots.set(bot.id, bot)
    if (movedRole.snapshot) this.core.roles.set(bot.id, movedRole.snapshot)
    for (const request of requests) this.core.requests.set(request.id, request)
    await this.parts.records.persistRequests()
    await this.core.channels.syncAll()
    this.deps.log('info', `Bot ${bot.id} moved in from ${fromHostId}`)
    return this.parts.views.emitBotChanged(bot)
  }

  /** Detaches a single Bot work session so it becomes a regular project session (D9). */
  async detachSession(sessionId: string): Promise<{ ok: boolean }> {
    await this.parts.lifecycle.load()
    const ok = (await this.deps.sessions.detachSession?.(sessionId)) ?? false
    const req = [...this.core.requests.values()].find(
      (r) => r.targetHostId === null && r.sessionId === sessionId,
    )
    if (req && req.archivedAt === null) {
      req.archivedAt = this.core.now()
      req.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      this.parts.views.emitRequest(req)
      const bot = this.core.bots.get(req.botId)
      if (bot) await this.parts.views.emitBotChanged(bot)
    }
    return { ok }
  }

  /**
   * Stops a Bot work session (local or remote) if active, keeps the original owned by the Bot,
   * and returns a separate user-owned copy in the same project.
   */
  async copyAsMySession(
    sessionId: string,
  ): Promise<{ session: SessionSummary; hostId: string | null }> {
    await this.parts.lifecycle.load()
    const req = [...this.core.requests.values()].find((r) => r.sessionId === sessionId)
    let session: SessionSummary
    let hostId: string | null = null
    if (req && req.targetHostId !== null) {
      hostId = req.targetHostId
      const res = await this.parts.targets.callRemote({
        kind: 'copy_work_session',
        hostId: req.targetHostId,
        sessionId,
      })
      if (!res.ok || !res.data || typeof res.data !== 'object') {
        throw new HostError(
          'unavailable',
          res.ok ? 'Remote computer returned no copied session.' : res.message,
        )
      }
      session = res.data as SessionSummary
    } else {
      if (!this.deps.sessions.copyBotWorkSession) {
        throw new HostError('unavailable', 'Copying Bot work sessions is unavailable.')
      }
      session = await this.deps.sessions.copyBotWorkSession(sessionId)
    }
    await this.parts.workPermissions.settleAllWorkPermissions(sessionId, 'cancelled')
    if (req && !BOT_TERMINAL_STATUSES.has(req.status)) {
      req.status = 'cancelled'
      req.waitingTitle = null
      req.escalatedEntryId = null
      req.escalatedSessionId = null
      req.endedAt = this.core.now()
      req.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      const bot = this.core.bots.get(req.botId)
      if (bot) {
        this.parts.deliveries.syncMainDispatchCard(bot, req)
        this.parts.views.emitRequest(req)
        await this.parts.views.emitBotChanged(bot)
        await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
        this.parts.queue.drainAfter(req)
      } else {
        this.parts.views.emitRequest(req)
        await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
      }
    }
    return { session, hostId }
  }
}
