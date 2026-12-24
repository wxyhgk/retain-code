// Rounds a plan limit holds: the timer that looks again when one resets, and the user's choice to
// ignore them.

import type { TaskView } from '@shared/workflow'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import { stepOf } from '../graph'
import { carryOnPrompt, structuredCarryOnPrompt } from '../prompts'
import { WORKING } from '../views'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { isInteractiveStep } from '../round-state'

export class PlanLimits {
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow' | 'hosts' | 'remote' | 'turns'>,
  ) {}

  /** Stops the timer that looks again when a plan limit resets. */
  close(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /**
   * 为本次工作流标记跳过本地套餐限额预检，并立即解除当前所有受限额阻塞的等待步骤与限额暂停轮次，
   * 方便账号有额外积分/余额的用户在启动等待态与步骤继续等待态直接放行执行。
   */
  ignorePlanLimits(
    taskId: string,
    stepId: string | null = null,
    note: string | null = null,
  ): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (stepId !== null && !stepOf(task.workflow, stepId)) {
        throw notFound(t('tasks.notFound'))
      }
      const text = note?.trim() || null
      task.ignorePlanLimits = true

      // 唤醒当前任务中所有因套餐限额暂停的活跃轮次（附带说明仅传递给触发该操作的步骤）。
      for (const round of task.rounds) {
        if (!WORKING.has(round.state) || !round.limited) continue
        const stepNote = stepId === null || round.stepId === stepId ? text : null
        round.limited = null
        delete round.awaitingUser
        if (stepNote) round.retryNote = stepNote
        this.parts.turns.forget(round.id)
        const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
        const message = [
          stepNote,
          round.structuredReport
            ? structuredCarryOnPrompt(interactive)
            : carryOnPrompt(round.state === 'picking', interactive),
        ]
          .filter(Boolean)
          .join('\n\n')
        if (round.sessionId) {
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
          } else {
            void this.core.message(round.sessionId, message)
          }
        }
      }

      // Clear waiting steps blocked by local plan limits (including pool candidates held only by limits).
      for (const waiting of task.waiting) {
        const blockedByLimit =
          waiting.blocked?.kind === 'limit' ||
          (waiting.blocked?.kind === 'pool_unavailable' &&
            waiting.blocked.issues.some((issue) => issue.why === 'limit'))
        if (!blockedByLimit) continue
        waiting.blocked = null
        if (text && (stepId === null || waiting.stepId === stepId)) {
          waiting.retryNote = text
        }
      }

      this.parts.flow.advance(task)
      this.core.save(task)
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** The user changed how many step sessions may work at once. */
  limitChanged(): void {
    void this.core.locked(() => this.parts.flow.pump())
  }

  /** Steps held by a used-up limit start again when it resets. */
  armLimitTimer(): void {
    let soonest: number | null = null
    for (const task of this.core.tasks.values()) {
      for (const waiting of task.waiting) {
        const blocked = waiting.blocked
        if (blocked?.kind === 'limit' && blocked.resetsAt !== null) {
          soonest = soonest === null ? blocked.resetsAt : Math.min(soonest, blocked.resetsAt)
        } else if (blocked?.kind === 'pool_unavailable') {
          for (const issue of blocked.issues) {
            if (issue.why === 'limit' && issue.resetsAt != null) {
              soonest = soonest === null ? issue.resetsAt : Math.min(soonest, issue.resetsAt)
            }
          }
        }
      }
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (soonest === null || this.core.closed) return
    const delay = Math.min(Math.max(soonest - this.core.now(), 0) + 5_000, 2 ** 31 - 1)
    this.timer = setTimeout(() => this.parts.flow.recheck(), delay)
    this.timer.unref?.()
  }
}
