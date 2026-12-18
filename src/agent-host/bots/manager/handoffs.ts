// Handing a job to a Bot from another session, and the work it starts.

import {
  type BotEntry,
  callerLevelOfRank,
  grantLevelOfScope,
  isOwnerBotSource,
} from '@shared/bot-grants'
import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  type BotGrantLevel,
  botHandoffTitle,
  type BotRequest,
  type BotRequestSource,
  type BotRequestStatus,
  type BotWorkOrigin,
  normalizeBotCollab,
} from '@shared/bots'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import type { ToolDelivery } from '../../session-tools'
import type { BotHandoffRecord } from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { cleanText, makeId } from './helpers'
import type { BotParts } from './parts'

export interface BotHandoffParams {
  botId: string
  sessionId: string
  text: string
  contextSummary?: string
  title?: string
  /** The user's own @handle, which goes to the main chat; an agent's hand-off is a job of its own. */
  byUser?: boolean
}

export interface BotHandoffStarted {
  /** The session the job runs in, or null while it waits in the Bot's queue. */
  botSessionId: string | null
  entryId: string
  requestId?: string
  status?: BotRequestStatus
}

export class BotHandoffs {
  /** Hand-offs from the tools whose work is being started, before it has a request. */
  private readonly startingHandoffs = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chats'
      | 'dispatch'
      | 'handoffState'
      | 'levels'
      | 'lifecycle'
      | 'mainSession'
      | 'queries'
      | 'queue'
      | 'reports'
      | 'workMessages'
    >,
  ) {}

  /**
   * Whether `sessionId` is a Bot's main chat currently answering a handed-off turn (never the
   * user's own message).
   */
  isHandoffMainTurn(sessionId: string): boolean {
    const botId = this.parts.chats.botIdOfMainSession(sessionId)
    if (!botId) return false
    const slot = this.parts.reports.activeMainTurn(botId)
    return slot !== null && slot.kind !== 'other'
  }

  /**
   * Whether a BotRequest (or any ancestor via `parentRequestId`) originated from a cross-Bot
   * `handoffToWork` job (`source.kind === 'handoff'`), which runs isolated from the receiving
   * Bot's main conversation.
   */
  isWorkHandoffRequest(request: BotRequest | undefined): boolean {
    const seen = new Set<string>()
    let cur = request
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (cur.source.kind === 'handoff') return true
      cur = cur.parentRequestId ? this.core.requests.get(cur.parentRequestId) : undefined
    }
    return false
  }

  /**
   * Where the work `sessionId` runs began and the Bots it passed through, for whether it may be
   * handed to another Bot: work from outside never may, and none of the Bots on its chain may be
   * handed it again. `botId` is the Bot the session belongs to; null for the user's own sessions.
   */
  handoffTrailOf(sessionId: string): {
    origin: BotWorkOrigin
    chain: string[]
    botId: string | null
  } {
    const chatBotId = this.parts.chats.botIdOfChat(sessionId)
    if (this.parts.queries.isSessionFromOutsideChat(sessionId)) {
      return { origin: 'outside', chain: chatBotId ? [chatBotId] : [], botId: chatBotId }
    }
    if (chatBotId) {
      const handoff = this.parts.handoffState.activeHandoffOfMain(chatBotId, sessionId)
      if (handoff) return { origin: handoff.origin, chain: [...handoff.chain], botId: chatBotId }
      return { origin: 'owner', chain: [chatBotId], botId: chatBotId }
    }
    const request = this.parts.queries.findRequestBySession(sessionId)
    if (request) {
      const seen = new Set<string>()
      let origin: BotWorkOrigin = 'owner'
      let chain: string[] | null = null
      for (
        let cur: BotRequest | undefined = request;
        cur && !seen.has(cur.id);
        cur = cur.parentRequestId ? this.core.requests.get(cur.parentRequestId) : undefined
      ) {
        seen.add(cur.id)
        if (!isOwnerBotSource(cur.source.kind) && cur.source.kind !== 'handoff') {
          return { origin: 'outside', chain: [request.botId], botId: request.botId }
        }
        if (cur.source.kind === 'routine') origin = 'routine'
        if (!chain && cur.handoffChain) {
          chain = [...cur.handoffChain]
          if (cur.handoffOrigin === 'routine') origin = 'routine'
        }
        if (!chain) {
          const record = this.parts.handoffState.handoffServing(cur.id)
          if (record) {
            chain = [...record.chain]
            if (record.origin === 'routine') origin = 'routine'
          }
        }
      }
      return { origin, chain: chain ?? [request.botId], botId: request.botId }
    }
    const ref = this.deps.sessions.botRefOf?.(sessionId)
    if (ref?.botId) {
      const kind = ref.sourceKind
      if (kind !== undefined && !isOwnerBotSource(kind) && kind !== 'handoff') {
        return { origin: 'outside', chain: [ref.botId], botId: ref.botId }
      }
      return {
        origin: kind === 'routine' ? 'routine' : 'owner',
        chain: [ref.botId],
        botId: ref.botId,
      }
    }
    return { origin: 'owner', chain: [], botId: null }
  }

  /**
   * Hands one job to a Bot, from one of the user's own sessions, a Bot's chat or a Bot's work
   * session; only that job's answer comes back. Work from outside is never handed on, and a job is
   * never handed back to a Bot already on its chain. `byUser` marks the user's own `@handle` in a
   * composer, which reaches a private Bot; an agent's call does not.
   */
  handoff(params: BotHandoffParams & { byUser: true }): Promise<{
    botSessionId: string
    entryId: string
  }>
  handoff(params: BotHandoffParams): Promise<BotHandoffStarted>
  async handoff(params: BotHandoffParams): Promise<BotHandoffStarted> {
    await this.parts.lifecycle.load()
    const found = this.core.bots.get(params.botId)
    if (!found) throw notFound(`Bot ${params.botId} not found`)
    if (!params.byUser && !this.parts.queries.canSeeBot(params.sessionId, found.id)) {
      throw notFound(`Bot ${params.botId} not found`)
    }
    const bot = found
    const sourceMainBotId = this.parts.chats.botIdOfChat(params.sessionId)
    const sourceWorkRequest = sourceMainBotId
      ? undefined
      : this.parts.queries.findRequestBySession(params.sessionId)
    const trail = this.handoffTrailOf(params.sessionId)
    const sourceBotId = trail.botId
    if (sourceBotId === bot.id) {
      throw new HostError('conflict', 'A Bot cannot hand off work to itself.')
    }
    if (trail.origin === 'outside') {
      throw new HostError(
        'forbidden',
        this.parts.queries.isSessionFromOutsideChat(params.sessionId)
          ? t('bot.channel.noHandoffFromGroup')
          : 'This work came from outside (a group chat, a comment, an email or a webhook), so it ' +
              'cannot be handed to any Bot. Do it here, or tell the user.',
      )
    }
    if (trail.chain.includes(bot.id)) {
      const names = trail.chain.map((id) => this.core.bots.get(id)?.name ?? id).join(' → ')
      throw new HostError(
        'forbidden',
        `${bot.name} is already on this job's chain (${names}), so it cannot be handed back to ` +
          'it. Finish it here, or hand it to a Bot not on the chain.',
      )
    }
    const collab = normalizeBotCollab(bot.collab)
    if (sourceBotId !== null) {
      // A private Bot takes work only from its exceptions, which its switch does not govern.
      if (collab.private) {
        const allowed = collab.exceptions.includes(sourceBotId) && trail.origin === 'owner'
        if (!allowed) throw notFound(`Bot ${params.botId} not found`)
      } else if (!collab.acceptHandoffs) {
        throw new HostError(
          'forbidden',
          `${bot.name} does not take work from other Bots; the user turned that off in its ` +
            'settings. Do it here, or tell the user.',
        )
      }
    }
    if (!params.byUser && bot.paused) {
      throw new HostError(
        'conflict',
        `${bot.name} is paused and takes no new work. Do it here, or tell the user.`,
      )
    }
    // A Bot whose line is full takes no more work, from another Bot or session alike.
    this.parts.queue.assertQueueRoom(bot)
    const sourceMainBot = sourceMainBotId ? this.core.bots.get(sourceMainBotId) : undefined
    const callerLevel: BotGrantLevel = sourceMainBot
      ? this.parts.levels.workspaceBaseLevel(sourceMainBot, params.sessionId)
      : sourceWorkRequest
        ? (sourceWorkRequest.level ?? grantLevelOfScope(sourceWorkRequest.scope.level))
        : callerLevelOfRank(this.parts.levels.safeStarterRank(params.sessionId))
    const title = botHandoffTitle(params.title, params.text)
    // An agent's hand-off is a job of its own; only the user's own @handle goes to the main chat.
    if (!params.byUser) {
      return this.handoffToWork(bot, params, {
        title,
        callerLevel,
        fromBotId: sourceBotId,
        fromChat: sourceMainBotId !== null,
        chain: [...trail.chain, bot.id],
        origin: trail.origin === 'routine' ? 'routine' : 'owner',
      })
    }
    // A chat this hand-off opens is named for the job, as its notices are.
    const botSessionId = await this.parts.mainSession.ensureMainSession(bot.id, title, {
      autoTitle: false,
    })
    const entryId =
      this.deps.sessions.addHandoffEntry(params.sessionId, {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        botSessionId,
        prompt: params.text,
        title,
        ...(sourceMainBotId ? { fromBot: true as const } : {}),
      }) ?? makeId('req')
    const now = this.core.now()
    const record: BotHandoffRecord = {
      id: makeId('ho'),
      botId: bot.id,
      sourceSessionId: params.sessionId,
      entryId,
      prompt: params.text,
      phase: 'awaiting_main',
      requestIds: [],
      callerLevel,
      fromBotId: sourceBotId,
      title,
      chain: [...trail.chain, bot.id],
      origin: trail.origin === 'routine' ? 'routine' : 'owner',
      createdAt: now,
      updatedAt: now,
    }
    this.parts.handoffState.handoffs.set(record.id, record)
    await this.parts.handoffState.persistHandoffs()
    await this.parts.handoffState.emitHandoffBots(record)
    const forwarded = this.handoffPrompt(record, params)
    this.parts.reports.enqueueMainTurn(bot.id, botSessionId, {
      kind: 'handoff_initial',
      handoffId: record.id,
    })
    try {
      await this.parts.mainSession.sendMainInternal(
        {
          botId: bot.id,
          text: forwarded,
          sourceSessionId: params.sessionId,
          sourceHostId: null,
        },
        { trackAsOther: false },
      )
    } catch (error) {
      this.parts.reports.removeHandoffFromMainQueue(bot.id, record.id)
      const message = error instanceof Error ? error.message : String(error)
      // The caller sees the error itself; nothing to report back.
      await this.parts.handoffState.settleHandoff(record, 'failed', message, true, false)
      throw error
    }
    return { botSessionId, entryId }
  }

  /**
   * Starts a job an agent handed over through the tools as work of its own in the Bot's space, so
   * it never runs in the Bot's main chat: it lists in the Bot's Tasks as handed in, and only its
   * answer goes back to the session that handed it. Work that cannot start fails the call.
   */
  private async handoffToWork(
    bot: Bot,
    params: { sessionId: string; text: string; contextSummary?: string },
    job: {
      title: string
      callerLevel: BotGrantLevel
      fromBotId: string | null
      fromChat: boolean
      chain: string[]
      origin: 'owner' | 'routine'
    },
  ): Promise<BotHandoffStarted> {
    const entryId =
      this.deps.sessions.addHandoffEntry(params.sessionId, {
        botId: bot.id,
        botName: bot.name,
        botHandle: bot.handle,
        botSessionId: null,
        prompt: params.text,
        title: job.title,
        ...(job.fromChat ? { fromBot: true as const } : {}),
      }) ?? makeId('req')
    const now = this.core.now()
    const record: BotHandoffRecord = {
      id: makeId('ho'),
      botId: bot.id,
      sourceSessionId: params.sessionId,
      entryId,
      prompt: params.text,
      phase: 'waiting_requests',
      requestIds: [],
      callerLevel: job.callerLevel,
      fromBotId: job.fromBotId,
      title: job.title,
      chain: job.chain,
      origin: job.origin,
      createdAt: now,
      updatedAt: now,
    }
    this.parts.handoffState.handoffs.set(record.id, record)
    this.startingHandoffs.add(record.id)
    // Who handed it, for the Bot's Tasks when no Bot did: the session's title, shown only.
    const senderLabel =
      job.fromBotId === null ? cleanText(this.deps.sessions.sessionTitle?.(params.sessionId)) : null
    let request: BotRequest
    try {
      await this.parts.handoffState.persistHandoffs()
      await this.parts.handoffState.emitHandoffBots(record)
      request = await this.parts.dispatch.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        title: job.title,
        prompt: this.handoffPrompt(record, params),
        workspace: true,
        source: {
          kind: 'handoff',
          sessionId: params.sessionId,
          hostId: null,
          handoffId: record.id,
          ...(senderLabel ? { senderLabel } : {}),
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // The caller sees the error itself; nothing to report back.
      await this.parts.handoffState.settleHandoff(record, 'failed', message, true, false)
      throw error
    } finally {
      this.startingHandoffs.delete(record.id)
    }
    if (BOT_TERMINAL_STATUSES.has(request.status)) {
      const message = cleanText(request.error) ?? 'The work did not start.'
      await this.parts.handoffState.settleHandoff(record, 'failed', message, true, false)
      throw new HostError('conflict', `${bot.name} could not start the work: ${message}`)
    }
    return {
      botSessionId: request.sessionId,
      entryId,
      requestId: request.id,
      status: request.status,
    }
  }

  /** Whether a hand-off runs as work of its own rather than in the receiving Bot's main chat. */
  isWorkHandoff(record: BotHandoffRecord): boolean {
    return record.requestId !== undefined || this.startingHandoffs.has(record.id)
  }

  /** The hand-off in flight a request's source says it serves. */
  handoffOfSource(source: BotRequestSource | undefined): BotHandoffRecord | undefined {
    if (source?.kind !== 'handoff' || !source.handoffId) return undefined
    return this.parts.handoffState.handoffs.get(source.handoffId)
  }

  /** Ties a hand-off to the work request it runs as. */
  linkWorkHandoff(record: BotHandoffRecord, requestId: string): BotHandoffRecord {
    record.requestIds = [requestId]
    record.requestId = requestId
    record.updatedAt = this.core.now()
    return record
  }

  /**
   * Sends a follow-up for a job handed over through the tools to the session it runs in, while
   * that job is open; only the session that handed it may. Null when `targetSessionId` runs no job
   * the caller handed over, so the message goes the ordinary way.
   */
  async handoffFollowUp(
    callerSessionId: string,
    targetSessionId: string,
    text: string,
    now = false,
  ): Promise<ToolDelivery | null> {
    await this.parts.lifecycle.load()
    const request = this.parts.queries.findRequestBySession(targetSessionId)
    if (
      !request ||
      request.parentRequestId ||
      request.source.kind !== 'handoff' ||
      request.source.sessionId !== callerSessionId
    ) {
      return null
    }
    const record = [...this.parts.handoffState.handoffs.values()].find(
      (item) => item.requestId === request.id,
    )
    if (!record) {
      const name = this.core.bots.get(request.botId)?.name ?? 'The Bot'
      throw new HostError(
        'conflict',
        `${name} already sent this job's answer back. To ask for more, hand it off again with ` +
          'handoff_to_bot.',
      )
    }
    const { delivery } = await this.parts.workMessages.deliverToWorkSession(request.id, text, {
      from: {
        sessionId: callerSessionId,
        title: this.deps.sessions.sessionTitle?.(callerSessionId) ?? record.title,
        report: false,
      },
      now,
      useToolChannel: true,
    })
    return delivery
  }

  /**
   * What the receiving Bot's main chat is sent for a hand-off: who handed it, the job, and that
   * only its answer and the files it saves for this job go back.
   */
  private handoffPrompt(
    record: BotHandoffRecord,
    params: { sessionId: string; text: string; contextSummary?: string },
  ): string {
    const from = record.fromBotId ? this.core.bots.get(record.fromBotId) : undefined
    const head = from
      ? `[Handed to you by Bot "${from.name}" (@${from.handle}) from session ${params.sessionId} — job: ${record.title}]`
      : `[From session ${params.sessionId}]`
    const others = record.chain.filter((id) => id !== record.botId)
    const chainNames = others.map((id) => this.core.bots.get(id)?.name ?? id)
    const note = [
      'Only your answer to this job goes back to whoever handed it, with the files you save in ' +
        `${this.core.storage.handoffFilesDir(record.botId, record.id)}; they never see your memory, ` +
        'your space or your other chats.',
      ...(chainNames.length > 0
        ? [
            `Bots already on this job's chain, which cannot be handed it again: ${chainNames.join(', ')}.`,
          ]
        : []),
    ].join(' ')
    const body = params.contextSummary
      ? `${params.contextSummary}\n\nUser request:\n${params.text}`
      : params.text
    return `${head}\n${body}\n\n${note}`
  }

  /** Who a dispatch comes from, for its ceiling; a main turn answering a hand-off is that hand-off. */
  entryOf(bot: Bot, source: BotRequestSource | undefined, fromMain: boolean): BotEntry {
    const outside = this.parts.levels.outsideChatOf(bot, source?.sessionId)
    if (outside) {
      const binding = bot.channels?.[outside.channel!.channelKey]
      return { kind: 'external', ...(binding?.maxLevel ? { maxLevel: binding.maxLevel } : {}) }
    }
    if (fromMain) {
      const slot = this.parts.reports.activeMainTurn(bot.id)
      const handoff =
        slot && slot.kind !== 'other'
          ? this.parts.handoffState.handoffs.get(slot.handoffId)
          : undefined
      if (handoff?.callerLevel) return { kind: 'handoff', callerLevel: handoff.callerLevel }
      return { kind: 'owner' }
    }
    if (!source || isOwnerBotSource(source.kind)) return { kind: 'owner' }
    if (source.kind === 'handoff') {
      return { kind: 'handoff', callerLevel: this.handoffOfSource(source)?.callerLevel ?? 'read' }
    }
    if (source.kind === 'webhook') {
      const hook = bot.webhooks?.find((item) => item.id === source.webhookId)
      return { kind: 'external', maxLevel: hook?.maxLevel ?? 'read' }
    }
    const binding = source.channelKey ? bot.channels?.[source.channelKey] : undefined
    return { kind: 'external', ...(binding?.maxLevel ? { maxLevel: binding.maxLevel } : {}) }
  }
}
