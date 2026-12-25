// The flow of a task: the rounds it opens along the workflow's arrows, the queue of rounds that
// wait to work, and how a task ends.

import {
  type CheckNext,
  DEFAULT_WORKING_STEPS,
  MAX_TASK_STEPS,
  type PickedBy,
  type SentBack,
  type StepPick,
  type StepUserInput,
  type StuckReason,
  type TaskEnd,
  isBackArrow,
  stepIndex,
  type CheckNextWait,
  type BlockedReason,
  type TaskLeftWorktree,
  type TaskWorktreeRemoved,
} from '@shared/workflow'
import { arrowKey, forwardReach, outcomeOf, stepOf } from '../graph'
import type { TaskWorktree } from '../../worktrees/cleanup'
import type { LaneRecord, RoundRecord, TaskRecord, WaitingRecord } from '../model'
import { blockedFor } from '../picks'
import { pickRemoteAgent } from '../remote'
import { LIVE, WORKING, summaryOf } from '../views'
import type { TaskEngineDeps } from './deps'
import { MAIN } from './helpers'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { worktreeKey } from './worktree-paths'
import { samePick } from '../round-state'
import { formatBlockedWaitReason } from '../blocked-reason'
import type { WorktreeInspection } from '@shared/git'
import { HostError } from '../../errors'
import { t } from '../../i18n'

export class TaskFlow {
  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'agentInbox' | 'agents' | 'events' | 'library' | 'log' | 'sessions' | 'workingLimit'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<
      TaskParts,
      | 'branches'
      | 'breakers'
      | 'hosts'
      | 'lanes'
      | 'launch'
      | 'limits'
      | 'picks'
      | 'remote'
      | 'titles'
      | 'turns'
    >,
  ) {}

  /** A step an arrow reached: waiting until its join, its person and a free session allow. */
  activate(
    task: TaskRecord,
    stepId: string,
    lane: string,
    extra: { sentBack?: SentBack; retryNote?: string | null; userInput?: StepUserInput | null },
  ): void {
    const existing = task.waiting.find((w) => w.stepId === stepId)
    if (existing) {
      if (!existing.arrivals.includes(lane)) existing.arrivals.push(lane)
      if (extra.retryNote !== undefined) existing.retryNote = extra.retryNote
      if (extra.userInput !== undefined) {
        if (extra.userInput) existing.userInput = structuredClone(extra.userInput)
        else delete existing.userInput
      }
      return
    }
    task.waiting.push({
      stepId,
      since: this.core.now(),
      arrivals: [lane],
      sentBack: extra.sentBack ?? null,
      retryNote: extra.retryNote ?? null,
      ...(extra.userInput ? { userInput: structuredClone(extra.userInput) } : {}),
      blocked: null,
      picker: null,
    })
  }

  /**
   * Whether a step can start: no other live round or waiting step can still reach it, so every
   * branch that leads to it has arrived. `except` are rounds that already reported toward it.
   */
  joinReady(task: TaskRecord, stepId: string, except: ReadonlySet<string> = new Set()) {
    for (const round of task.rounds) {
      if (!LIVE.has(round.state) || except.has(round.id) || round.stepId === stepId) continue
      if (forwardReach(task.workflow, round.stepId).has(stepId)) return false
    }
    for (const waiting of task.waiting) {
      if (waiting.stepId === stepId) continue
      if (forwardReach(task.workflow, waiting.stepId).has(stepId)) return false
    }
    return true
  }

  /** Moves every waiting step that can go into a round, and holds the rest with why. */
  advance(task: TaskRecord): void {
    if (task.status !== 'running') return
    if (task.circuitBreaker?.tripped) return
    const now = this.core.now()
    if (this.parts.breakers.checkDurationBreaker(task, now)) return
    const agents = this.deps.agents()
    const workflowPins = this.deps.library.pins(task.workflowId)
    let needsRefresh = false
    for (const waiting of [...task.waiting]) {
      if (!this.joinReady(task, waiting.stepId)) {
        waiting.blocked = null
        continue
      }
      const step = stepOf(task.workflow, waiting.stepId)
      if (!step) {
        task.waiting = task.waiting.filter((w) => w !== waiting)
        continue
      }
      if (this.parts.breakers.checkRoundBreaker(task, now)) {
        break
      }
      const lane = this.laneOfJoin(task, waiting.arrivals)
      const merging = waiting.arrivals.filter((id) => id !== lane)
      const base = {
        id: this.roundId(task),
        stepId: step.id,
        n: task.rounds.filter((r) => r.stepId === step.id).length + 1,
        reason: null,
        sessionId: null,
        lane,
        queuedAt: now,
        startedAt: null,
        endedAt: null,
        outcome: null,
        note: null,
        document: null,
        sentBack: waiting.sentBack,
        retryNote: waiting.retryNote,
        ...(waiting.userInput ? { userInput: structuredClone(waiting.userInput) } : {}),
        stuck: null,
        asking: false,
        merge: merging.length > 0 ? { lanes: merging, conflicts: [], error: null } : null,
        reminded: false,
        turned: false,
        picks: null,
        reviewShared: false,
      }
      if (step.by === 'you') {
        task.rounds.push({ ...base, state: 'person', by: null, pickedBy: { kind: 'person' } })
        task.waiting = task.waiting.filter((w) => w !== waiting)
        continue
      }

      const targetInfo = this.parts.hosts.resolveStepHost(task, step)
      if (targetInfo.kind === 'blocked') {
        waiting.blocked = targetInfo.reason
        if (targetInfo.refresh) needsRefresh = true
        continue
      }

      if (targetInfo.kind === 'remote') {
        const previous = task.rounds.findLast(
          (r) => r.stepId === step.id && r.hostId === targetInfo.hostId && r.by !== null,
        )
        const taskPin = task.pins[step.id] ?? null
        const workflowPin = workflowPins[step.id] ?? null
        const held = task.ahead[step.id] ?? null
        let explicitPick: StepPick | null = null
        let pickedBy: PickedBy
        let reason: string | null = null

        if (taskPin) {
          explicitPick = taskPin
          pickedBy = { kind: 'task_pin' }
        } else if (workflowPin) {
          explicitPick = workflowPin
          pickedBy = { kind: 'workflow_pin' }
        } else if (previous?.by) {
          explicitPick = previous.by
          pickedBy = { kind: 'previous', roundId: previous.id }
        } else if (held) {
          explicitPick = held.by
          pickedBy = { ...held.pickedBy }
          reason = held.reason
        } else if (task.stepModel?.mode === 'locked') {
          explicitPick = task.stepModel.pick
          pickedBy = { kind: 'default_pinned' }
        } else {
          const prevDone = task.rounds.findLast((r) => r.state === 'done' && r.by !== null)
          pickedBy =
            stepIndex(task.workflow, step.id) === 0 || !prevDone?.by
              ? { kind: 'first' }
              : {
                  kind: 'agent',
                  stepId: prevDone.stepId,
                  roundId: prevDone.id,
                  agentId: prevDone.by.agentId,
                }
        }

        const selected = pickRemoteAgent(targetInfo.target, task.first.agentId, explicitPick)
        if ('blocked' in selected) {
          waiting.blocked = selected.blocked
          continue
        }
        const chosen = selected.pick
        // 仅在上一轮正常完成（如被退回重做）且目标主机、项目和执行配置均未变化时复用远端会话。
        const resumeRemote =
          previous?.sessionId &&
          previous.state === 'done' &&
          previous.hostId === targetInfo.hostId &&
          (previous.projectPath ?? null) === targetInfo.projectPath &&
          previous.by?.agentId === chosen.agentId &&
          previous.by.model === chosen.model &&
          previous.by.effort === chosen.effort
            ? previous.sessionId
            : null
        // A start that may have arrived is repeated, unless something else is to run now.
        const launch =
          waiting.launch?.hostId === targetInfo.hostId &&
          previous?.by &&
          samePick(previous.by, chosen) &&
          (previous.projectPath ?? null) === targetInfo.projectPath
            ? waiting.launch
            : null
        task.rounds.push({
          ...base,
          state: 'queued',
          by: chosen,
          pickedBy,
          reason,
          sessionId: launch ? launch.sessionId : resumeRemote,
          ...(launch ? { launch } : {}),
          ...(launch && previous?.pathsRecorded ? { pathsRecorded: true } : {}),
          hostId: targetInfo.hostId,
          hostName: targetInfo.hostName,
          projectPath: targetInfo.projectPath,
          // 远端步骤不共享本机 Git 仓库，无需本机分支合并。
          merge: null,
        })
        delete task.ahead[step.id]
        task.waiting = task.waiting.filter((w) => w !== waiting)
        continue
      }

      const who = this.parts.picks.whoFor(task, step, waiting, agents)
      if ('blocked' in who) {
        waiting.blocked = who.blocked
        continue
      }
      const blocked = blockedFor(
        agents.find((a) => a.id === who.by.agentId),
        who.by,
        step,
        now,
        { ignorePlanLimits: task.ignorePlanLimits === true },
      )
      if (blocked) {
        waiting.blocked = blocked
        continue
      }
      // 仅在上一轮正常完成（如被退回重做）且执行者/模型/思考深度未变化时复用旧会话，
      // 避免对已停止或切换模型的接管轮次误复用旧会话。
      const previous = task.rounds.findLast(
        (r) => r.stepId === step.id && !r.hostId && r.sessionId !== null,
      )
      const resume =
        previous?.sessionId &&
        previous.state === 'done' &&
        previous.lane === lane &&
        previous.by?.agentId === who.by.agentId &&
        previous.by.model === who.by.model &&
        previous.by.effort === who.by.effort &&
        this.deps.sessions.has(previous.sessionId)
          ? previous.sessionId
          : null
      task.rounds.push({
        ...base,
        state: 'queued',
        by: who.by,
        pickedBy: who.pickedBy,
        reason: who.reason,
        sessionId: resume,
      })
      delete task.ahead[step.id]
      task.waiting = task.waiting.filter((w) => w !== waiting)
    }
    this.parts.limits.armLimitTimer()
    this.parts.breakers.armBreakerTimer()
    this.parts.hosts.syncRemoteEvents()
    if (needsRefresh) {
      void this.parts.hosts.refreshRemoteTargets(true).then((refreshed) => {
        if (refreshed && !this.core.closed) this.recheck()
      })
    }
  }

  /** The lane a join works in: the nearest one every arriving branch comes from. */
  private laneOfJoin(task: TaskRecord, arrivals: string[]): string {
    if (arrivals.length <= 1) return arrivals[0] ?? MAIN
    const chain = (id: string): string[] => {
      const out: string[] = []
      let at: LaneRecord | undefined = task.lanes.find((l) => l.id === id)
      while (at) {
        out.push(at.id)
        at = at.parent ? task.lanes.find((l) => l.id === at!.parent) : undefined
      }
      return out
    }
    const [head, ...rest] = arrivals.map(chain)
    return head!.find((id) => rest.every((c) => c.includes(id))) ?? MAIN
  }

  roundId(task: TaskRecord): string {
    return `r${task.rounds.length + 1}-${this.core.random().slice(0, 6)}`
  }

  /**
   * Starts queued rounds, oldest first, while fewer step sessions work than the host's limit and
   * than a task's own, so one task with parallel branches leaves room for the others.
   */
  pump(): void {
    if (this.core.closed) return
    const limit = this.deps.workingLimit?.() ?? DEFAULT_WORKING_STEPS
    let working = 0
    const byTask = new Map<string, number>()
    const queued: { task: TaskRecord; round: RoundRecord }[] = []
    const now = this.core.now()
    for (const task of this.core.tasks.values()) {
      if (task.status !== 'running') continue
      if (task.circuitBreaker?.tripped) continue
      if (this.parts.breakers.checkDurationBreaker(task, now)) {
        this.core.save(task)
        continue
      }
      for (const round of task.rounds) {
        if (round.pausedByCircuitBreaker) continue
        if (
          (WORKING.has(round.state) && !round.awaitingUser && !round.question) ||
          this.parts.launch.dispatchPending(round.id)
        ) {
          working++
          byTask.set(task.id, (byTask.get(task.id) ?? 0) + 1)
        } else if (round.state === 'queued') {
          if (this.parts.remote.deferred() && round.hostId) continue
          queued.push({ task, round })
        }
      }
    }
    queued.sort((a, b) => a.round.queuedAt - b.round.queuedAt)
    for (const { task, round } of queued) {
      if (working >= limit) break
      const own = byTask.get(task.id) ?? 0
      if (own >= MAX_TASK_STEPS) continue
      working++
      byTask.set(task.id, own + 1)
      round.state = 'starting'
      this.core.save(task)
      void this.parts.launch.launch(task.id, round.id)
    }
  }

  /** After a report and its picks: the user reviews it, or its arrow is followed. */
  async afterReport(task: TaskRecord, round: RoundRecord): Promise<CheckNext> {
    const step = stepOf(task.workflow, round.stepId)!
    if (step.youReview) {
      round.state = 'reviewing'
      round.endedAt = this.core.now()
      this.leaveWorking(round)
      this.core.save(task)
      this.pump()
      return { kind: 'review' }
    }
    return this.follow(task, round, true)
  }

  /** Closes a round whose outcome is followed now. */
  private settle(task: TaskRecord, round: RoundRecord): void {
    if (round.state === 'done') return
    round.state = 'done'
    this.leaveWorking(round)
    this.parts.launch.stepEvent(task, round, 'ended')
    round.endedAt ??= this.core.now()
    round.stuck = null
    const key = arrowKey(round.stepId, round.outcome)
    task.arrows[key] = (task.arrows[key] ?? 0) + 1
  }

  /** Forgets an end that waits on its merge, once its round goes another way. */
  dropEnding(task: TaskRecord, round: RoundRecord): void {
    if (task.ending?.roundId === round.id) task.ending = null
  }

  /**
   * Follows the round's outcome: the next steps, a send back or the task's end. An end whose
   * branches do not merge leaves the round open and answers `retry`; `reporting` says that its
   * agent hears so and resolves it.
   */
  async follow(task: TaskRecord, round: RoundRecord, reporting = false): Promise<CheckNext> {
    const step = stepOf(task.workflow, round.stepId)!
    const outcome = outcomeOf(step, round.outcome ?? '')!
    const key = arrowKey(step.id, outcome.name)
    if (outcome.end === null) {
      this.dropEnding(task, round)
      this.settle(task, round)
    }
    let next: CheckNext
    if (outcome.end !== null) {
      const ended = await this.end(task, round, outcome.end, reporting)
      next = ended ? { kind: 'end', end: outcome.end } : { kind: 'retry' }
    } else if (isBackArrow(task.workflow, step.id, outcome)) {
      const target = outcome.to[0]!
      this.stopFrom(task, target, round.id)
      this.activate(task, target, round.lane, {
        sentBack: {
          stepId: step.id,
          roundId: round.id,
          outcome: outcome.name,
          note: round.note,
          comments: [],
          by: step.by === 'you' ? 'person' : 'agent',
          count: task.arrows[key]!,
          limit: (outcome.limit ?? task.workflow.sendBackLimit) + (task.extra[key] ?? 0),
        },
      })
      next = { kind: 'start', steps: [target] }
    } else if (outcome.to.length > 1) {
      const parent = task.lanes.find((l) => l.id === round.lane)!
      const base = parent.worktree ? await this.parts.lanes.laneBaseForSplit(parent.worktree) : null
      for (const target of outcome.to) {
        const id = `${target}~${task.lanes.length}`
        task.lanes.push({
          id,
          parent: parent.id,
          worktree: null,
          base,
          state: 'open',
          createdAt: this.core.now(),
        })
        this.activate(task, target, id, {})
      }
      next = { kind: 'start', steps: [...outcome.to] }
    } else {
      const arrivals =
        round.merge && round.merge.lanes.length > 0
          ? [...new Set([round.lane, ...round.merge.lanes])]
          : [round.lane]
      for (const arrival of arrivals) this.activate(task, outcome.to[0]!, arrival, {})
      if (round.merge) round.merge = null
      next = { kind: 'start', steps: [...outcome.to] }
    }
    if (task.status === 'running') {
      this.advance(task)
      next = this.nextOf(task, next)
    }
    this.core.save(task)
    this.pump()
    return next
  }

  /**
   * Classifies reached targets into started, waiting (join/blocker/breaker), or person steps,
   * preserving uniform kinds and emitting `mixed` when parallel targets diverge.
   */
  private nextOf(task: TaskRecord, next: CheckNext): CheckNext {
    if (next.kind !== 'start' || next.steps.length === 0) return next
    const targets = [...new Set(next.steps)]
    const breakerTripped = task.circuitBreaker?.tripped != null
    const started: string[] = []
    const waitingSteps: string[] = []
    const waitingRecords: WaitingRecord[] = []
    const person: string[] = []

    for (const id of targets) {
      const waiting = task.waiting.find((w) => w.stepId === id)
      if (waiting) {
        waitingSteps.push(id)
        waitingRecords.push(waiting)
        continue
      }
      const latest = task.rounds.findLast((r) => r.stepId === id)
      if (latest?.state === 'person') {
        person.push(id)
        continue
      }
      // If a sibling target tripped the round breaker mid-advance, pump() skips the whole task,
      // so an already-queued agent round will not start until the user extends the breaker.
      if (breakerTripped && latest?.state === 'queued') {
        waitingSteps.push(id)
        continue
      }
      started.push(id)
    }

    const categories =
      (started.length > 0 ? 1 : 0) + (waitingSteps.length > 0 ? 1 : 0) + (person.length > 0 ? 1 : 0)

    if (categories <= 1) {
      if (waitingSteps.length > 0) {
        return { kind: 'wait', ...this.waitDetailsOf(task, waitingSteps, waitingRecords) }
      }
      if (person.length > 0) return { kind: 'person', steps: person }
      return { kind: 'start', steps: started }
    }

    return {
      kind: 'mixed',
      ...(started.length > 0 ? { started } : {}),
      ...(waitingSteps.length > 0
        ? { waiting: this.waitDetailsOf(task, waitingSteps, waitingRecords) }
        : {}),
      ...(person.length > 0 ? { person } : {}),
    }
  }

  private waitDetailsOf(
    task: TaskRecord,
    steps: string[],
    waitingRecords: readonly WaitingRecord[],
  ): CheckNextWait {
    const tripped = task.circuitBreaker?.tripped ?? null
    if (tripped) {
      const reason =
        tripped.kind === 'max_rounds'
          ? `task reached its round limit (${tripped.limit}) and is paused for the user to extend or stop it`
          : `task reached its duration limit (${tripped.limit}m) and is paused for the user to extend or stop it`
      return { steps, reason, needsUser: true }
    }
    const blockedEntries = waitingRecords.filter(
      (w): w is WaitingRecord & { blocked: BlockedReason } => w.blocked !== null,
    )
    if (blockedEntries.length === 0) {
      return { steps }
    }
    const needsUser = blockedEntries.some((w) => w.blocked.kind !== 'picking')
    const reasons =
      waitingRecords.length === 1
        ? [formatBlockedWaitReason(blockedEntries[0]!.blocked)]
        : waitingRecords.map((w) =>
            w.blocked !== null
              ? `${w.stepId}: ${formatBlockedWaitReason(w.blocked)}`
              : `${w.stepId}: waiting for other parallel branches to finish`,
          )
    return {
      steps,
      reason: reasons.join('; '),
      needsUser,
    }
  }

  /**
   * A send back or retrigger at `target` stops what came after it: live rounds in `reached`,
   * downstream waiting arrivals from affected branches, and abandoned parallel branches. Sibling
   * branch arrivals waiting at a downstream join and any lanes listed in `keepLanes` stay intact.
   */
  stopFrom(
    task: TaskRecord,
    target: string,
    except: string,
    keepLanes: readonly string[] = [],
  ): void {
    const reached = forwardReach(task.workflow, target)
    reached.add(target)
    for (const round of task.rounds) {
      if (round.id === except || !LIVE.has(round.state) || !reached.has(round.stepId)) continue
      this.stopRound(round)
    }
    const ending = task.rounds.find((r) => r.id === task.ending?.roundId)
    if (ending && ending.id !== except && reached.has(ending.stepId)) task.ending = null
    const keep = new Set<string>(keepLanes)
    const exceptLane = task.rounds.find((r) => r.id === except)?.lane
    if (exceptLane) keep.add(exceptLane)

    const laneAffected = (laneId: string, seen = new Set<string>()): boolean => {
      if (seen.has(laneId)) return false
      seen.add(laneId)
      if (keep.has(laneId)) return true
      const users = task.rounds.filter((r) => r.lane === laneId)
      if (users.length > 0) return users.some((r) => reached.has(r.stepId))
      if (laneId === MAIN) return false
      const lane = task.lanes.find((l) => l.id === laneId)
      if (!lane) return false
      const sep = lane.id.lastIndexOf('~')
      const originStepId = sep > 0 ? lane.id.slice(0, sep) : null
      if (!originStepId || !reached.has(originStepId)) return false
      if (lane.parent && lane.parent !== MAIN && laneAffected(lane.parent, seen)) return true
      return task.workflow.steps.some(
        (step) =>
          reached.has(step.id) &&
          step.outcomes.some((o) => o.to.length > 1 && o.to.includes(originStepId)),
      )
    }

    const remainingWaiting: WaitingRecord[] = []
    for (const waiting of task.waiting) {
      if (!reached.has(waiting.stepId)) {
        remainingWaiting.push(waiting)
        continue
      }
      if (waiting.stepId === target) continue
      const keptArrivals = waiting.arrivals.filter((laneId) => !laneAffected(laneId))
      if (keptArrivals.length === 0) continue
      waiting.arrivals = keptArrivals
      waiting.blocked = null
      delete waiting.launch
      if (waiting.picker) {
        const pickerRound = task.rounds.find((r) => r.id === waiting.picker)
        if (!pickerRound || reached.has(pickerRound.stepId) || pickerRound.state === 'stopped') {
          waiting.picker = null
        }
      }
      if (waiting.sentBack && reached.has(waiting.sentBack.stepId)) {
        waiting.sentBack = null
      }
      remainingWaiting.push(waiting)
    }
    task.waiting = remainingWaiting

    for (const stepId of reached) delete task.ahead[stepId]
    const waitingLanes = new Set<string>()
    for (const waiting of task.waiting) {
      for (const laneId of waiting.arrivals) waitingLanes.add(laneId)
    }
    for (const lane of task.lanes) {
      if (
        lane.id === MAIN ||
        keep.has(lane.id) ||
        waitingLanes.has(lane.id) ||
        lane.state !== 'open'
      ) {
        continue
      }
      const users = task.rounds.filter((r) => r.lane === lane.id)
      if (users.length > 0) {
        if (users.every((r) => reached.has(r.stepId))) lane.state = 'abandoned'
      } else if (laneAffected(lane.id)) {
        lane.state = 'abandoned'
      }
    }
  }

  leaveWorking(round: RoundRecord): void {
    round.asking = false
    delete round.awaitingUser
    delete round.question
    this.parts.turns.answering.delete(round.id)
    this.parts.turns.forget(round.id)
    this.parts.launch.forget(round.id)
    this.parts.remote.stopWatching(round.id)
    if (round.sessionId && !round.hostId) this.deps.sessions.withdrawPending(round.sessionId)
  }

  stopRound(round: RoundRecord): void {
    round.state = 'stopped'
    round.endedAt ??= this.core.now()
    round.stuck = null
    round.limited = null
    delete round.pausedByCircuitBreaker
    this.parts.remote.clearInterrupted(round.id)
    this.leaveWorking(round)
    if (round.sessionId) {
      const sessionId = round.sessionId
      if (round.hostId) {
        void this.parts.hosts.stopRemoteSession(round.hostId, sessionId)
      } else {
        void this.deps.sessions.cancel(sessionId).catch(() => {})
      }
    }
  }

  stick(round: RoundRecord, reason: StuckReason, detail: string | null): void {
    round.state = 'stuck'
    round.stuck = { reason, detail: detail?.slice(0, 2_000) ?? null }
    this.leaveWorking(round)
  }

  /**
   * Ends the task; any non-main or pending join branches merge into the task's own first on done.
   * False when they do not merge: `task.ending` says why, and every step stays as it was.
   */
  async end(
    task: TaskRecord,
    round: RoundRecord,
    end: TaskEnd,
    reporting = false,
  ): Promise<boolean> {
    const main = task.lanes.find((l) => l.id === MAIN)!
    if (end === 'done' && main.worktree) {
      const pendingLaneIds = this.parts.lanes.lanesToMergeOnEnd(round)
      // The merge another step's end waits on may be half done in the task's folder.
      if (pendingLaneIds.length > 0 || task.ending) {
        const closeSignal = this.core.closeController.signal
        const mergeState = await this.parts.lanes.worktreeMergeState(main.worktree, closeSignal)
        if (closeSignal.aborted) return false
        if (mergeState.merging || mergeState.conflicts.length > 0) {
          const activeLane =
            pendingLaneIds.find((id) => {
              const lane = task.lanes.find((l) => l.id === id)
              return lane && lane.state !== 'merged' && lane.state !== 'removed'
            }) ??
            pendingLaneIds[0] ??
            MAIN
          const error =
            mergeState.conflicts.length > 0
              ? null
              : 'The merge is not committed yet. Resolve and commit it before retrying.'
          if (round.merge) {
            round.merge.conflicts = mergeState.conflicts
            round.merge.error = error
          }
          const other = task.rounds.find((r) => r.id === task.ending?.roundId)
          // An agent that reports meanwhile leaves the merge to the step that is resolving it.
          if (reporting && other && other.id !== round.id && LIVE.has(other.state)) return false
          task.ending = {
            roundId: round.id,
            end,
            lane: activeLane,
            conflicts: mergeState.conflicts,
            error,
            ...(reporting ? { byAgent: true as const } : {}),
          }
          return false
        }
        const mainWorktree = main.worktree
        const mainMergeKey = worktreeKey(mainWorktree)
        for (const laneId of pendingLaneIds) {
          if (closeSignal.aborted) return false
          const lane = task.lanes.find((l) => l.id === laneId)
          if (!lane || lane.id === MAIN || !lane.worktree) {
            if (round.merge) {
              round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
            }
            continue
          }
          if (lane.state === 'merged' || lane.state === 'removed') {
            if (round.merge) {
              round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
            }
            continue
          }
          const sourceWorktree = lane.worktree
          const result = await this.core.withWorktreeMergeLock(mainMergeKey, () =>
            this.parts.lanes.mergeWorktreeBranch(
              mainWorktree,
              sourceWorktree,
              `Merge ${sourceWorktree.branch}`,
              closeSignal,
            ),
          )
          if (closeSignal.aborted) return false
          if (!result.merged) {
            if (round.merge) {
              round.merge.conflicts = result.conflicts
              round.merge.error = result.error
            }
            task.ending = {
              roundId: round.id,
              end,
              lane: lane.id,
              conflicts: result.conflicts,
              error: result.error,
              ...(reporting ? { byAgent: true as const } : {}),
            }
            return false
          }
          lane.state = 'merged'
          if (round.merge) {
            round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
          }
          await this.parts.lanes.relocateMergedDeliverables(
            task,
            sourceWorktree,
            mainWorktree,
            closeSignal,
          )
        }
        if (round.merge && round.merge.lanes.length === 0) {
          round.merge = null
        }
      }
      await this.parts.lanes.relocateDescendantMergedDeliverables(
        task,
        MAIN,
        main.worktree,
        this.core.closeController.signal,
      )
    }
    this.settle(task, round)
    for (const other of task.rounds)
      if (other.id !== round.id && LIVE.has(other.state)) this.stopRound(other)
    task.waiting = []
    task.ahead = {}
    this.finish(task, end)
    return true
  }

  private finish(task: TaskRecord, end: TaskEnd | null): void {
    task.status = end ?? 'cancelled'
    task.end = end
    task.ending = null
    task.endedAt = this.core.now()
    task.unread = true
    if (task.circuitBreaker) task.circuitBreaker.tripped = null
    for (const round of task.rounds) delete round.pausedByCircuitBreaker
    for (const lane of task.lanes)
      if (lane.id !== MAIN && lane.state === 'open') lane.state = 'abandoned'
    this.parts.breakers.armBreakerTimer()
    this.parts.hosts.syncRemoteEvents()
    void this.parts.branches.clean(task)
    if (task.status === 'cancelled') {
      this.deps.agentInbox?.resolveOpenForTask(task.id, this.parts.titles.localSessionIdsOf(task), {
        label: 'Cancelled',
        outcome: 'Task cancelled',
      })
    } else {
      this.deps.agentInbox?.resolveOpenForTask(task.id, this.parts.titles.localSessionIdsOf(task), {
        kinds: ['failed'],
        autoGeneratedOnly: true,
        label: 'Resolved',
        outcome: task.status === 'done' ? 'Task completed' : 'Task ended',
      })
    }
    this.deps.events.attention(summaryOf(task), 'ended')
    this.deliver(task)
  }

  /** Tells the conversation a task started from how it ended. */
  deliver(task: TaskRecord): void {
    if (!task.from) return
    try {
      this.deps.events.ended?.(this.core.view(task), task.workflowSource === 'agent')
    } catch (error) {
      this.deps.log('warn', `Could not deliver task ${task.id}: ${(error as Error).message}`)
    }
  }

  /** What removing a branch worktree that stayed would lose. */
  async inspectWorktree(taskId: string, lane: string): Promise<WorktreeInspection> {
    const state = await this.parts.branches.inspect(this.core.task(taskId), lane)
    if (!state) throw new HostError('conflict', t('worktree.changedSinceInspected'))
    return state
  }

  /** Every worktree the tasks have, running and ended ones alike. */
  worktrees(): TaskWorktree[] {
    return [...this.core.tasks.values()].flatMap((task) =>
      task.lanes.flatMap((lane) =>
        lane.worktree && lane.state !== 'removed'
          ? [
              {
                taskId: task.id,
                title: task.title,
                lane: lane.id,
                projectPath: task.projectPath,
                worktree: lane.worktree,
                running: task.status === 'running',
                updatedAt: task.updatedAt,
              },
            ]
          : [],
      ),
    )
  }

  /** The worktrees that stay on disk when the task is deleted. */
  leftWorktrees(taskId: string): Promise<TaskLeftWorktree[]> {
    return this.parts.branches.left(this.core.task(taskId))
  }

  /** Removes a worktree an ended task has on disk, as the user was shown it. */
  async removeWorktree(
    taskId: string,
    lane: string,
    expected: WorktreeInspection,
  ): Promise<TaskWorktreeRemoved> {
    const task = this.core.task(taskId)
    const result = await this.parts.branches.removeKept(task, lane, expected)
    if (!result) throw new HostError('conflict', t('worktree.changedSinceInspected'))
    return {
      task: this.core.view(task),
      ...(result.removed ? {} : { kept: result.kept }),
      ...(result.saved ? { saved: result.saved } : {}),
    }
  }

  /** Plan limits, agents or the host's tools changed: steps held by them may start now. */
  recheck(): void {
    if (this.core.closed) return
    void this.core.locked(() => {
      if (this.core.closed) return
      for (const task of this.core.tasks.values()) {
        if (task.status !== 'running') continue
        if (!task.waiting.some((w) => w.blocked && w.blocked.kind !== 'picking')) continue
        this.advance(task)
        this.core.save(task)
      }
      this.pump()
    })
  }
}
