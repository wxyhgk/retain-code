// Small checks on a task's rounds and picks that several parts of the task engine make.

import { type StepPick, stepModeOf } from '@shared/workflow'
import { stepOf } from '../graph'
import type { RoundRecord, TaskRecord } from '../model'

export const MAIN = 'main'

export function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim() || 'Task'
}

export function samePick(a: StepPick | null, b: StepPick): boolean {
  return (
    a?.agentId === b.agentId &&
    a.model === b.model &&
    a.effort === b.effort &&
    (a.fast ?? null) === (b.fast ?? null) &&
    (a.host ?? null) === (b.host ?? null) &&
    (a.project ?? null) === (b.project ?? null) &&
    (a.permissionMode ?? null) === (b.permissionMode ?? null)
  )
}

/** 判断工作流步骤是否开启了多轮自由对话模式（`mode: 'collab'` 或 v1 `interactive: true`）。 */
export function isInteractiveStep(task: TaskRecord, stepId: string): boolean {
  const step = stepOf(task.workflow, stepId)
  return step !== undefined && (stepModeOf(step) === 'collab' || step.interactive === true)
}

export function isReportStuck(round: RoundRecord): boolean {
  return round.state === 'stuck' && round.stuck?.reason === 'no_report' && round.picks === null
}

export function isPickStuck(round: RoundRecord): boolean {
  return (
    round.state === 'stuck' &&
    round.picks !== null &&
    (round.stuck?.reason === 'no_pick' || round.stuck?.reason === 'picks_refused')
  )
}
