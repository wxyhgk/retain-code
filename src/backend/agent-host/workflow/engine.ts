// Runs tasks through their workflows. A step's agent reports through Kettu's tools and only this engine
// moves a task: it follows only the arrows the workflow draws, never skips a step, checks that what a
// step hands in is there, and never judges the content. Who does a step is pinned by the user or
// picked by the agent that hands off to it; the engine only checks that a pick holds.
//
// The work is done by the parts in `engine/`, one for each topic; this is what the rest of the host
// sees of them.

import type { HostBridgeEvent } from '@shared/host-dispatch'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import type {
  AutoModelCandidate,
  SessionTaskRef,
  StepInputAttachment,
  StepPick,
  StepTools,
  TaskStart,
  TaskSummary,
  TaskView,
  TaskWorktreeRemoved,
  TaskLeftWorktree,
  RoleCheck,
} from '@shared/workflow'
import type { TaskCore } from './engine/core'
import type { StepLimit, TaskEngineDeps, TaskSessionHooks } from './engine/deps'
import { createTaskParts, type TaskParts } from './engine/parts'
import type { ReportOptions } from './engine/report-deadline'
import type { PickResult, ReportInput, ReportResult } from './engine/reports'
import type { TaskWorktree } from '../worktrees/cleanup'
import type { ResolvedWorkflow } from './library'
import type { PickInput } from './picks'
import type { WorktreeInspection } from '@shared/git'
import type { SessionStart } from '../turn-origin'
import type { HostParams } from '@shared/agent-host'

export type { PendingSessionRequest } from './ask-user'
export {
  type StepLimit,
  type StepSendDelivery,
  type StepSendOptions,
  type TaskDocuments,
  type TaskEngineDeps,
  type TaskEvents,
  type TaskRemoteBridge,
  type TaskSessionHooks,
  type TaskSessionHooksRef,
  type TaskSessions,
  type TaskStepEvent,
  type TaskStepStart,
  type TaskWorktrees,
  type WrittenDocument,
} from './engine/deps'
export {
  DEFAULT_REPORT_TIMEOUT_MS,
  type ReportAbortCode,
  ReportAbortError,
  type ReportOptions,
  type ReportStage,
} from './engine/report-deadline'
export {
  MAX_PICK_REFUSALS,
  type PickResult,
  type ReportInput,
  type ReportResult,
} from './engine/reports'

/** Each method is explained where a part implements it. */
export class TaskEngine implements TaskSessionHooks {
  private readonly core: TaskCore
  private readonly parts: TaskParts

  constructor(deps: TaskEngineDeps) {
    const { core, parts } = createTaskParts(deps)
    this.core = core
    this.parts = parts
  }

  moveProvider(fromId: string, toId: string): Promise<void> {
    return this.core.moveProvider(fromId, toId)
  }

  checkRoles(params: HostParams<'tasks.checkRoles'>): Promise<RoleCheck> {
    return this.parts.roles.checkRoles(params)
  }

  close(): void {
    this.core.close()
    this.parts.limits.close()
    this.parts.breakers.close()
    this.parts.turns.close()
    this.parts.remote.close()
    this.parts.hosts.close()
    this.parts.reports.close()
    this.parts.titles.close()
  }

  load(options?: { deferRemote?: boolean }): Promise<void> {
    return this.parts.restore.load(options)
  }

  startRemote(): void {
    this.parts.remote.startRemote()
  }

  list(): TaskSummary[] {
    return this.parts.reads.list()
  }

  activityViews(now?: number): TaskView[] {
    return this.parts.reads.activityViews(now)
  }

  get(taskId: string): TaskView {
    return this.parts.reads.get(taskId)
  }

  writtenDraft(taskId: string): string | null {
    return this.parts.reads.writtenDraft(taskId)
  }

  draftIds(): Set<string> {
    return this.parts.reads.draftIds()
  }

  refOf(sessionId: string): SessionTaskRef | null {
    return this.parts.reads.refOf(sessionId)
  }

  pastRuns(workflowId: string): { runs: number; medianMs: number | null } {
    return this.parts.reads.pastRuns(workflowId)
  }

  toolsOf(ref: SessionTaskRef): StepTools | null {
    return this.parts.reads.toolsOf(ref)
  }

  start(
    params: TaskStart,
    from?: { sessionId: string; outside?: boolean; channel?: boolean },
    given?: ResolvedWorkflow,
  ): Promise<TaskView> {
    return this.parts.starts.start(params, from, given)
  }

  sessionCreated(sessionId: string, ref: SessionTaskRef): void {
    this.parts.turns.sessionCreated(sessionId, ref)
  }

  working(sessionId: string): boolean {
    return this.parts.launch.working(sessionId)
  }

  turnStarted(sessionId: string, turn: { byUser: boolean }): void {
    this.parts.turns.turnStarted(sessionId, turn)
  }

  turnEnded(
    sessionId: string,
    turn: {
      byUser: boolean
      cancelled?: boolean
      error?: string | null
      limit?: StepLimit | null
      output?: string | null
      structuredReport?: boolean
    },
  ): void {
    this.parts.turns.turnEnded(sessionId, turn)
  }

  turnLimit(sessionId: string, limit: StepLimit | null): void {
    this.parts.turns.turnLimit(sessionId, limit)
  }

  waiting(sessionId: string, waiting: boolean): void {
    this.parts.turns.waiting(sessionId, waiting)
  }

  sessionAgentChanged(
    sessionId: string,
    agentId: AgentId,
    options: Record<string, string | boolean>,
  ): void {
    this.parts.turns.sessionAgentChanged(sessionId, agentId, options)
  }

  sessionGone(sessionId: string): void {
    this.parts.turns.sessionGone(sessionId)
  }

  onRemoteEvent(event: HostBridgeEvent): void {
    this.parts.remote.onRemoteEvent(event)
  }

  report(sessionId: string, input: ReportInput, options?: ReportOptions): Promise<ReportResult> {
    return this.parts.reports.report(sessionId, input, options)
  }

  pick(sessionId: string, picks: PickInput[]): Promise<PickResult> {
    return this.parts.reports.pick(sessionId, picks)
  }

  review(
    taskId: string,
    roundId: string,
    approve: boolean,
    note: string | null,
  ): Promise<TaskView> {
    return this.parts.steps.review(taskId, roundId, approve, note)
  }

  answer(
    taskId: string,
    roundId: string,
    outcomeName: string,
    note: string | null,
  ): Promise<TaskView> {
    return this.parts.steps.answer(taskId, roundId, outcomeName, note)
  }

  triggerInput(
    taskId: string,
    params: {
      stepId: string
      roundId?: string
      text?: string
      choice?: string
      outcome?: string
      attachments?: StepInputAttachment[]
    },
  ): Promise<TaskView> {
    return this.parts.steps.triggerInput(taskId, params)
  }

  completeStep(
    taskId: string,
    params: {
      stepId: string
      roundId?: string
      outcome?: string
      note?: string
    },
  ): Promise<TaskView> {
    return this.parts.steps.completeStep(taskId, params)
  }

  retriggerStep(
    taskId: string,
    params: {
      stepId: string
      text?: string
      attachments?: StepInputAttachment[]
      outcome?: string
      choice?: string
    },
  ): Promise<TaskView> {
    return this.parts.steps.retriggerStep(taskId, params)
  }

  stepRenamed(sessionId: string, title: string | null): void {
    this.parts.turns.stepRenamed(sessionId, title)
  }

  retry(taskId: string, stepId: string, note: string | null): Promise<TaskView> {
    return this.parts.controls.retry(taskId, stepId, note)
  }

  cancel(taskId: string): Promise<TaskView> {
    return this.parts.controls.cancel(taskId)
  }

  delete(taskId: string): Promise<void> {
    return this.parts.controls.delete(taskId)
  }

  note(taskId: string, text: string): Promise<TaskView> {
    return this.parts.steps.note(taskId, text)
  }

  pinStep(taskId: string, stepId: string, pick: StepPick | null): Promise<TaskView> {
    return this.parts.controls.pinStep(taskId, stepId, pick)
  }

  isActiveStepSession(sessionId: string): boolean {
    return this.parts.turns.isActiveStepSession(sessionId)
  }

  clearAsking(taskId: string, roundId: string): Promise<TaskView> {
    return this.parts.steps.clearAsking(taskId, roundId)
  }

  reopenRound(taskId: string, roundId: string, note: string | null): Promise<TaskView> {
    return this.parts.steps.reopenRound(taskId, roundId, note)
  }

  runLocal(taskId: string, stepId: string): Promise<TaskView> {
    return this.parts.controls.runLocal(taskId, stepId)
  }

  extendSendBackLimit(taskId: string, stepId: string): Promise<TaskView> {
    return this.parts.controls.extendSendBackLimit(taskId, stepId)
  }

  extendCircuitBreaker(
    taskId: string,
    options?: {
      addRounds?: number
      addDurationMinutes?: number
      unlimited?: boolean
      note?: string | null
    },
  ): Promise<TaskView> {
    return this.parts.breakers.extendCircuitBreaker(taskId, options)
  }

  ignorePlanLimits(
    taskId: string,
    stepId?: string | null,
    note?: string | null,
  ): Promise<TaskView> {
    return this.parts.limits.ignorePlanLimits(taskId, stepId, note)
  }

  setAutoPool(taskId: string, pool: AutoModelCandidate[] | null): Promise<TaskView> {
    return this.parts.controls.setAutoPool(taskId, pool)
  }

  allowSharedReview(taskId: string, stepId: string): Promise<TaskView> {
    return this.parts.controls.allowSharedReview(taskId, stepId)
  }

  allowsAutoFallback(sessionId: string, agentId: AgentId, model: string): boolean {
    return this.parts.picks.allowsAutoFallback(sessionId, agentId, model)
  }

  update(
    taskId: string,
    change: {
      title?: string
      pinned?: boolean
      archived?: boolean
      unread?: boolean
      permissionMode?: WorkflowPermissionMode
    },
  ): Promise<TaskView> {
    return this.parts.controls.update(taskId, change)
  }

  limitChanged(): void {
    this.parts.limits.limitChanged()
  }

  recheck(): void {
    this.parts.flow.recheck()
  }

  checkCircuitBreakers(): void {
    this.parts.breakers.checkCircuitBreakers()
  }

  startingTasks(): { id: string; title: string }[] {
    return this.parts.titles.startingTasks()
  }

  hasOpenTaskOf(sessionId: string): boolean {
    return this.parts.controls.hasOpenTaskOf(sessionId)
  }

  removeWorktree(
    taskId: string,
    lane: string,
    expected: WorktreeInspection,
  ): Promise<TaskWorktreeRemoved> {
    return this.parts.flow.removeWorktree(taskId, lane, expected)
  }

  worktrees(): TaskWorktree[] {
    return this.parts.flow.worktrees()
  }

  leftWorktrees(taskId: string): Promise<TaskLeftWorktree[]> {
    return this.parts.flow.leftWorktrees(taskId)
  }

  inspectWorktree(taskId: string, lane: string): Promise<WorktreeInspection> {
    return this.parts.flow.inspectWorktree(taskId, lane)
  }

  userJoined(sessionId: string): void {
    this.parts.turns.userJoined(sessionId)
  }

  startOf(taskId: string): SessionStart | null {
    return this.parts.reads.startOf(taskId)
  }

  fromOutside(taskId: string): boolean {
    return this.parts.reads.fromOutside(taskId)
  }
}
