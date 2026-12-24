// What a Bot does when one of its sessions changes or is removed.

import { type Bot, BOT_TERMINAL_STATUSES, botChatOfSession } from '@shared/bots'
import type { SessionInterrupted, StopReason } from '@shared/thread'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { updateTurnFailureError } from './approvals'

export class BotSessionEvents {
  /** Chats other than the main one with a turn running, which marks the Bot unread at its end. */
  private readonly chatUnreadArmed = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'archive'
      | 'channelReplies'
      | 'chats'
      | 'front'
      | 'grants'
      | 'handoffState'
      | 'mainSession'
      | 'queries'
      | 'reconcile'
      | 'records'
      | 'reports'
      | 'siblings'
      | 'views'
      | 'workPermissions'
      | 'workState'
    >,
  ) {}

  /** Clears a Bot's mainSessionId when its main conversation is deleted, archived, or detached externally. */
  async onMainSessionRemoved(sessionId: string): Promise<void> {
    if (!this.core.loaded || this.core.disposed || this.parts.mainSession.isRetiring(sessionId))
      return
    const botId = this.parts.chats.botIdOfMainSession(sessionId)
    if (!botId) return
    const bot = this.core.bots.get(botId)
    if (!bot || bot.mainSessionId !== sessionId) return
    this.parts.grants.clearTemporaryGrantsForSession(sessionId)
    this.parts.siblings.forgetBrief(sessionId)
    this.parts.siblings.endOpeningTurn(sessionId)
    const updated: Bot = { ...bot, mainSessionId: null, updatedAt: this.core.now() }
    this.core.bots.set(botId, updated)
    this.deps.sessions.shownChanged?.(sessionId)
    await this.parts.records.persistBot(botId)
    await this.parts.handoffState.handleMainSessionResetForHandoffs(botId)
    await this.parts.views.emitBotChanged(updated)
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
  }): Promise<void> {
    if (!this.core.loaded) return
    const mainBotId = this.parts.chats.botIdOfMainSession(update.sessionId)
    const chatBotId = mainBotId ? null : this.parts.chats.botIdOfChat(update.sessionId)
    if (chatBotId) {
      await this.onChatSessionUpdate(chatBotId, update)
      return
    }
    if (mainBotId) {
      if (
        !this.parts.mainSession.isRetiring(update.sessionId) &&
        ((update.archivedAt !== undefined && update.archivedAt !== null) ||
          (update.origin !== undefined && update.origin !== 'bot_main'))
      ) {
        await this.onMainSessionRemoved(update.sessionId)
        return
      }
      const bot = this.core.bots.get(mainBotId)
      if (bot) {
        if (
          update.status === 'running' ||
          update.status === 'starting' ||
          update.status === 'awaiting_permission'
        ) {
          this.parts.reports.armMainTurn(mainBotId)
        }
        // A turn that ends while its subagents still run is not the end of the Bot's answer,
        // unless the active turn itself failed.
        const turnFailure = updateTurnFailureError(update)
        const turnFailed = turnFailure !== null
        const turnEnded =
          update.status === 'failed' ||
          (update.status === 'ready' && (turnFailed || update.workPending !== true))
        const wasArmed = turnEnded && this.parts.reports.isMainTurnArmed(mainBotId)
        const endedTurn = wasArmed ? this.parts.reports.shiftMainTurn(mainBotId) : null
        if (turnEnded) {
          this.parts.siblings.endOpeningTurn(update.sessionId)
          if (this.parts.reports.hasQueuedMainTurns(mainBotId)) {
            this.parts.reports.armMainTurn(mainBotId)
          } else {
            this.parts.reports.disarmMainTurn(mainBotId)
          }
        }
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
              (item.chatSessionId === null || item.chatSessionId === update.sessionId),
          )
          for (const item of unhandled) {
            await this.parts.workPermissions.escalateTrackedPermission(item, {
              reason: t('session.botWork.autoEscalated'),
            })
          }
          const needsReply = endedTurn !== null && endedTurn.kind !== 'other'
          const reply = needsReply
            ? await this.deps.sessions.readLatestReply(update.sessionId).catch(() => null)
            : null

          if (endedTurn && endedTurn.kind !== 'other') {
            await this.parts.handoffState.handleMainTurnEndedForHandoff(
              bot,
              endedTurn,
              turnFailed ? 'failed' : 'ready',
              reply,
              turnFailure ?? update.error ?? null,
            )
          }
        }
      }
    }

    const request = this.parts.queries.findLatestRequestForSession(null, update.sessionId)
    if (!request) return
    await this.parts.workState.applySessionState(request, update)
  }

  /**
   * A chat other than the main one changed: archived or detached elsewhere, or its turn ended.
   * Its own turns answer only the user, so no hand-off waits on them; a channel chat's reply goes
   * back to its channel.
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
    if (detached || archived) {
      const next = detached
        ? this.parts.chats.withoutChat(bot, chat.id)
        : this.parts.chats.withChat(bot, { ...chat, archived: true, updatedAt: this.core.now() })
      this.core.bots.set(botId, next)
      this.parts.grants.clearTemporaryGrantsForSession(update.sessionId)
      this.parts.siblings.endOpeningTurn(update.sessionId)
      if (detached) this.parts.siblings.forgetBrief(update.sessionId)
      this.chatUnreadArmed.delete(update.sessionId)
      await this.parts.records.persistBot(botId)
      await this.parts.workPermissions.moveChatCardsToMain(botId, update.sessionId)
      await this.parts.channelReplies.dropChannelReplies(botId, update.sessionId)
      await this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? next)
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
    }
    if (chat.kind === 'channel')
      await this.parts.channelReplies.onChannelChatTurn(bot, chat, update, turnEnded)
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
          item.chatSessionId === update.sessionId,
      )
      for (const item of unhandled) {
        await this.parts.workPermissions.escalateTrackedPermission(item, {
          reason: t('session.botWork.autoEscalated'),
        })
      }
    }
    await this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? bot)
  }

  dispose(): void {
    this.chatUnreadArmed.clear()
  }
}
