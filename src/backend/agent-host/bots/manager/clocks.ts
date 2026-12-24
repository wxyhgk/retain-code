// The working clocks of triggered work under a time limit, which stop it when the limit is reached.

import type { BotRequest } from '@shared/bots'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import type { WorkStallMonitor } from '../manager-state'

export class BotClocks {
  /** Working clocks of triggered work under a time limit, by request ID. */
  readonly clocks = new Map<
    string,
    { since: number; timer: ReturnType<typeof setTimeout> | null }
  >()

  /** Runtime post-reply/delivery stall and inactivity monitors for running local work requests. */
  readonly workStalls = new Map<string, WorkStallMonitor>()

  /** Active local work session ID -> request ID index for O(1) streaming activity notifications. */
  readonly workStallSessionToRequest = new Map<string, string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'minuteMs' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'queries' | 'queue' | 'targets' | 'workStall' | 'workState'
    >,
  ) {}

  /** Work someone or something else triggered has a time limit; the owner's own has none. */
  private timeLimited(request: BotRequest): boolean {
    return this.parts.queue.isTriggered(request)
  }

  /**
   * Runs a time-limited request's clock while its session works and stops it otherwise, so waits
   * for the user or for a computer do not count.
   */
  syncClock(request: BotRequest): void {
    const clock = this.clocks.get(request.id)
    const working =
      !this.core.disposed &&
      request.status === 'running' &&
      request.cutAt === undefined &&
      request.archivedAt === null &&
      this.core.requests.get(request.id) === request &&
      this.timeLimited(request)
    if (!working) {
      if (!clock) return
      if (clock.timer) clearTimeout(clock.timer)
      this.clocks.delete(request.id)
      request.workedMs = (request.workedMs ?? 0) + Math.max(0, this.core.now() - clock.since)
      return
    }
    if (clock) return
    const bot = this.core.bots.get(request.botId)
    if (!bot) return
    const next: { since: number; timer: ReturnType<typeof setTimeout> | null } = {
      since: this.core.now(),
      timer: null,
    }
    this.clocks.set(request.id, next)
    // 仅当用户显式开启了触发会话时长上限时才挂载超时定时器；默认无限制仅累计工作时长。
    if (bot.limits.timeLimitMinutes !== null) {
      const limitMs = bot.limits.timeLimitMinutes * (this.deps.minuteMs ?? 60_000)
      const left = limitMs - (request.workedMs ?? 0)
      next.timer = setTimeout(() => void this.reachTimeLimit(request.id), Math.max(0, left))
      next.timer.unref?.()
    }
  }

  /** Stops time-limited work that used up its working time, and records why. */
  private async reachTimeLimit(requestId: string): Promise<void> {
    if (this.core.disposed) return
    const request = this.core.requests.get(requestId)
    const bot = request ? this.core.bots.get(request.botId) : undefined
    if (!request || !bot || request.status !== 'running' || bot.limits.timeLimitMinutes === null) {
      return
    }
    const prevStatus = request.status
    request.status = 'failed'
    request.error = `Stopped at the ${bot.limits.timeLimitMinutes}-minute time limit.`
    request.endedAt = this.core.now()
    request.updatedAt = this.core.now()
    this.syncClock(request)
    this.clearWorkStallMonitor(request.id)
    if (request.sessionId) {
      try {
        if (request.targetHostId === null) {
          const stop = this.deps.sessions.stopSession ?? this.deps.sessions.cancelSession
          await stop?.(request.sessionId)
        } else {
          const res = await this.parts.targets.callRemote({
            kind: 'stop_session',
            hostId: request.targetHostId,
            sessionId: request.sessionId,
          })
          if (!res.ok) throw new Error(res.message)
        }
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not stop Bot work ${request.id} at its time limit: ${String(error)}`,
        )
      }
    }
    if (this.core.disposed) return
    this.deps.log('info', `Bot work ${request.id} stopped at its time limit`)
    await this.parts.workState.finishRequest(bot, request, prevStatus)
  }

  /** Handles live streaming/tool activity or background-wait state changes from a local `bot_work` session. */
  onLocalSessionActivity(sessionId: string, kind: 'activity' | 'state' = 'activity'): void {
    if (this.core.disposed || !this.core.loaded) return
    const indexedId = this.workStallSessionToRequest.get(sessionId)
    const request =
      (indexedId ? this.core.requests.get(indexedId) : undefined) ??
      this.parts.queries.findLatestRequestForSession(null, sessionId)
    if (
      !request ||
      request.targetHostId !== null ||
      request.sessionId !== sessionId ||
      request.status !== 'running' ||
      request.archivedAt !== null ||
      request.cutAt !== undefined
    ) {
      return
    }
    this.parts.workStall.syncWorkStallMonitor(request, { activityKind: kind })
  }

  clearWorkStallTimers(monitor: WorkStallMonitor): void {
    if (monitor.noticeTimer !== null) {
      clearTimeout(monitor.noticeTimer)
      monitor.noticeTimer = null
    }
    monitor.noticeDueAt = 0
    monitor.noticeThresholdMs = 0
    if (monitor.inactivityTimer !== null) {
      clearTimeout(monitor.inactivityTimer)
      monitor.inactivityTimer = null
    }
    monitor.inactivityDueAt = 0
    monitor.inactivityLimitMs = 0
  }

  clearWorkStallMonitor(requestId: string): void {
    const existing = this.workStalls.get(requestId)
    if (!existing) return
    this.clearWorkStallTimers(existing)
    this.workStalls.delete(requestId)
    if (this.workStallSessionToRequest.get(existing.sessionId) === requestId) {
      this.workStallSessionToRequest.delete(existing.sessionId)
    }
  }

  dispose(): void {
    for (const clock of this.clocks.values()) if (clock.timer) clearTimeout(clock.timer)
    this.clocks.clear()
    for (const monitor of this.workStalls.values()) this.clearWorkStallTimers(monitor)
    this.workStalls.clear()
    this.workStallSessionToRequest.clear()
  }

  /** Forgets a request's clock, as when the request is removed. */
  dropClock(requestId: string): void {
    this.clocks.delete(requestId)
  }
}
