// Loading the tasks at startup, and carrying on the rounds that were working when the host stopped.

import { HostError } from '../../errors'
import { resumePrompt, structuredResumePrompt } from '../prompts'
import type { TaskEngineDeps } from './deps'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { isInteractiveStep } from '../round-state'
import type { TaskRecord } from '../model'

export class TaskRestore {
  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'fromOutside' | 'log' | 'remote' | 'sessions' | 'store'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'branches' | 'breakers' | 'flow' | 'hosts' | 'remote'>,
  ) {}

  async load(options?: { deferRemote?: boolean }): Promise<void> {
    const tasks = await this.deps.store.all()
    let hasRemoteWork = false
    for (const task of tasks) {
      this.core.tasks.set(task.id, task)
      for (const round of task.rounds) {
        if (round.sessionId) {
          if (round.hostId) {
            this.parts.remote.track(round.hostId, round.sessionId, {
              taskId: task.id,
              roundId: round.id,
            })
          } else {
            this.core.bySession.set(round.sessionId, { taskId: task.id, roundId: round.id })
          }
        }
      }
      if (task.status === 'running' && this.parts.hosts.taskUsesRemote(task)) hasRemoteWork = true
    }
    this.parts.remote.defer(options?.deferRemote === true)
    const toReconcile: { taskId: string; roundId: string }[] = []
    await this.core.locked(async () => {
      for (const task of this.core.tasks.values()) {
        let changed = task.outside === undefined && this.settleOrigin(task)
        if (task.status !== 'running') {
          if (changed) this.core.save(task)
          continue
        }
        for (const round of task.rounds) {
          if (round.asking) {
            // Pending permission/question cards live in memory and do not survive a restart.
            round.asking = false
            changed = true
          }
          // Tasks paused by a tripped circuit breaker stay safely paused across restarts.
          if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) continue
          if (round.state === 'starting') {
            // Its session may not have been made before the restart; make it again.
            round.state = 'queued'
            changed = true
          } else if ((round.state === 'working' || round.state === 'picking') && !round.limited) {
            if (!round.sessionId) {
              // Interrupted before a step session was persisted; surface as stuck for explicit retry.
              this.parts.flow.stick(
                round,
                'start_failed',
                'Interrupted by a restart before the step session was recorded.',
              )
              changed = true
            } else if (round.hostId) {
              if (!this.deps.remote) {
                this.parts.flow.stick(
                  round,
                  'start_failed',
                  'Cross-host bridge is not available on this host.',
                )
                changed = true
              } else {
                // Remote step may still be running on target host; reconcile asynchronously after boot.
                this.parts.remote.reconcileAfterBoot(round.id)
                toReconcile.push({ taskId: task.id, roundId: round.id })
              }
            } else {
              // A step a plan limit holds goes on when its session carries on, or the user retries.
              const interactiveWorking =
                round.state === 'working' && isInteractiveStep(task, round.stepId)
              if (round.question || (interactiveWorking && round.awaitingUser === true)) {
                // 步骤在重启前已处于等待用户回复态：保持存活静候用户输入，绝不误发催促续跑消息。
                if (!this.deps.sessions.has(round.sessionId)) {
                  this.core.bySession.delete(round.sessionId)
                  round.sessionId = null
                  this.parts.flow.stick(round, 'session_gone', null)
                  changed = true
                }
                continue
              }
              round.reminded = false
              const owed =
                round.state === 'picking' && round.picks
                  ? round.picks.needed.filter((id) => !round.picks!.made.includes(id))
                  : null
              void this.resumeLocalRound(
                task.id,
                round.id,
                round.sessionId,
                round.structuredReport
                  ? structuredResumePrompt(interactiveWorking)
                  : resumePrompt(owed, interactiveWorking),
              )
            }
          }
        }
        if (changed) this.core.save(task)
      }
      this.parts.breakers.checkCircuitBreakersUnlocked()
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      this.parts.breakers.armBreakerTimer()
    })
    // Reads the disk, which may be slow, so the start does not wait for it.
    void this.parts.branches.reconcile().catch((error: unknown) => {
      this.deps.log('warn', `Could not check the tasks' worktrees: ${(error as Error).message}`)
    })
    this.parts.remote.loaded(hasRemoteWork, toReconcile)
  }

  /**
   * Marks a task stored before 0.1.97 from the session it started from, which tells as well as
   * anything still can; a task that ended may be opened again. True when the record is to be saved.
   */
  private settleOrigin(task: TaskRecord): boolean {
    task.outside = task.from !== null && this.deps.fromOutside?.(task.from.sessionId) === true
    if (!task.outside) return task.status === 'running'
    for (const round of task.rounds) {
      if (round.sessionId && !round.hostId) {
        this.deps.sessions.updateTaskMeta?.(round.sessionId, { outside: true })
      }
    }
    return true
  }

  private async resumeLocalRound(
    taskId: string,
    roundId: string,
    sessionId: string,
    text: string,
  ): Promise<void> {
    try {
      await this.deps.sessions.send(sessionId, text)
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') {
        await this.core.locked(() => {
          const found = this.core.roundOf(taskId, roundId)
          if (
            !found ||
            found.task.status !== 'running' ||
            (found.round.state !== 'working' && found.round.state !== 'picking')
          ) {
            return
          }
          this.core.bySession.delete(sessionId)
          found.round.sessionId = null
          this.parts.flow.stick(found.round, 'session_gone', null)
          this.core.save(found.task)
          this.parts.flow.pump()
        })
        return
      }
      await this.core.messageFailed(sessionId, error)
    }
  }
}
