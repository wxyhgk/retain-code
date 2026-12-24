// Messages sent into a Bot's work sessions, and the replies read from them.

import { type BotRequest, levelOfTurnAccess } from '@shared/bots'
import type { FromSession } from '@shared/thread'
import { HostError, notFound } from '../../errors'
import type { ToolDelivery } from '../../session-tools'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import { hostOutdated } from '../webhook-fields'
import { parseRemoteToolDelivery } from '../remote-work'
import type { BotRequestReworkSnapshot } from '../manager-state'

export class BotWorkMessages {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chatTitles'
      | 'deliveries'
      | 'handoffState'
      | 'lifecycle'
      | 'reconcile'
      | 'records'
      | 'rework'
      | 'targets'
      | 'views'
      | 'workState'
    >,
  ) {}

  /** Sends follow-up instructions to a running or completed Bot work session. */
  async sendToWorkSession(
    requestId: string,
    text: string,
    options: { from?: FromSession; now?: boolean } = {},
  ): Promise<BotRequest> {
    const { request } = await this.deliverToWorkSession(requestId, text, options)
    return request
  }

  async deliverToWorkSession(
    requestId: string,
    text: string,
    options: { from?: FromSession; now?: boolean; useToolChannel?: boolean } = {},
  ): Promise<{ request: BotRequest; delivery: ToolDelivery }> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall([requestId])
    const request = this.core.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    if (!request.sessionId) {
      throw new HostError('conflict', `Request ${requestId} has not started a session yet.`)
    }
    if (request.archivedAt !== null) {
      throw new HostError('conflict', `Request ${requestId} is archived.`)
    }
    const { access, bot: by } = options.from ?? {}
    const asks = (access ? levelOfTurnAccess(access) : by?.level) === 'read'
    if (asks && request.targetHostId !== null && effectiveBotRequestLevel(request) !== 'read') {
      request.askedByOthers = true
      await this.parts.records.persistRequests()
    }
    const snapshot = this.parts.rework.applyReworkRearm(request, { clearArchived: false })
    let delivery: ToolDelivery
    try {
      if (request.targetHostId === null) {
        if ((options.useToolChannel || options.now) && this.deps.sessions.sendFromTool) {
          delivery = await this.deps.sessions.sendFromTool(
            request.sessionId,
            text,
            options.from,
            options.now === true,
          )
        } else {
          await this.deps.sessions.sendMessage(
            request.sessionId,
            [{ type: 'text', text }],
            options.from ? { from: options.from } : undefined,
          )
          delivery = options.now
            ? { delivered: 'queued', reason: 'immediate delivery is unavailable on this host' }
            : { delivered: 'queued' }
        }
      } else {
        const res = await this.parts.targets.callRemote({
          kind: 'send_session',
          hostId: request.targetHostId,
          sessionId: request.sessionId,
          text,
          ...(options.from ? { from: options.from } : {}),
          ...(options.now ? { now: true } : {}),
        })
        if (!res.ok) {
          // Not a conflict: trying again changes nothing until that computer is updated.
          if (res.code === 'outdated') throw hostOutdated(res.message)
          const data = res.code === 'offline' ? { reason: 'host_offline' } : undefined
          throw new HostError('conflict', res.message, data)
        }
        delivery = parseRemoteToolDelivery(res.data, options.now === true)
      }
    } catch (error) {
      if (this.parts.rework.canRollbackReworkRearm(request, snapshot, { clearArchived: false })) {
        this.parts.rework.restoreReworkRearm(request, snapshot)
      }
      throw error
    }
    // The session has the message, so nothing from here on may count as a failure to send it.
    const note = (error: unknown): null => {
      this.deps.log('warn', `Work ${request.id} got a message, not recorded: ${String(error)}`)
      return null
    }
    await this.recordWorkMessage(request, snapshot, note).catch(note)
    return { request, delivery }
  }

  private async recordWorkMessage(
    request: BotRequest,
    snapshot: BotRequestReworkSnapshot,
    note: (error: unknown) => null,
  ): Promise<void> {
    const botBeforeSync = this.core.bots.get(request.botId)
    const titleSync = botBeforeSync
      ? await this.parts.chatTitles.syncChatTitleFromTask(botBeforeSync, request).catch(note)
      : null
    const titledBot = titleSync?.bot ?? botBeforeSync
    if (request.status === 'running') {
      request.updatedAt = this.core.now()
      await this.parts.records.persistRequests().catch(note)
      if (request.delivery !== snapshot.delivery) {
        await this.parts.deliveries.syncRemoteDelivery(request).catch(() => {})
      }
      if (titledBot) this.parts.deliveries.syncMainDispatchCard(titledBot, request)
      this.parts.views.emitRequest(request)
      if (titledBot)
        await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? titledBot)
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
    } else if (titleSync?.rollback && titledBot) {
      await this.parts.views.emitBotChanged(this.core.bots.get(request.botId) ?? titledBot)
    }
  }

  /** Returns the dispatch ledger for a single Bot (used by MCP read_bot_work). */
  async workOf(botId: string): Promise<BotRequest[]> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    await this.parts.reconcile.reconcileLocalActiveWork({ botId, treatMissingAsFailed: false })
    return [...this.core.requests.values()]
      .filter((r) => r.botId === botId)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  }

  /**
   * Returns the full latest reply text for one work request owned by `botId`, falling back to a
   * live session read when the ledger has not cached a summary yet.
   */
  async readRequestReply(botId: string, requestId: string): Promise<string | null> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall([requestId])
    const request = this.core.requests.get(requestId)
    if (!request || request.botId !== botId) return null
    if (request.summary !== null) return request.summary
    return this.parts.workState.readWorkReply(request)
  }
}
