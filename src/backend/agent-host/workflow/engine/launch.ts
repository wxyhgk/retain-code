// Starting a round's session: a new one or the one it reuses, and the start prompt that waits for a
// busy session.

import { isInAutoModelPool } from '@shared/workflow'
import { stepOf } from '../graph'
import type { RoundRecord, TaskRecord, LaneRecord } from '../model'
import { STEP_HARNESSES, effectiveAutoPool, resolveConcretePick } from '../picks'
import {
  againPrompt,
  localStructuredAgainPrompt,
  localStructuredStepPrompt,
  stepPrompt,
} from '../prompts'
import type { StepSendDelivery, TaskEngineDeps, TaskStepStart } from './deps'
import { worktreeWorkDir } from './worktree-paths'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import type { WorktreeRecord } from '../../storage'
import type { SessionSummary } from '@shared/agent-host'
import { WORKING } from '../views'

export class StepLaunch {
  /**
   * Reused-session rounds whose start prompt is queued behind real active work in that session
   * and has not been delivered yet. Kept in `queued` state without being re-launched by `pump()`.
   */
  readonly pendingDispatch = new Set<string>()
  /**
   * Rounds whose queued start prompt was just delivered and are transitioning to `working` inside
   * the engine lock, so synchronous `working()` checks recognize them immediately without racing
   * ahead of a prior turn's queued `turnEnded` callback.
   */
  readonly deliveredDispatch = new Set<string>()

  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'agents' | 'events' | 'library' | 'log' | 'optionsOf' | 'sessions'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<
      TaskParts,
      'branches' | 'flow' | 'lanes' | 'picks' | 'reads' | 'remote' | 'steps' | 'turns'
    >,
  ) {}

  /** Whether the round's start prompt waits, queued behind the work of the session it reuses. */
  dispatchPending(roundId: string): boolean {
    return this.pendingDispatch.has(roundId)
  }

  /** Forgets the round's start prompt, queued or just delivered. */
  forget(roundId: string): void {
    this.pendingDispatch.delete(roundId)
    this.deliveredDispatch.delete(roundId)
  }

  /** Makes the round's folder and session; failures leave it stuck for the user. */
  async launch(taskId: string, roundId: string): Promise<void> {
    const initial = await this.core.locked(() => {
      const found = this.core.roundOf(taskId, roundId)
      if (!found) return null
      const { task, round } = found
      if (!this.core.isStartingRound(taskId, roundId, task, round)) {
        this.core.pauseStartingRoundOnBreaker(task, round)
        return null
      }
      return { task, round, isRemote: Boolean(round.hostId) }
    })
    if (!initial) return
    const { task, round } = initial
    if (initial.isRemote) {
      await this.parts.remote.launchRemote(taskId, roundId)
      return
    }
    let createdLaneWorktree: {
      projectPath: string
      lane: LaneRecord
      worktree: WorktreeRecord
    } | null = null
    try {
      const lanePrep = await this.parts.lanes.prepareLaneForLaunch(taskId, roundId, task, round)
      if (!lanePrep.ok) return
      const prepared = lanePrep.prepared
      createdLaneWorktree = lanePrep.created
      const merged = await this.parts.lanes.mergeArrivalsForLaunch(taskId, roundId, task, round)
      if (!merged) return
      // A retried round keeps its first record, so what it changed before the retry still counts.
      const firstBase = round.pathBase
      const pathBase = firstBase ?? (await this.parts.lanes.recordPathBase(task, round))
      const localResolveAttachment = await this.parts.steps.resolveLocalPromptAttachments(
        taskId,
        roundId,
        task,
        round,
      )
      const promptOptions = localResolveAttachment
        ? { resolveAttachment: localResolveAttachment }
        : undefined

      let delivery: StepSendDelivery = 'sent'
      let delivered = false
      let dropped = false
      let sessionId: string | null = null
      let createdSummary: SessionSummary | null = null
      let cancelledDuringStart = false

      const dispatchPlan = await this.core.locked(
        ():
          | { kind: 'abort' }
          | { kind: 'reuse'; reusedId: string; text: string }
          | { kind: 'create'; params: TaskStepStart } => {
          if (!this.core.isStartingRound(taskId, roundId, task, round)) {
            this.core.pauseStartingRoundOnBreaker(task, round)
            return { kind: 'abort' }
          }
          const lane = task.lanes.find((l) => l.id === round.lane)!
          const where = {
            folder: lane.worktree ? worktreeWorkDir(lane.worktree) : task.projectPath,
            branch: lane.worktree?.branch ?? null,
          }
          // Before the prompt goes, so what the agent writes counts as this round's.
          round.startedAt = this.core.now()
          if (pathBase && !round.pathBase) {
            round.pathBase = pathBase
            this.core.save(task)
          }
          const existingSessionId = round.sessionId
          if (existingSessionId && this.deps.sessions.has(existingSessionId)) {
            this.core.bySession.set(existingSessionId, { taskId, roundId })
            this.deps.sessions.updateTaskMeta?.(existingSessionId, {
              round: round.n,
              taskTitle: task.title,
              ...(task.outside ? { outside: true as const } : {}),
            })
            this.deps.events.sessionBound?.(existingSessionId)
            // A session made for this round before a restart may never have had its first message.
            const own = !task.rounds.some((r) => r !== round && r.sessionId === existingSessionId)
            const structured =
              round.structuredReport === true ||
              this.deps.sessions.usesStructuredReport?.(existingSessionId) === true
            if (structured) round.structuredReport = true
            const text = structured
              ? own
                ? localStructuredStepPrompt(task, round, where, promptOptions)
                : localStructuredAgainPrompt(task, round, where, promptOptions)
              : own
                ? stepPrompt(task, round, where, promptOptions)
                : againPrompt(task, round, where, promptOptions)
            return { kind: 'reuse', reusedId: existingSessionId, text }
          }
          const step = stepOf(task.workflow, round.stepId)!
          const pool = effectiveAutoPool(task)
          if (
            pool !== null &&
            round.by &&
            (this.parts.picks.isAutoModeTask(task) || step.role !== undefined)
          ) {
            const currentAgents = this.deps.agents()
            const targetAgent = currentAgents.find((a) => a.id === round.by!.agentId)
            const concrete = resolveConcretePick(
              round.by,
              this.parts.picks.inheritedPick(task),
              targetAgent,
            )
            const isExplicitPin =
              round.pickedBy.kind === 'task_pin' || round.pickedBy.kind === 'workflow_pin'
            const permitted =
              targetAgent !== undefined &&
              !targetAgent.disabled &&
              !targetAgent.missing &&
              STEP_HARNESSES.has(targetAgent.harness) &&
              (isExplicitPin ||
                this.deps.library.autoPick(targetAgent.id, targetAgent.apiKey).allowed) &&
              isInAutoModelPool(pool, concrete.agentId, concrete.model) &&
              (targetAgent.models === null ||
                targetAgent.models.some((m) => m.value === concrete.model))
            if (!permitted) {
              round.state = 'stopped'
              round.endedAt ??= this.core.now()
              const arrivals = [...new Set([round.lane, ...(round.merge?.lanes ?? [])])]
              task.waiting.push({
                stepId: round.stepId,
                since: this.core.now(),
                arrivals,
                sentBack: round.sentBack,
                retryNote: round.retryNote,
                ...(round.userInput ? { userInput: structuredClone(round.userInput) } : {}),
                blocked: null,
                picker: null,
              })
              this.parts.flow.advance(task)
              this.core.save(task)
              this.parts.flow.pump()
              return { kind: 'abort' }
            }
            if (
              concrete.model !== round.by.model ||
              concrete.effort !== round.by.effort ||
              (concrete.fast ?? null) !== (round.by.fast ?? null) ||
              (concrete.serviceTier ?? null) !== (round.by.serviceTier ?? null)
            ) {
              round.by = concrete
            }
          }
          const inherited = this.parts.picks.inheritedPick(task)
          const useFirstOptions =
            round.pickedBy.kind === 'first' &&
            round.by!.agentId === task.first.agentId &&
            round.by!.model === inherited.model &&
            round.by!.effort === inherited.effort &&
            !round.by!.serviceTier &&
            (round.by!.fast ?? null) === (inherited.fast ?? null)
          const stepPermission = this.parts.picks.stepPermissionOf(task, round.stepId)
          const options = useFirstOptions
            ? { ...task.first.options }
            : this.deps.optionsOf(round.by!)
          return {
            kind: 'create',
            params: {
              agentId: round.by!.agentId,
              projectPath: task.projectPath,
              worktree: lane.worktree,
              prepare: prepared,
              options,
              ...(stepPermission ? { permission: { ...stepPermission } } : {}),
              prompt: stepPrompt(task, round, where, promptOptions),
              fallbackPrompt: localStructuredStepPrompt(task, round, where, promptOptions),
              title: round.generatedTitle ?? this.parts.reads.stepFallbackTitle(task, round),
              task: this.parts.reads.buildStepTaskRef(task, round),
              ...(step.role === undefined ? {} : { role: step.role }),
              ...(step.allowedPaths && step.allowedPaths.length > 0
                ? { allowedPaths: [...step.allowedPaths] }
                : {}),
            },
          }
        },
      )

      if (dispatchPlan.kind === 'abort') {
        await this.cleanupAbortedLaunchWorktree(taskId, task, createdLaneWorktree)
        return
      }

      if (dispatchPlan.kind === 'reuse') {
        const reusedId = dispatchPlan.reusedId
        sessionId = reusedId
        const due = () =>
          !this.core.closed &&
          this.core.tasks.get(taskId) === task &&
          task.status === 'running' &&
          !task.circuitBreaker?.tripped &&
          !round.pausedByCircuitBreaker &&
          (round.state === 'starting' || round.state === 'queued') &&
          this.core.roundOfSession(reusedId)?.round === round
        // What the turns ahead of a queued prompt change is not this round's, so its files are
        // recorded anew as the prompt leaves the queue.
        let recording = 0
        let queuedBase: RoundRecord['pathBase']
        const applyBase = () => {
          if (queuedBase && this.core.tasks.get(taskId) === task) round.pathBase = queuedBase
        }
        const beforeDelivery = async () => {
          const own = ++recording
          queuedBase = undefined
          try {
            const base = await this.parts.lanes.recordPathBase(task, round)
            if (own !== recording) return
            queuedBase = base
            if (delivered) {
              applyBase()
              this.core.save(task)
            }
          } catch (error) {
            // Still in the queue: it is recorded again when the prompt leaves it.
            if (own === recording && delivered) {
              await this.core.locked(() => {
                if (
                  this.core.closed ||
                  this.core.tasks.get(taskId) !== task ||
                  task.status !== 'running' ||
                  !(WORKING.has(round.state) || round.state === 'queued')
                ) {
                  return
                }
                delete round.pathBase
                this.parts.flow.stick(round, 'start_failed', (error as Error).message)
                this.core.save(task)
                this.parts.flow.pump()
              })
            }
            throw error
          }
        }
        const onDelivered = () => {
          delivered = true
          applyBase()
          if (!this.pendingDispatch.has(round.id)) return
          const startedAt = this.core.now()
          this.deliveredDispatch.add(round.id)
          // Transition inside `this.core.locked` so any prior turn's `turnEnded` already queued on the
          // lock still sees `round.state === 'queued'` and does not send a spurious reminder.
          void this.core.locked(() => {
            this.deliveredDispatch.delete(round.id)
            if (
              !this.pendingDispatch.delete(round.id) ||
              this.core.closed ||
              this.core.tasks.get(taskId) !== task ||
              task.status !== 'running' ||
              task.circuitBreaker?.tripped ||
              round.pausedByCircuitBreaker ||
              round.state !== 'queued'
            ) {
              return
            }
            round.state = 'working'
            round.startedAt = startedAt
            this.core.save(task)
            this.stepEvent(task, round, 'started')
          })
        }
        const onDropped = () => {
          dropped = true
          if (!this.pendingDispatch.delete(round.id)) return
          void this.core.locked(() => {
            if (
              this.core.closed ||
              this.core.tasks.get(taskId) !== task ||
              task.status !== 'running' ||
              task.circuitBreaker?.tripped ||
              round.pausedByCircuitBreaker ||
              round.state !== 'queued'
            ) {
              return
            }
            this.parts.flow.stick(
              round,
              'start_failed',
              'The queued round prompt was removed before delivery.',
            )
            this.core.save(task)
            this.parts.flow.pump()
          })
        }
        const result = await this.deps.sessions.send(reusedId, dispatchPlan.text, due, {
          wakeInterruptible: true,
          ...(pathBase && !firstBase ? { beforeDelivery } : {}),
          onDelivered,
          onDropped,
        })
        delivery = result ?? 'sent'
      } else {
        const summary = await this.deps.sessions.createStep(dispatchPlan.params)
        createdSummary = summary
        sessionId = summary.id
        cancelledDuringStart =
          summary.status === 'ready' && summary.lastTurn?.reason === 'cancelled'
      }

      let orphanSessionToDelete: string | null = null
      let shouldCleanupWorktree = false
      await this.core.locked(() => {
        const taskPresent = this.core.tasks.get(taskId) === task
        const active = this.core.isStartingRound(taskId, roundId, task, round)
        if (!active) {
          // Cancelled, ended, deleted, paused by circuit breaker or sent back while starting.
          this.pendingDispatch.delete(round.id)
          this.deliveredDispatch.delete(round.id)
          this.parts.turns.dropResume(round.id)
          if (
            taskPresent &&
            !this.core.closed &&
            task.status === 'running' &&
            task.circuitBreaker?.tripped &&
            round.state === 'starting'
          ) {
            if (createdSummary) {
              round.sessionId = createdSummary.id
              if (this.deps.sessions.usesStructuredReport?.(createdSummary.id) === true) {
                round.structuredReport = true
              }
              this.core.bySession.set(createdSummary.id, { taskId, roundId })
              this.deps.events.sessionBound?.(createdSummary.id)
            }
            if (sessionId) {
              void this.deps.sessions.cancel(sessionId).catch(() => {})
              this.deps.sessions.withdrawPending(sessionId)
            }
            round.state = 'working'
            round.pausedByCircuitBreaker = true
            this.core.save(task)
            return
          }
          if (sessionId) {
            void this.deps.sessions.cancel(sessionId).catch(() => {})
            this.deps.sessions.withdrawPending(sessionId)
            const unattachedNew = createdSummary !== null && round.sessionId !== sessionId
            if (!taskPresent || unattachedNew) {
              this.core.deleteBySessionIfMatch(sessionId, taskId, roundId)
            }
            if (createdSummary !== null && (!taskPresent || unattachedNew)) {
              orphanSessionToDelete = sessionId
            }
          }
          if (createdLaneWorktree && (!taskPresent || task.status !== 'running')) {
            if (taskPresent && createdLaneWorktree.lane.state === 'open') {
              createdLaneWorktree.lane.state = 'abandoned'
            }
            shouldCleanupWorktree = true
          }
          return
        }
        if (createdSummary) {
          round.sessionId = createdSummary.id
          if (this.deps.sessions.usesStructuredReport?.(createdSummary.id) === true) {
            round.structuredReport = true
          }
          this.core.bySession.set(createdSummary.id, { taskId, roundId })
          this.deps.events.sessionBound?.(createdSummary.id)
        }
        // The round has not started, so its files are recorded when it does.
        if ((delivery === 'queued' || delivery === 'dropped') && !delivered && !firstBase) {
          delete round.pathBase
        }
        if (delivery === 'queued' && !delivered) {
          if (dropped) {
            this.parts.flow.stick(
              round,
              'start_failed',
              'The queued round prompt was removed before delivery.',
            )
            this.core.save(task)
            this.parts.flow.pump()
            return
          }
          // Start prompt is queued behind real non-sleep work in the reused session; reflect
          // queued/waiting rather than active execution until the prompt is actually delivered.
          round.state = 'queued'
          round.startedAt = null
          this.pendingDispatch.add(round.id)
          this.core.save(task)
          return
        }
        if (delivery === 'dropped' && !delivered) {
          this.parts.flow.stick(round, 'start_failed', 'The round prompt could not be delivered.')
          this.core.save(task)
          this.parts.flow.pump()
          return
        }
        if (cancelledDuringStart) {
          // Session was cancelled during startup; settle directly to stuck instead of idle working.
          this.parts.flow.stick(round, 'no_report', null)
          this.core.save(task)
          this.parts.flow.pump()
          return
        }
        round.state = 'working'
        round.startedAt ??= this.core.now()
        this.core.save(task)
        this.stepEvent(task, round, 'started')
      })
      if (orphanSessionToDelete) {
        await this.deps.sessions.delete(orphanSessionToDelete).catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not delete orphaned step session: ${(error as Error).message}`,
          )
        })
      }
      if (shouldCleanupWorktree) {
        await this.cleanupAbortedLaunchWorktree(taskId, task, createdLaneWorktree)
      }
    } catch (error) {
      let shouldCleanupWorktree = false
      await this.core.locked(() => {
        const taskPresent = this.core.tasks.get(taskId) === task
        if (!this.core.isStartingRound(taskId, roundId, task, round)) {
          this.core.pauseStartingRoundOnBreaker(task, round)
          if (createdLaneWorktree && (!taskPresent || task.status !== 'running')) {
            if (taskPresent && createdLaneWorktree.lane.state === 'open') {
              createdLaneWorktree.lane.state = 'abandoned'
            }
            shouldCleanupWorktree = true
          }
          return
        }
        this.parts.flow.stick(round, 'start_failed', (error as Error).message)
        this.core.save(task)
        this.parts.flow.pump()
      })
      if (shouldCleanupWorktree) {
        await this.cleanupAbortedLaunchWorktree(taskId, task, createdLaneWorktree)
      }
    }
  }

  private async cleanupAbortedLaunchWorktree(
    taskId: string,
    task: TaskRecord,
    created: { projectPath: string; lane: LaneRecord; worktree: WorktreeRecord } | null,
  ): Promise<void> {
    if (!created) return
    if (this.core.tasks.get(taskId) !== task) {
      await this.parts.branches.cleanOne(task, created.lane, created.worktree)
    } else if (task.status !== 'running') await this.parts.branches.clean(task)
  }

  stepEvent(task: TaskRecord, round: RoundRecord, event: 'started' | 'ended'): void {
    const step = stepOf(task.workflow, round.stepId)
    this.deps.events.step?.(event, {
      taskId: task.id,
      title: task.title,
      workflowName: task.workflowName,
      projectPath: task.projectPath,
      stepId: round.stepId,
      stepName: step?.name ?? round.stepId,
      round: round.n,
      agentId: round.by?.agentId ?? null,
      outcome: event === 'ended' ? round.outcome : null,
    })
  }

  working(sessionId: string): boolean {
    const found = this.core.roundOfSession(sessionId)
    return (
      found !== null &&
      found.task.circuitBreaker?.tripped == null &&
      !found.round.pausedByCircuitBreaker &&
      (found.round.state === 'working' ||
        found.round.state === 'starting' ||
        this.deliveredDispatch.has(found.round.id))
    )
  }
}
