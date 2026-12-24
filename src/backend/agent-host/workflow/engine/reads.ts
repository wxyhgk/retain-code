// What the engine tells of its tasks: the list, the views, the drafts they ran on and the step a
// session works for.

import {
  type SessionTaskRef,
  type StepTools,
  type TaskSummary,
  type TaskView,
  stepIndex,
  stepModeOf,
  stepPrefixOf,
  workflowShortName,
} from '@shared/workflow'
import { stepOf } from '../graph'
import type { RoundRecord, TaskRecord } from '../model'
import { summaryOf, viewOf } from '../views'
import type { TaskCore } from './core'
import { workflowStepFallbackTitle } from '@shared/workflow-step-title'
import type { SessionStart } from '../../turn-origin'

export class TaskReads {
  constructor(private readonly core: TaskCore) {}

  list(): TaskSummary[] {
    return [...this.core.tasks.values()].map(summaryOf).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * 返回可参与主机实时活动快照（`host:live-activity`）的轻量任务视图：
   * 仅保留未归档且处于运行中，或最近 30 分钟内完成的工作流任务；
   * 直接构建视图不触发 Git PR 扫描，避免历史任务拖慢防抖刷新。
   */
  activityViews(now = this.core.now()): TaskView[] {
    const cutoff = now - 30 * 60_000
    const out: TaskView[] = []
    for (const task of this.core.tasks.values()) {
      if (task.archivedAt !== null) continue
      if (task.status === 'cancelled' || task.status === 'dropped') continue
      if (task.status === 'running') {
        out.push(viewOf(task))
        continue
      }
      const endedAt = task.endedAt ?? task.updatedAt
      if (endedAt >= cutoff) {
        out.push(viewOf(task))
      }
    }
    return out
  }

  get(taskId: string): TaskView {
    return this.core.view(this.core.task(taskId))
  }

  /** The draft a task that ended done ran on, which an agent wrote for it alone; null otherwise. */
  writtenDraft(taskId: string): string | null {
    const task = this.core.task(taskId)
    return task.workflowSource === 'agent' && task.status === 'done' ? task.workflowId : null
  }

  /** The drafts tasks ran on, which stay as long as their tasks. */
  draftIds(): Set<string> {
    const ids = new Set<string>()
    for (const task of this.core.tasks.values())
      if (task.workflowSource === 'agent') ids.add(task.workflowId)
    return ids
  }

  /** The step a session works for, as its summary names it. */
  refOf(sessionId: string): SessionTaskRef | null {
    const ref = this.core.bySession.get(sessionId)
    if (!ref) return null
    const task = this.core.tasks.get(ref.taskId)
    const round = task?.rounds.find((r) => r.id === ref.roundId)
    return task && round ? this.buildStepTaskRef(task, round) : null
  }

  /** Builds structured step metadata stored alongside a step session (immutable prefix + dynamic title). */
  buildStepTaskRef(task: TaskRecord, round: RoundRecord): SessionTaskRef {
    const step = stepOf(task.workflow, round.stepId)
    const idx = stepIndex(task.workflow, round.stepId)
    const normalizedIdx = idx >= 0 ? idx : 0
    return {
      taskId: task.id,
      stepId: round.stepId,
      roundId: round.id,
      stepIndex: normalizedIdx,
      ...(step?.name.trim() ? { stepName: step.name.trim() } : {}),
      stepPrefix: step ? stepPrefixOf(task.workflow, step.id, task.language) : round.stepId,
      round: round.n,
      workflowShortName: workflowShortName(task.workflow, task.language),
      taskTitle: task.title,
      ...(step ? { stepMode: stepModeOf(step) } : {}),
      generatedTitle: round.generatedTitle ?? null,
      ...(round.titleLocked ? { titleLocked: true } : {}),
      ...(task.outside ? { outside: true as const } : {}),
    }
  }

  /** Whether the turn that started the task was set off by someone else's text. */
  fromOutside(taskId: string): boolean {
    return this.core.tasks.get(taskId)?.outside === true
  }

  /** Where the task was started: a channel, or the session whose card did; null if unknown here. */
  startOf(taskId: string): SessionStart | null {
    const task = this.core.tasks.get(taskId)
    if (!task) return null
    return { channel: task.channel === true, from: task.from ? [task.from.sessionId] : [] }
  }

  /** Human-readable fallback title for a workflow step session from task/workflow and step name. */
  stepFallbackTitle(task: TaskRecord, round: RoundRecord): string | null {
    const step = stepOf(task.workflow, round.stepId)
    return workflowStepFallbackTitle({
      taskTitle: task.title,
      workflowName: task.workflowName,
      workflowShortName: workflowShortName(task.workflow, task.language),
      stepName: step?.name ?? null,
      stepPrefix: step ? stepPrefixOf(task.workflow, step.id, task.language) : round.stepId,
      stepId: round.stepId,
    })
  }

  /** How long the workflow's tasks that ended done took: their count and the middle one. */
  pastRuns(workflowId: string): { runs: number; medianMs: number | null } {
    const took = [...this.core.tasks.values()]
      .filter((t) => t.workflowId === workflowId && t.status === 'done' && t.endedAt !== null)
      .map((t) => t.endedAt! - t.createdAt)
      .sort((a, b) => a - b)
    if (took.length === 0) return { runs: 0, medianMs: null }
    const mid = Math.floor(took.length / 2)
    const medianMs = took.length % 2 ? took[mid]! : Math.round((took[mid - 1]! + took[mid]!) / 2)
    return { runs: took.length, medianMs }
  }

  /** The MCP servers and Skills a step's session is handed, whoever does the step. */
  toolsOf(ref: SessionTaskRef): StepTools | null {
    const task = this.core.tasks.get(ref.taskId)
    return task ? (stepOf(task.workflow, ref.stepId)?.tools ?? null) : null
  }
}
