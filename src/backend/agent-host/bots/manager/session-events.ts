// What a Bot does when one of its sessions changes or is removed.

import { type Bot, BOT_TERMINAL_STATUSES, botChatOfSession, isBotDefaultChat } from '@shared/bots'
import type { SessionInterrupted, StopReason } from '@shared/thread'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { updateTurnFailureError } from '../resume-order'
import type { MainTurnSlot } from '../manager-state'

export class BotSessionEvents {
  /** Chats other than the main one with a turn running, which marks the Bot unread at its end. */
  readonly chatUnreadArmed = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'archive'
      | 'channelReplies'
      | 'chatTitles'
      | 'chats'
      | 'front'
      | 'grants'
      | 'handoffState'
      | 'mainSession'
      | 'mainTurns'
      | 'queries'
      | 'reconcile'
      | 'records'
      | 'reports'
      | 'siblings'
      | 'views'
      | 'workLevels'
      | 'workPermissions'
      | 'workState'
    >,
  ) {}

  /** Removes a Bot chat when its bound session is deleted or detached externally. */
  async onMainSessionRemoved(sessionId: string): Promise<void> {
    if (!this.core.loaded || this.core.disposed || this.parts.mainSession.isRetiring(sessionId))
      return
    const found = this.parts.chats.findBotChatBySession(sessionId)
    if (!found) {
      const botId = this.parts.chats.botIdOfMainSession(sessionId)
      if (!botId) return
      const bot = this.core.bots.get(botId)
      if (!bot || bot.mainSessionId !== sessionId) return
      this.parts.grants.clearTemporaryGrantsForSession(sessionId)
      this.parts.siblings.siblingBriefs.delete(sessionId)
      this.parts.siblings.siblingOpeningTurns.delete(sessionId)
      this.chatUnreadArmed.delete(sessionId)
      const updated: Bot = { ...bot, mainSessionId: null, updatedAt: this.core.now() }
      this.core.bots.set(botId, updated)
      this.deps.sessions.shownChanged?.(sessionId)
      await this.parts.records.persistBot(botId)
      await this.parts.handoffState.handleMainSessionResetForHandoffs(botId, sessionId)
      const latest = this.core.bots.get(botId)
      if (latest) await this.parts.views.emitBotChanged(latest)
      return
    }
    const { bot, chat } = found
    const botId = bot.id
    const wasDefault = isBotDefaultChat(bot, chat) || bot.mainSessionId === sessionId
    const now = this.core.now()
    this.parts.chatTitles.chatTitleTokens.delete(this.parts.chatTitles.chatTitleKey(botId, chat.id))
    const next = this.parts.chats.withoutChat(bot, chat.id)
    next.updatedAt = now
    if (wasDefault) {
      this.parts.mainSession.invalidateMainSessionOpening(botId)
      this.parts.views.memoryCountCache.delete(botId)
      this.parts.views.memoryCountInFlight.delete(botId)
      this.parts.chats.resetUnattendedRounds(botId, 'delete')
      this.parts.reports.unattendedLimitNoticed.delete(botId)
    }
    const beforeShown = this.parts.front.snapshotShownSessionsForBot(botId)
    for (const [portId, shownId] of this.parts.front.shownBots.entries()) {
      if (shownId === botId && this.parts.front.shownChats.get(portId) === sessionId) {
        this.parts.front.shownChats.delete(portId)
      }
    }
    this.core.bots.set(botId, next)
    this.parts.grants.clearTemporaryGrantsForSession(sessionId)
    this.parts.siblings.forgetBrief(sessionId)
    this.parts.siblings.endOpeningTurn(sessionId)
    this.chatUnreadArmed.delete(sessionId)
    await this.parts.records.persistBot(botId)
    await this.parts.workLevels.lowerRunning()
    if (this.core.disposed || !this.core.bots.has(botId)) return
    this.parts.front.notifyShownSessionsDiff(beforeShown, [sessionId])
    await this.parts.workPermissions.moveChatCardsToMain(botId, sessionId)
    if (this.core.disposed || !this.core.bots.has(botId)) return
    await this.parts.channelReplies.channelReplies.dropChat(botId, sessionId)
    if (this.core.disposed || !this.core.bots.has(botId)) return
    if (wasDefault || this.parts.mainTurns.has(sessionId)) {
      await this.parts.handoffState.handleMainSessionResetForHandoffs(botId, sessionId)
      if (this.core.disposed || !this.core.bots.has(botId)) return
    }
    const latest = this.core.bots.get(botId)
    if (latest) await this.parts.views.emitBotChanged(latest)
  }

  /** Settles active requests as failed if a local work session disappears mid-run, and drops already-ended records. */
  async onLocalSessionRemoved(sessionId: string): Promise<void> {
    if (!this.core.loaded || this.core.disposed) return
    const affected = [...this.core.requests.values()].filter(
      (r) =>
        r.targetHostId === null &&
        r.sessionId === sessionId &&
        r.archivedAt === null &&
        !BOT_TERMINAL_STATUSES.has(r.status),
    )
    const failedNow = new Set(affected.map((r) => r.id))
    for (const request of affected) {
      if (this.core.disposed) return
      await this.parts.reconcile.failMissingWork(request)
    }
    if (this.core.disposed) return
    await this.parts.archive.removeEndedRequestsForSession(null, sessionId, failedNow)
  }

  /** Handles local session status changes emitted by SessionManager. */
  async onLocalSessionUpdate(update: {
    sessionId: string
    status: string
    permissionCount: number
    directPermissionCount?: number
    error?: string | null
    branch?: string | null
    archivedAt?: number | null
    origin?: string
    workPending?: boolean
    lastTurnEndedAt?: number | null
    lastTurnReason?: StopReason | 'failed' | 'limit' | null
    interrupted?: SessionInterrupted | null
    droppedCalls?: string[]
    outsideTurns?: true
  }): Promise<void> {
    if (!this.core.loaded) return
    if (this.parts.queries.awayWorkOf(update.sessionId))
      await this.parts.queries.recallWorkOf(update.sessionId)
    const mainBotId = this.parts.chats.botIdOfMainSession(update.sessionId)
    const chatBotId = mainBotId ? null : this.parts.chats.botIdOfChat(update.sessionId)
    if (chatBotId) {
      await this.onChatSessionUpdate(chatBotId, update)
      return
    }
    if (mainBotId) {
      if (this.parts.mainSession.isRetiring(update.sessionId)) return
      const detached = update.origin !== undefined && update.origin !== 'bot_main'
      const archived = update.archivedAt !== undefined && update.archivedAt !== null
      if (detached) {
        await this.onMainSessionRemoved(update.sessionId)
        return
      }
      if (archived) {
        await this.parts.chats.syncChatArchivedFromSession(update.sessionId)
        return
      }
      const bot = this.core.bots.get(mainBotId)
      if (bot) {
        if (
          update.status === 'running' ||
          update.status === 'starting' ||
          update.status === 'awaiting_permission'
        ) {
          this.parts.mainTurns.arm(update.sessionId)
        }
        // A turn that ends while its subagents still run is not the end of the Bot's answer,
        // unless the active turn itself failed.
        const turnFailure = updateTurnFailureError(update)
        const turnFailed = turnFailure !== null
        const turnEnded =
          update.status === 'failed' ||
          (update.status === 'ready' && (turnFailed || update.workPending !== true))
        const wasArmed = turnEnded && this.parts.mainTurns.isArmed(update.sessionId)
        const endedTurn = turnEnded ? this.parts.mainTurns.end(update.sessionId) : null
        if (turnEnded) this.parts.siblings.siblingOpeningTurns.delete(update.sessionId)
        if (wasArmed && !this.parts.front.isBotInFront(bot)) {
          await this.parts.front.setBotUnread(mainBotId, true, { emit: false })
        }
        await this.parts.views.emitBotChanged(this.core.bots.get(mainBotId) ?? bot)
        if (turnEnded) {
          // Safety net: any work permission woken for this main turn that the Bot neither
          // answered nor escalated is auto-escalated so the work session never stalls.
          const unhandled = [...this.parts.workPermissions.tracked()].filter(
            (item) =>
              item.botId === mainBotId &&
              item.state === 'handling' &&
              item.wakeDispatched &&
              !this.parts.workPermissions.answeringWorkPermissions.has(item.snapshot.requestId) &&
              (item.chatSessionId === null || item.chatSessionId === update.sessionId),
          )
          for (const item of unhandled) {
            await this.parts.workPermissions.escalateTrackedPermission(item, {
              reason: t('session.botWork.autoEscalated'),
            })
          }
          await this.answerEndedTurn(bot, update, endedTurn)
        }
      }
    }

    const request = this.parts.queries.findLatestRequestForSession(null, update.sessionId)
    if (!request) return
    await this.parts.workState.applySessionState(request, update)
  }

  /** Gives the hand-off a chat's ended turn answered its reply. */
  private async answerEndedTurn(
    bot: Bot,
    update: { sessionId: string } & Parameters<typeof updateTurnFailureError>[0],
    turn: MainTurnSlot | null,
  ): Promise<void> {
    if (!turn || turn.kind === 'other') return
    const failure = updateTurnFailureError(update)
    const reply = await this.deps.sessions.readLatestReply(update.sessionId).catch(() => null)
    const status = failure === null ? 'ready' : 'failed'
    const error = failure ?? update.error ?? null
    await this.parts.handoffState.handleMainTurnEndedForHandoff(bot, turn, status, reply, error)
  }

  /**
   * A chat other than the main one changed: archived or detached elsewhere, or its turn ended.
   * Its turns answer only the user, unless one began while the chat was the main one; a channel
   * chat's reply goes back to its channel.
   */
  private async onChatSessionUpdate(
    botId: string,
    update: {
      sessionId: string
      status: string
      permissionCount?: number
      error?: string | null
      archivedAt?: number | null
      origin?: string
      workPending?: boolean
      lastTurnReason?: StopReason | 'failed' | 'limit' | null
    },
  ): Promise<void> {
    const bot = this.core.bots.get(botId)
    const chat = bot ? botChatOfSession(bot, update.sessionId) : null
    if (!bot || !chat) return
    if (this.parts.mainSession.isRetiring(update.sessionId)) return
    const detached = update.origin !== undefined && update.origin !== 'bot_main'
    const archived = update.archivedAt !== undefined && update.archivedAt !== null
    if (detached) {
      await this.onMainSessionRemoved(update.sessionId)
      return
    }
    if (archived) {
      await this.parts.chats.syncChatArchivedFromSession(update.sessionId)
      return
    }
    const turnFailed = updateTurnFailureError(update) !== null
    const turnEnded =
      update.status === 'failed' ||
      (update.status === 'ready' && (turnFailed || update.workPending !== true))
    if (
      update.status === 'running' ||
      update.status === 'starting' ||
      update.status === 'awaiting_permission'
    ) {
      this.chatUnreadArmed.add(update.sessionId)
      if (this.parts.mainTurns.has(update.sessionId)) this.parts.mainTurns.arm(update.sessionId)
    }
    const endedTurn = turnEnded ? this.parts.mainTurns.end(update.sessionId) : null
    if (chat.kind === 'channel') {
      await this.parts.channelReplies.channelReplies.onChatTurn(bot, chat, update, turnEnded)
    }
    if (
      turnEnded &&
      this.chatUnreadArmed.delete(update.sessionId) &&
      !this.parts.front.isBotInFront(bot)
    ) {
      await this.parts.front.setBotUnread(botId, true, { emit: false })
    }
    if (turnEnded) {
      this.parts.siblings.endOpeningTurn(update.sessionId)
      const unhandled = [...this.parts.workPermissions.tracked()].filter(
        (item) =>
          item.botId === botId &&
          item.state === 'handling' &&
          item.wakeDispatched &&
          !this.parts.workPermissions.answeringWorkPermissions.has(item.snapshot.requestId) &&
          item.chatSessionId === update.sessionId,
      )
      for (const item of unhandled) {
        await this.parts.workPermissions.escalateTrackedPermission(item, {
          reason: t('session.botWork.autoEscalated'),
        })
      }
      await this.answerEndedTurn(bot, update, endedTurn)
    }
    await this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? bot)
  }

  dispose(): void {
    this.chatUnreadArmed.clear()
  }
}
