// Archiving, cleaning up and deleting requests, and forgetting what was kept for them.

import { botDeliveryMerged, botDeliveryWaits } from '@shared/bot-delivery'
import {
  BOT_TERMINAL_STATUSES,
  type BotRequest,
  botTaskIdOf,
  canDeleteBotRequest,
} from '@shared/bots'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import { deliveryAfterAction, isMissingWorktreeOrRepoError } from '../delivery'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { isUnseenFailure } from '../unseen-failures'

export class BotArchive {
  /** Work session IDs currently being removed by `deleteRequests`, so session removal events skip duplicate work. */
  private readonly deletingWorkSessions = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'emit' | 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'chats'
      | 'clocks'
      | 'deliveries'
      | 'failures'
      | 'folderReports'
      | 'handoffState'
      | 'handoffs'
      | 'lifecycle'
      | 'queries'
      | 'queue'
      | 'records'
      | 'reports'
      | 'resumes'
      | 'stops'
      | 'targets'
      | 'views'
      | 'workPermissions'
      | 'workState'
    >,
  ) {}

  /** Archives every finished (delivered/failed/cancelled/expired) work request for a Bot. */
  async archiveDone(botId: string): Promise<{ archived: number }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    await this.core.requests.recallUnarchived(botId)
    let archived = 0
    const now = this.core.now()
    for (const req of this.core.requests.values()) {
      if (
        req.botId !== botId ||
        req.archivedAt !== null ||
        !BOT_TERMINAL_STATUSES.has(req.status)
      ) {
        continue
      }
      if (req.sessionId) {
        if (req.targetHostId === null) {
          await this.deps.sessions.archiveSession(req.sessionId).catch(() => {})
        } else {
          await this.parts.targets
            .callRemote({
              kind: 'archive_session',
              hostId: req.targetHostId,
              sessionId: req.sessionId,
            })
            .catch(() => {})
        }
      }
      req.archivedAt = now
      req.updatedAt = now
      this.parts.reports.dropPendingReport(req.botId, req.id)
      archived++
      this.parts.views.emitRequest(req)
      this.parts.queries.refreshReleaseForRequest(bot, req)
    }
    if (archived > 0) {
      await this.parts.records.persistRequests()
      await this.parts.views.emitBotChanged(bot)
    }
    return { archived }
  }

  /** Archives a single Bot work request and its underlying session. */
  async archiveRequest(requestId: string): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall([requestId])
    const req = this.core.requests.get(requestId)
    if (!req) throw notFound(`Bot request ${requestId} not found`)
    if (req.sessionId) {
      if (req.targetHostId === null) {
        await this.deps.sessions.archiveSession(req.sessionId).catch(() => {})
      } else {
        await this.parts.targets
          .callRemote({
            kind: 'archive_session',
            hostId: req.targetHostId,
            sessionId: req.sessionId,
          })
          .catch(() => {})
      }
    }
    const releasedStartupSlot = this.parts.resumes.releaseStartupAutoResumeSlot(req.id)
    this.parts.workState.forgetTurns(req.id)
    const hadChildOutcomes = this.parts.handoffs.requestChildHandoffs.delete(req.id)
    this.parts.reports.dropPendingReport(req.botId, req.id)
    delete req.cutAt
    delete req.reconnectedAt
    req.archivedAt = this.core.now()
    req.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    if (hadChildOutcomes) await this.parts.handoffState.persistHandoffs()
    this.parts.views.emitRequest(req)
    const bot = this.core.bots.get(req.botId)
    if (bot) await this.parts.views.emitBotChanged(bot)
    await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
    this.parts.queries.refreshReleaseForRequest(this.core.bots.get(req.botId) ?? bot, req)
    this.parts.queue.drainAfter(req)
    if (releasedStartupSlot || this.parts.resumes.hasQueuedResumeWork()) {
      void this.parts.resumes.drainQueuedResumes()
    }
    return req
  }

  /**
   * Dismisses finished or approval-timed-out requests from the Tasks panel by marking `archivedAt`,
   * keeping them in the work record and leaving read-only work sessions intact for inspection and
   * lossless undo.
   */
  async archiveRequests(requestIds: readonly string[]): Promise<{ requests: BotRequest[] }> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall(requestIds)
    const now = this.core.now()
    const updated: BotRequest[] = []
    const affectedBots = new Set<string>()
    const seen = new Set<string>()
    for (const id of requestIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const req = this.core.requests.get(id)
      if (!req || req.archivedAt !== null) continue
      const dismissible =
        (BOT_TERMINAL_STATUSES.has(req.status) &&
          !(req.status === 'delivered' && botDeliveryWaits(req.delivery))) ||
        req.status === 'approval_timeout'
      if (!dismissible) continue
      req.archivedAt = now
      this.parts.failures.dismiss(req)
      req.updatedAt = now
      this.parts.reports.dropPendingReport(req.botId, req.id)
      updated.push(req)
      affectedBots.add(req.botId)
      this.parts.views.emitRequest(req)
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(req.botId), req)
    }
    if (updated.length > 0) {
      const dismissedWorkSessions = updated
        .filter((req) => req.targetHostId === null && req.sessionId !== null)
        .map((req) => req.sessionId!)
      if (dismissedWorkSessions.length > 0) {
        this.deps.sessions.resolveWorkAutoInbox?.(dismissedWorkSessions, {
          label: 'Archived',
          outcome: 'Session archived',
        })
      }
      await this.parts.records.persistRequests()
      for (const req of updated) {
        await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
      }
      for (const botId of affectedBots) {
        const bot = this.core.bots.get(botId)
        if (bot) await this.parts.views.emitBotChanged(bot)
      }
    }
    return { requests: updated }
  }

  /**
   * 一站式停止并彻底清理 Bot 任务：撤销挂起审批、停止残余工作会话、清理未交付且没有未保存工作的临时工作树与分支，
   * 并将其移出当前任务清单；已完成且非待决策的交付只移出清单，不误删已合并改动。
   */
  async cleanupRequests(requestIds: readonly string[]): Promise<{ requests: BotRequest[] }> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall(requestIds)
    const now = this.core.now()
    const updated: BotRequest[] = []
    const affectedBots = new Set<string>()
    const seen = new Set<string>()
    let clearedChildOutcomes = false

    for (const id of requestIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const req = this.core.requests.get(id)
      if (!req) continue
      const bot = this.core.bots.get(req.botId)
      const deliveredClean = req.status === 'delivered' && !botDeliveryWaits(req.delivery)

      // 已交付完成的任务只做归档移出，避免误删已交付/已合并成果。
      if (deliveredClean) {
        if (req.archivedAt !== null) continue
        req.archivedAt = now
        this.parts.failures.dismiss(req)
        req.updatedAt = now
        if (req.targetHostId === null && req.sessionId) {
          this.deps.sessions.resolveWorkAutoInbox?.([req.sessionId], {
            label: 'Archived',
            outcome: 'Session archived',
          })
        }
        updated.push(req)
        affectedBots.add(req.botId)
        this.parts.views.emitRequest(req)
        continue
      }

      const wasActive = !BOT_TERMINAL_STATUSES.has(req.status)
      if (wasActive) {
        req.status = 'cancelled'
        req.waitingTitle = null
        req.escalatedEntryId = null
        req.escalatedSessionId = null
        req.summary = null
        req.error = null
        req.endedAt = now
      }
      this.parts.approvals.dropHeldAnswer(req.id)
      this.parts.workState.forgetTurns(req.id)
      if (this.parts.handoffs.requestChildHandoffs.delete(req.id)) clearedChildOutcomes = true
      this.parts.resumes.releaseStartupAutoResumeSlot(req.id)
      delete req.cutAt
      delete req.reconnectedAt
      delete req.releasedAt
      delete req.queuedSince
      delete req.queueAt
      delete req.waitingUserSince
      delete req.askedAt
      this.parts.clocks.syncClock(req)
      this.parts.clocks.clearWorkStallMonitor(req.id)
      this.parts.reports.dropPendingReport(req.botId, req.id)

      const chatSessionId = bot ? this.parts.chats.chatSessionOfRequest(bot, req) : null
      if (req.sessionId) {
        if (bot && chatSessionId) {
          this.parts.reports.dropQueuedMainReports(
            bot.id,
            chatSessionId,
            [req.sessionId],
            req.targetHostId,
          )
        }
        await this.parts.workPermissions.settleAllWorkPermissions(req.sessionId, 'cancelled')
        if (wasActive) {
          if (req.targetHostId === null) {
            if (this.deps.sessions.stopSession) {
              await this.deps.sessions.stopSession(req.sessionId).catch(() => {})
            } else {
              await this.deps.sessions.archiveSession(req.sessionId).catch(() => {})
            }
          } else {
            await this.parts.targets
              .callRemote({
                kind: 'stop_session',
                hostId: req.targetHostId,
                sessionId: req.sessionId,
              })
              .catch(() => {})
          }
        }

        // 清理未交付的临时工作树与临时分支，避免残留占盘；仍有未提交改动或未推送提交的保留并在会话里说明。
        const shouldDiscardWorktree =
          this.parts.deliveries.requestHasWorktree(req) &&
          (!req.delivery ||
            (!botDeliveryMerged(req.delivery) && req.delivery.cleanedAt === undefined))
        let wtResult: 'removed' | 'gone' | 'kept' | 'merged_kept' = 'gone'
        if (shouldDiscardWorktree) {
          if (wasActive) this.parts.workState.lastWorkTurnEndedAt.delete(req.id)
          wtResult = await this.parts.deliveries
            .removeWorkWorktree(req, 'merged', { explain: true })
            .catch((error) =>
              isMissingWorktreeOrRepoError(error) ? ('gone' as const) : ('kept' as const),
            )
        }
        if (req.delivery && botDeliveryWaits(req.delivery) && req.delivery.choice !== 'discard') {
          const discarded = deliveryAfterAction(req.delivery, 'discard')
          req.delivery =
            shouldDiscardWorktree && (wtResult === 'kept' || wtResult === 'merged_kept')
              ? discarded
              : { ...discarded, cleanedAt: now }
          await this.parts.deliveries.syncRemoteDelivery(req).catch(() => {})
          if (bot) this.parts.deliveries.syncDeliveryCard(bot, req)
        }

        // 归档残余工作会话，防止已清理任务的后台会话游离。
        if (req.targetHostId === null) {
          await this.deps.sessions.archiveSession(req.sessionId).catch(() => {})
        } else {
          await this.parts.targets
            .callRemote({
              kind: 'archive_session',
              hostId: req.targetHostId,
              sessionId: req.sessionId,
            })
            .catch(() => {})
        }
      } else if (
        req.delivery &&
        botDeliveryWaits(req.delivery) &&
        req.delivery.choice !== 'discard'
      ) {
        req.delivery = { ...deliveryAfterAction(req.delivery, 'discard'), cleanedAt: now }
        if (bot) this.parts.deliveries.syncDeliveryCard(bot, req)
      }

      req.archivedAt = now
      this.parts.failures.dismiss(req)
      req.updatedAt = now
      updated.push(req)
      affectedBots.add(req.botId)
      if (bot) {
        this.parts.deliveries.syncMainDispatchCard(bot, req)
      }
      this.parts.views.emitRequest(req)
      await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(req.botId) ?? bot, req)
    }

    if (updated.length > 0) {
      await this.parts.records.persistRequests()
      if (clearedChildOutcomes) await this.parts.handoffState.persistHandoffs()
      for (const botId of affectedBots) {
        const bot = this.core.bots.get(botId)
        if (bot) await this.parts.views.emitBotChanged(bot)
      }
      for (const req of updated) {
        this.parts.queue.drainAfter(req)
      }
    }
    return { requests: updated }
  }

  /** Restores previously dismissed Bot requests back into the Tasks panel (undo). */
  async unarchiveRequests(requestIds: readonly string[]): Promise<{ requests: BotRequest[] }> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall(requestIds)
    const now = this.core.now()
    const updated: BotRequest[] = []
    const affectedBots = new Set<string>()
    const seen = new Set<string>()
    for (const id of requestIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const req = this.core.requests.get(id)
      if (!req || req.archivedAt === null) continue
      req.archivedAt = null
      req.updatedAt = now
      updated.push(req)
      affectedBots.add(req.botId)
      this.parts.views.emitRequest(req)
    }
    if (updated.length > 0) {
      await this.parts.records.persistRequests()
      for (const botId of affectedBots) {
        const bot = this.core.bots.get(botId)
        if (bot) await this.parts.views.emitBotChanged(bot)
      }
    }
    return { requests: updated }
  }

  /** Clears transient in-memory trackers for a permanently removed `BotRequest`. */
  private forgetRequestState(req: BotRequest): boolean {
    this.parts.approvals.dropHeldAnswer(req.id)
    this.parts.workState.forgetTurns(req.id)
    this.parts.handoffs.requestChildHandoffs.delete(req.id)
    const releasedStartupSlot = this.parts.resumes.releaseStartupAutoResumeSlot(req.id)
    this.parts.resumes.forgetQueuedResume(req.id)
    this.parts.clocks.dropClock(req.id)
    this.parts.clocks.clearWorkStallMonitor(req.id)
    this.parts.reports.dropPendingReport(req.botId, req.id)
    this.parts.stops.suppressedDeliveries.delete(req.id)
    this.parts.folderReports.folderReported.delete(req.id)
    this.parts.workState.readingWorkReply.delete(req.id)
    this.parts.deliveries.deliveryCleaning.delete(req.id)
    this.parts.deliveries.finishingRequests.delete(req.id)
    this.parts.deliveries.reportingRequests.delete(req.id)
    this.parts.deliveries.autoArchivingWork.delete(req.id)
    this.parts.deliveries.cleanedUndeliveredWorktrees.delete(req.id)
    this.parts.workState.lastWorkTurnEndedAt.delete(req.id)
    this.core.requests.delete(req.id)
    return releasedStartupSlot
  }

  /**
   * Permanently deletes finished Bot work records (expanding each target to its full task attempt
   * group and any duplicate records sharing the same work session) together with their linked work
   * sessions. Refuses deletion with `restricted` if any matched record or linked session is still
   * running or unfinished.
   */
  async deleteRequests(
    requestIds: readonly string[],
  ): Promise<{ deletedRequestIds: string[]; deletedSessionIds: string[] }> {
    await this.parts.lifecycle.load()
    await this.core.requests.recallFamily(requestIds)
    const seeds: BotRequest[] = []
    const seen = new Set<string>()
    for (const id of requestIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const req = this.core.requests.get(id)
      if (req) seeds.push(req)
    }
    if (seeds.length === 0) return { deletedRequestIds: [], deletedSessionIds: [] }

    // Expand seeds to include every attempt of the same task and any sibling record pointing to
    // the same work session so no superseded attempt resurrects and no dangling sessionId stays.
    const toDelete = new Map<string, BotRequest>()
    const taskKeys = new Set<string>()
    const sessionKeys = new Set<string>()
    const addRequest = (req: BotRequest): boolean => {
      if (toDelete.has(req.id)) return false
      toDelete.set(req.id, req)
      taskKeys.add(`${req.botId}\0${botTaskIdOf(req)}`)
      if (req.sessionId)
        sessionKeys.add(`${req.botId}\0${req.targetHostId ?? ''}\0${req.sessionId}`)
      return true
    }
    for (const req of seeds) addRequest(req)
    let expanded = true
    while (expanded) {
      expanded = false
      for (const req of this.core.requests.values()) {
        if (toDelete.has(req.id)) continue
        const matchesTask = taskKeys.has(`${req.botId}\0${botTaskIdOf(req)}`)
        const matchesSession =
          req.sessionId !== null &&
          sessionKeys.has(`${req.botId}\0${req.targetHostId ?? ''}\0${req.sessionId}`)
        if (matchesTask || matchesSession) {
          if (addRequest(req)) expanded = true
        }
      }
    }

    // Validate before mutating: reject if any non-superseded record, child task, open work
    // permission, or live local work session is still active.
    for (const req of toDelete.values()) {
      if (!req.supersededBy && !canDeleteBotRequest(req)) {
        throw new HostError('restricted', t('session.botWork.deleteRunning'))
      }
      if (req.sessionId) {
        for (const perm of this.parts.workPermissions.tracked()) {
          if (perm.snapshot.workSessionId === req.sessionId) {
            throw new HostError('restricted', t('session.botWork.deleteRunning'))
          }
        }
        if (req.targetHostId === null) {
          const active =
            this.deps.sessions.isWorkSessionActive?.(req.sessionId) ??
            (this.deps.sessions.isSessionRunning(req.sessionId) ||
              (this.deps.sessions.isSessionWaiting?.(req.sessionId) ?? false))
          if (active) {
            throw new HostError('restricted', t('session.botWork.deleteRunning'))
          }
        }
      }
    }
    for (const other of this.core.requests.values()) {
      if (toDelete.has(other.id)) continue
      if (other.parentRequestId && toDelete.has(other.parentRequestId) && !other.supersededBy) {
        if (!canDeleteBotRequest(other)) {
          throw new HostError('restricted', t('session.botWork.deleteRunning'))
        }
      }
    }

    // Delete linked work sessions (local and remote) while suppressing duplicate removal callbacks.
    const deletedSessionIds: string[] = []
    const handledSessions = new Set<string>()
    for (const req of toDelete.values()) {
      if (!req.sessionId) continue
      const key = `${req.targetHostId ?? ''}\0${req.sessionId}`
      if (handledSessions.has(key)) continue
      handledSessions.add(key)
      if (req.targetHostId === null) {
        this.deletingWorkSessions.add(req.sessionId)
        try {
          if (this.deps.sessions.deleteBotWorkSession) {
            await this.deps.sessions.deleteBotWorkSession(req.sessionId)
          } else {
            await this.deps.sessions.deleteSession(req.sessionId).catch(() => {})
          }
          deletedSessionIds.push(req.sessionId)
        } finally {
          this.deletingWorkSessions.delete(req.sessionId)
        }
      } else {
        const res = await this.parts.targets
          .callRemote({
            kind: 'delete_session',
            hostId: req.targetHostId,
            sessionId: req.sessionId,
          })
          .catch((error: unknown) => ({
            ok: false as const,
            code: 'failed' as const,
            message: (error as Error).message,
          }))
        if (res.ok) {
          deletedSessionIds.push(req.sessionId)
        } else {
          this.deps.log(
            'warn',
            `Could not delete remote work session ${req.sessionId} on ${req.targetHostId}: ${res.message}`,
          )
        }
      }
    }

    const deletedByBot = new Map<string, string[]>()
    const deletedRequestIds: string[] = []
    let releasedStartupSlot = false
    for (const req of toDelete.values()) {
      if (this.forgetRequestState(req)) releasedStartupSlot = true
      deletedRequestIds.push(req.id)
      const list = deletedByBot.get(req.botId)
      if (list) list.push(req.id)
      else deletedByBot.set(req.botId, [req.id])
    }

    const updatedSiblings: BotRequest[] = []
    for (const other of this.core.requests.values()) {
      let changed = false
      if (other.supersededBy && toDelete.has(other.supersededBy)) {
        delete other.supersededBy
        changed = true
      }
      if (other.waitsFor && toDelete.has(other.waitsFor)) {
        delete other.waitsFor
        changed = true
      }
      if (changed) updatedSiblings.push(other)
    }

    await this.parts.records.persistRequests()
    for (const sibling of updatedSiblings) this.parts.views.emitRequest(sibling)
    for (const req of toDelete.values()) {
      await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(req.botId), req)
    }
    for (const [botId, ids] of deletedByBot) {
      this.deps.emit({ type: 'bot.requestsRemoved', botId, requestIds: ids })
      const bot = this.core.bots.get(botId)
      if (bot) await this.parts.views.emitBotChanged(bot)
    }
    if (releasedStartupSlot || this.parts.resumes.hasQueuedResumeWork()) {
      void this.parts.resumes.drainQueuedResumes()
    }
    return { deletedRequestIds, deletedSessionIds }
  }

  /**
   * Synchronizes work record cleanup after a finished work session is deleted directly (e.g. from
   * Settings > Archived sessions), removing linked ended `BotRequest` entries so no orphan dead
   * links remain. A failure the user has not seen stays, without its session.
   */
  async removeEndedRequestsForSession(
    hostId: string | null,
    sessionId: string,
    excludeIds?: ReadonlySet<string>,
  ): Promise<string[]> {
    if (this.core.disposed) return []
    if (hostId === null && this.deletingWorkSessions.has(sessionId)) return []
    if (!this.core.loaded) await this.parts.lifecycle.load()
    if (this.core.disposed) return []
    await this.core.requests.recallSession(sessionId)
    await this.core.requests.recallFamily(
      [...this.core.requests.values()].filter((r) => r.sessionId === sessionId).map((r) => r.id),
    )
    if (this.core.disposed) return []

    const toDelete = new Map<string, BotRequest>()
    const unseen: BotRequest[] = []
    for (const req of this.core.requests.values()) {
      if (excludeIds?.has(req.id)) continue
      if (req.targetHostId !== hostId || req.sessionId !== sessionId) continue
      if (isUnseenFailure(req)) {
        unseen.push(req)
        continue
      }
      if (canDeleteBotRequest(req) || Boolean(req.supersededBy)) {
        toDelete.set(req.id, req)
      }
    }
    if (unseen.length > 0) {
      for (const req of unseen) req.sessionId = null
      await this.parts.records.persistRequests()
      for (const req of unseen) this.parts.views.emitRequest(req)
    }
    if (toDelete.size === 0) return []

    // Also drop any earlier superseded attempts that never owned a separate session so deleting
    // the latest attempt's archived session does not resurrect a session-less predecessor.
    let expanded = true
    while (expanded) {
      expanded = false
      for (const req of this.core.requests.values()) {
        if (toDelete.has(req.id)) continue
        if (
          req.supersededBy &&
          toDelete.has(req.supersededBy) &&
          req.sessionId === null &&
          canDeleteBotRequest(req)
        ) {
          toDelete.set(req.id, req)
          expanded = true
        }
      }
    }

    const deletedByBot = new Map<string, string[]>()
    const deletedIds: string[] = []
    let releasedStartupSlot = false
    for (const req of toDelete.values()) {
      if (this.forgetRequestState(req)) releasedStartupSlot = true
      deletedIds.push(req.id)
      const list = deletedByBot.get(req.botId)
      if (list) list.push(req.id)
      else deletedByBot.set(req.botId, [req.id])
    }

    const updatedSiblings: BotRequest[] = []
    for (const other of this.core.requests.values()) {
      if (other.supersededBy && toDelete.has(other.supersededBy)) {
        delete other.supersededBy
        updatedSiblings.push(other)
      }
    }

    await this.parts.records.persistRequests()
    for (const sibling of updatedSiblings) this.parts.views.emitRequest(sibling)
    for (const req of toDelete.values()) {
      await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: true })
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(req.botId), req)
    }
    for (const [botId, ids] of deletedByBot) {
      this.deps.emit({ type: 'bot.requestsRemoved', botId, requestIds: ids })
      const bot = this.core.bots.get(botId)
      if (bot) await this.parts.views.emitBotChanged(bot)
    }
    if (releasedStartupSlot || this.parts.resumes.hasQueuedResumeWork()) {
      void this.parts.resumes.drainQueuedResumes()
    }
    return deletedIds
  }
}
