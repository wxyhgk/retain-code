// What the rest of the host asks about Bots and their work: which request a session serves, who may
// see a Bot, and whether work is still running.

import os from 'node:os'
import { widerGrantIndices, effectiveBotRequestLevel, scopeLevelOf } from '@shared/bot-grants'
import {
  type Bot,
  BOT_DESCRIPTION_CHARS,
  BOT_TERMINAL_STATUSES,
  BOT_WORKING_STATUSES,
  type BotCreatedBy,
  type BotGrant,
  type BotMentionTarget,
  botProjectBasename,
  type BotProposerInfo,
  type BotRequest,
  canDeleteBotRequest,
  isBotPrivate,
  normalizeBotCollab,
  normalizeBotProjectPath,
  type BotGrantLevel,
  activeBotGrants,
  type BotRequestSource,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { botDeliveryWaits, hasPendingBotDelivery } from '@shared/bot-delivery'
import { deliveryPassed } from '../delivery'
import type { BotRequestStart } from '../records/calls'
import type { SessionStart } from '../../turn-origin'
import { cutText } from '@shared/whole-text'
import type { PermissionScope } from '@shared/routines'
import type { TurnSender } from '../../sessions/outside-turns'
import { type BotAskedIn, parseAskedIn } from '@shared/bot-channel-roles'

/** Who asked, as far as the levels go by it. */
type Asker = Pick<BotRequestSource, 'access' | 'role' | 'askedIn'>

export class BotQueries {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'hostName' | 'log' | 'platform' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chatCards'
      | 'chats'
      | 'deliveries'
      | 'folderReports'
      | 'handoffState'
      | 'handoffs'
      | 'levels'
      | 'lifecycle'
      | 'records'
      | 'reports'
      | 'targetsUnit'
      | 'views'
      | 'workLevels'
      | 'workState'
    >,
  ) {}

  /**
   * Resets unattended report limits and settles waiting delivery cards in `sessionId` when a real
   * user submits a message in a Bot's chat (or directly inside a visible Bot work session).
   */
  onMainUserMessage(sessionId: string): void {
    const botId = this.parts.chats.botIdOfChat(sessionId)
    if (botId) {
      this.parts.chats.resetUnattendedRounds(botId, 'zero')
      this.parts.reports.unattendedLimitNoticed.delete(botId)
      this.recordBotWork(botId)
      void this.settleWaitingDeliveriesInChat(botId, sessionId).catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Could not settle waiting deliveries for chat ${sessionId}: ${String(error)}`,
        )
      })
      return
    }
    const workReq = this.parts.deliveries.workRequestOf(sessionId)
    if (
      workReq &&
      workReq.archivedAt === null &&
      !workReq.supersededBy &&
      workReq.delivery &&
      botDeliveryWaits(workReq.delivery)
    ) {
      void this.settleWaitingDeliveryRequest(workReq.id).catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Could not settle waiting delivery for work session ${sessionId}: ${String(error)}`,
        )
      })
    }
  }

  /**
   * Marks waiting delivery cards belonging to `chatSessionId` as continued in chat so they stop
   * showing the waiting ring and sidebar attention dot once the user replies via prompt.
   */
  private async settleWaitingDeliveriesInChat(botId: string, chatSessionId: string): Promise<void> {
    if (this.core.disposed) return
    const bot = this.core.bots.get(botId)
    if (!bot) return
    const now = this.core.now()
    const settled: BotRequest[] = []
    for (const req of this.core.requests.values()) {
      if (req.botId !== botId || req.archivedAt !== null || req.supersededBy) continue
      if (!req.delivery || !botDeliveryWaits(req.delivery)) continue
      if (this.parts.chatCards.sessionOf(bot, req) !== chatSessionId) continue
      if (req.delivery.reportedAt > now) continue
      const next = deliveryPassed(req.delivery, now)
      if (next === req.delivery) continue
      req.delivery = next
      req.updatedAt = now
      settled.push(req)
    }
    if (settled.length === 0) return
    await this.parts.records.persistRequests()
    if (this.core.disposed) return
    const latestBot = this.core.bots.get(botId) ?? bot
    for (const req of settled) {
      this.parts.deliveries.syncDeliveryCard(latestBot, req)
      this.parts.views.emitRequest(req)
      void this.parts.deliveries.syncRemoteDelivery(req).catch(() => {})
    }
    await this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? latestBot)
  }

  /** Marks a single work request's waiting delivery card as continued outside the card. */
  private async settleWaitingDeliveryRequest(requestId: string): Promise<void> {
    if (this.core.disposed) return
    const req = this.core.requests.get(requestId)
    if (!req || req.archivedAt !== null || req.supersededBy) return
    if (!req.delivery || !botDeliveryWaits(req.delivery)) return
    const now = this.core.now()
    if (req.delivery.reportedAt > now) return
    const next = deliveryPassed(req.delivery, now)
    if (next === req.delivery) return
    req.delivery = next
    req.updatedAt = now
    await this.parts.records.persistRequests()
    if (this.core.disposed) return
    const bot = this.core.bots.get(req.botId)
    if (bot) this.parts.deliveries.syncDeliveryCard(bot, req)
    this.parts.views.emitRequest(req)
    if (bot) await this.parts.views.emitBotChanged(this.core.bots.get(req.botId) ?? bot)
    void this.parts.deliveries.syncRemoteDelivery(req).catch(() => {})
  }

  /**
   * Records that a Bot performed or received work at `at`: updates `lastWorkAt` and clears any
   * earlier idle-reminder dismissal so the Bot can only be flagged again after another 30 idle days.
   */
  recordBotWork(botId: string, at = this.core.now()): void {
    const current = this.core.bots.get(botId)
    if (!current || at <= 0) return
    const prevWork = current.lastWorkAt
    const hadDismiss = current.idleDismissedAt !== undefined && at > current.idleDismissedAt
    const nextWork = prevWork !== undefined ? Math.max(prevWork, at) : at
    if (!hadDismiss && nextWork === prevWork) return
    const next: Bot = { ...current, lastWorkAt: nextWork }
    if (hadDismiss) delete next.idleDismissedAt
    this.core.bots.set(botId, next)
    // Persist immediately when clearing a dismissal or on first/spaced work so disk stays current
    // without hammering bot.json on back-to-back updates within the same minute.
    if (hadDismiss || prevWork === undefined || nextWork - prevWork >= 60_000) {
      void this.parts.records.persistBot(botId).catch(() => {})
    }
  }

  /**
   * Dismisses the 30-day idle reminder for the named Bots; each stays quiet until it performs new
   * work and goes idle for 30 days again.
   */
  async dismissIdle(botIds: readonly string[]): Promise<{ dismissed: number }> {
    await this.parts.lifecycle.load()
    const now = this.core.now()
    const seen = new Set<string>()
    let dismissed = 0
    for (const botId of botIds) {
      if (seen.has(botId)) continue
      seen.add(botId)
      const current = this.core.bots.get(botId)
      if (!current) continue
      const next: Bot = { ...current, idleDismissedAt: now }
      this.core.bots.set(botId, next)
      await this.parts.records.persistBot(botId)
      await this.parts.views.emitBotChanged(next)
      dismissed++
    }
    return { dismissed }
  }

  /** Refreshes idle-release timers for a request's local work session and owning Bot chat(s). */
  refreshReleaseForRequest(bot: Bot | undefined, request: BotRequest): void {
    if (request.sessionId && request.targetHostId === null) {
      this.deps.sessions.refreshRelease?.(request.sessionId)
    }
    if (!bot) return
    const chatSessionId = this.parts.chats.chatSessionOfRequest(bot, request)
    if (chatSessionId) this.deps.sessions.refreshRelease?.(chatSessionId)
    if (bot.mainSessionId && bot.mainSessionId !== chatSessionId) {
      this.deps.sessions.refreshRelease?.(bot.mainSessionId)
    }
  }

  /** Finds the latest Bot request linked to `(targetHostId, sessionId)`, preferring active records. */
  findLatestRequestForSession(
    targetHostId: string | null,
    sessionId: string,
  ): BotRequest | undefined {
    let best: BotRequest | undefined
    let bestRank = -1
    for (const req of this.core.requests.values()) {
      if (req.targetHostId !== targetHostId || req.sessionId !== sessionId) continue
      const rank =
        req.archivedAt === null && !req.supersededBy && !BOT_TERMINAL_STATUSES.has(req.status)
          ? 3
          : req.archivedAt === null && !req.supersededBy
            ? 2
            : req.archivedAt === null
              ? 1
              : 0
      if (
        !best ||
        rank > bestRank ||
        (rank === bestRank &&
          (req.updatedAt > best.updatedAt ||
            (req.updatedAt === best.updatedAt && req.createdAt >= best.createdAt)))
      ) {
        best = req
        bestRank = rank
      }
    }
    return best
  }

  /** The request a local work session runs, when it is out of memory. */
  awayWorkOf(sessionId: string): string | null {
    const named = this.deps.sessions.botRefOf?.(sessionId)?.requestId
    if (named && this.core.requests.isAway(named)) return named
    return named && this.core.requests.has(named)
      ? null
      : this.core.requests.awayOfSession(sessionId)
  }

  recallWorkOf(sessionId: string): Promise<void> {
    return this.core.requests.recall([this.awayWorkOf(sessionId)])
  }

  /** Where the work a session runs came from, in memory or not, then the work it is part of. */
  workLineOf(sessionId: string): BotRequestStart[] {
    const id = this.findRequestBySession(sessionId)?.id ?? this.awayWorkOf(sessionId)
    return id ? this.core.requests.lineOf(id) : []
  }

  /** Finds a BotRequest owning a local work session, if any. */
  findRequestBySession(sessionId: string): BotRequest | undefined {
    const direct = this.findLatestRequestForSession(null, sessionId)
    if (direct) return direct
    const ref = this.deps.sessions.botRefOf?.(sessionId)
    if (ref?.requestId) return this.core.requests.get(ref.requestId)
    return undefined
  }

  /** Whether an open Bot chat has pending waits beyond already-counted escalated work cards. */
  isOpenChatDirectlyWaiting(
    sessionId: string,
    escalatedChatSessions: ReadonlySet<string>,
    escalatedComputerSessions: ReadonlySet<string>,
  ): boolean {
    if (this.deps.sessions.isChatDirectlyWaiting) {
      return this.deps.sessions.isChatDirectlyWaiting(sessionId)
    }
    if (escalatedComputerSessions.has(sessionId)) return false
    return (
      !escalatedChatSessions.has(sessionId) &&
      this.deps.sessions.isSessionWaiting?.(sessionId) === true
    )
  }

  /** The level of the turn a session runs now for someone who may not do all; null for any other. */
  narrowTurn(sessionId: string | null | undefined): BotGrantLevel | null {
    const turn = sessionId ? this.deps.sessions.turnLevel?.(sessionId) : null
    return turn && turn !== 'own' && turn !== 'full' ? turn : null
  }

  /**
   * How far a session that works on someone else's text may go now, a group's chat, work from one
   * or from a webhook, and what either handed on; null for any other session, and while the owner's
   * own turn runs in a group's chat.
   */
  outsideLevelOf(sessionId: string): BotGrantLevel | null {
    const { origin, botId } = this.parts.handoffs.handoffTrailOf(sessionId)
    const turn = this.deps.sessions.turnLevel?.(sessionId)
    // Someone who may only ask can write into work the owner started, too.
    if (origin !== 'outside') return this.narrowTurn(sessionId)
    if (turn) return turn === 'own' ? null : turn
    const request = this.findRequestBySession(sessionId)
    if (request) return effectiveBotRequestLevel(request)
    return (botId && this.parts.handoffState.activeHandoffOf(sessionId)?.callerLevel) || 'read'
  }

  /** Whether work out of memory came from outside, a group's chat included. */
  isStartOutside(start: BotRequestStart): boolean {
    const bot = this.core.bots.get(start.botId)
    return (
      start.outside ||
      (bot !== undefined && !!this.parts.levels.outsideChatOf(bot, start.sourceSessionId))
    )
  }

  /**
   * What the Bots know of where `sessionId` began: whether it is a channel's chat, the owner's
   * private one included, or work a channel or webhook opened, and the sessions it came from.
   */
  sessionStart(sessionId: string): SessionStart {
    const own = this.parts.chats.findBotChatBySession(sessionId)
    let channel = own?.chat.kind === 'channel'
    const from: string[] = []
    const answering = own ? this.parts.handoffState.activeHandoffOf(sessionId) : undefined
    if (answering) from.push(answering.sourceSessionId)
    const line = this.workLineOf(sessionId)
    // Work whose request is gone no longer tells which chat it came from.
    if (line.length === 0 && this.deps.sessions.botRefOf?.(sessionId)?.role === 'work') {
      channel = true
    }
    for (const start of line) {
      if (start.outside) channel = true
      else if (start.sourceSessionId) from.push(start.sourceSessionId)
      const serving = this.parts.handoffState.handoffServing(start.id)
      if (serving) from.push(serving.sourceSessionId)
    }
    return { channel, from }
  }

  /** The mark of work asked for by a session that has come through a channel by now. */
  channelMark(sessionId: string | null | undefined): Pick<BotRequest, 'fromChannel'> {
    if (!sessionId || !this.deps.sessions.cameThroughChannel?.(sessionId)) return {}
    return { fromChannel: true }
  }

  /**
   * Whether `sessionId` may find `botId` at all: a private Bot only by its own sessions and by the
   * Bots it lists as exceptions. The user's own sessions see every Bot that is not private.
   */
  canSeeBot(sessionId: string, botId: string): boolean {
    const bot = this.core.bots.get(botId)
    if (!bot) return false
    if (!isBotPrivate(bot)) return true
    const own = this.parts.handoffs.handoffTrailOf(sessionId).botId
    if (own === null) return false
    return own === bot.id || normalizeBotCollab(bot.collab).exceptions.includes(own)
  }

  /**
   * Enriches proposed create_bot grants with human display names, marks grants the proposing Bot
   * does not itself hold, and records creation provenance (`createdBy`).
   */
  async enrichCreateProposal(params: {
    sessionId: string
    grants: readonly BotGrant[]
    sessionTitle?: string | null
    requestSnippet?: string | null
    sshServerName?: (serverId: string) => string | undefined
  }): Promise<{ grants: BotGrant[]; proposer: BotProposerInfo }> {
    await this.parts.lifecycle.load()
    const targets = await this.parts.targetsUnit.discoverAllTargets({ allowCached: true })
    const hostById = new Map(targets.map((t) => [t.hostId, t]))
    const localName = this.deps.hostName().trim() || os.hostname()
    const platformOf = (hostId: string | null): Platform =>
      hostById.get(hostId)?.platform ?? (hostId === null ? this.deps.platform : 'linux')

    const grants: BotGrant[] = params.grants.map((grant) => {
      if (grant.kind === 'mcp_tool') return { ...grant }
      if (grant.kind === 'ssh') {
        const alias = grant.name ?? params.sshServerName?.(grant.serverId)
        return alias ? { ...grant, name: alias } : { ...grant }
      }
      const host = hostById.get(grant.hostId)
      const hostName =
        grant.hostName ?? host?.name ?? (grant.hostId === null ? localName : undefined)
      if (grant.kind === 'computer') {
        return { ...grant, ...(hostName ? { hostName } : {}) }
      }
      const platform = platformOf(grant.hostId)
      const want = normalizeBotProjectPath(grant.path, platform)
      const matchedProject = host?.projects.find(
        (p) => normalizeBotProjectPath(p.path, platform) === want,
      )
      const name = grant.name ?? matchedProject?.name ?? botProjectBasename(grant.path, platform)
      return {
        ...grant,
        ...(hostName ? { hostName } : {}),
        ...(name ? { name } : {}),
      }
    })

    const now = this.core.now()
    const request = cutText(params.requestSnippet?.trim() ?? '', BOT_DESCRIPTION_CHARS) || undefined
    const proposerBotId = this.parts.chats.botIdOfChat(params.sessionId)
    const proposerBot = proposerBotId ? this.core.bots.get(proposerBotId) : undefined
    if (proposerBot) {
      const wider = widerGrantIndices(grants, activeBotGrants(proposerBot), platformOf)
      const createdBy: BotCreatedBy = {
        kind: 'bot',
        at: now,
        botId: proposerBot.id,
        botName: proposerBot.name,
        sessionId: params.sessionId,
        ...(request ? { request } : {}),
      }
      return {
        grants,
        proposer: {
          botId: proposerBot.id,
          botName: proposerBot.name,
          avatar: proposerBot.avatar,
          ...(wider.length > 0 ? { widerGrantIndices: wider } : {}),
          createdBy,
        },
      }
    }

    const sessionTitle = cutText(params.sessionTitle?.trim() ?? '', 160) || undefined
    const createdBy: BotCreatedBy = {
      kind: 'session',
      at: now,
      sessionId: params.sessionId,
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(request ? { request } : {}),
    }
    return { grants, proposer: { createdBy } }
  }

  /** Whether work a regular session handed to a Bot is unfinished or its change still waits. */
  hasOpenWorkFrom(sessionId: string): boolean {
    for (const handoffs of [
      this.parts.handoffState.handoffs,
      this.parts.handoffs.settlingHandoffs,
    ]) {
      for (const handoff of handoffs.values()) {
        if (handoff.sourceSessionId === sessionId) return true
      }
    }
    for (const req of this.core.requests.values()) {
      if (req.source.sessionId !== sessionId || (req.source.hostId ?? null) !== null) continue
      if (req.archivedAt !== null || req.supersededBy) continue
      if (!BOT_TERMINAL_STATUSES.has(req.status)) return true
      if (hasPendingBotDelivery(req.delivery)) return true
    }
    return false
  }

  /**
   * Whether `sessionId` is a Bot's main conversation with active dispatched work, outgoing handoffs,
   * or a pending completion report debounce, used by SessionManager to hold the main agent warm
   * across idle release windows until in-flight work settles.
   */
  hasActiveWorkForMainSession(sessionId: string): boolean {
    const botId = this.parts.chats.botIdOfChat(sessionId)
    const bot = botId ? this.core.bots.get(botId) : undefined
    if (!bot) return false
    // A chat stays loaded while the work it handed out runs or waits to report back to it.
    const ofChat = (req: BotRequest) =>
      this.parts.chats.chatSessionOfRequest(bot, req) === sessionId
    const hasPendingReport =
      !bot.paused &&
      this.parts.reports
        .pendingReportsOf(bot.id)
        .some(
          (req) =>
            req.archivedAt === null &&
            !req.supersededBy &&
            req.status !== 'cancelled' &&
            BOT_TERMINAL_STATUSES.has(req.status) &&
            ofChat(req),
        )
    if (hasPendingReport) return true
    if (this.parts.reports.isFlushing(bot.id)) return true
    if (this.parts.reports.hasReportTimer(bot.id) && sessionId === bot.mainSessionId) return true
    for (const reqId of this.parts.workState.readingReplies()) {
      const req = this.core.requests.get(reqId)
      if (
        req &&
        req.botId === bot.id &&
        req.archivedAt === null &&
        !req.supersededBy &&
        req.source.kind !== 'handoff' &&
        ofChat(req)
      ) {
        return true
      }
    }
    for (const handoff of this.parts.handoffState.inFlight()) {
      if (handoff.sourceSessionId === sessionId) return true
    }
    for (const req of this.core.requests.values()) {
      if (req.botId !== bot.id || req.archivedAt !== null || req.supersededBy) continue
      // A job another session handed over answers that session, not a chat.
      if (req.source.kind === 'handoff') continue
      if (BOT_WORKING_STATUSES.has(req.status) && ofChat(req)) return true
    }
    return false
  }

  /**
   * Returns local `bot_work` session IDs whose requests belonged to `sessionId` (either as a Bot
   * chat or as the source of a handoff) and have already reached a terminal state with no report
   * still pending delivery, so continuing or archiving `sessionId` can resolve residual auto
   * `report`/`failed` inbox cards.
   */
  settledWorkSessionsForSession(sessionId: string): string[] {
    const botId = this.parts.chats.botIdOfChat(sessionId)
    const bot = botId ? this.core.bots.get(botId) : undefined
    const pendingByBot = new Map<string, Set<string>>()
    const pendingForBot = (targetBotId: string): Set<string> => {
      let set = pendingByBot.get(targetBotId)
      if (!set) {
        set = new Set(this.parts.reports.pendingReportsOf(targetBotId).map((item) => item.id))
        pendingByBot.set(targetBotId, set)
      }
      return set
    }
    const rootRequestOf = (request: BotRequest): BotRequest => {
      let current = request
      const seen = new Set<string>([current.id])
      while (current.parentRequestId && !seen.has(current.parentRequestId)) {
        const parent = this.core.requests.get(current.parentRequestId)
        if (!parent) break
        seen.add(parent.id)
        current = parent
      }
      return current
    }
    const out = new Set<string>()
    for (const req of this.core.requests.values()) {
      if (req.targetHostId !== null || !req.sessionId) continue
      if (!BOT_TERMINAL_STATUSES.has(req.status)) continue
      if (this.parts.workState.isReadingReply(req.id)) continue
      const root = rootRequestOf(req)
      if (root.source.kind === 'handoff') {
        if (root.source.sessionId !== sessionId || root.source.hostId != null) continue
        if (root.source.handoffId && this.parts.handoffState.isInFlight(root.source.handoffId))
          continue
        if (!BOT_TERMINAL_STATUSES.has(root.status)) continue
        const rootPending = pendingForBot(root.botId)
        if (rootPending.has(req.id) || rootPending.has(root.id)) continue
        out.add(req.sessionId)
        continue
      }
      if (!bot || req.botId !== bot.id) continue
      if (this.parts.chats.chatSessionOfRequest(bot, root) !== sessionId) continue
      const botPending = pendingForBot(bot.id)
      if (botPending.has(req.id) || botPending.has(root.id)) continue
      if (
        root !== req &&
        !BOT_TERMINAL_STATUSES.has(root.status) &&
        !this.parts.folderReports.isReported(req.id)
      ) {
        continue
      }
      out.add(req.sessionId)
    }
    return [...out]
  }

  /**
   * Whether `sessionId` is a local `bot_work` session owned by an active unfinished `BotRequest`
   * (`received`, `running`, or `waiting_user`), used by SessionManager to prevent premature
   * `out of view` idle release before the work finishes or transitions to a terminal state.
   */
  hasActiveRequestForWorkSession(sessionId: string): boolean {
    for (const req of this.core.requests.values()) {
      if (
        req.targetHostId !== null ||
        req.sessionId !== sessionId ||
        req.archivedAt !== null ||
        req.supersededBy
      ) {
        continue
      }
      if (req.status === 'received' || req.status === 'running' || req.status === 'waiting_user') {
        return true
      }
    }
    return false
  }

  /**
   * Whether `sessionId` is linked to any non-superseded local `BotRequest` that has not finished
   * yet (including queued, waiting, approval-pending, or actively delivering work).
   */
  hasUnfinishedRequestForWorkSession(sessionId: string): boolean {
    for (const req of this.core.requests.values()) {
      if (req.targetHostId !== null || req.sessionId !== sessionId || req.supersededBy) {
        continue
      }
      if (!canDeleteBotRequest(req)) return true
    }
    return false
  }

  /**
   * Whether a local `bot_work` session is linked only to superseded `BotRequest` attempts, so
   * plan-limit auto-continuation never wakes an older attempt after a retry replaced it.
   */
  isWorkSessionSuperseded(sessionId: string): boolean {
    let found = false
    for (const req of this.core.requests.values()) {
      if (req.targetHostId !== null || req.sessionId !== sessionId) continue
      found = true
      if (!req.supersededBy) return false
    }
    return found
  }

  /**
   * Whether BotManager already delivers completion reports for `(targetHostId, sessionId)` back
   * to `callerSessionId`, so generic inter-session turn reporting must not fire a duplicate.
   */
  reportsWorkSessionTo(
    targetHostId: string | null,
    sessionId: string,
    callerSessionId: string,
  ): boolean {
    const request = this.findLatestRequestForSession(targetHostId, sessionId)
    if (!request) return false
    if (request.archivedAt !== null || request.parentRequestId) return false
    if (request.source.kind === 'handoff') return false
    if (targetHostId === null && this.deps.sessions.botRefOf) {
      const ref = this.deps.sessions.botRefOf(sessionId)
      if (!ref || ref.role !== 'work' || ref.botId !== request.botId) return false
    }
    const bot = this.core.bots.get(request.botId)
    if (!bot || bot.paused) return false
    return this.parts.chats.chatSessionOfRequest(bot, request) === callerSessionId
  }

  /**
   * Keeps what a follow-up from the chat asked for: one that wants a report always gets it, and one
   * that does not silences only work it reopened, never a report still owed.
   */
  keepFollowUpReport(
    targetHostId: string | null,
    sessionId: string,
    { report, rearmed }: { report: boolean; rearmed: boolean },
  ): void {
    const request = this.findLatestRequestForSession(targetHostId, sessionId)
    if (!request || request.source.kind === 'routine') return
    const source = { ...request.source }
    if (report) delete source.reportPolicy
    else if (rearmed) source.reportPolicy = 'on_error'
    if (source.reportPolicy === request.source.reportPolicy) return
    request.source = source
    void this.parts.records.persistRequests()
  }

  /**
   * Returns the effective Bot work permission ceiling for `(targetHostId, sessionId)` from the
   * Bot dispatch ledger so `get_session` stays consistent with `read_bot_work` locally and across
   * paired hosts (including legacy persisted sessions).
   */
  workPermissionForSession(
    targetHostId: string | null,
    sessionId: string,
  ): {
    level: BotGrantLevel
    scopeLevel: PermissionScope['level']
    requestedMode?: string | null
  } | null {
    const request = this.findLatestRequestForSession(targetHostId, sessionId)
    if (!request) return null
    const level = effectiveBotRequestLevel(request)
    const scopeLevel = level === 'full' ? request.scope.level : scopeLevelOf(level)
    return {
      level,
      scopeLevel,
      ...(request.requestedMode ? { requestedMode: request.requestedMode } : {}),
    }
  }

  /** How far what comes from outside may go in one of the Bots' local sessions now. */
  turnCeiling(sessionId: string, sender: TurnSender | null): BotGrantLevel | null {
    const found = this.parts.chats.findBotChatBySession(sessionId)
    return found
      ? this.parts.workLevels.chatCeiling(found.bot, found.chat, sender)
      : // What work out of memory was granted is not known at once, so it goes no further than reading.
        this.awayWorkOf(sessionId)
        ? 'read'
        : this.parts.workLevels.ceilingOf(sessionId)
  }

  /** How far the turn a group's chat runs now may go: its sender's level, or the owner's own. */
  outsideTurnLevel(sessionId: string): BotGrantLevel {
    const level = this.deps.sessions.turnLevel?.(sessionId)
    return level === 'own' ? 'full' : (level ?? 'read')
  }

  /** Who the turn a group's chat runs now answers, kept with what it asks for; not the owner. */
  askerOfTurn(sessionId: string): Asker {
    const level = this.deps.sessions.turnLevel?.(sessionId)
    if (level === 'own') return {}
    const origin = this.deps.sessions.chatTurn?.(sessionId)?.origin
    const role = origin?.kind === 'channel' ? origin.channel.role : undefined
    const reported = origin?.kind === 'report' ? origin.role : undefined
    const asked = role ?? reported ?? this.deps.sessions.turnRole?.(sessionId)
    let askedIn: BotAskedIn | undefined
    if (origin?.kind === 'report') askedIn = origin.askedIn
    else if (origin?.kind === 'channel') askedIn = parseAskedIn(origin.channel)
    return {
      access: level === 'full' ? 'act' : 'ask',
      ...(asked ? { role: asked } : {}),
      ...(askedIn ? { askedIn } : {}),
    }
  }

  /** Who asked for work, itself or for the work it is part of. */
  askerOf(request: BotRequest): Asker {
    const seen = new Set<string>()
    let cur: BotRequest | undefined = request
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      const { access, role, askedIn }: BotRequestSource = cur.source
      if (access) return { access, ...(role ? { role } : {}), ...(askedIn ? { askedIn } : {}) }
      cur = cur.parentRequestId ? this.core.requests.get(cur.parentRequestId) : undefined
    }
    return {}
  }

  /** Cancels planned limit continuations on local work sessions already superseded before startup. */
  cancelSupersededContinuations(): void {
    if (!this.deps.sessions.cancelContinue) return
    const checked = new Set<string>()
    for (const req of this.core.requests.values()) {
      if (req.targetHostId !== null || !req.sessionId || !req.supersededBy) continue
      if (checked.has(req.sessionId)) continue
      checked.add(req.sessionId)
      if (this.isWorkSessionSuperseded(req.sessionId)) {
        void Promise.resolve(this.deps.sessions.cancelContinue(req.sessionId)).catch(() => {})
      }
    }
  }

  /** Whether a Bot is currently paused. */
  isPaused(botId: string): boolean {
    return this.core.bots.get(botId)?.paused === true
  }

  /** Returns the display name of a loaded Bot without acquiring the manager queue lock. */
  nameOf(botId: string): string | null {
    return this.core.bots.get(botId)?.name ?? null
  }

  /** Finds a Bot by its unique lowercase handle. */
  findByHandle(handle: string): Bot | null {
    const clean = handle.trim().toLowerCase()
    for (const bot of this.core.bots.values()) {
      if (bot.handle === clean) return bot
    }
    return null
  }

  /**
   * 按候选 handle 顺序解析当前会话可见的真实 Bot（遵守私密 Bot 隔离规则并按 Bot ID 去重）。
   */
  async mentionTargetsForSession(
    sessionId: string,
    handles: readonly string[],
  ): Promise<BotMentionTarget[]> {
    if (handles.length === 0) return []
    await this.parts.lifecycle.load()
    const seen = new Set<string>()
    const out: BotMentionTarget[] = []
    for (const handle of handles) {
      const bot = this.findByHandle(handle)
      if (!bot || seen.has(bot.id) || !this.canSeeBot(sessionId, bot.id)) continue
      seen.add(bot.id)
      out.push({
        id: bot.id,
        name: bot.name,
        handle: bot.handle,
        ...(bot.paused ? { paused: true } : {}),
      })
    }
    return out
  }
}
