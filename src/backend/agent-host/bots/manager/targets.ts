// The hosts and folders Bot work may run in: discovered from the remote hosts, cached and checked.

import {
  type AuthorizedBotTargetResult,
  type Bot,
  BOT_TERMINAL_STATUSES,
  type BotAuthorizedHost,
  type BotHostTarget,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRemoteEvent,
  type BotTemporaryGrant,
  type BotUnassignedHostIndex,
  type BotWorkSessionState,
  type BotRequest,
} from '@shared/bots'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import type { BotStorage } from '../storage'

export class BotTargets {
  private remoteEventsNeeded = false

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'emit' | 'onRemoteEventsNeeded' | 'remote' | 'sessions'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'archive'
      | 'chats'
      | 'deliveries'
      | 'failures'
      | 'handoffState'
      | 'inbound'
      | 'lifecycle'
      | 'queries'
      | 'queue'
      | 'records'
      | 'reports'
      | 'restarts'
      | 'resumes'
      | 'rework'
      | 'targetsUnit'
      | 'waits'
      | 'workState'
    >,
  ) {}

  /** Whether any remote Bot request is active or unarchived and still needs remote host updates. */
  private needsRemoteEvents(): boolean {
    for (const req of this.core.requests.values()) {
      if (req.targetHostId === null) continue
      if (!BOT_TERMINAL_STATUSES.has(req.status) || req.archivedAt === null) return true
    }
    return false
  }

  syncRemoteEventsNeeded(): void {
    const needed = this.needsRemoteEvents()
    if (needed === this.remoteEventsNeeded) return
    this.remoteEventsNeeded = needed
    this.deps.onRemoteEventsNeeded?.(needed)
  }

  /** The requests a hand-off in flight names, and those still to be reported. */
  pinnedRequests(): Set<string> {
    const pinned = new Set<string>()
    for (const handoff of this.parts.handoffState.handoffs.values()) {
      for (const reqId of handoff.requestIds) pinned.add(reqId)
      if (handoff.sourceRequestId) pinned.add(handoff.sourceRequestId)
    }
    for (const items of this.parts.reports.pendingReports.values())
      for (const { id } of items) pinned.add(id)
    for (const id of this.parts.deliveries.reportingRequests.keys()) pinned.add(id)
    return pinned
  }

  /** What did not read of the Bots' files. */
  get unreadable(): BotStorage['unreadable'] {
    return this.core.storage.unreadable
  }

  /**
   * Lists the local Home Host and paired remote computers with registered projects, agents and load.
   * When `botId` is supplied, restricts the returned hosts and projects to those authorized for that Bot.
   */
  listTargets(
    botId?: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<BotHostTarget[]> {
    return this.parts.targetsUnit.listTargets(botId, sessionId, discoverOptions)
  }

  /**
   * Lists a Bot's authorized targets together with a minimal unassigned paired host index
   * (host name/id/platform/online only -- zero projects, agents or load leaked).
   */
  listTargetsForBot(
    botId: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<{
    bot: Bot
    authorized: BotHostTarget[]
    authorizedHosts: BotAuthorizedHost[]
    unassignedHosts: BotUnassignedHostIndex[]
    temporaryGrants: BotTemporaryGrant[]
  }> {
    return this.parts.targetsUnit.listTargetsForBot(botId, sessionId, discoverOptions)
  }

  /** Checks dispatch authorization without side effects so BotTools can offer JIT authorization. */
  checkDispatchTarget(params: {
    botId: string
    sessionId?: string
    targetHostId: string | null
    projectPath: string
  }): Promise<{ bot: Bot; allTargets: BotHostTarget[]; verdict: AuthorizedBotTargetResult }> {
    return this.parts.targetsUnit.checkDispatchTarget(params)
  }

  async callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer> {
    if (!this.deps.remote) {
      return { ok: false, code: 'offline', message: 'Remote host bridge is unavailable.' }
    }
    try {
      return await this.deps.remote(call)
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Marks active Bot main sessions dirty and notifies clients when this computer is renamed. */
  hostNameChanged(): void {
    for (const bot of this.core.bots.values()) {
      for (const sessionId of this.parts.chats.openChatSessions(bot)) {
        this.deps.sessions.markBotContextDirty?.(sessionId)
      }
    }
    this.deps.emit({ type: 'bot.targetsChanged' })
  }

  /** Handles remote host online/offline, rename, and remote session state events pushed by main. */
  async onRemoteEvent(event: BotRemoteEvent): Promise<void> {
    await this.parts.lifecycle.load()
    if (event.kind === 'host_renamed') {
      const trimmed = event.hostName.trim()
      if (trimmed) {
        this.parts.targetsUnit.remoteTargetsCache = this.parts.targetsUnit.remoteTargetsCache.map(
          (t) => (t.hostId === event.hostId ? { ...t, name: trimmed } : t),
        )
      }
      this.parts.targetsUnit.remoteTargetsEpoch += 1
      this.parts.targetsUnit.remoteTargetsInFlight = null
      this.parts.targetsUnit.remoteTargetsCacheAt = 0
      this.hostNameChanged()
      return
    }
    if (event.kind === 'host_online') {
      this.parts.targetsUnit.remoteTargetsCache = this.parts.targetsUnit.remoteTargetsCache.map(
        (t) =>
          t.hostId === event.hostId
            ? { ...t, online: true, name: event.hostName.trim() || t.name }
            : t,
      )
      this.parts.targetsUnit.remoteTargetsEpoch += 1
      this.parts.targetsUnit.remoteTargetsInFlight = null
      this.parts.targetsUnit.remoteTargetsCacheAt = 0
      await this.parts.resumes.settleCutWork(event.hostId)
      await this.parts.waits.startWaitingFor(event.hostId)
      this.parts.inbound.wakeWaitingMessages()
      return
    }
    if (event.kind === 'host_offline') {
      this.parts.targetsUnit.remoteTargetsCache = this.parts.targetsUnit.remoteTargetsCache.map(
        (t) => (t.hostId === event.hostId ? { ...t, online: false } : t),
      )
      this.parts.targetsUnit.remoteTargetsEpoch += 1
      this.parts.targetsUnit.remoteTargetsInFlight = null
      this.parts.targetsUnit.remoteTargetsCacheAt = 0
      await this.parts.resumes.markCut(event.hostId)
      return
    }
    if (event.kind === 'session_removed') {
      await this.parts.archive.removeEndedRequestsForSession(event.hostId, event.sessionId)
      return
    }
    if (event.kind === 'session_update') {
      const eventState: BotWorkSessionState = {
        status: event.status,
        permissionCount: event.permissionCount,
        error: event.error ?? null,
        lastTurnEndedAt: event.lastTurnEndedAt ?? null,
        ...(event.lastTurnReason !== undefined ? { lastTurnReason: event.lastTurnReason } : {}),
        workPending: event.workPending === true,
        ...(event.archivedAt !== undefined ? { archivedAt: event.archivedAt } : {}),
        ...(event.interrupted !== undefined ? { interrupted: event.interrupted } : {}),
        ...(event.droppedCalls ? { droppedCalls: event.droppedCalls } : {}),
      }
      if (event.botRequestId && this.parts.waits.dispatchingRemote.has(event.botRequestId)) {
        const inFlight = this.core.requests.get(event.botRequestId)
        if (
          inFlight &&
          inFlight.targetHostId === event.hostId &&
          (!event.botId || inFlight.botId === event.botId) &&
          !this.parts.queue.isIgnoredRemoteSession(inFlight, event.sessionId)
        ) {
          this.parts.waits.observedRemoteDispatches.set(event.botRequestId, {
            sessionId: event.sessionId,
            branch: event.branch,
            ...(event.worktree !== undefined ? { worktree: event.worktree } : {}),
            ...(event.baseBranch !== undefined ? { baseBranch: event.baseBranch } : {}),
            ...(event.createdAt !== undefined ? { createdAt: event.createdAt } : {}),
            state: eventState,
            ...(event.deliveryAt !== undefined ? { deliveryAt: event.deliveryAt } : {}),
          })
        }
        return
      }
      if (event.botRequestId && this.core.requests.isAway(event.botRequestId)) {
        await this.core.requests.recall([event.botRequestId])
      }
      let request = this.parts.queries.findLatestRequestForSession(event.hostId, event.sessionId)
      let adopted = false
      if (!request && event.botRequestId) {
        const candidate = this.core.requests.get(event.botRequestId)
        if (
          candidate &&
          candidate.targetHostId === event.hostId &&
          (!event.botId || candidate.botId === event.botId) &&
          candidate.sessionId === null &&
          (candidate.status === 'waiting_host' || candidate.status === 'received') &&
          candidate.archivedAt === null &&
          !candidate.supersededBy &&
          !this.parts.waits.activeRequestStarts.has(candidate.id) &&
          !this.parts.queue.isIgnoredRemoteSession(candidate, event.sessionId)
        ) {
          const bot = this.core.bots.get(candidate.botId)
          if (bot) {
            adopted = await this.parts.restarts.adoptRemoteSession(
              bot,
              candidate,
              {
                sessionId: event.sessionId,
                branch: event.branch,
                ...(event.worktree !== undefined ? { worktree: event.worktree } : {}),
                ...(event.baseBranch !== undefined ? { baseBranch: event.baseBranch } : {}),
                ...(event.createdAt !== undefined ? { createdAt: event.createdAt } : {}),
                state: eventState,
                ...(event.deliveryAt !== undefined ? { deliveryAt: event.deliveryAt } : {}),
              },
              { skipApplyState: true },
            )
            if (adopted) request = candidate
          }
        }
      }
      if (!request) return
      await this.noteRemoteResume(request, event)
      // Read a newer delivery first, so the turn that reported it ends with its card.
      if (
        typeof event.deliveryAt === 'number' &&
        event.deliveryAt !== (request.delivery?.reportedAt ?? null)
      ) {
        await this.parts.deliveries.pullRemoteDelivery(request)
      }
      if (adopted) {
        await this.parts.restarts.applyAdoptedSessionState(request, event)
      } else {
        await this.parts.workState.applySessionState(request, event)
      }
      if (event.seen) await this.parts.failures.sessionSeen(event.hostId, event.sessionId)
    }
  }

  /**
   * The user sent the work session on over there, which only that computer sees: ended work starts
   * again here too, so the turn that follows is reported and nothing cleans up under it.
   */
  private async noteRemoteResume(
    request: BotRequest,
    event: Extract<BotRemoteEvent, { kind: 'session_update' }>,
  ): Promise<void> {
    const { resumedAt, lastTurnEndedAt } = event
    if (resumedAt === undefined || resumedAt <= (request.remoteResumedAt ?? 0)) return
    request.remoteResumedAt = resumedAt
    if (!BOT_TERMINAL_STATUSES.has(request.status) && request.archivedAt === null) {
      await this.parts.records.persistRequests()
      return
    }
    await this.parts.rework.rearmForRework(request.targetHostId, event.sessionId, { byUser: true })
    // Its turn may have ended before this computer heard of it.
    if (typeof lastTurnEndedAt === 'number' && lastTurnEndedAt >= resumedAt) {
      this.parts.workState.pendingRework.delete(request.id)
    }
  }

  /** The remote hosts as the latest query found them. */
  knownTargets(): BotHostTarget[] {
    return this.parts.targetsUnit.remoteTargetsCache
  }
}
