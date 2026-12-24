// Work waiting for the user to answer: it gives its slot up after a while, expires later, and
// resumes with the answer held for it.

import {
  type Bot,
  BOT_APPROVAL_EXPIRE_MS,
  BOT_APPROVAL_RELEASE_MS,
  type BotRequest,
  type BotWorkPermissionAnswer,
} from '@shared/bots'
import type { FromDevice, FromSession } from '@shared/thread'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { RESUME_PROMPT, resumeFrom, isReleased, resumeFromOutside } from '../resume-order'
import { ResumeUnsure } from '../remote-resume'
import { HostError } from '../../errors'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import { setWorkError } from '../outside-reasons'

export class BotApprovals {
  /** Fires when the soonest work waiting for the user gives its slot up or expires. */
  private approvalTimer: ReturnType<typeof setTimeout> | null = null
  /** Answers given to work that gave its slot up, held until it has a slot again, by request ID. */
  readonly heldAnswers = new Map<
    string,
    { requestId: string; answer: BotWorkPermissionAnswer; device?: FromDevice }
  >()

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'approvalExpireMs' | 'approvalReleaseMs' | 'log' | 'sessions'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chats'
      | 'deliveries'
      | 'handoffState'
      | 'queries'
      | 'queue'
      | 'reconcile'
      | 'records'
      | 'resumes'
      | 'targets'
      | 'views'
      | 'waits'
      | 'workLevels'
      | 'workPermissions'
      | 'workState'
    >,
  ) {}

  /** Stamps when work started waiting on a card, and forgets it once it no longer waits. */
  syncApprovalWait(request: BotRequest): void {
    const asking = request.status === 'waiting_user' && Boolean(request.escalatedEntryId)
    if (asking) {
      request.waitingUserSince ??= this.core.now()
      request.askedAt ??= request.waitingUserSince
    } else {
      delete request.waitingUserSince
    }
    const released = isReleased(request)
    if (!released) delete request.releasedAt
    if (!asking && !released) delete request.askedAt
  }

  private approvalReleaseMs(): number {
    return this.deps.approvalReleaseMs ?? BOT_APPROVAL_RELEASE_MS
  }

  private approvalExpireMs(): number {
    return this.deps.approvalExpireMs ?? BOT_APPROVAL_EXPIRE_MS
  }

  /** When work gives its slot up or its card expires, whichever is next; null when neither. */
  private approvalDue(request: BotRequest): number | null {
    if (request.archivedAt !== null) return null
    let due: number | null = null
    const waiting = request.status === 'waiting_user' && Boolean(request.escalatedEntryId)
    if ((waiting || isReleased(request)) && request.askedAt !== undefined) {
      if (!this.heldAnswers.has(request.id)) due = request.askedAt + this.approvalExpireMs()
    }
    if (waiting && request.waitingUserSince !== undefined) {
      const release = request.waitingUserSince + this.approvalReleaseMs()
      if (due === null || release < due) due = release
    }
    return due
  }

  /** Arms one timer for the soonest work waiting on the user to give its slot up or expire. */
  armApprovalTimer(): void {
    if (this.core.disposed) return
    let soonest: number | null = null
    for (const request of this.core.requests.values()) {
      const due = this.approvalDue(request)
      if (due !== null && (soonest === null || due < soonest)) soonest = due
    }
    if (this.approvalTimer) clearTimeout(this.approvalTimer)
    this.approvalTimer = null
    if (soonest === null) return
    this.approvalTimer = setTimeout(
      () => {
        this.approvalTimer = null
        void this.settleApprovalWaits().catch((error: unknown) => {
          this.deps.log('warn', `Could not settle Bot work waiting on the user: ${String(error)}`)
        })
      },
      Math.max(0, soonest - this.core.now()),
    )
    this.approvalTimer.unref?.()
  }

  /**
   * Work that waited 30 minutes for the user's answer gives its slot up, its card left open; a
   * day after the card was raised with no answer, the work expires.
   */
  private async settleApprovalWaits(): Promise<void> {
    if (this.core.disposed) return
    const now = this.core.now()
    for (const request of [...this.core.requests.values()]) {
      if (this.core.disposed) return
      const bot = this.core.bots.get(request.botId)
      if (!bot || request.archivedAt !== null) continue
      const waiting = request.status === 'waiting_user' && Boolean(request.escalatedEntryId)
      if (!waiting && !isReleased(request)) continue
      if (
        request.askedAt !== undefined &&
        !this.heldAnswers.has(request.id) &&
        now - request.askedAt >= this.approvalExpireMs()
      ) {
        await this.expireApproval(bot, request)
        continue
      }
      if (
        waiting &&
        request.waitingUserSince !== undefined &&
        now - request.waitingUserSince >= this.approvalReleaseMs()
      ) {
        await this.releaseSlot(bot, request)
      }
    }
    this.armApprovalTimer()
  }

  /** Stops work where it waits for the user and gives its slot to the next in line. */
  private async releaseSlot(bot: Bot, request: BotRequest): Promise<void> {
    request.status = 'approval_timeout'
    request.releasedAt = this.core.now()
    request.updatedAt = this.core.now()
    this.deps.log('info', `Bot work ${request.id} waited too long for the user; its slot is free`)
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: false })
    this.parts.queries.refreshReleaseForRequest(this.core.bots.get(bot.id) ?? bot, request)
    this.parts.queue.drainAfter(request)
  }

  /** Nobody answered the card for a day: the work expires and its session stops. */
  private async expireApproval(bot: Bot, request: BotRequest): Promise<void> {
    const prevStatus = request.status
    const now = this.core.now()
    request.status = 'expired'
    request.error = 'No one answered within 24 hours.'
    request.summary = null
    request.waitingTitle = null
    request.escalatedEntryId = null
    request.escalatedSessionId = null
    request.endedAt = now
    request.updatedAt = now
    this.heldAnswers.delete(request.id)
    delete request.releasedAt
    if (request.sessionId) {
      await this.parts.workPermissions.settleAllWorkPermissions(request.sessionId, 'cancelled')
      if (request.targetHostId === null) {
        if (this.deps.sessions.stopSession) {
          await this.deps.sessions.stopSession(request.sessionId).catch(() => {})
        }
      } else {
        await this.parts.targets
          .callRemote({
            kind: 'stop_session',
            hostId: request.targetHostId,
            sessionId: request.sessionId,
          })
          .catch(() => {})
      }
    }
    this.parts.waits.notifyBot(
      bot,
      'failed',
      t('bot.work.expiredTitle', { bot: bot.name }),
      t('bot.work.approvalExpiredBody', { title: request.title }),
      this.parts.chats.noticeSessionOf(bot, request),
    )
    await this.parts.workState.finishRequest(bot, request, prevStatus)
  }

  /**
   * Work that gave its slot up carries on where it stopped: with the answer held for it, back on
   * its card while that still waits, or else from a short prompt.
   */
  async resumeReleased(bot: Bot, request: BotRequest): Promise<void> {
    delete request.releasedAt
    const held = this.heldAnswers.get(request.id)
    this.heldAnswers.delete(request.id)
    const escalated = [...this.parts.workPermissions.tracked()].filter(
      (item) => item.workSessionId === request.sessionId && item.state === 'escalated',
    )
    const tracked =
      (held && escalated.find((item) => item.snapshot.requestId === held.requestId)) ??
      (held ? undefined : escalated[0])
    request.updatedAt = this.core.now()
    if (tracked && held) {
      request.status = 'running'
      await this.parts.records.persistRequests()
      this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
      const guardInserted = !this.parts.workPermissions.answeringWorkPermissions.has(held.requestId)
      if (guardInserted) {
        this.parts.workPermissions.answeringWorkPermissions.set(held.requestId, held.device ?? null)
      }
      try {
        await this.parts.workPermissions.forwardAndSettleWorkPermissionAnswer(
          tracked,
          held.answer,
          held.device,
        )
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not hand a held answer to Bot work ${request.id}: ${String(error)}`,
        )
        await this.failResumed(bot, request, error)
      } finally {
        if (guardInserted) {
          await this.parts.workPermissions.finishAnsweringWorkPermission(held.requestId)
        }
      }
      return
    }
    if (tracked) {
      request.status = 'waiting_user'
      request.waitingUserSince = this.core.now()
      await this.parts.records.persistRequests()
      this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
      return
    }
    request.status = 'running'
    const priorTurnEndedAt =
      request.targetHostId === null && request.sessionId
        ? (this.deps.sessions.workState?.(request.sessionId)?.lastTurnEndedAt ??
          this.parts.workState.lastTurnEndedAt(request.id) ??
          null)
        : null
    this.parts.workState.noteWake(request.id, {
      wokeAt: request.updatedAt,
      priorTurnEndedAt,
    })
    try {
      if (!request.sessionId) throw new Error('Work session no longer exists.')
      await this.parts.workLevels.capResumed(bot, request)
      const from = await this.resumeOrigin(bot, request, 'released')
      if (request.targetHostId === null) {
        await this.deps.sessions.sendMessage(
          request.sessionId,
          [{ type: 'text', text: RESUME_PROMPT }],
          { kettu: true, from },
        )
      } else {
        await this.parts.resumes.resumeRemote(request, RESUME_PROMPT, from)
      }
    } catch (error) {
      this.parts.workState.clearWake(request.id)
      if (error instanceof ResumeUnsure)
        await this.parts.resumes.interrupt(request, { unsure: error.message })
      else await this.failResumed(bot, request, error)
      return
    }
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
  }

  /** Who the prompt that resumes `request` comes from: its level goes with it to another computer. */
  async resumeOrigin(
    bot: Bot,
    request: BotRequest,
    reason: 'cut' | 'background' | 'released',
  ): Promise<FromSession> {
    const from = resumeFrom(bot, reason)
    if (request.targetHostId === null || !this.parts.queue.isRequestFromOutside(request))
      return from
    const probe = await this.parts.reconcile.readWorkStateProbe(request)
    if (probe.kind === 'failed') throw new HostError('unavailable', probe.message)
    const work = {
      level: effectiveBotRequestLevel(request),
      asker: this.parts.queries.askerOf(request),
    }
    const there =
      probe.kind === 'found' ? { hostName: request.targetHostName, ...probe.state } : null
    return resumeFromOutside(bot, from, work, there)
  }

  async failResumed(bot: Bot, request: BotRequest, error: unknown): Promise<void> {
    const prevStatus = request.status
    request.status = 'failed'
    setWorkError(request, error)
    request.summary = null
    request.endedAt = this.core.now()
    request.updatedAt = this.core.now()
    await this.parts.workState.finishRequest(bot, request, prevStatus)
  }

  dispose(): void {
    if (this.approvalTimer) clearTimeout(this.approvalTimer)
    this.approvalTimer = null
    this.heldAnswers.clear()
  }

  /** 按权限 requestId 查询是否已有因槽位暂满而暂存的用户审批答案。 */
  findHeldAnswerByRequestId(
    requestId: string,
  ): { requestId: string; answer: BotWorkPermissionAnswer; device?: FromDevice } | null {
    for (const held of this.heldAnswers.values()) {
      if (held.requestId === requestId) return held
    }
    return null
  }
  heldAnswerOf(
    requestId: string,
  ): { requestId: string; answer: BotWorkPermissionAnswer; device?: FromDevice } | undefined {
    return this.heldAnswers.get(requestId)
  }

  holdAnswer(
    requestId: string,
    held: { requestId: string; answer: BotWorkPermissionAnswer; device?: FromDevice },
  ): void {
    this.heldAnswers.set(requestId, held)
  }

  dropHeldAnswer(requestId: string): void {
    this.heldAnswers.delete(requestId)
  }
}
