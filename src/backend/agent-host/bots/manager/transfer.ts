// Moving Bots and their sessions: exported, moved between hosts, detached, or copied into the
// user's own sessions.

import type { SessionSummary } from '@shared/agent-host'
import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  type BotMoveBundle,
  type BotRequest,
  type BotView,
  type BotGrantLevel,
} from '@shared/bots'
import { HostError } from '../../errors'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { grantLevelOfScope, requestedModeGrantLevel, minGrantLevel } from '@shared/bot-grants'
import { isFullAccessMode } from '@shared/agents'
import { SETTLED_WORK_PERMISSIONS_KEPT } from '../work-permissions'

export class BotTransfer {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'deliveries'
      | 'handoffState'
      | 'handoffs'
      | 'levels'
      | 'lifecycle'
      | 'moves'
      | 'queries'
      | 'queue'
      | 'records'
      | 'targets'
      | 'views'
      | 'workPermissions'
    >,
  ) {}

  /**
   * A zip of the Bot's definition, ROLE.md, chats, memory and space, for the user to keep before
   * deleting it. Refused once its files or the zip pass `limit`.
   */
  export(botId: string, limit?: number): Promise<{ fileName: string; bytes: Uint8Array }> {
    return this.parts.moves.export(botId, limit)
  }

  /**
   * Moves a Bot to another home computer with its role, memory, folder, grants and work record,
   * once no work of its own still runs. Its chats stay here, archived and read-only, and work
   * sessions stay owned by the Bot with their home host updated.
   */
  moveHome(botId: string, hostId: string): Promise<void> {
    return this.parts.moves.moveHome(botId, hostId)
  }

  /**
   * Takes in a Bot another computer moved here. `fromHostId` is that computer's id here: what was
   * its own becomes that computer, and what named this one becomes this computer's own.
   */
  moveIn(bundle: BotMoveBundle, fromHostId: string): Promise<BotView> {
    return this.parts.moves.moveIn(bundle, fromHostId)
  }

  /** Detaches a single Bot work session so it becomes a regular project session (D9). */
  async detachSession(sessionId: string): Promise<{ ok: boolean }> {
    await this.parts.lifecycle.load()
    await this.parts.queries.recallWorkOf(sessionId)
    const ok = (await this.deps.sessions.detachSession?.(sessionId)) ?? false
    const req = [...this.core.requests.values()].find(
      (r) => r.targetHostId === null && r.sessionId === sessionId,
    )
    if (req && req.archivedAt === null) {
      req.archivedAt = this.core.now()
      req.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      this.parts.views.emitRequest(req)
      const bot = this.core.bots.get(req.botId)
      if (bot) await this.parts.views.emitBotChanged(bot)
    }
    return { ok }
  }

  /**
   * Stops a Bot work session (local or remote) if active, keeps the original owned by the Bot,
   * and returns a separate user-owned copy in the same project.
   */
  async copyAsMySession(
    sessionId: string,
  ): Promise<{ session: SessionSummary; hostId: string | null }> {
    await this.parts.lifecycle.load()
    await this.core.requests.recallSession(sessionId)
    const req = [...this.core.requests.values()].find((r) => r.sessionId === sessionId)
    let session: SessionSummary
    let hostId: string | null = null
    if (req && req.targetHostId !== null) {
      hostId = req.targetHostId
      const res = await this.parts.targets.callRemote({
        kind: 'copy_work_session',
        hostId: req.targetHostId,
        sessionId,
      })
      if (!res.ok || !res.data || typeof res.data !== 'object') {
        throw new HostError(
          'unavailable',
          res.ok ? 'Remote computer returned no copied session.' : res.message,
        )
      }
      session = res.data as SessionSummary
    } else {
      if (!this.deps.sessions.copyBotWorkSession) {
        throw new HostError('unavailable', 'Copying Bot work sessions is unavailable.')
      }
      session = await this.deps.sessions.copyBotWorkSession(sessionId)
    }
    await this.parts.workPermissions.settleAllWorkPermissions(sessionId, 'cancelled')
    if (req && !BOT_TERMINAL_STATUSES.has(req.status)) {
      req.status = 'cancelled'
      req.waitingTitle = null
      req.escalatedEntryId = null
      req.escalatedSessionId = null
      req.endedAt = this.core.now()
      req.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      const bot = this.core.bots.get(req.botId)
      if (bot) {
        this.parts.deliveries.syncMainDispatchCard(bot, req)
        this.parts.views.emitRequest(req)
        await this.parts.views.emitBotChanged(bot)
        await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
        this.parts.queue.drainAfter(req)
      } else {
        this.parts.views.emitRequest(req)
        await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
      }
    }
    return { session, hostId }
  }

  /**
   * Resolves the effective permission ceiling declared for a Bot work request, respecting both
   * `req.level` (or legacy `req.scope.level`) and any explicit narrower `req.requestedMode`.
   */
  workPermissionCeiling(req: BotRequest): BotGrantLevel {
    const base: BotGrantLevel = req.level ?? grantLevelOfScope(req.scope.level)
    const modeLevel = requestedModeGrantLevel(req.agentId, req.requestedMode)
    if (modeLevel !== null) return minGrantLevel(base, modeLevel)
    if (
      typeof req.requestedMode === 'string' &&
      req.requestedMode.trim() !== '' &&
      !isFullAccessMode(req.requestedMode.trim()) &&
      base === 'full'
    ) {
      return 'commands'
    }
    return base
  }

  /** The level of the turn work runs now for someone who may not do all; null for any other. */
  askedTurn(req: BotRequest): BotGrantLevel | null {
    // Another computer does not tell whose turn it is, so one that was asked there once counts.
    if (req.targetHostId !== null) return req.askedByOthers ? 'read' : null
    return this.parts.queries.narrowTurn(req.sessionId)
  }

  /** Whether the owning personal Bot chat is in Full access for this non-external, non-handoff, non-routine work request. */
  isOwnerChatFullAccessForWork(bot: Bot, req: BotRequest, chatSessionId: string | null): boolean {
    const ownerChatId = chatSessionId ?? bot.mainSessionId
    return (
      ownerChatId !== null &&
      !this.parts.levels.outsideChatOf(bot, ownerChatId) &&
      !this.parts.queue.isRequestFromOutside(req) &&
      !this.parts.handoffs.isWorkHandoffRequest(req) &&
      req.handedOff !== true &&
      req.source.kind !== 'routine' &&
      this.parts.levels.safeStarterRank(ownerChatId) === 4
    )
  }

  rememberSettledWorkPermission(key: string): void {
    this.parts.workPermissions.settledWorkPermissions.delete(key)
    this.parts.workPermissions.settledWorkPermissions.add(key)
    if (this.parts.workPermissions.settledWorkPermissions.size > SETTLED_WORK_PERMISSIONS_KEPT) {
      const oldest = this.parts.workPermissions.settledWorkPermissions.values().next().value
      if (oldest !== undefined) this.parts.workPermissions.settledWorkPermissions.delete(oldest)
    }
  }
}
