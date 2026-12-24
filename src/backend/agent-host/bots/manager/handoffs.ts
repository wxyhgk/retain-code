// Handing a job to a Bot from another session, and the work it starts.

import {
  type BotEntry,
  isOwnerBotSource,
  minGrantLevel,
  effectiveBotRequestLevel,
  grantLevelOfModeRank,
} from '@shared/bot-grants'
import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  type BotGrantLevel,
  botHandoffTitle,
  type BotRequest,
  type BotRequestSource,
  type BotWorkOrigin,
  levelOfTurnAccess,
  botChatCeiling,
  botWebhookCeiling,
  botChannelCeiling,
} from '@shared/bots'
import { HostError, invalidParams } from '../../errors'
import type { ToolDelivery } from '../../session-tools'
import type { BotHandoffRecord, BotChildHandoffOutcome } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps, BotHandoffParams, BotHandoffStarted } from '../manager-deps'
import { cleanText, makeId } from '../chat-text'
import { pluginOfStarter } from '@shared/plugin-caller'
import { cutText } from '@shared/whole-text'
import { BOT_HANDOFF_TEXT_LIMIT } from '@shared/bot-handoff'
import type { UserContent } from '@shared/thread'

/** Who asked, as far as the levels go by it. */
type Asker = Pick<BotRequestSource, 'access' | 'role' | 'askedIn'>

export class BotHandoffs {
  /** Hand-offs from the tools whose work is being started, before it has a request. */
  readonly startingHandoffs = new Set<string>()

  /** Hand-offs currently mid-settlement before their parent wake boundary or summary slot is armed. */
  readonly settlingHandoffs = new Map<string, BotHandoffRecord>()

  /** Settled nested child hand-off outcomes keyed by parent work request ID until it finishes. */
  readonly requestChildHandoffs = new Map<string, BotChildHandoffOutcome[]>()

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
      | 'mainTurns'
      | 'queries'
      | 'queue'
      | 'workMessages'
    >,
  ) {}

  /**
   * Whether a Bot's chat is answering a handed-off turn (never the user's own message), which one
   * that was the default when the turn began may still do.
   */
  isHandoffMainTurn(sessionId: string): boolean {
    return this.parts.mainTurns.handoffOf(sessionId) !== null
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
   * handed to another Bot: none of the Bots on its chain may be handed it again. `botId` is the
   * Bot the session belongs to; null for the user's own sessions.
   */
  handoffTrailOf(sessionId: string): {
    origin: BotWorkOrigin
    chain: string[]
    botId: string | null
  } {
    const chatBotId = this.parts.chats.botIdOfChat(sessionId)
    if (chatBotId) {
      const chatBot = this.core.bots.get(chatBotId)
      if (chatBot && this.parts.levels.outsideChatOf(chatBot, sessionId)) {
        return { origin: 'outside', chain: [chatBotId], botId: chatBotId }
      }
      const handoff = this.parts.handoffState.activeHandoffOf(sessionId)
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
      if (
        this.parts.queue.isRequestFromOutside(request) ||
        this.parts.queries.narrowTurn(sessionId)
      )
        origin = 'outside'
      return { origin, chain: chain ?? [request.botId], botId: request.botId }
    }
    const ref = this.deps.sessions.botRefOf?.(sessionId)
    if (ref?.botId) {
      const kind = ref.sourceKind
      if (
        (kind !== undefined && !isOwnerBotSource(kind) && kind !== 'handoff') ||
        this.parts.queries
          .workLineOf(sessionId)
          .some((start) => this.parts.queries.isStartOutside(start))
      ) {
        return { origin: 'outside', chain: [ref.botId], botId: ref.botId }
      }
      return {
        origin: kind === 'routine' ? 'routine' : 'owner',
        chain: [ref.botId],
        botId: ref.botId,
      }
    }
    // A plugin hands on what the session it works for right now asked for.
    const forOutside =
      pluginOfStarter(sessionId) !== null &&
      this.deps.sessions.turnOrigin?.(sessionId) === 'outside'
    return { origin: forOutside ? 'outside' : 'owner', chain: [], botId: null }
  }

  handoff(params: BotHandoffParams): Promise<BotHandoffStarted>
  handoff(params: BotHandoffParams): Promise<BotHandoffStarted>
  async handoff(params: BotHandoffParams): Promise<BotHandoffStarted> {
    const { bot, trail, requestedMode } = await this.parts.mainSession.admitHandoff(params)
    const outsideLevel = params.allowedByOwner
      ? 'read'
      : this.parts.queries.outsideLevelOf(params.sessionId)
    if (outsideLevel === 'read' && !params.byUser && !params.allowedByOwner) {
      throw new HostError(
        'forbidden',
        'This work came from outside and may only read, so the user has to allow handing it on.',
      )
    }
    const sourceBotId = trail.botId
    const sourceMainBotId = this.parts.chats.botIdOfChat(params.sessionId)
    const sourceWorkRequest = sourceMainBotId
      ? undefined
      : this.parts.queries.findRequestBySession(params.sessionId)
    const sourceMainBot = sourceMainBotId ? this.core.bots.get(sourceMainBotId) : undefined
    const activeMainHandoff = sourceMainBot
      ? this.parts.handoffState.activeHandoffOf(params.sessionId)
      : undefined
    const starterRank = this.parts.levels.safeStarterRank(params.sessionId)
    const ownLevel: BotGrantLevel = sourceMainBot
      ? minGrantLevel(
          this.parts.levels.workspaceBaseLevel(sourceMainBot, params.sessionId),
          activeMainHandoff?.callerLevel ?? null,
        )
      : sourceWorkRequest
        ? effectiveBotRequestLevel(sourceWorkRequest)
        : starterRank !== null
          ? grantLevelOfModeRank(starterRank)
          : await this.parts.levels.pluginLevel(params.sessionId, bot.agentId)
    const callerLevel = minGrantLevel(ownLevel, outsideLevel)
    const sourceRequestId =
      sourceWorkRequest &&
      !BOT_TERMINAL_STATUSES.has(sourceWorkRequest.status) &&
      sourceWorkRequest.archivedAt === null
        ? sourceWorkRequest.id
        : undefined
    const parentHandoffId = activeMainHandoff?.id
    const contentText = params.content
      ? params.content
          .flatMap((block) =>
            block.type === 'text' && block.text.trim() !== '' ? [block.text] : [],
          )
          .join('\n\n')
      : ''
    const extraBlocks = params.content
      ? params.content.filter((block) => block.type !== 'text')
      : []
    const fullText = contentText.trim() !== '' ? contentText : params.text
    if (fullText.trim() === '' && extraBlocks.length === 0) {
      throw invalidParams('Message cannot be empty.')
    }
    const attachmentNames = extraBlocks.flatMap((block) =>
      block.type === 'ref' &&
      block.ref.kind === 'attachment' &&
      block.ref.attachment.name.trim() !== ''
        ? [block.ref.attachment.name.trim()]
        : [],
    )
    const fallbackPrompt =
      attachmentNames.length > 0 ? attachmentNames.join(', ') : 'Attached content'
    const summaryText = params.text.trim() !== '' ? params.text : fullText.trim()
    const displayPrompt = cutText(summaryText || fallbackPrompt, BOT_HANDOFF_TEXT_LIMIT)
    const title = botHandoffTitle(params.title, displayPrompt)
    // An agent's hand-off is a job of its own; only the user's own @handle goes to the main chat.
    if (!params.byUser) {
      return this.handoffToWork(
        bot,
        {
          ...params,
          text: fullText || displayPrompt,
          ...(requestedMode ? { mode: requestedMode } : {}),
        },
        {
          title,
          callerLevel,
          fromBotId: sourceBotId,
          fromChat: sourceMainBotId !== null,
          chain: [...trail.chain, bot.id],
          origin: trail.origin,
          ...(trail.origin === 'outside' && sourceMainBotId
            ? { asker: this.parts.queries.askerOfTurn(params.sessionId) }
            : {}),
          sourceRequestId,
          parentHandoffId,
        },
      )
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
        prompt: displayPrompt,
        title,
        ...(sourceMainBotId ? { fromBot: true as const } : {}),
      }) ?? makeId('req')
    const now = this.core.now()
    const record: BotHandoffRecord = {
      id: makeId('ho'),
      botId: bot.id,
      sourceSessionId: params.sessionId,
      ...(sourceRequestId ? { sourceRequestId } : {}),
      ...(parentHandoffId ? { parentHandoffId } : {}),
      entryId,
      prompt: displayPrompt,
      phase: 'awaiting_main',
      requestIds: [],
      callerLevel,
      fromBotId: sourceBotId,
      title,
      chain: [...trail.chain, bot.id],
      origin: trail.origin,
      createdAt: now,
      updatedAt: now,
    }
    this.parts.handoffState.track(record)
    await this.parts.handoffState.persistHandoffs()
    await this.parts.handoffState.emitHandoffBots(record)
    const forwardedBody =
      fullText.trim() !== ''
        ? fullText
        : attachmentNames.length > 0
          ? `Attached: ${attachmentNames.join(', ')}`
          : 'See attached content.'
    const forwarded = this.handoffPrompt(record, { ...params, text: forwardedBody })
    const forwardedContent: UserContent[] | undefined =
      extraBlocks.length > 0 || params.content !== undefined
        ? [{ type: 'text', text: forwarded }, ...extraBlocks]
        : undefined
    this.parts.mainTurns.enqueue(botSessionId, {
      kind: 'handoff_initial',
      handoffId: record.id,
    })
    try {
      await this.parts.mainSession.sendMainInternal(
        {
          botId: bot.id,
          text: forwarded,
          ...(forwardedContent ? { content: forwardedContent } : {}),
          sourceSessionId: params.sessionId,
          sourceHostId: null,
        },
        { trackAsOther: false, into: botSessionId },
      )
    } catch (error) {
      this.parts.mainTurns.removeHandoff(record.id)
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
    params: { sessionId: string; text: string; contextSummary?: string; mode?: string },
    job: {
      title: string
      callerLevel: BotGrantLevel
      fromBotId: string | null
      fromChat: boolean
      chain: string[]
      origin: BotWorkOrigin
      /** Who asked in the group's chat that hands it on. */
      asker?: Asker
      sourceRequestId?: string
      parentHandoffId?: string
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
      ...(job.sourceRequestId ? { sourceRequestId: job.sourceRequestId } : {}),
      ...(job.parentHandoffId ? { parentHandoffId: job.parentHandoffId } : {}),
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
    this.parts.handoffState.track(record)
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
        ...(params.mode ? { mode: params.mode } : {}),
        workspace: true,
        source: {
          kind: 'handoff',
          sessionId: params.sessionId,
          hostId: null,
          handoffId: record.id,
          ...(job.asker ?? {}),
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
    return this.parts.handoffState.handoffOf(source.handoffId)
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
    const record = [...this.parts.handoffState.inFlight()].find(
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
  entryOf(
    bot: Bot,
    source: BotRequestSource | undefined,
    fromMain: boolean,
    parent?: BotRequest,
  ): BotEntry {
    const outside = this.parts.levels.outsideChatOf(bot, source?.sessionId)
    if (outside) {
      const asked = source?.access
        ? levelOfTurnAccess(source.access)
        : this.parts.queries.outsideTurnLevel(source!.sessionId!)
      return { kind: 'external', maxLevel: minGrantLevel(asked, botChatCeiling(bot, outside)) }
    }
    if (fromMain) {
      const slot = this.parts.handoffState.mainTurnOf(bot, source)
      const handoff =
        slot && slot.kind !== 'other'
          ? this.parts.handoffState.handoffOf(slot.handoffId)
          : undefined
      if (handoff?.callerLevel) {
        return { kind: 'handoff', callerLevel: handoff.callerLevel, origin: handoff.origin }
      }
      return { kind: 'owner' }
    }
    if (!source || isOwnerBotSource(source.kind)) return { kind: 'owner' }
    if (source.kind === 'handoff') {
      const handoff = this.handoffOfSource(source)
      return {
        kind: 'handoff',
        callerLevel: handoff?.callerLevel ?? 'read',
        ...(handoff?.origin ? { origin: handoff.origin } : {}),
      }
    }
    if (source.kind === 'webhook') {
      const hook = bot.webhooks?.find((item) => item.id === source.webhookId)
      return { kind: 'external', maxLevel: hook ? botWebhookCeiling(bot, hook) : 'read' }
    }
    return {
      kind: 'external',
      maxLevel: source.access
        ? levelOfTurnAccess(source.access)
        : source.channelKey
          ? botChannelCeiling(bot, source.channelKey)
          : parent
            ? effectiveBotRequestLevel(parent)
            : 'read',
    }
  }

  dispose(): void {
    this.settlingHandoffs.clear()
  }
}
