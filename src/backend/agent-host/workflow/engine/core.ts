// The state every part of the task engine shares: the tasks and the rounds by their session, the
// lock every change takes, and the writes that follow a change.

import type { TaskParts } from './parts'
import { randomBytes } from 'node:crypto'
import type { TaskView } from '@shared/workflow'
import { notFound, HostError, SESSION_CLOSING } from '../../errors'
import { t } from '../../i18n'
import type { RoundRecord, TaskRecord } from '../model'
import { needsOf, summaryOf, viewOf } from '../views'
import { type TaskEngineDeps, pathExists } from './deps'
import type { ReportDeadline } from './report-deadline'
import { moveProviderRefs } from '@shared/agent-providers'

export class TaskCore {
  readonly tasks = new Map<string, TaskRecord>()
  /** Rounds by their session. */
  readonly bySession = new Map<string, { taskId: string; roundId: string }>()
  /** In-flight store.put writes per task id, drained before store.remove during deletion. */
  readonly pendingSaves = new Map<string, Promise<void>>()
  /** Per-worktree single-flight merge queue; never nests `this.locked()`. */
  private readonly worktreeMergeLocks = new Map<string, Promise<void>>()
  /** Aborted when `close()` runs so in-flight git commands exit cleanly. */
  readonly closeController = new AbortController()
  private chain: Promise<unknown> = Promise.resolve()
  closed = false
  readonly now: () => number
  readonly random: () => string
  readonly exists: (path: string) => Promise<boolean>

  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'events' | 'exists' | 'log' | 'now' | 'pullRequests' | 'random' | 'sessions' | 'store'
    >,
    private readonly parts: Pick<TaskParts, 'flow'>,
  ) {
    this.now = deps.now ?? Date.now
    this.random = deps.random ?? (() => randomBytes(6).toString('hex'))
    this.exists = deps.exists ?? pathExists
  }

  /** The task's write still running, if one is. */
  pendingSave(taskId: string): Promise<void> | undefined {
    return this.pendingSaves.get(taskId)
  }

  /** Marks the engine closed, ends what waits on that, and forgets the writes still running. */
  close(): void {
    this.closed = true
    if (!this.closeController.signal.aborted) {
      this.closeController.abort(new Error('Workflow engine closed'))
    }
    this.pendingSaves.clear()
  }

  /**
   * Points tasks' picks at a provider's new id. An id of another computer names its own providers,
   * so steps that run there stay as they are.
   */
  moveProvider(fromId: string, toId: string): Promise<void> {
    return this.locked(() => {
      for (const task of this.tasks.values()) {
        let moved = false
        // In place: a step that is starting holds on to these objects.
        const repoint = (target: object | null | undefined): void => {
          if (!target || ('host' in target && target.host)) return
          const next = moveProviderRefs(target, fromId, toId)
          if (next === target) return
          Object.assign(target, next)
          moved = true
        }
        const { stepModel } = task
        repoint(task.first)
        repoint(task.origin)
        if (stepModel?.mode === 'auto') stepModel.pool?.forEach(repoint)
        else repoint(stepModel?.pick)
        task.autoPool?.forEach(repoint)
        Object.values(task.pins).forEach(repoint)
        Object.values(task.ahead).forEach((held) => repoint(held.by))
        task.workflow.steps.forEach(repoint)
        for (const round of task.rounds) if (!round.hostId) repoint(round.by)
        if (moved) this.save(task, { touchUpdatedAt: false })
      }
    })
  }

  /** 非重入串行互斥锁：持锁回调内禁止调用并等待任何再次获取该锁的方法，复用逻辑需拆为 `*Unlocked`。 */
  locked<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  /** Serializes mutating git merges per worktree without acquiring `this.locked()` inside `fn`. */
  async withWorktreeMergeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.worktreeMergeLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => current)
    this.worktreeMergeLocks.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.worktreeMergeLocks.get(key) === tail) {
        this.worktreeMergeLocks.delete(key)
      }
    }
  }

  isStartingRound(taskId: string, roundId: string, task: TaskRecord, round: RoundRecord): boolean {
    return (
      !this.closed &&
      this.tasks.get(taskId) === task &&
      task.status === 'running' &&
      !task.circuitBreaker?.tripped &&
      !round.pausedByCircuitBreaker &&
      round.state === 'starting' &&
      this.roundOf(taskId, roundId)?.round === round
    )
  }

  pauseStartingRoundOnBreaker(task: TaskRecord, round: RoundRecord): void {
    if (
      !this.closed &&
      this.tasks.get(task.id) === task &&
      task.status === 'running' &&
      task.circuitBreaker?.tripped &&
      round.state === 'starting'
    ) {
      round.state = 'working'
      round.pausedByCircuitBreaker = true
      this.save(task)
    }
  }

  deleteBySessionIfMatch(sessionId: string, taskId: string, roundId: string): void {
    const mapped = this.bySession.get(sessionId)
    if (mapped && mapped.taskId === taskId && mapped.roundId === roundId) {
      this.bySession.delete(sessionId)
    }
  }

  /**
   * 支持超时与取消感知的串行锁排队：若在获得锁前已中止，调用方立刻返回错误，
   * 排在全局队列中的回调轮到执行时直接空转跳过，绝不迟到推进状态机。
   */
  async lockedCancellable<T>(
    deadline: ReportDeadline,
    fn: () => Promise<T> | T,
  ): Promise<{ value: T; lockWaitMs: number }> {
    deadline.throwIfAborted('lock_wait')
    const waitStart = Date.now()
    let entered = false
    let lockWaitMs = 0
    const queued = this.locked(async () => {
      if (deadline.aborted) return undefined as T
      entered = true
      lockWaitMs = Date.now() - waitStart
      deadline.throwIfAborted('commit')
      return await fn()
    })
    const value = await deadline.race(queued, () => (entered ? 'commit' : 'lock_wait'))
    return { value, lockWaitMs }
  }

  view(task: TaskRecord): TaskView {
    const sessions = [
      ...new Set(task.rounds.flatMap((r) => (r.sessionId && !r.hostId ? [r.sessionId] : []))),
    ]
    return viewOf(task, this.deps.pullRequests?.(sessions) ?? [])
  }

  task(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId)
    if (!task) throw notFound(t('tasks.notFound'))
    return task
  }

  // Starting.

  roundOf(taskId: string, roundId: string): { task: TaskRecord; round: RoundRecord } | null {
    const task = this.tasks.get(taskId)
    const round = task?.rounds.find((r) => r.id === roundId)
    return task && round ? { task, round } : null
  }

  mustRound(taskId: string, roundId: string): { task: TaskRecord; round: RoundRecord } {
    const found = this.roundOf(taskId, roundId)
    if (!found) throw notFound(t('tasks.noStep'))
    return found
  }

  roundOfSession(sessionId: string): { task: TaskRecord; round: RoundRecord } | null {
    const ref = this.bySession.get(sessionId)
    if (!ref) return null
    const found = this.roundOf(ref.taskId, ref.roundId)
    if (!found) return null
    // A session resumed by a later round of its step answers for that round.
    const latest = found.task.rounds.findLast((r) => r.sessionId === sessionId)
    return latest ? { task: found.task, round: latest } : found
  }

  async message(sessionId: string, text: string, due?: () => boolean): Promise<void> {
    try {
      await this.deps.sessions.send(sessionId, text, due)
    } catch (error) {
      await this.messageFailed(sessionId, error, due)
    }
  }

  /** Stops a step whose session is closing: no turn follows there to move the step on. */
  async messageFailed(sessionId: string, error: unknown, due?: () => boolean): Promise<void> {
    const { message } = error as Error
    this.deps.log('warn', `Could not message a step's session: ${message}`)
    if (!(error instanceof HostError) || error.code !== 'busy') return
    if ((error.data as { reason?: unknown } | undefined)?.reason !== SESSION_CLOSING) return
    await this.locked(() => {
      if (this.closed || (due && !due())) return
      const found = this.roundOfSession(sessionId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
      if (round.state !== 'working' && round.state !== 'picking') return
      this.parts.flow.stick(round, 'start_failed', message)
      this.save(task)
      this.parts.flow.pump()
    })
  }

  /**
   * Stores the task, tells clients and notifies once each time it starts to need the user. A
   * step's session asking notifies by itself, so that alone does not.
   */
  save(task: TaskRecord, options: { touchUpdatedAt?: boolean } = {}): void {
    if (this.closed || this.tasks.get(task.id) !== task) return
    if (options.touchUpdatedAt !== false) task.updatedAt = this.now()
    const needing = needsOf(task).some((need) => need.kind !== 'asking' || need.question)
    if (needing && !task.needing) {
      task.unread = true
      this.deps.events.attention(summaryOf(task), 'needs-you')
    }
    task.needing = needing
    const write: Promise<void> = this.deps.store.put(task).then(
      () => undefined,
      (error: unknown) => {
        this.deps.log('error', `Could not store task ${task.id}: ${(error as Error).message}`)
      },
    )
    const prev = this.pendingSaves.get(task.id)
    const tracked = prev ? Promise.all([prev, write]).then(() => undefined) : write
    this.pendingSaves.set(task.id, tracked)
    void tracked.finally(() => {
      if (this.pendingSaves.get(task.id) === tracked) this.pendingSaves.delete(task.id)
    })
    this.deps.events.changed(this.view(task))
  }
}
