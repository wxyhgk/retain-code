// The circuit breakers that pause a task that runs too long or too many rounds, their timer and
// their extension.

import {
  type CircuitBreakerKind,
  DEFAULT_EXTEND_DURATION_MINUTES,
  DEFAULT_EXTEND_ROUNDS,
  type TaskView,
} from '@shared/workflow'
import { HostError } from '../../errors'
import { t } from '../../i18n'
import type { TaskRecord } from '../model'
import { carryOnPrompt, structuredCarryOnPrompt } from '../prompts'
import type { TaskEngineDeps } from './deps'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { isInteractiveStep } from '../round-state'
import { takeAnswer } from '../ask-user'

export class CircuitBreakers {
  private breakerTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'log' | 'sessions'>,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow' | 'hosts' | 'remote'>,
  ) {}

  /** Stops the timer that checks the breakers. */
  close(): void {
    if (this.breakerTimer) clearTimeout(this.breakerTimer)
    this.breakerTimer = null
  }

  /**
   * Resumes a task paused by its global circuit breaker (`max_rounds` or `max_duration`),
   * granting additional rounds/minutes (or removing the tripped cap) and safely waking paused work.
   */
  extendCircuitBreaker(
    taskId: string,
    options: {
      addRounds?: number
      addDurationMinutes?: number
      unlimited?: boolean
      note?: string | null
    } = {},
  ): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const cb = task.circuitBreaker
      if (!cb?.tripped) throw new HostError('conflict', t('tasks.notPausedByBreaker'))
      const now = this.core.now()
      const tripped = cb.tripped
      cb.pausedMs += Math.max(0, now - tripped.at)
      const text = options.note?.trim() || null

      if (options.unlimited === true) {
        if (tripped.kind === 'max_rounds') cb.maxRounds = null
        else cb.maxDurationMinutes = null
      } else {
        const shouldExtendRounds = options.addRounds !== undefined || tripped.kind === 'max_rounds'
        const shouldExtendDuration =
          options.addDurationMinutes !== undefined || tripped.kind === 'max_duration'
        if (shouldExtendRounds) {
          const delta = options.addRounds ?? DEFAULT_EXTEND_ROUNDS
          const base = Math.max(cb.maxRounds ?? 0, task.rounds.length)
          cb.maxRounds = base + delta
        }
        if (shouldExtendDuration) {
          const delta = options.addDurationMinutes ?? DEFAULT_EXTEND_DURATION_MINUTES
          const elapsedMin = Math.ceil(this.activeElapsedMs(task, now) / 60_000)
          const base = Math.max(cb.maxDurationMinutes ?? 0, elapsedMin)
          cb.maxDurationMinutes = base + delta
        }
      }
      cb.tripped = null

      // Resume rounds that were gracefully paused in-flight when the circuit breaker tripped.
      for (const round of task.rounds) {
        if (!round.pausedByCircuitBreaker) continue
        delete round.pausedByCircuitBreaker
        if (text) {
          round.retryNote = text
          // The note is the user's answer, as a reply in the step's session is.
          takeAnswer(round)
        } else if (round.question) {
          // It may have been answered there meanwhile, and the step reported since.
          if (round.hostId) void this.parts.remote.reconcileRemoteRound(task.id, round.id)
          continue
        }
        if (round.state === 'working' || round.state === 'picking') {
          if (round.sessionId) {
            const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
            const message = [
              text,
              round.structuredReport
                ? structuredCarryOnPrompt(interactive)
                : carryOnPrompt(round.state === 'picking', interactive),
            ]
              .filter(Boolean)
              .join('\n\n')
            if (round.hostId) {
              const sendToken = this.parts.remote.resetRemoteRuntimeForSend(round.id)
              void this.parts.hosts.deliverRemoteRoundMessage(
                task.id,
                round.id,
                round.hostId,
                round.sessionId,
                message,
                { sendToken },
              )
            } else if (this.deps.sessions.has(round.sessionId)) {
              void this.core.message(round.sessionId, message)
            } else {
              this.core.bySession.delete(round.sessionId)
              round.sessionId = null
              this.parts.flow.stick(round, 'session_gone', null)
            }
          } else {
            round.state = 'queued'
          }
        }
      }
      if (text) {
        for (const waiting of task.waiting) {
          if (!waiting.retryNote) waiting.retryNote = text
        }
      }

      this.parts.flow.advance(task)
      this.core.save(task)
      this.armBreakerTimer()
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** Active wall-clock milliseconds elapsed for `task`, excluding time spent paused by the breaker. */
  private activeElapsedMs(task: TaskRecord, now = this.core.now()): number {
    const cb = task.circuitBreaker
    const paused = cb?.pausedMs ?? 0
    const end = cb?.tripped ? cb.tripped.at : (task.endedAt ?? now)
    return Math.max(0, end - task.createdAt - paused)
  }

  /** Checks and trips the global duration breaker if elapsed active time reached the configured cap. */
  checkDurationBreaker(task: TaskRecord, now = this.core.now()): boolean {
    const cb = task.circuitBreaker
    if (!cb || cb.tripped || cb.maxDurationMinutes === null) return false
    const elapsedMs = this.activeElapsedMs(task, now)
    if (elapsedMs < cb.maxDurationMinutes * 60_000) return false
    this.tripCircuitBreaker(task, 'max_duration', now, elapsedMs, cb.maxDurationMinutes)
    return true
  }

  /** Checks and trips the global round breaker before creating another step round. */
  checkRoundBreaker(task: TaskRecord, now = this.core.now()): boolean {
    const cb = task.circuitBreaker
    if (!cb || cb.tripped || cb.maxRounds === null) return false
    if (task.rounds.length < cb.maxRounds) return false
    const elapsedMs = this.activeElapsedMs(task, now)
    this.tripCircuitBreaker(task, 'max_rounds', now, elapsedMs, cb.maxRounds)
    return true
  }

  /**
   * Safely converges a running task into a circuit-breaker pause (`needs_you`):
   * cancels active turns so no further quota is consumed, marks in-flight rounds as paused rather
   * than stuck, keeps waiting steps intact, and frees host working slots for other tasks.
   */
  private tripCircuitBreaker(
    task: TaskRecord,
    kind: CircuitBreakerKind,
    now: number,
    elapsedMs: number,
    limit: number,
  ): void {
    const cb = task.circuitBreaker
    if (!cb || cb.tripped) return
    cb.tripped = {
      kind,
      at: now,
      rounds: task.rounds.length,
      elapsedMs,
      limit,
    }
    for (const round of task.rounds) {
      if (round.state === 'starting' || round.state === 'working' || round.state === 'picking') {
        round.pausedByCircuitBreaker = true
        round.reminded = false
        const { question } = round
        this.parts.flow.leaveWorking(round)
        if (question) round.question = question
        if (round.sessionId) {
          if (round.hostId) {
            void this.parts.hosts.stopRemoteSession(round.hostId, round.sessionId)
          } else {
            void this.deps.sessions.cancel(round.sessionId).catch(() => {})
          }
        }
      }
    }
    this.deps.log(
      'info',
      `Workflow task ${task.id} tripped circuit breaker (${kind}: rounds=${task.rounds.length}, elapsedMs=${elapsedMs}, limit=${limit})`,
    )
  }

  /** Evaluates duration circuit breakers across all running tasks (must hold engine lock). */
  checkCircuitBreakersUnlocked(): boolean {
    const now = this.core.now()
    let trippedAny = false
    for (const task of this.core.tasks.values()) {
      if (task.status !== 'running' || task.circuitBreaker?.tripped) continue
      if (this.checkDurationBreaker(task, now)) {
        this.core.save(task)
        trippedAny = true
      }
    }
    return trippedAny
  }

  /** Timer callback checking whether any running task crossed its global duration limit. */
  checkCircuitBreakers(): void {
    if (this.core.closed) return
    void this.core.locked(() => {
      if (this.core.closed) return
      const tripped = this.checkCircuitBreakersUnlocked()
      this.armBreakerTimer()
      if (tripped) {
        this.parts.hosts.syncRemoteEvents()
        this.parts.flow.pump()
      }
    })
  }

  /** Arms a single timer for the soonest active global duration deadline across running tasks. */
  armBreakerTimer(): void {
    let soonest: number | null = null
    for (const task of this.core.tasks.values()) {
      if (task.status !== 'running') continue
      const cb = task.circuitBreaker
      if (!cb || cb.tripped || cb.maxDurationMinutes === null) continue
      const deadline = task.createdAt + cb.pausedMs + cb.maxDurationMinutes * 60_000
      soonest = soonest === null ? deadline : Math.min(soonest, deadline)
    }
    if (this.breakerTimer) clearTimeout(this.breakerTimer)
    this.breakerTimer = null
    if (soonest === null || this.core.closed) return
    const delay = Math.min(Math.max(soonest - this.core.now(), 0), 2 ** 31 - 1)
    this.breakerTimer = setTimeout(() => this.checkCircuitBreakers(), delay)
    this.breakerTimer.unref?.()
  }
}
