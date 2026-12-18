// Deleting a Bot: its open work stopped, its sessions released and every trace of it dropped.

import { rm } from 'node:fs/promises'
import { type Bot, BOT_TERMINAL_STATUSES, botChats } from '@shared/bots'
import { notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

export class BotRemoval {
  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'disableRoutines' | 'emit' | 'log' | 'memoryDir' | 'sessions' | 'webhooks'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelReplies'
      | 'front'
      | 'grants'
      | 'handoffState'
      | 'lifecycle'
      | 'mainSession'
      | 'memories'
      | 'records'
      | 'reports'
      | 'resumes'
      | 'siblings'
      | 'targets'
      | 'views'
      | 'webhooks'
    >,
  ) {}

  /**
   * Deletes a Bot with its chats, memory, space, entries and work record, stopping the work it
   * still runs. The work sessions it ran in projects stay as the user's own, with their worktrees,
   * unless `keepSessions` is false; work in its own space goes with it.
   */
  async delete(botId: string, keepSessions = true): Promise<void> {
    await this.removeBotRecord(botId, { kind: 'delete', keepSessions })
  }

  async removeBotRecord(
    botId: string,
    mode: { kind: 'delete'; keepSessions: boolean } | { kind: 'moved'; hostId: string },
  ): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)

    this.parts.mainSession.invalidateMainSessionOpening(botId)
    this.parts.views.memoryCountCache.delete(botId)
    this.parts.views.memoryCountInFlight.delete(botId)
    const retiringMain = bot.mainSessionId
    if (retiringMain) this.parts.mainSession.retiringMainSessions.add(retiringMain)
    try {
      if (mode.kind === 'moved') {
        if (this.deps.sessions.rebindBotSessionsHome) {
          await this.deps.sessions.rebindBotSessionsHome(botId, mode.hostId)
        } else if (bot.mainSessionId) {
          await this.deps.sessions.deleteSession(bot.mainSessionId).catch(() => {})
        }
      } else if (mode.keepSessions) {
        await this.stopOpenWork(botId)
        await this.releaseSessions(bot)
      } else {
        const deletedLocal = new Set<string>(
          (await this.deps.sessions.deleteBotSessions?.(botId).catch(() => [])) ?? [],
        )
        if (bot.mainSessionId && !deletedLocal.has(bot.mainSessionId)) {
          await this.deps.sessions.deleteSession(bot.mainSessionId).catch(() => {})
          deletedLocal.add(bot.mainSessionId)
        }
        for (const req of this.core.requests.values()) {
          if (req.botId !== botId || !req.sessionId) continue
          if (req.targetHostId === null) {
            if (!deletedLocal.has(req.sessionId)) {
              await this.deps.sessions.deleteSession(req.sessionId).catch(() => {})
              deletedLocal.add(req.sessionId)
            }
          } else {
            await this.parts.targets
              .callRemote({
                kind: 'delete_session',
                hostId: req.targetHostId,
                sessionId: req.sessionId,
              })
              .catch(() => {})
          }
        }
      }
    } finally {
      if (retiringMain) this.parts.mainSession.retiringMainSessions.delete(retiringMain)
    }
    const timer = this.parts.reports.reportTimers.get(botId)
    if (timer) {
      clearTimeout(timer)
      this.parts.reports.reportTimers.delete(botId)
    }
    this.parts.reports.pendingReports.delete(botId)
    this.parts.channelReplies.channelReplies.delete(botId)
    this.parts.grants.clearTemporaryGrantsForBot(botId)
    for (const chat of botChats(bot)) {
      if (chat.sessionId) {
        this.parts.siblings.siblingBriefs.delete(chat.sessionId)
        this.parts.siblings.siblingOpeningTurns.delete(chat.sessionId)
      }
    }
    if (bot.mainSessionId) {
      this.parts.siblings.siblingBriefs.delete(bot.mainSessionId)
      this.parts.siblings.siblingOpeningTurns.delete(bot.mainSessionId)
    }
    this.parts.reports.unattendedRounds.delete(botId)
    this.parts.reports.unattendedLimitNoticed.delete(botId)
    this.parts.reports.mainTurnQueues.delete(botId)
    this.parts.reports.mainTurnArmed.delete(botId)
    this.parts.memories.memoryProposals.delete(botId)
    this.parts.mainSession.invalidateMainSessionOpening(botId)
    this.parts.views.memoryCountCache.delete(botId)
    this.parts.views.memoryCountInFlight.delete(botId)
    const botHandoffs = [...this.parts.handoffState.handoffs.values()].filter(
      (h) => h.botId === botId,
    )
    for (const handoff of botHandoffs) {
      await this.parts.handoffState.settleHandoff(
        handoff,
        'failed',
        'Bot was deleted before completing the handoff.',
        false,
      )
    }
    let releasedStartupSlot = false
    for (const [reqId, req] of this.core.requests.entries()) {
      if (req.botId === botId) {
        if (this.parts.resumes.startupAutoResuming.delete(reqId)) releasedStartupSlot = true
        this.parts.resumes.queuedResumeOptions.delete(reqId)
        this.core.requests.delete(reqId)
      }
    }
    this.core.bots.delete(botId)
    this.core.roles.delete(botId)
    if (bot.webhooks?.length) {
      this.deps.webhooks?.changed()
      for (const hook of bot.webhooks) this.parts.webhooks.forgetWebhookSecret(hook.id)
    }
    this.parts.webhooks.webhookDeliveries.delete(botId)
    let hadShownPort = false
    for (const [portId, shownId] of this.parts.front.shownBots.entries()) {
      if (shownId === botId) {
        this.parts.front.shownBots.delete(portId)
        hadShownPort = true
      }
    }
    if (hadShownPort && bot.mainSessionId) {
      this.deps.sessions.shownChanged?.(bot.mainSessionId)
    }
    await this.parts.records.botWrites.get(botId)?.catch(() => {})
    await this.core.channels.removeBot(botId)
    const memoryDir = mode.kind === 'delete' ? (this.deps.memoryDir?.(botId) ?? null) : null
    await Promise.all([
      this.core.storage.deleteBotDir(botId),
      memoryDir ? rm(memoryDir, { recursive: true, force: true }) : null,
      this.parts.records.persistRequests(),
      this.parts.handoffState.persistHandoffs(),
    ])
    if (mode.kind === 'delete') {
      await this.deps.disableRoutines?.(botId).catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Could not turn off the Routines of deleted Bot ${botId}: ${(error as Error).message}`,
        )
      })
    }
    this.deps.emit({ type: 'bot.removed', botId })
    if (releasedStartupSlot || this.parts.resumes.hasQueuedResumeWork()) {
      void this.parts.resumes.drainQueuedResumes()
    }
    if (mode.kind === 'delete') {
      this.deps.log('info', `Bot deleted: ${botId}`)
    }
  }

  /**
   * Stops the work a Bot being deleted still runs, here and on other computers. Its requests end
   * as cancelled first, so the updates the stops send report nothing.
   */
  private async stopOpenWork(botId: string): Promise<void> {
    const now = this.core.now()
    const open = [...this.core.requests.values()].filter(
      (r) => r.botId === botId && !BOT_TERMINAL_STATUSES.has(r.status),
    )
    for (const request of open) {
      request.status = 'cancelled'
      request.endedAt = now
      request.updatedAt = now
      this.parts.reports.dropPendingReport(botId, request.id)
    }
    for (const request of open) {
      if (!request.sessionId) continue
      if (request.targetHostId === null) {
        await this.deps.sessions.stopSession?.(request.sessionId).catch(() => {})
      } else {
        await this.parts.targets
          .callRemote({
            kind: 'stop_session',
            hostId: request.targetHostId,
            sessionId: request.sessionId,
          })
          .catch(() => {})
      }
    }
  }

  /**
   * Removes a deleted Bot's chats and its work in its own space, and hands the work sessions it
   * ran in projects, here and on other computers, to the user.
   */
  private async releaseSessions(bot: Bot): Promise<void> {
    const sessions = this.deps.sessions
    const spaceDir = this.core.storage.workspaceDir(bot.id)
    const removed = new Set<string>(
      (await sessions.releaseBotSessions?.(bot.id, spaceDir).catch(() => [])) ?? [],
    )
    if (bot.mainSessionId && !removed.has(bot.mainSessionId)) {
      await sessions.deleteSession(bot.mainSessionId).catch(() => {})
    }
    for (const request of this.core.requests.values()) {
      if (request.botId !== bot.id || !request.sessionId) continue
      if (request.targetHostId !== null) {
        await this.parts.targets
          .callRemote({
            kind: 'detach_session',
            hostId: request.targetHostId,
            sessionId: request.sessionId,
          })
          .catch(() => {})
      } else if (!sessions.releaseBotSessions && !removed.has(request.sessionId)) {
        if (request.workspace) await sessions.deleteSession(request.sessionId).catch(() => {})
        else await Promise.resolve(sessions.detachSession?.(request.sessionId)).catch(() => {})
      }
    }
  }
}
