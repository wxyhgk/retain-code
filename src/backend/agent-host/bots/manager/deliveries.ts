// What finished work delivers: the cards in the main chat, the worktrees merged or removed, and the
// sweep of stuck ones.

import {
  type BotDeliveryAction,
  botDeliveryMerged,
  botDeliveryStuck,
  parseBotDelivery,
} from '@shared/bot-delivery'
import { type Bot, BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import { pathKey, samePath } from '../../../../common/node/paths'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import {
  type BotDeliveryReport,
  CHECKS_FAILED_TEXT,
  checksPassed,
  deliveryContext,
  deliveryFromReport,
  deliveryNextText,
  deliveryStopped,
  isMissingWorktreeOrRepoError,
  refusalOf,
  DeliveryGoesOnError,
} from '../delivery'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { normalizeWorktreeBaseBranch } from '@shared/branch-name'
import type { WorktreeInspection } from '@shared/git'
import {
  type RoutineReportPolicy,
  isRoutineReportPolicy,
  DEFAULT_ROUTINE_REPORT_POLICY,
} from '@shared/routines'

export class BotDeliveries {
  /** Requests whose worktree is being removed. */
  readonly deliveryCleaning = new Set<string>()

  /** Requests currently running `finishRequest`, preventing premature auto-archive before report scheduling. */
  readonly finishingRequests = new Set<string>()

  /** Ref-counted requests whose completion reports are currently being flushed to Bot chats. */
  readonly reportingRequests = new Map<string, number>()

  /** Requests currently executing host-initiated auto-archive to prevent duplicate archive calls. */
  readonly autoArchivingWork = new Set<string>()

  /** Undelivered worktree requests whose unchanged worktree has already been cleanly removed. */
  readonly cleanedUndeliveredWorktrees = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'platform' | 'routineReportPolicy' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chatCards'
      | 'chats'
      | 'deliveryActions'
      | 'lifecycle'
      | 'queries'
      | 'records'
      | 'targets'
      | 'views'
      | 'waits'
      | 'workStall'
      | 'workState'
    >,
  ) {}

  syncMainDispatchCard(bot: Bot, request: BotRequest): void {
    this.parts.chatCards.sync(bot, request)
  }

  syncDeliveryCard(bot: Bot, request: BotRequest): void {
    this.parts.chatCards.syncDelivery(bot, request)
  }

  /** The local work request a session runs, by its Bot reference first. */
  workRequestOf(sessionId: string): BotRequest | undefined {
    const requestId = this.deps.sessions.botRefOf?.(sessionId)?.requestId
    const request = requestId ? this.core.requests.get(requestId) : undefined
    return request ?? this.parts.queries.findRequestBySession(sessionId)
  }

  /**
   * Whether `request` ran in an isolated Git worktree (never true for in-place work or local
   * sessions whose underlying SessionRecord has no worktree).
   */
  requestHasWorktree(request: BotRequest): boolean {
    if (!request.worktree || request.inPlace === true) return false
    if (request.targetHostId === null && request.sessionId && this.deps.sessions.worktreeState) {
      return this.deps.sessions.worktreeState(request.sessionId) !== 'none'
    }
    return true
  }

  /** Whether a local session is not known, but may be one of the stored ones that did not read. */
  isSessionUnreadable({ targetHostId, sessionId, botId }: BotRequest): boolean {
    return (
      targetHostId === null &&
      sessionId !== null &&
      this.deps.sessions.chatSessionState?.(sessionId, botId) === 'unreadable'
    )
  }

  /** Whether a local work session currently holds an active, unremoved Git worktree. */
  private hasActiveWorkWorktree(request: BotRequest, sessionId: string): boolean {
    if (!request.worktree || request.inPlace === true) return false
    if (request.targetHostId === null && this.deps.sessions.worktreeState) {
      return this.deps.sessions.worktreeState(sessionId) === 'active'
    }
    return true
  }

  /**
   * The worker context block a local Bot worktree session gets: executor boundaries, read-only
   * no-change guidance, and conditional code-change check/delivery rules (without coordinator ROLE.md).
   */
  async workContext(botId: string, sessionId: string): Promise<string | null> {
    await this.parts.lifecycle.load()
    await this.parts.queries.recallWorkOf(sessionId)
    const bot = this.core.bots.get(botId)
    const request = this.workRequestOf(sessionId)
    if (!bot || !request || request.botId !== botId) return null
    if (request.targetHostId !== null || !this.hasActiveWorkWorktree(request, sessionId)) {
      return null
    }
    return deliveryContext({
      botName: bot.name,
      botHandle: bot.handle,
      branch: request.branch,
      role: (await this.parts.records.refreshRole(bot.id)).markdown.trim(),
    })
  }

  /**
   * A work session's report that its change is checked and ready: kept on the request and shown as
   * the delivery card in the chat that handed the work out. Returns what the session does next.
   */
  async reportDelivery(sessionId: string, report: BotDeliveryReport): Promise<string> {
    await this.parts.lifecycle.load()
    await this.parts.queries.recallWorkOf(sessionId)
    const request = this.workRequestOf(sessionId)
    if (!request || request.targetHostId !== null) {
      throw new HostError(
        'forbidden',
        'Only a Bot work session on this computer reports a delivery.',
      )
    }
    if (!request.worktree || request.inPlace === true) {
      throw new HostError(
        'conflict',
        'This work does not change code in a worktree of its own, so it has nothing to deliver.',
      )
    }
    const bot = this.core.bots.get(request.botId)
    if (!bot) throw notFound(`Bot ${request.botId} not found`)
    const previous = request.delivery
    if (previous?.choice === 'discard' || previous?.cleanedAt !== undefined) {
      return deliveryNextText(previous)
    }
    if (!this.hasActiveWorkWorktree(request, sessionId)) {
      throw new HostError(
        'conflict',
        'This work does not change code in a worktree of its own, so it has nothing to deliver.',
      )
    }
    if (!checksPassed(report)) return CHECKS_FAILED_TEXT
    const change = (await this.deps.sessions.botWorkChange?.(sessionId)) ?? null
    const waited = this.deliveryStuckWaits(request)
    const fallbackBase = normalizeWorktreeBaseBranch(request.worktreeBase ?? request.baseBranch)
    const delivery = deliveryFromReport(previous, report, change, this.core.now(), fallbackBase)
    if (delivery.base && !request.worktreeBase) request.worktreeBase = delivery.base
    request.delivery = delivery
    request.updatedAt = this.core.now()
    this.parts.workStall.syncWorkStallMonitor(request, { deliveryReported: true })
    await this.parts.records.persistRequests()
    this.syncDeliveryCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    this.noteDeliveryStuck(bot, request, waited)
    if (
      botDeliveryMerged(delivery) ||
      (change !== null && change.files === 0 && (change.uncommitted ?? 0) === 0)
    ) {
      if (BOT_TERMINAL_STATUSES.has(request.status))
        void this.parts.deliveryActions.cleanUpDelivery(request)
      if (request.projectPath) {
        void this.recheckProjectDeliveries(request.projectPath, request.targetHostId, request.id)
      }
    }
    return deliveryNextText(delivery)
  }

  /**
   * At the end of a work session's turn, a delivery whose rule's steps are not all done while its
   * worktree still holds the change waits for the user. A local worktree left with nothing in it
   * is left to the cleanup, which tells a merge.
   */
  async markDeliveryStopped(bot: Bot, request: BotRequest): Promise<void> {
    const delivery = request.delivery
    if (!delivery || !request.sessionId) return
    const stopped = deliveryStopped(delivery, this.core.now())
    if (stopped !== delivery) {
      const change =
        request.targetHostId === null
          ? await this.deps.sessions.botWorkChange?.(request.sessionId).catch(() => null)
          : null
      const holds = !change || change.files !== 0 || (change.uncommitted ?? 0) !== 0
      if (holds && request.delivery === delivery) request.delivery = stopped
    }
    this.noteDeliveryStuck(bot, request, false)
  }

  /** Whether ended work's delivery waits for the user because its steps stopped short. */
  private deliveryStuckWaits(request: BotRequest): boolean {
    return request.status === 'delivered' && botDeliveryStuck(request.delivery) !== null
  }

  /** Says once, when ended work's delivery comes to wait for the user, that its steps stopped short. */
  private noteDeliveryStuck(bot: Bot, request: BotRequest, waited: boolean): void {
    if (waited || !this.deliveryStuckWaits(request)) return
    this.parts.waits.notifyBot(
      bot,
      'waiting',
      t('bot.work.deliveryStuckTitle', { bot: bot.name }),
      t('bot.work.deliveryStuckBody', { title: request.title }),
      this.parts.chats.noticeSessionOf(bot, request),
    )
  }

  /**
   * Reads the delivery a work session on another computer reported and shows its card; what the
   * user answered on the card here stays as it is.
   */
  async pullRemoteDelivery(request: BotRequest): Promise<void> {
    if (!request.sessionId || request.targetHostId === null || !this.requestHasWorktree(request)) {
      return
    }
    const answer = await this.parts.targets.callRemote({
      kind: 'work_delivery',
      hostId: request.targetHostId,
      sessionId: request.sessionId,
      op: 'read',
    })
    if (!answer.ok) return
    const data = answer.data as { delivery?: unknown } | null
    const remote = parseBotDelivery(data?.delivery)
    const latest = this.core.requests.get(request.id)
    const bot = latest ? this.core.bots.get(latest.botId) : undefined
    if (!remote || !latest || !bot) return
    const previous = latest.delivery
    if (previous?.choice === 'discard' || previous?.cleanedAt !== undefined) return
    const waited = this.deliveryStuckWaits(latest)
    // Whether it is held, the user's choice, pass state, and cleanup stay as this computer has them.
    const reported = { ...remote }
    delete reported.held
    delete reported.choice
    delete reported.cleanedAt
    delete reported.passedAt
    // A newer report starts the steps afresh; this computer marks a turn that stopped short.
    delete reported.stoppedAt
    const keepPassed =
      previous?.passedAt !== undefined && reported.reportedAt <= previous.reportedAt
    const fallbackBase = normalizeWorktreeBaseBranch(latest.worktreeBase ?? latest.baseBranch)
    const resolvedBase =
      normalizeWorktreeBaseBranch(reported.base) ??
      normalizeWorktreeBaseBranch(previous?.base) ??
      fallbackBase ??
      null
    latest.delivery = {
      ...reported,
      base: resolvedBase,
      ...(previous?.held ? { held: true as const } : {}),
      ...(previous?.choice ? { choice: previous.choice } : {}),
      ...(keepPassed ? { passedAt: previous.passedAt } : {}),
    }
    if (resolvedBase && !latest.worktreeBase) latest.worktreeBase = resolvedBase
    latest.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    this.syncDeliveryCard(bot, latest)
    this.parts.views.emitRequest(latest)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    this.noteDeliveryStuck(bot, latest, waited)
  }

  /** Removes the worktree of work here or on another computer; `merged_kept` when merged but held/shared; `kept` otherwise. */
  async removeWorkWorktree(
    request: BotRequest,
    why: 'merged' | 'discarded',
    /**
     * `explain`: the work is over, so its session says why a worktree stays. `expected`: what the
     * user was shown of the work they discard. `onUnread`: called when it could not be looked at.
     */
    options: { explain?: boolean; onUnread?: () => void; expected?: WorktreeInspection } = {},
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'> {
    if (!request.sessionId) return 'gone'
    const { status, endedAt } = request
    // Follow-ups to delivered work may merge it, so only work that stopped short is tied to its turn.
    const stoppedShort = status === 'failed' || status === 'cancelled'
    if (request.targetHostId === null) {
      if (why === 'merged' && this.isSessionUnreadable(request)) {
        options.onUnread?.()
        return 'kept'
      }
      return (
        (await this.deps.sessions.removeBotWorktree?.(request.sessionId, why, {
          stillWanted: () =>
            this.core.requests.get(request.id) === request && request.status === status,
          ...(stoppedShort && endedAt !== null ? { workEndedAt: endedAt } : {}),
          ...(options.explain ? { explain: true } : {}),
          ...(options.onUnread ? { onUnread: options.onUnread } : {}),
          ...(options.expected ? { expected: options.expected } : {}),
        })) ?? 'kept'
      )
    }
    const turnEndedAt = this.parts.workState.lastWorkTurnEndedAt.get(request.id)
    const answer = await this.parts.targets.callRemote({
      kind: 'work_delivery',
      hostId: request.targetHostId,
      sessionId: request.sessionId,
      op: 'clean',
      why,
      ...(why === 'merged' && turnEndedAt !== undefined ? { turnEndedAt } : {}),
      ...(options.explain ? { explain: true as const } : {}),
      ...(options.expected ? { expected: options.expected } : {}),
    })
    if (!answer.ok) {
      if (
        why === 'discarded' &&
        (answer.code === 'not_found' || isMissingWorktreeOrRepoError(new Error(answer.message)))
      ) {
        return 'gone'
      }
      if (answer.code !== 'not_found' && answer.code !== 'outdated') options.onUnread?.()
      return 'kept'
    }
    const refused = refusalOf(answer.data)
    if (why === 'discarded' && refused) throw new DeliveryGoesOnError(refused)
    const data = answer.data as { result?: unknown; merged?: unknown } | null
    const result = data?.result
    if (result === 'removed' || result === 'gone') return result
    if (result === 'kept' && data?.merged === true) return 'merged_kept'
    return 'kept'
  }

  /**
   * Local recheck of other uncleaned delivered cards in the same project. It inspects each of
   * their worktrees, so work that ends meanwhile gets one more pass instead of one beside it.
   */
  async recheckProjectDeliveries(
    projectPath: string,
    targetHostId: string | null,
    excludeRequestId?: string,
  ): Promise<void> {
    if (this.core.disposed || !projectPath) return
    const key = `${targetHostId ?? ''}\0${pathKey(projectPath, this.deps.platform)}`
    if (this.parts.workState.deliveryRechecks.has(key)) {
      this.parts.workState.deliveryRechecks.set(key, true)
      return
    }
    this.parts.workState.deliveryRechecks.set(key, false)
    try {
      await this.recheckProjectDeliveriesOnce(projectPath, targetHostId, excludeRequestId)
      while (this.parts.workState.deliveryRechecks.get(key) && !this.core.disposed) {
        this.parts.workState.deliveryRechecks.set(key, false)
        await this.recheckProjectDeliveriesOnce(projectPath, targetHostId)
      }
    } finally {
      this.parts.workState.deliveryRechecks.delete(key)
    }
  }

  private async recheckProjectDeliveriesOnce(
    projectPath: string,
    targetHostId: string | null,
    excludeRequestId?: string,
  ): Promise<void> {
    const now = this.core.now()
    const candidates = [...this.core.requests.values()].filter(
      (request) =>
        request.id !== excludeRequestId &&
        request.targetHostId === targetHostId &&
        this.requestHasWorktree(request) &&
        request.delivery !== undefined &&
        request.delivery.cleanedAt === undefined &&
        request.delivery.choice !== 'discard' &&
        BOT_TERMINAL_STATUSES.has(request.status) &&
        samePath(request.projectPath, projectPath, this.deps.platform) &&
        this.parts.deliveryActions.canAttemptDeliveryCleanup(request.id, now),
    )
    for (const candidate of candidates) {
      if (this.core.disposed) return
      await this.parts.deliveryActions.cleanUpDelivery(candidate, { recheckSiblings: false })
    }
  }

  /** Tells a work session on another computer what the user answered on its delivery card. */
  async syncRemoteDelivery(request: BotRequest): Promise<void> {
    if (!request.sessionId || request.targetHostId === null || !request.delivery) return
    await this.parts.targets
      .callRemote({
        kind: 'work_delivery',
        hostId: request.targetHostId,
        sessionId: request.sessionId,
        op: 'sync',
        delivery: request.delivery,
      })
      .catch(() => undefined)
  }

  /**
   * The user's answer on a delivery card: hold the merge or let it go on, or, for a change its role
   * file says nothing about, discard it, push it with a pull request or merge it.
   */
  async deliveryAction(
    requestId: string,
    action: BotDeliveryAction,
    expected?: WorktreeInspection,
  ): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall([requestId])
    return this.parts.deliveryActions.deliveryAction(requestId, action, expected)
  }

  /**
   * Resolves the effective completion report policy of a BotRequest. A Routine's run prefers the
   * live Routine configuration; other work has the one it was started with. `'always'` when unset.
   */
  routineReportPolicyOf(request: BotRequest): RoutineReportPolicy {
    const live =
      request.source.kind === 'routine' && request.source.routineId
        ? this.deps.routineReportPolicy?.(request.source.routineId)
        : undefined
    if (isRoutineReportPolicy(live)) return live
    if (isRoutineReportPolicy(request.source.reportPolicy)) return request.source.reportPolicy
    return DEFAULT_ROUTINE_REPORT_POLICY
  }

  /**
   * Whether a completed BotRequest should wake the Bot main chat with a completion report.
   * It follows the work's `reportPolicy`, whether a Routine or the Bot itself started it.
   */
  shouldScheduleRoutineReport(request: BotRequest): boolean {
    const policy = this.routineReportPolicyOf(request)
    if (policy === 'never') return false
    if (policy === 'on_error') {
      return request.status === 'failed' || request.status === 'expired'
    }
    return true
  }

  dispose(): void {
    this.finishingRequests.clear()
    this.reportingRequests.clear()
    this.autoArchivingWork.clear()
    this.cleanedUndeliveredWorktrees.clear()
  }
}
