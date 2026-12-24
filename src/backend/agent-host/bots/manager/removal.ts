// Deleting a Bot: its open work stopped, its sessions released and every trace of it dropped.

import { rm } from 'node:fs/promises'
import { type Bot, BOT_TERMINAL_STATUSES, botChats } from '@shared/bots'
import { notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'

export class BotRemoval {
  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'disableRoutines' | 'emit' | 'log' | 'memoryDir' | 'sessions' | 'webhooks'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'channelInbound'
      | 'channelReplies'
      | 'chatTitles'
      | 'chatViews'
      | 'chats'
      | 'clocks'
      | 'editing'
      | 'front'
      | 'grants'
      | 'groups'
      | 'handoffState'
      | 'handoffs'
      | 'lifecycle'
      | 'mainSession'
      | 'mainTurns'
      | 'memories'
      | 'pages'
      | 'records'
      | 'reports'
      | 'resumes'
      | 'runtime'
      | 'sessionEvents'
      | 'siblings'
      | 'targets'
      | 'views'
      | 'webhookCalls'
      | 'webhookSessions'
      | 'webhooks'
      | 'workLevels'
      | 'workState'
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
    const initialBot = this.core.bots.get(botId)
    if (!initialBot) throw notFound(`Bot ${botId} not found`)

    // Disable bound Routines first for both deleted and moved Bots so no scheduled timer or
    // queued run can fire while sessions, channels, and files are being torn down on this host.
    await this.deps.disableRoutines?.(botId).catch((error: unknown) => {
      const verb = mode.kind === 'moved' ? 'moved' : 'deleted'
      this.deps.log(
        'warn',
        `Could not turn off the Routines of ${verb} Bot ${botId}: ${(error as Error).message}`,
      )
    })
    const bot = this.core.bots.get(botId)
    if (!bot) return

    this.parts.mainSession.invalidateMainSessionOpening(botId)
    await this.deps.sessions.dropPreparedForBot?.(botId).catch(() => {})
    this.parts.views.forgetMemoryCount(botId)
    const retiringSessionIds = new Set<string>()
    if (bot.mainSessionId) retiringSessionIds.add(bot.mainSessionId)
    for (const chat of botChats(bot)) {
      if (chat.sessionId) retiringSessionIds.add(chat.sessionId)
    }
    for (const sid of retiringSessionIds) this.parts.mainSession.startRetiring(sid)
    this.core.removing.add(botId)
    this.parts.runtime.sshAccessChanged()
    try {
      if (mode.kind === 'moved') {
        if (this.deps.sessions.rebindBotSessionsHome) {
          await this.deps.sessions.rebindBotSessionsHome(botId, mode.hostId, {
            chats: botChats(bot),
            defaultSessionId: bot.mainSessionId,
          })
        } else {
          for (const sid of retiringSessionIds) {
            await this.deps.sessions.archiveSession(sid).catch(() => {})
          }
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
        for (const { hostId, sessionId } of await this.parts.pages.workSessions(botId)) {
          if (hostId === null) {
            if (!deletedLocal.has(sessionId)) {
              await this.deps.sessions.deleteSession(sessionId).catch(() => {})
              deletedLocal.add(sessionId)
            }
          } else {
            await this.parts.targets
              .callRemote({ kind: 'delete_session', hostId, sessionId })
              .catch(() => {})
          }
        }
      }
    } finally {
      for (const sid of retiringSessionIds) this.parts.mainSession.doneRetiring(sid)
      this.core.removing.delete(botId)
    }
    const timer = this.parts.reports.reportTimers.get(botId)
    if (timer) {
      clearTimeout(timer)
      this.parts.reports.reportTimers.delete(botId)
    }
    this.parts.reports.pendingReports.delete(botId)
    this.parts.channelReplies.channelReplies.removeBot(bot)
    this.parts.editing.pausedCalls.delete(botId)
    this.parts.webhookSessions.removeBot(botId)
    this.parts.channelInbound.waiting.removeBot(botId)
    this.parts.grants.clearTemporaryGrantsForBot(botId)
    for (const chat of botChats(bot)) {
      this.parts.chatTitles.chatTitleTokens.delete(
        this.parts.chatTitles.chatTitleKey(botId, chat.id),
      )
      if (chat.sessionId) {
        this.parts.mainTurns.drop(chat.sessionId)
        this.parts.siblings.forgetBrief(chat.sessionId)
        this.parts.siblings.endOpeningTurn(chat.sessionId)
        this.parts.sessionEvents.chatUnreadArmed.delete(chat.sessionId)
      }
    }
    if (bot.mainSessionId) {
      this.parts.mainTurns.drop(bot.mainSessionId)
      this.parts.siblings.forgetBrief(bot.mainSessionId)
      this.parts.siblings.endOpeningTurn(bot.mainSessionId)
      this.parts.sessionEvents.chatUnreadArmed.delete(bot.mainSessionId)
    }
    this.parts.chats.resetUnattendedRounds(botId, 'delete')
    this.parts.reports.unattendedLimitNoticed.delete(botId)
    this.parts.memories.memoryProposals.delete(botId)
    this.parts.mainSession.invalidateMainSessionOpening(botId)
    await this.deps.sessions.dropPreparedForBot?.(botId).catch(() => {})
    this.parts.views.forgetMemoryCount(botId)
    const botHandoffs = [...this.parts.handoffState.inFlight()].filter((h) => h.botId === botId)
    const handoffReason =
      mode.kind === 'moved'
        ? 'Bot was moved to another computer before completing the handoff.'
        : 'Bot was deleted before completing the handoff.'
    for (const handoff of botHandoffs) {
      await this.parts.handoffState.settleHandoff(handoff, 'failed', handoffReason, false)
    }
    let releasedStartupSlot = false
    for (const [reqId, req] of this.core.requests.entries()) {
      if (req.botId === botId) {
        if (this.parts.resumes.startupAutoResuming.delete(reqId)) releasedStartupSlot = true
        const clock = this.parts.clocks.clocks.get(reqId)
        if (clock) {
          if (clock.timer) clearTimeout(clock.timer)
          this.parts.clocks.clocks.delete(reqId)
        }
        this.parts.clocks.clearWorkStallMonitor(reqId)
        this.parts.resumes.queuedResumeOptions.delete(reqId)
        this.parts.handoffs.requestChildHandoffs.delete(reqId)
        this.parts.approvals.heldAnswers.delete(reqId)
        this.parts.workState.pendingRework.delete(reqId)
        this.parts.workState.wakeBoundaries.delete(reqId)
        this.parts.workState.deliveryCleanupFailures.delete(reqId)
        this.core.requests.delete(reqId)
      }
    }
    this.core.bots.delete(botId)
    this.core.roles.delete(botId)
    // What it had handed on goes on with the other Bots.
    await this.parts.workLevels.lowerRunning()
    if (bot.webhooks?.length) {
      this.deps.webhooks?.changed()
      for (const hook of bot.webhooks) this.parts.webhooks.forgetWebhookSecret(hook.id)
    }
    this.parts.webhookCalls.removeBot(botId)
    this.parts.chatViews.forget(botId)
    const previousShown = new Set<string>()
    for (const [portId, shownId] of this.parts.front.shownBots.entries()) {
      if (shownId === botId) {
        const shown = this.parts.front.shownSessionForBot(bot, portId)
        if (shown) previousShown.add(shown)
        this.parts.front.shownBots.delete(portId)
        this.parts.front.shownChats.delete(portId)
      }
    }
    for (const sid of previousShown) {
      this.deps.sessions.shownChanged?.(sid)
    }
    await this.parts.records.settledWrite(botId)
    await this.core.channels.removeBot(botId)
    const memoryDir = mode.kind === 'delete' ? (this.deps.memoryDir?.(botId) ?? null) : null
    await Promise.all([
      this.core.storage.deleteBotDir(botId),
      memoryDir ? rm(memoryDir, { recursive: true, force: true }) : null,
      this.parts.records.persistRequests(),
      this.parts.handoffState.persistHandoffs(),
    ])
    this.deps.emit({ type: 'bot.removed', botId })
    await this.parts.groups.forget(botId).catch((error: unknown) => {
      this.deps.log('warn', `Could not take Bot ${botId} out of its group: ${String(error)}`)
    })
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
    for (const { hostId, sessionId, workspace } of await this.parts.pages.workSessions(bot.id)) {
      if (hostId !== null) {
        await this.parts.targets
          .callRemote({ kind: 'detach_session', hostId, sessionId })
          .catch(() => {})
      } else if (!sessions.releaseBotSessions && !removed.has(sessionId)) {
        if (workspace) await sessions.deleteSession(sessionId).catch(() => {})
        else await Promise.resolve(sessions.detachSession?.(sessionId)).catch(() => {})
      }
    }
  }
}
