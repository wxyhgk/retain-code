// The titles of tasks and of their steps' rounds, written by an agent and passed on to the step
// sessions.

import type { AgentId } from '@shared/thread'
import { stepOf } from '../graph'
import type { RoundRecord, TaskRecord } from '../model'
import type { TaskEngineDeps } from './deps'
import type { TaskCore } from './core'
import { isWorkflowStepSystemPromptTitle } from '@shared/workflow-step-title'
import { cutText } from '@shared/whole-text'

export class TaskTitles {
  /** Round ids currently generating an async dynamic step title. */
  private readonly stepTitleInFlight = new Set<string>()

  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'sessions' | 'titleStep' | 'titleTask'>,
    private readonly core: TaskCore,
  ) {}

  /** Forgets the step titles being written. */
  close(): void {
    this.stepTitleInFlight.clear()
  }

  /** Forgets a round of a deleted task. */
  forget(roundId: string): void {
    this.stepTitleInFlight.delete(roundId)
  }

  /** Collects unique local step session ids recorded across all rounds of `task`. */
  localSessionIdsOf(task: TaskRecord): string[] {
    const ids = new Set<string>()
    for (const round of task.rounds) {
      if (round.sessionId && !round.hostId) ids.add(round.sessionId)
    }
    return [...ids]
  }

  /** Propagates a task's updated title to all of its local step sessions. */
  propagateTaskTitle(task: TaskRecord): void {
    const seen = new Set<string>()
    for (const round of task.rounds) {
      if (!round.sessionId || round.hostId || seen.has(round.sessionId)) continue
      seen.add(round.sessionId)
      this.deps.sessions.updateTaskMeta?.(round.sessionId, { taskTitle: task.title })
    }
  }

  /** Asynchronously generates a crisp task title for directly-launched tasks (unless manually renamed). */
  async generateTaskTitle(
    taskId: string,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<void> {
    try {
      const generated = await this.deps.titleTask(null, text, language, preferred)
      const clean = cutText(generated?.trim() ?? '', 120)
      if (!clean || this.core.closed) return
      await this.core.locked(() => {
        const task = this.core.tasks.get(taskId)
        if (!task || task.titleManuallySet) return
        if (task.title === clean) return
        task.title = clean
        this.propagateTaskTitle(task)
        this.core.save(task, { touchUpdatedAt: false })
      })
    } catch {
      // Best-effort background titling; keep the initial first-line placeholder on failure.
    }
  }

  /**
   * Generates or fills a concise dynamic title suffix for a workflow step round (never modifying
   * the system-locked step prefix and never overwriting a user-locked rename).
   */
  maybeGenerateStepTitle(
    task: TaskRecord,
    round: RoundRecord,
    summaryText: string,
    options?: { directTitle?: string | null },
  ): void {
    if (round.titleLocked || this.core.closed) return
    const summary = summaryText.trim()
    if (!summary) return
    const fallback = cutText(options?.directTitle?.trim() ?? '', 60) || null
    if (!this.deps.titleStep) {
      if (fallback && !round.generatedTitle) {
        round.generatedTitle = fallback
        if (round.sessionId && !round.hostId) {
          this.deps.sessions.updateTaskMeta?.(round.sessionId, { generatedTitle: fallback })
        }
      }
      return
    }
    if (round.generatedTitle || this.stepTitleInFlight.has(round.id)) return
    if (fallback) {
      round.generatedTitle = fallback
      if (round.sessionId && !round.hostId) {
        this.deps.sessions.updateTaskMeta?.(round.sessionId, { generatedTitle: fallback })
      }
    }
    const taskId = task.id
    const roundId = round.id
    const step = stepOf(task.workflow, round.stepId)
    this.stepTitleInFlight.add(roundId)
    void this.deps
      .titleStep({
        sessionId: round.hostId ? null : round.sessionId,
        agentId: round.by?.agentId ?? task.first.agentId,
        model: round.by?.model ?? null,
        stepName: step?.name ?? round.stepId,
        summary: summary.slice(0, 1200),
        ...(task.language ? { language: task.language } : {}),
      })
      .then((generated) => {
        const rawClean =
          cutText(generated?.replace(/^\[[^\]]{1,40}\]\s*/, '').trim() ?? '', 60) || null
        const clean = rawClean && !isWorkflowStepSystemPromptTitle(rawClean) ? rawClean : null
        if (!clean || this.core.closed) return
        return this.core.locked(() => {
          const found = this.core.roundOf(taskId, roundId)
          if (!found || found.round.titleLocked) return
          found.round.generatedTitle = clean
          if (found.round.sessionId && !found.round.hostId) {
            this.deps.sessions.updateTaskMeta?.(found.round.sessionId, { generatedTitle: clean })
          }
          this.core.save(found.task, { touchUpdatedAt: false })
        })
      })
      .catch(() => {})
      .finally(() => {
        this.stepTitleInFlight.delete(roundId)
      })
  }

  /** The tasks with a step that starts here and has no session to show for it yet. */
  startingTasks(): { id: string; title: string }[] {
    return [...this.core.tasks.values()]
      .filter((task) => task.rounds.some((round) => round.state === 'starting' && !round.hostId))
      .map(({ id, title }) => ({ id, title }))
  }
}
