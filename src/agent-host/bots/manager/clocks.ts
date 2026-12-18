// The working clocks of triggered work under a time limit, which stop it when the limit is reached.

import type { BotRequest } from '@shared/bots'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

export class BotClocks {
  /** Working clocks of triggered work under a time limit, by request ID. */
  private readonly clocks = new Map<
    string,
    { since: number; timer: ReturnType<typeof setTimeout> | null }
  >()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'minuteMs' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<BotParts, 'queue' | 'targets' | 'workState'>,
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

  dispose(): void {
    for (const clock of this.clocks.values()) if (clock.timer) clearTimeout(clock.timer)
    this.clocks.clear()
  }

  /** Forgets a request's clock, as when the request is removed. */
  dropClock(requestId: string): void {
    this.clocks.delete(requestId)
  }
}
