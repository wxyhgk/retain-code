// What finished work delivers: the cards in the main chat, the worktrees merged or removed, and the
// sweep of stuck ones.

import {
  type BotDeliveryAction,
  botDeliveryMerged,
  botDeliveryStuck,
  botDeliveryWaits,
  parseBotDelivery,
} from '@shared/bot-delivery'
import { type Bot, BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import type { BotReceiptJob } from '@shared/thread'
import { pathKey, samePath } from '../../../../common/node/paths'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import {
  type BotDeliveryReport,
  CHECKS_FAILED_TEXT,
  checksPassed,
  deliveryActionText,
  deliveryAfterAction,
  deliveryCleaned,
  deliveryContext,
  deliveryFromReport,
  deliveryMerged,
  deliveryNextText,
  deliveryStopped,
} from '../delivery'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { DELIVERY_SWEEP_EVERY_MS } from './workspace'

/** How long after it ended delivered work is still checked for a merge. */
const DELIVERY_WATCH_MS = 7 * 24 * 60 * 60_000

/** Maximum consecutive failed delivery worktree cleanup attempts before automatic retries stop. */
export const DELIVERY_CLEANUP_MAX_RETRIES = 6

/** Maximum exponential backoff delay between failed delivery worktree cleanup retries. */
export const DELIVERY_CLEANUP_MAX_BACKOFF_MS = 24 * 60 * 60_000

const PERMANENT_CLEANUP_ERRNO = new Set(['EPERM', 'EACCES', 'ENOENT', 'ENOTDIR'])
const PERMANENT_CLEANUP_RE =
  /operation not permitted|permission denied|no such file or directory|not a git repository|is not a working tree|unable to read current working directory|cannot chdir to|does not exist/i

/** Classifies non-transient worktree/repo errors that should stop automatic cleanup retries immediately. */
export function isPermanentDeliveryCleanupError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string' && PERMANENT_CLEANUP_ERRNO.has(code.toUpperCase())) return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return PERMANENT_CLEANUP_RE.test(message)
}

/** A request as a row of the receipt in the chat that handed it out. */
function receiptJobOf(request: BotRequest): BotReceiptJob {
  return {
    requestId: request.id,
    title: request.title,
    agentId: request.agentId,
    targetHostId: request.targetHostId,
    targetHostName: request.targetHostName,
    projectPath: request.projectPath,
    projectName: request.projectName,
    ...(request.workspace ? { workspace: true as const } : {}),
    branch: request.branch,
    ...(request.level ? { level: request.level } : {}),
    sessionId: request.sessionId,
    status: request.status,
    ...(request.status === 'queued' && request.waitsFor ? { waitsFor: request.waitsFor } : {}),
  }
}

export class BotDeliveries {
  /** Requests whose worktree is being removed. */
  private readonly deliveryCleaning = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'fetchProject' | 'log' | 'platform' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chats'
      | 'lifecycle'
      | 'queries'
      | 'records'
      | 'targets'
      | 'views'
      | 'waits'
      | 'workMessages'
      | 'workState'
    >,
  ) {}

  /**
   * Mirrors a request into the chat it belongs to: a row on the receipt of the chat that handed it
   * out, or, for work that came from outside or a schedule, Kettu's notice in the main chat; and its
   * delivery card once its change is ready.
   */
  syncMainDispatchCard(bot: Bot, request: BotRequest): void {
    const chatSessionId = this.parts.chats.chatSessionOfRequest(bot, request)
    if (!chatSessionId) return
    const job = receiptJobOf(request)
    const kind = request.source.kind
    // A job another session handed over is listed in Tasks and answers that session, not the chat.
    if (kind === 'handoff') {
      // Nothing to show in a chat.
    } else if (kind === 'channel' || kind === 'webhook' || kind === 'routine') {
      if (!request.parentRequestId) {
        void this.deps.sessions.upsertRequestCard?.(chatSessionId, {
          kind: 'bot_notice',
          botId: bot.id,
          requestId: request.id,
          sourceKind: kind,
          sourceLabel: request.source.channelTitle ?? request.source.senderLabel ?? request.title,
          ...(request.source.channelKey ? { channelKey: request.source.channelKey } : {}),
          senderLabel: request.source.senderLabel ?? null,
          asked: request.source.asked ?? request.title,
          externalUrl: request.source.externalUrl ?? null,
          job,
        })
      }
    } else {
      this.deps.sessions.upsertReceiptJob(chatSessionId, bot.id, job)
    }
    if (request.delivery) this.syncDeliveryCard(bot, request)
  }

  /** Shows a request's delivery in the chat that handed the work out. */
  syncDeliveryCard(bot: Bot, request: BotRequest): void {
    const chatSessionId = this.parts.chats.chatSessionOfRequest(bot, request)
    if (!chatSessionId || !request.delivery) return
    void this.deps.sessions.upsertRequestCard?.(chatSessionId, {
      kind: 'bot_delivery',
      botId: bot.id,
      requestId: request.id,
      title: request.title,
      projectName: request.projectName,
      projectPath: request.projectPath,
      targetHostId: request.targetHostId,
      branch: request.branch,
      sessionId: request.sessionId,
      delivery: request.delivery,
    })
  }

  /** The local work request a session runs, by its Bot reference first. */
  private workRequestOf(sessionId: string): BotRequest | undefined {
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
    const delivery = deliveryFromReport(previous, report, change, this.core.now())
    request.delivery = delivery
    request.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    this.syncDeliveryCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    this.noteDeliveryStuck(bot, request, waited)
    if (
      botDeliveryMerged(delivery) ||
      (change !== null && change.files === 0 && (change.uncommitted ?? 0) === 0)
    ) {
      if (BOT_TERMINAL_STATUSES.has(request.status)) void this.cleanUpDelivery(request)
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
      this.parts.chats.chatSessionOfRequest(bot, request),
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
    // Whether it is held, the user's choice and its cleanup stay as this computer has them.
    const reported = { ...remote }
    delete reported.held
    delete reported.choice
    delete reported.cleanedAt
    // A newer report starts the steps afresh; this computer marks a turn that stopped short.
    delete reported.stoppedAt
    latest.delivery = {
      ...reported,
      ...(previous?.held ? { held: true as const } : {}),
      ...(previous?.choice ? { choice: previous.choice } : {}),
    }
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
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'> {
    if (!request.sessionId) return 'gone'
    if (request.targetHostId === null) {
      return (await this.deps.sessions.removeBotWorktree?.(request.sessionId, why)) ?? 'kept'
    }
    const answer = await this.parts.targets.callRemote({
      kind: 'work_delivery',
      hostId: request.targetHostId,
      sessionId: request.sessionId,
      op: 'clean',
      why,
    })
    const data = answer.ok ? (answer.data as { result?: unknown; merged?: unknown } | null) : null
    const result = data?.result
    if (result === 'removed' || result === 'gone') return result
    if (result === 'kept' && data?.merged === true) return 'merged_kept'
    return 'kept'
  }

  /** Read-only check for whether a local worktree is cleanly merged without attempting removal. */
  private async inspectWorkWorktreeMerged(request: BotRequest): Promise<boolean> {
    if (!request.sessionId || request.targetHostId !== null || !this.requestHasWorktree(request)) {
      return false
    }
    return (
      (await this.deps.sessions.isBotWorktreeMerged?.(request.sessionId).catch(() => false)) ??
      false
    )
  }

  /** Converges a delivery card to merged or cleaned state, syncing storage and chats. */
  private async convergeDeliveryMerged(
    requestId: string,
    outcome: 'removed' | 'merged_kept' | 'gone',
  ): Promise<boolean> {
    const latest = this.core.requests.get(requestId)
    if (
      !latest?.delivery ||
      latest.delivery.cleanedAt !== undefined ||
      latest.delivery.choice === 'discard'
    ) {
      return false
    }
    if (outcome === 'merged_kept') {
      if (botDeliveryMerged(latest.delivery)) return false
      latest.delivery = deliveryMerged(latest.delivery)
    } else {
      latest.delivery = deliveryCleaned(latest.delivery, this.core.now(), outcome === 'removed')
    }
    latest.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    await this.syncRemoteDelivery(latest)
    const bot = this.core.bots.get(latest.botId)
    if (bot) this.syncDeliveryCard(bot, latest)
    this.parts.views.emitRequest(latest)
    if (bot) await this.parts.views.emitBotChanged(bot)
    return true
  }

  /** Lightweight local recheck of other uncleaned delivered cards in the same project. */
  async recheckProjectDeliveries(
    projectPath: string,
    targetHostId: string | null,
    excludeRequestId?: string,
  ): Promise<void> {
    if (this.core.disposed || !projectPath) return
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
        this.canAttemptDeliveryCleanup(request.id, now),
    )
    for (const candidate of candidates) {
      if (this.core.disposed) return
      await this.cleanUpDelivery(candidate, { recheckSiblings: false })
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
  async deliveryAction(requestId: string, action: BotDeliveryAction): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    this.parts.workState.deliveryCleanupFailures.delete(requestId)
    const request = this.core.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    const delivery = request.delivery
    if (!delivery) throw new HostError('conflict', 'This work has no change to deliver.')
    if (!this.requestHasWorktree(request)) {
      throw new HostError(
        'conflict',
        'This work does not change code in a worktree of its own, so it has nothing to deliver.',
      )
    }
    if (delivery.cleanedAt !== undefined || delivery.choice === 'discard') {
      throw new HostError('conflict', 'This change was already merged or discarded.')
    }
    const choosing = action === 'discard' || action === 'push_pr' || action === 'merge'
    if (choosing && !botDeliveryWaits(delivery)) {
      throw new HostError('conflict', 'This change already has a way to be delivered.')
    }
    const bot = this.core.bots.get(request.botId)
    if (!bot) throw notFound(`Bot ${request.botId} not found`)
    if (action === 'discard') {
      const result = await this.removeWorkWorktree(request, 'discarded')
      const discarded = deliveryAfterAction(delivery, 'discard')
      request.delivery =
        result === 'kept' || result === 'merged_kept'
          ? discarded
          : { ...discarded, cleanedAt: this.core.now() }
      await this.syncRemoteDelivery(request)
    } else {
      if (action === 'merge' && request.worktree && request.sessionId) {
        const held = this.workSessionCleanupHold(request)
        const precheck: 'removed' | 'merged_kept' | 'kept' | 'gone' =
          held !== null
            ? (await this.inspectWorkWorktreeMerged(request))
              ? 'merged_kept'
              : 'kept'
            : await this.removeWorkWorktree(request, 'merged').catch(() => 'kept' as const)
        if (precheck === 'removed' || precheck === 'merged_kept' || precheck === 'gone') {
          await this.convergeDeliveryMerged(request.id, precheck)
          if (request.projectPath) {
            void this.recheckProjectDeliveries(
              request.projectPath,
              request.targetHostId,
              request.id,
            )
          }
          return this.core.requests.get(request.id) ?? request
        }
      }
      const next = deliveryAfterAction(delivery, action)
      const text = deliveryActionText(action, next)
      request.delivery = next
      // The session there answers its next report with what the user chose here.
      await this.syncRemoteDelivery(request)
      if (text) {
        try {
          await this.parts.workMessages.sendToWorkSession(request.id, text)
        } catch (error) {
          request.delivery = delivery
          throw error
        }
      }
    }
    request.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    this.syncDeliveryCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    return request
  }

  /** 检查本地工作会话是否仍被后台任务、定时唤醒或活跃运行持有，持有期间禁止自动清理工作树。 */
  private workSessionCleanupHold(request: BotRequest): string | null {
    if (!request.sessionId || request.targetHostId !== null) return null
    const held = this.deps.sessions.sessionHoldReason?.(request.sessionId) ?? null
    if (held !== null) return held
    if (this.deps.sessions.isSessionRunning(request.sessionId)) return 'running'
    if (this.deps.sessions.isSessionWaiting?.(request.sessionId)) return 'waiting'
    if (this.deps.sessions.workState?.(request.sessionId)?.workPending === true) {
      return 'workPending'
    }
    return null
  }

  private canAttemptDeliveryCleanup(requestId: string, now: number): boolean {
    const state = this.parts.workState.deliveryCleanupFailures.get(requestId)
    if (!state) return true
    if (state.stopped) return false
    return now >= state.nextRetryAt
  }

  private recordDeliveryCleanupFailure(requestId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    if (isPermanentDeliveryCleanupError(error)) {
      this.parts.workState.deliveryCleanupFailures.set(requestId, {
        failures: DELIVERY_CLEANUP_MAX_RETRIES,
        nextRetryAt: Number.POSITIVE_INFINITY,
        stopped: true,
      })
      this.deps.log(
        'warn',
        `Stopping automatic worktree cleanup retries for ${requestId} (permanent error): ${message}`,
      )
      return
    }
    const prev = this.parts.workState.deliveryCleanupFailures.get(requestId)
    const failures = (prev?.failures ?? 0) + 1
    if (failures >= DELIVERY_CLEANUP_MAX_RETRIES) {
      this.parts.workState.deliveryCleanupFailures.set(requestId, {
        failures,
        nextRetryAt: Number.POSITIVE_INFINITY,
        stopped: true,
      })
      this.deps.log(
        'warn',
        `Stopping automatic worktree cleanup retries for ${requestId} after ${failures} failed attempts: ${message}`,
      )
      return
    }
    const delayMs = Math.min(
      DELIVERY_CLEANUP_MAX_BACKOFF_MS,
      DELIVERY_SWEEP_EVERY_MS * 2 ** failures,
    )
    this.parts.workState.deliveryCleanupFailures.set(requestId, {
      failures,
      nextRetryAt: this.core.now() + delayMs,
      stopped: false,
    })
    this.deps.log(
      'warn',
      `Could not clean up the worktree of ${requestId} (attempt ${failures}/${DELIVERY_CLEANUP_MAX_RETRIES}, next retry in ${Math.round(delayMs / 60_000)}m): ${message}`,
    )
  }

  /**
   * Removes the worktree of ended work whose change is merged, here or on the computer it ran on,
   * and converges its delivery card immediately even when worktree deletion is deferred.
   */
  async cleanUpDelivery(
    request: BotRequest,
    options?: { recheckSiblings?: boolean },
  ): Promise<void> {
    const delivery = request.delivery
    if (!delivery || delivery.cleanedAt !== undefined || delivery.choice === 'discard') return
    if (!request.sessionId || !this.requestHasWorktree(request)) return
    if (!BOT_TERMINAL_STATUSES.has(request.status)) return
    if (this.deliveryCleaning.has(request.id)) return
    const held = this.workSessionCleanupHold(request)
    if (held !== null) {
      this.deliveryCleaning.add(request.id)
      try {
        if (!botDeliveryMerged(delivery) && (await this.inspectWorkWorktreeMerged(request))) {
          const changed = await this.convergeDeliveryMerged(request.id, 'merged_kept')
          if (changed && options?.recheckSiblings !== false && request.projectPath) {
            void this.recheckProjectDeliveries(
              request.projectPath,
              request.targetHostId,
              request.id,
            )
          }
        }
      } finally {
        this.deliveryCleaning.delete(request.id)
      }
      this.deps.log(
        'info',
        `Skipped delivered worktree cleanup for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=delivery-merged): held (${held})`,
      )
      return
    }
    this.deliveryCleaning.add(request.id)
    try {
      const result = await this.removeWorkWorktree(request, 'merged')
      this.parts.workState.deliveryCleanupFailures.delete(request.id)
      if (result === 'removed') {
        this.deps.log(
          'info',
          `Cleaned up delivered worktree for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=delivery-merged)`,
        )
      }
      if (result !== 'removed' && result !== 'gone' && result !== 'merged_kept') return
      const changed = await this.convergeDeliveryMerged(request.id, result)
      if (changed && options?.recheckSiblings !== false && request.projectPath) {
        void this.recheckProjectDeliveries(request.projectPath, request.targetHostId, request.id)
      }
    } catch (error) {
      this.recordDeliveryCleanupFailure(request.id, error)
    } finally {
      this.deliveryCleaning.delete(request.id)
    }
  }

  /**
   * Removes the worktree of ended work that reported no delivery once nothing in it is left to
   * keep: no commit outside its base and no uncommitted file. One holding a change stays.
   */
  async cleanUpUndelivered(request: BotRequest, reason = 'undelivered'): Promise<void> {
    if (
      !request.sessionId ||
      !this.requestHasWorktree(request) ||
      this.deliveryCleaning.has(request.id)
    ) {
      return
    }
    const held = this.workSessionCleanupHold(request)
    if (held !== null) {
      this.deps.log(
        'info',
        `Skipped undelivered worktree cleanup for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=${reason}): held (${held})`,
      )
      return
    }
    this.deliveryCleaning.add(request.id)
    try {
      const result = await this.removeWorkWorktree(request, 'merged')
      if (result === 'removed') {
        this.deps.log(
          'info',
          `Cleaned up undelivered worktree for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=${reason})`,
        )
      }
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not clean up the worktree of ${request.id}: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      this.deliveryCleaning.delete(request.id)
    }
  }

  /**
   * Looks again at delivered work whose change may have been merged since, after fetching each of
   * their projects once, so a merge done on the remote is seen.
   */
  async sweepDeliveries(): Promise<void> {
    if (this.core.disposed || this.parts.workState.deliverySweepInFlight) return
    this.parts.workState.deliverySweepInFlight = true
    try {
      const now = this.core.now()
      const since = now - DELIVERY_WATCH_MS
      // Prune failure entries for requests that were removed, cleaned, or fell out of the watch window.
      for (const requestId of this.parts.workState.deliveryCleanupFailures.keys()) {
        const req = this.core.requests.get(requestId)
        if (
          !req?.delivery ||
          !this.requestHasWorktree(req) ||
          req.delivery.cleanedAt !== undefined ||
          req.delivery.choice === 'discard' ||
          (req.endedAt ?? req.updatedAt) < since
        ) {
          this.parts.workState.deliveryCleanupFailures.delete(requestId)
        }
      }
      const watched = [...this.core.requests.values()].filter(
        (request) =>
          request.delivery !== undefined &&
          request.delivery.cleanedAt === undefined &&
          request.delivery.choice !== 'discard' &&
          this.requestHasWorktree(request) &&
          BOT_TERMINAL_STATUSES.has(request.status) &&
          (request.endedAt ?? request.updatedAt) >= since &&
          this.canAttemptDeliveryCleanup(request.id, now),
      )
      const fetch = this.deps.fetchProject
      if (fetch) {
        const fetched = new Set<string>()
        // Work on another computer is fetched there, when it is asked to clean up.
        for (const request of watched) {
          if (request.targetHostId !== null) continue
          const key = pathKey(request.projectPath, this.deps.platform)
          if (this.core.disposed || !request.projectPath || fetched.has(key)) continue
          fetched.add(key)
          await fetch(request.projectPath).catch((error: unknown) => {
            this.deps.log(
              'info',
              `Could not fetch ${request.projectPath} before looking for merged work: ${String(error)}`,
            )
          })
        }
      }
      for (const request of watched) {
        if (this.core.disposed) return
        await this.cleanUpDelivery(request)
      }
    } finally {
      this.parts.workState.deliverySweepInFlight = false
    }
  }

  forgetCleaning(requestId: string): void {
    this.deliveryCleaning.delete(requestId)
  }
}
