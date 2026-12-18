// What the rest of the host asks about Bots and their work: which request a session serves, who may
// see a Bot, and whether work is still running.

import os from 'node:os'
import { widerGrantIndices } from '@shared/bot-grants'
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
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

export class BotQueries {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'hostName' | 'platform' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chats'
      | 'folderReports'
      | 'handoffState'
      | 'handoffs'
      | 'levels'
      | 'lifecycle'
      | 'records'
      | 'reports'
      | 'targets'
      | 'views'
      | 'workState'
    >,
  ) {}

  /** Resets unattended report limits when a real user submits a message in a Bot's chat. */
  onMainUserMessage(sessionId: string): void {
    const botId = this.parts.chats.botIdOfChat(sessionId)
    if (!botId) return
    this.parts.reports.unattendedRounds.set(botId, 0)
    this.parts.reports.unattendedLimitNoticed.delete(botId)
    this.recordBotWork(botId)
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
    if (escalatedComputerSessions.has(sessionId)) return false
    if (this.deps.sessions.isChatDirectlyWaiting) {
      return this.deps.sessions.isChatDirectlyWaiting(sessionId)
    }
    return (
      !escalatedChatSessions.has(sessionId) &&
      this.deps.sessions.isSessionWaiting?.(sessionId) === true
    )
  }

  /** Whether a session is a group chat or work handed out from one, which no other Bot is handed. */
  isSessionFromOutsideChat(sessionId: string): boolean {
    for (const bot of this.core.bots.values()) {
      if (this.parts.levels.outsideChatOf(bot, sessionId)) return true
    }
    const seen = new Set<string>()
    let request = this.findRequestBySession(sessionId)
    while (request && !seen.has(request.id)) {
      seen.add(request.id)
      const bot = this.core.bots.get(request.botId)
      if (bot && this.parts.levels.outsideChatOf(bot, request.source.sessionId)) return true
      request = request.parentRequestId
        ? this.core.requests.get(request.parentRequestId)
        : undefined
    }
    return false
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
    const targets = await this.parts.targets.discoverAllTargets({ allowCached: true })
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
    const request = params.requestSnippet?.trim().slice(0, BOT_DESCRIPTION_CHARS) || undefined
    const proposerBotId = this.parts.chats.botIdOfChat(params.sessionId)
    const proposerBot = proposerBotId ? this.core.bots.get(proposerBotId) : undefined
    if (proposerBot) {
      const wider = widerGrantIndices(grants, proposerBot.grants, platformOf)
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

    const sessionTitle = params.sessionTitle?.trim().slice(0, 160) || undefined
    const createdBy: BotCreatedBy = {
      kind: 'session',
      at: now,
      sessionId: params.sessionId,
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(request ? { request } : {}),
    }
    return { grants, proposer: { createdBy } }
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
      (this.parts.reports.pendingReports.get(bot.id) ?? []).some(
        (req) =>
          req.archivedAt === null &&
          !req.supersededBy &&
          req.status !== 'cancelled' &&
          BOT_TERMINAL_STATUSES.has(req.status) &&
          ofChat(req),
      )
    if (hasPendingReport) return true
    if ((this.parts.reports.flushingReports.get(bot.id) ?? 0) > 0) return true
    if (this.parts.reports.reportTimers.has(bot.id) && sessionId === bot.mainSessionId) return true
    for (const reqId of this.parts.workState.readingWorkReply) {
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
    for (const handoff of this.parts.handoffState.handoffs.values()) {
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
        set = new Set(
          (this.parts.reports.pendingReports.get(targetBotId) ?? []).map((item) => item.id),
        )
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
      if (this.parts.workState.readingWorkReply.has(req.id)) continue
      const root = rootRequestOf(req)
      if (root.source.kind === 'handoff') {
        if (root.source.sessionId !== sessionId || root.source.hostId != null) continue
        if (root.source.handoffId && this.parts.handoffState.handoffs.has(root.source.handoffId))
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
        !this.parts.folderReports.folderReported.has(req.id)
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
