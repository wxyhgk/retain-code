// Computer use requests from Bot work sessions, shown in the Bot's main chat until settled.

import { BOT_TERMINAL_STATUSES, botRequestChatSession } from '@shared/bots'
import type { ComputerApp, ComputerSetupStep } from '@shared/computer-use'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'

export class BotWorkComputer {
  /** Tracked pending local `bot_work` Computer Use cards mirrored into Bot main chats. */
  readonly workComputerRequests = new Map<
    string,
    {
      workSessionId: string
      botId: string
      botRequestId: string
      mainSessionId: string
      entryId: string
      title: string
    }
  >()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chats'
      | 'deliveries'
      | 'handoffState'
      | 'lifecycle'
      | 'mainSession'
      | 'records'
      | 'views'
      | 'workPermissions'
    >,
  ) {}

  /** Escalates a local `bot_work` Computer Use app approval request into the Bot's main conversation. */
  async onWorkComputerAppRequested(info: {
    workSessionId: string
    workSessionTitle: string
    botId: string
    requestId: number
    app: ComputerApp
  }): Promise<void> {
    await this.parts.lifecycle.load()
    const key = `computer_app:${info.requestId}`
    await this.escalateWorkComputerRequest(key, {
      workSessionId: info.workSessionId,
      workSessionTitle: info.workSessionTitle,
      botId: info.botId,
      waitingTitle: info.app.name,
      mirror: (mainSessionId) =>
        this.deps.sessions.mirrorComputerAppToBotMain?.(
          mainSessionId,
          info.requestId,
          info.app,
          info.workSessionId,
          info.workSessionTitle,
        ) ?? Promise.resolve(null),
    })
  }

  /** Escalates a local `bot_work` Computer Use setup request into the Bot's main conversation. */
  async onWorkComputerSetupRequested(info: {
    workSessionId: string
    workSessionTitle: string
    botId: string
    requestId: number
    steps: ComputerSetupStep[]
  }): Promise<void> {
    await this.parts.lifecycle.load()
    const key = `computer_setup:${info.requestId}`
    await this.escalateWorkComputerRequest(key, {
      workSessionId: info.workSessionId,
      workSessionTitle: info.workSessionTitle,
      botId: info.botId,
      waitingTitle: 'Computer Use setup',
      mirror: (mainSessionId) =>
        this.deps.sessions.mirrorComputerSetupToBotMain?.(
          mainSessionId,
          info.requestId,
          info.steps,
          info.workSessionId,
          info.workSessionTitle,
        ) ?? Promise.resolve(null),
    })
  }

  private async escalateWorkComputerRequest(
    key: string,
    params: {
      workSessionId: string
      workSessionTitle: string
      botId: string
      waitingTitle: string
      mirror: (mainSessionId: string) => Promise<string | null>
    },
  ): Promise<void> {
    if (this.workComputerRequests.has(key)) return
    const bot = this.core.bots.get(params.botId)
    if (!bot) return
    const req = [...this.core.requests.values()].find(
      (item) => item.sessionId === params.workSessionId && item.botId === params.botId,
    )
    const preferredChat = req ? botRequestChatSession(bot, req) : null
    let mainSessionId =
      preferredChat && this.parts.chats.openChatOf(bot, preferredChat)
        ? preferredChat
        : bot.mainSessionId
    if (!mainSessionId) {
      try {
        mainSessionId = await this.parts.mainSession.ensureMainSession(bot.id)
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not create main session while escalating computer request ${key}: ${String(error)}`,
        )
        return
      }
    }
    const entryId = await params.mirror(mainSessionId)
    if (!entryId) return
    this.workComputerRequests.set(key, {
      workSessionId: params.workSessionId,
      botId: bot.id,
      botRequestId: req?.id ?? '',
      mainSessionId,
      entryId,
      title: params.waitingTitle,
    })
    if (!req) return
    const prevStatus = req.status
    req.status = 'waiting_user'
    req.waitingTitle = params.waitingTitle
    req.escalatedEntryId = entryId
    req.escalatedSessionId = mainSessionId
    req.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, req)
    this.parts.views.emitRequest(req)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    if (prevStatus !== 'waiting_user') {
      void this.core.channels.notifyWaitingApproval(req)
    }
    if (prevStatus !== req.status) {
      await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: false })
    }
  }

  /** Settles a mirrored local `bot_work` Computer Use escalation and resumes request state. */
  async onWorkComputerRequestSettled(workSessionId: string, key: string): Promise<void> {
    const tracked = this.workComputerRequests.get(key)
    if (!tracked) return
    this.workComputerRequests.delete(key)
    const bot = this.core.bots.get(tracked.botId)
    const req = tracked.botRequestId ? this.core.requests.get(tracked.botRequestId) : undefined
    if (!req) return
    const nextPerm = [...this.parts.workPermissions.tracked()].find(
      (item) => item.workSessionId === workSessionId && item.state === 'escalated',
    )
    const nextComp = [...this.workComputerRequests.values()].find(
      (item) => item.workSessionId === workSessionId,
    )
    let changed = false
    if (nextPerm) {
      req.waitingTitle = nextPerm.waitingTitle
      req.escalatedEntryId = nextPerm.escalatedEntryId
      req.escalatedSessionId = nextPerm.escalatedSessionId
      changed = true
    } else if (nextComp) {
      req.waitingTitle = nextComp.title
      req.escalatedEntryId = nextComp.entryId
      req.escalatedSessionId = nextComp.mainSessionId
      changed = true
    } else {
      if (req.waitingTitle) {
        req.waitingTitle = null
        changed = true
      }
      if (req.escalatedEntryId) {
        req.escalatedEntryId = null
        req.escalatedSessionId = null
        changed = true
      }
      if (
        (req.status === 'waiting_user' || req.status === 'approval_timeout') &&
        !BOT_TERMINAL_STATUSES.has(req.status)
      ) {
        delete req.releasedAt
        req.status = 'running'
        changed = true
      }
    }
    if (changed) {
      req.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      if (bot) {
        this.parts.deliveries.syncMainDispatchCard(bot, req)
        this.parts.views.emitRequest(req)
        await this.parts.views.emitBotChanged(bot)
      } else {
        this.parts.views.emitRequest(req)
      }
    }
  }

  /** The computer use requests shown in the Bots' main chats. */
  asking(): IterableIterator<{
    workSessionId: string
    botId: string
    botRequestId: string
    mainSessionId: string
    entryId: string
    title: string
  }> {
    return this.workComputerRequests.values()
  }
}
