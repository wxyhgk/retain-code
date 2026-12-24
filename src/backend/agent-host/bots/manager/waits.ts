// Work waiting for a host or a computer: noted, notified, and expired when it waits too long.

import {
  type Bot,
  BOT_QUEUE_EXPIRE_MS,
  type BotNotify,
  type BotRequest,
  normalizeBotNotify,
  type BotWorkSessionState,
} from '@shared/bots'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { WAIT_HOST_MS, WAITING_HOST_RECONCILE_MS } from '../manager-timings'
import { setWorkError } from '../outside-reasons'

export class BotWaits {
  /** Fires when the soonest work waiting for a computer expires. */
  private waitTimer: ReturnType<typeof setTimeout> | null = null

  /** Periodically reconciles `waiting_host` work so online peers never stay stranded without an edge event. */
  private waitingHostReconcileTimer: ReturnType<typeof setTimeout> | null = null

  /** Request IDs currently executing start/retry/move/waiting-host reconciliation. */
  readonly activeRequestStarts = new Set<string>()

  /** Request IDs with an in-flight remote `dispatch_session` call. */
  readonly dispatchingRemote = new Set<string>()

  /** Remote `session_update` payloads observed while `dispatch_session` was still awaiting its RPC reply. */
  readonly observedRemoteDispatches = new Map<
    string,
    {
      sessionId: string
      branch?: string | null
      worktree?: boolean
      baseBranch?: string | null
      createdAt?: number
      state: BotWorkSessionState
      deliveryAt?: number | null
    }
  >()

  /** Serializes `startWaitingFor(hostId)` per target host so concurrent online/list triggers never duplicate launches. */
  private readonly waitingHostFlushes = new Map<string, Promise<void>>()

  private readonly waitingHostFlushAgain = new Set<string>()

  /** Last probe failure message logged per waiting_host request to avoid spamming logs across retries. */
  readonly lastWaitingProbeFailure = new Map<string, string>()

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'log' | 'notify' | 'queueExpireMs' | 'remote' | 'waitHostMs' | 'waitingHostReconcileMs'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelInbound'
      | 'chats'
      | 'inbound'
      | 'queries'
      | 'queue'
      | 'restarts'
      | 'resumes'
      | 'targetsUnit'
      | 'webhookSessions'
      | 'workState'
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
      this.parts.chats.noticeSessionOf(bot, request),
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
      this.parts.chats.noticeSessionOf(bot, request),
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
    const opens =
      chatSessionId &&
      (this.parts.chats.openChatOf(bot, chatSessionId) ||
        this.parts.queries.findLatestRequestForSession(null, chatSessionId))
    const sessionId = opens ? chatSessionId : bot.mainSessionId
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
    for (const waiting of [this.parts.webhookSessions, this.parts.channelInbound.waiting]) {
      const due = waiting.nextExpiry()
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

  private waitingHostReconcileMs(): number {
    return this.deps.waitingHostReconcileMs ?? WAITING_HOST_RECONCILE_MS
  }

  hasWaitingHostRequests(): boolean {
    for (const req of this.core.requests.values()) {
      if (
        req.targetHostId !== null &&
        req.status === 'waiting_host' &&
        req.archivedAt === null &&
        !req.supersededBy
      ) {
        return true
      }
    }
    return false
  }

  /** Arms a periodic sweep while `waiting_host` requests exist so already-online hosts never stay stuck. */
  armWaitingHostReconcile(): void {
    if (this.core.disposed || !this.deps.remote || !this.hasWaitingHostRequests()) {
      if (this.waitingHostReconcileTimer) {
        clearTimeout(this.waitingHostReconcileTimer)
        this.waitingHostReconcileTimer = null
      }
      return
    }
    if (this.waitingHostReconcileTimer) return
    const delay = this.waitingHostReconcileMs()
    if (!(delay > 0)) return
    this.waitingHostReconcileTimer = setTimeout(() => {
      this.waitingHostReconcileTimer = null
      void this.reconcileWaitingHosts()
        .catch((error: unknown) => {
          this.deps.log('warn', `Could not reconcile waiting Bot work: ${String(error)}`)
        })
        .finally(() => {
          this.armWaitingHostReconcile()
        })
    }, delay)
    this.waitingHostReconcileTimer.unref?.()
  }

  /** Reconciles all `waiting_host` requests whose paired target hosts are already online. */
  async reconcileWaitingHosts(): Promise<void> {
    if (this.core.disposed || !this.deps.remote) return
    await this.expireWaiting()
    if (this.core.disposed) return
    const hostIds = new Set<string>()
    for (const req of this.core.requests.values()) {
      if (
        req.targetHostId !== null &&
        req.status === 'waiting_host' &&
        req.archivedAt === null &&
        !req.supersededBy &&
        !this.activeRequestStarts.has(req.id)
      ) {
        hostIds.add(req.targetHostId)
      }
    }
    if (hostIds.size === 0) return
    const { targets, remoteOk } = await this.parts.targetsUnit.discoverAllTargetsWithStatus({
      skipWaitingTrigger: true,
    })
    if (this.core.disposed || !remoteOk) return
    const onlineIds = new Set(
      targets.filter((target) => target.hostId !== null && target.online).map((t) => t.hostId!),
    )
    for (const hostId of hostIds) {
      if (this.core.disposed) return
      if (!onlineIds.has(hostId)) continue
      await this.startWaitingFor(hostId)
    }
  }

  /** Work that waited a day for its computer or in line expires, with one notification each. */
  private async expireWaiting(): Promise<void> {
    if (this.core.disposed) return
    const { waiting } = this.parts.channelInbound
    if (this.parts.webhookSessions.nextExpiry() !== null || waiting.nextExpiry() !== null) {
      this.parts.inbound.wakeWaitingMessages()
      await Promise.all([this.parts.webhookSessions.settled(), waiting.settled()])
      if (this.core.disposed) return
    }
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
      setWorkError(
        request,
        `${request.targetHostName} did not come back online within 24 hours.`,
        'host_offline',
      )
      request.summary = null
      request.endedAt = now
      request.updatedAt = now
      delete request.waitingSince
      this.notifyBot(
        bot,
        'failed',
        t('bot.work.expiredTitle', { bot: bot.name }),
        t('bot.work.expiredBody', { title: request.title, host: request.targetHostName }),
        this.parts.chats.noticeSessionOf(bot, request),
      )
      await this.parts.workState.finishRequest(bot, request, 'waiting_host')
    }
    this.armWaitExpiry()
    this.armWaitingHostReconcile()
  }

  /** Starts or adopts, in order, the work that waited for a computer that is online. */
  startWaitingFor(hostId: string): Promise<void> {
    const existing = this.waitingHostFlushes.get(hostId)
    if (existing) {
      this.waitingHostFlushAgain.add(hostId)
      return existing
    }
    const run = (async () => {
      try {
        do {
          this.waitingHostFlushAgain.delete(hostId)
          await this.startWaitingForOnce(hostId)
        } while (this.waitingHostFlushAgain.has(hostId) && !this.core.disposed)
      } finally {
        this.waitingHostFlushes.delete(hostId)
        this.waitingHostFlushAgain.delete(hostId)
      }
    })()
    this.waitingHostFlushes.set(hostId, run)
    return run
  }

  private async startWaitingForOnce(hostId: string): Promise<void> {
    await this.expireWaiting()
    if (this.core.disposed) return
    const waiting = [...this.core.requests.values()]
      .filter(
        (r) =>
          r.targetHostId === hostId &&
          r.status === 'waiting_host' &&
          r.archivedAt === null &&
          !r.supersededBy,
      )
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const request of waiting) {
      if (this.core.disposed) return
      if (
        this.core.requests.get(request.id) !== request ||
        request.status !== 'waiting_host' ||
        request.archivedAt !== null ||
        request.supersededBy ||
        this.activeRequestStarts.has(request.id)
      ) {
        continue
      }
      const bot = this.core.bots.get(request.botId)
      if (!bot) continue
      this.activeRequestStarts.add(request.id)
      try {
        // Adopt any already-created remote session first (even if paused or slots are full)
        // so timed-out/disconnected dispatches never spawn duplicate remote sessions.
        if (request.sessionId === null) {
          const probe = await this.parts.restarts.findExistingRemoteSession(request)
          if (this.core.disposed) return
          if (probe.kind === 'found') {
            this.lastWaitingProbeFailure.delete(request.id)
            await this.parts.restarts.adoptRemoteSession(bot, request, probe.match)
            continue
          }
          if (probe.kind === 'offline') {
            this.lastWaitingProbeFailure.delete(request.id)
            break
          }
          if (probe.kind === 'failed') {
            if (this.lastWaitingProbeFailure.get(request.id) !== probe.message) {
              this.lastWaitingProbeFailure.set(request.id, probe.message)
              this.deps.log(
                'warn',
                `Could not probe existing remote Bot work ${request.id} on ${request.targetHostName}: ${probe.message}`,
              )
            }
            continue
          }
          this.lastWaitingProbeFailure.delete(request.id)
          if (
            this.core.requests.get(request.id) !== request ||
            request.status !== 'waiting_host' ||
            request.archivedAt !== null ||
            request.supersededBy ||
            request.sessionId !== null
          ) {
            continue
          }
        }
        const freshBot = this.core.bots.get(request.botId)
        if (!freshBot || freshBot.paused) continue
        await this.parts.restarts.restartPendingInternal(freshBot, request, { keepWaiting: true })
      } catch (error) {
        if (this.core.disposed) return
        const prevStatus = request.status
        request.status = 'failed'
        request.error = error instanceof Error ? error.message : String(error)
        request.endedAt = this.core.now()
        request.updatedAt = this.core.now()
        delete request.waitingSince
        await this.parts.workState.finishRequest(bot, request, prevStatus)
      } finally {
        this.activeRequestStarts.delete(request.id)
      }
    }
  }

  dispose(): void {
    if (this.waitTimer) clearTimeout(this.waitTimer)
    this.waitTimer = null
    if (this.waitingHostReconcileTimer) clearTimeout(this.waitingHostReconcileTimer)
    this.waitingHostReconcileTimer = null
    this.activeRequestStarts.clear()
    this.dispatchingRemote.clear()
    this.observedRemoteDispatches.clear()
    this.waitingHostFlushes.clear()
    this.waitingHostFlushAgain.clear()
    this.lastWaitingProbeFailure.clear()
  }
}
