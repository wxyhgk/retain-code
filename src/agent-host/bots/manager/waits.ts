// Work waiting for a host or a computer: noted, notified, and expired when it waits too long.

import {
  type Bot,
  BOT_QUEUE_EXPIRE_MS,
  type BotNotify,
  type BotRequest,
  normalizeBotNotify,
} from '@shared/bots'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

/** How long work waits for its computer to come online before it expires. */
const WAIT_HOST_MS = 24 * 60 * 60_000

export class BotWaits {
  /** Fires when the soonest work waiting for a computer expires. */
  private waitTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'notify' | 'queueExpireMs' | 'waitHostMs'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'queue' | 'restarts' | 'resumes' | 'workState'
    >,
  ) {}

  /** Records that work waits for its computer, outside the concurrency count. */
  holdForHost(request: BotRequest): void {
    request.status = 'waiting_host'
    request.summary = `${request.targetHostName} is offline. It starts once it is back online.`
    request.error = null
    request.waitingSince ??= this.core.now()
    request.updatedAt = this.core.now()
  }

  private waitHostMs(): number {
    return this.deps.waitHostMs ?? WAIT_HOST_MS
  }

  private queueExpireMs(): number {
    return this.deps.queueExpireMs ?? BOT_QUEUE_EXPIRE_MS
  }

  /**
   * When work waiting for its computer or in line expires; null for other work. Work that gave
   * its slot up waiting for an answer keeps its card's day instead.
   */
  expiryDue(request: BotRequest): number | null {
    if (request.status === 'waiting_host') {
      return (request.waitingSince ?? request.updatedAt) + this.waitHostMs()
    }
    if (request.status === 'queued' && request.releasedAt === undefined) {
      return (request.queuedSince ?? request.updatedAt) + this.queueExpireMs()
    }
    return null
  }

  /** Expires a Bot's work that waited a day in line, so it never starts that late. */
  async expireQueued(botId: string): Promise<void> {
    const bot = this.core.bots.get(botId)
    if (!bot) return
    const now = this.core.now()
    for (const request of [...this.core.requests.values()]) {
      if (this.core.disposed) return
      if (request.botId !== botId || request.status !== 'queued') continue
      const due = this.expiryDue(request)
      if (due !== null && now >= due) await this.expireInLine(bot, request)
    }
  }

  /** Work that waited a day in line without its turn expires, with one notification. */
  async expireInLine(bot: Bot, request: BotRequest): Promise<void> {
    const now = this.core.now()
    request.status = 'expired'
    request.error = t('bot.work.queueExpiredError')
    request.summary = null
    request.endedAt = now
    request.updatedAt = now
    this.parts.queue.clearWait(request)
    this.parts.resumes.releaseStartupAutoResumeSlot(request.id)
    delete request.cutAt
    delete request.reconnectedAt
    delete request.queuedSince
    delete request.queueAt
    this.notifyBot(
      bot,
      'failed',
      t('bot.work.expiredTitle', { bot: bot.name }),
      t('bot.work.queueExpiredBody', { title: request.title }),
      this.parts.chats.chatSessionOfRequest(bot, request),
    )
    await this.parts.workState.finishRequest(bot, request, 'queued')
  }

  /** Work that waited for its computer started: say so once. */
  noteWaitOver(bot: Bot, request: BotRequest): void {
    if (request.waitingSince === undefined) return
    delete request.waitingSince
    this.notifyBot(
      bot,
      'waiting',
      t('bot.work.startedTitle', { bot: bot.name }),
      t('bot.work.startedBody', { title: request.title, host: request.targetHostName }),
      this.parts.chats.chatSessionOfRequest(bot, request),
    )
  }

  /** Whether a Bot shows notifications of this kind; one not known here shows them. */
  notifies(botId: string, kind: keyof BotNotify): boolean {
    const bot = this.core.bots.get(botId)
    return !bot || normalizeBotNotify(bot.notify)[kind]
  }

  notifyBot(
    bot: Bot,
    kind: keyof BotNotify,
    title: string,
    body: string,
    chatSessionId?: string | null,
  ): void {
    const sessionId = this.parts.chats.openChatOf(bot, chatSessionId)
      ? chatSessionId!
      : bot.mainSessionId
    if (!sessionId || !this.deps.notify || !this.notifies(bot.id, kind)) return
    try {
      this.deps.notify({ botId: bot.id, mainSessionId: sessionId, title, body })
    } catch (error) {
      this.deps.log('warn', `Could not notify about Bot ${bot.id}: ${String(error)}`)
    }
  }

  /** Arms one timer for the soonest work waiting for a computer to expire. */
  armWaitExpiry(): void {
    if (this.core.disposed) return
    let soonest: number | null = null
    for (const request of this.core.requests.values()) {
      const due = this.expiryDue(request)
      if (due !== null && (soonest === null || due < soonest)) soonest = due
    }
    if (this.waitTimer) clearTimeout(this.waitTimer)
    this.waitTimer = null
    if (soonest === null) return
    this.waitTimer = setTimeout(
      () => {
        this.waitTimer = null
        void this.expireWaiting().catch((error: unknown) => {
          this.deps.log('warn', `Could not expire waiting Bot work: ${String(error)}`)
        })
      },
      Math.max(0, soonest - this.core.now()),
    )
    this.waitTimer.unref?.()
  }

  /** Work that waited a day for its computer or in line expires, with one notification each. */
  private async expireWaiting(): Promise<void> {
    if (this.core.disposed) return
    const now = this.core.now()
    for (const request of [...this.core.requests.values()]) {
      if (this.core.disposed) return
      const due = this.expiryDue(request)
      if (due === null || now < due) continue
      const bot = this.core.bots.get(request.botId)
      if (!bot) continue
      if (request.status === 'queued') {
        await this.expireInLine(bot, request)
        continue
      }
      request.status = 'expired'
      request.error = `${request.targetHostName} did not come back online within 24 hours.`
      request.summary = null
      request.endedAt = now
      request.updatedAt = now
      delete request.waitingSince
      this.notifyBot(
        bot,
        'failed',
        t('bot.work.expiredTitle', { bot: bot.name }),
        t('bot.work.expiredBody', { title: request.title, host: request.targetHostName }),
        this.parts.chats.chatSessionOfRequest(bot, request),
      )
      await this.parts.workState.finishRequest(bot, request, 'waiting_host')
    }
    this.armWaitExpiry()
  }

  /** Starts, in order, the work that waited for a computer that came back online. */
  async startWaitingFor(hostId: string): Promise<void> {
    await this.expireWaiting()
    const waiting = [...this.core.requests.values()]
      .filter((r) => r.targetHostId === hostId && r.status === 'waiting_host')
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const request of waiting) {
      const bot = this.core.bots.get(request.botId)
      if (!bot || bot.paused) continue
      try {
        await this.parts.restarts.restartPending(bot, request, { keepWaiting: true })
      } catch (error) {
        const prevStatus = request.status
        request.status = 'failed'
        request.error = error instanceof Error ? error.message : String(error)
        request.endedAt = this.core.now()
        request.updatedAt = this.core.now()
        delete request.waitingSince
        await this.parts.workState.finishRequest(bot, request, prevStatus)
      }
    }
  }

  dispose(): void {
    if (this.waitTimer) clearTimeout(this.waitTimer)
    this.waitTimer = null
  }
}
