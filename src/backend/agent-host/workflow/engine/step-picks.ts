// Who does a step: the user's pins, the workflow's, the Auto pool and the picks an agent makes for
// the steps after its own.

import { carriedEffort } from '@shared/effort'
import {
  type TaskPermissionPolicy,
  resolveStepEffectivePermission,
  needsStepDefaultPermissionFallback,
} from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import {
  type AutoModelCandidate,
  DEFAULT_WORKFLOW_STEP_AGENT,
  type PickedBy,
  type StepPick,
  type WorkflowDefaultStepAgent,
  type WorkflowOutcome,
  type WorkflowStep,
  isBackArrow,
  isInAutoModelPool,
  stepIndex,
  stepPermissionCapMode,
} from '@shared/workflow'
import { stepOf } from '../graph'
import type { HeldPick, RoundRecord, TaskRecord, WaitingRecord } from '../model'
import {
  type PickFacts,
  type RoleHint,
  STEP_HARNESSES,
  type WorkflowAgent,
  blockedFor,
  effectiveAutoPool,
  effortsOf,
  evaluateAutoModelPool,
  factsFor,
  historyOf,
  poolUnavailableReason,
  resolveConcretePick,
  resolveStepPick,
  reviewed,
} from '../picks'
import type { TaskEngineDeps } from './deps'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { isInteractiveStep } from '../round-state'

export class StepPicks {
  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'agents' | 'defaultStepAgent' | 'library' | 'pickOf' | 'roleHint' | 'defaultPermission'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow' | 'hosts'>,
  ) {}

  /** The task's starting/main session pick that steps inherit when no model override is set. */
  inheritedPick(task: TaskRecord): StepPick {
    return this.deps.pickOf(task.first.agentId, task.first.options)
  }

  /** Whether a step has an explicit pin or role configuration that overrides host defaults. */
  private isExplicitStep(
    task: TaskRecord,
    step: WorkflowStep,
    workflowPins: Record<string, StepPick>,
  ): boolean {
    return Boolean(
      task.pins[step.id] ||
      this.effectiveWorkflowPin(task, workflowPins, step.id) ||
      step.role !== undefined,
    )
  }

  /**
   * 按宿主默认策略解析未单独 Pin、无 role 约束的本机步骤模型：
   * - `auto`：返回 null，交由上一步 Agent 动态挑；
   * - `session`（默认）：跟随发起会话或新建会话托盘选中的 Agent + 模型（含自定义模型 ID 原样透传）+ Effort；
   * - `pinned`：使用全局固定 Agent + 模型（含自定义模型 ID）+ 可选 Effort。
   */
  resolveDefaultStepPickFor(
    setting: WorkflowDefaultStepAgent,
    origin: StepPick | null,
    _hasFrom: boolean,
    agents: readonly WorkflowAgent[],
  ): HeldPick | null {
    if (setting.mode === 'auto') return null
    if (setting.mode === 'session') {
      if (!origin) return null
      const agent = agents.find((a) => a.id === origin.agentId)
      if (!agent || agent.missing || agent.disabled || !STEP_HARNESSES.has(agent.harness)) {
        return null
      }
      if (origin.model !== null && origin.model.trim() === '') return null
      const listed =
        origin.model !== null &&
        agent.models !== null &&
        agent.models.some((m) => m.value === origin.model && !m.custom)
      let effort = origin.effort
      if (effort !== null && listed) {
        const offered = effortsOf(agent, origin.model)
        if (offered !== null) {
          effort = offered.length > 0 ? carriedEffort(offered, effort) : null
        }
      }
      return {
        by: { agentId: origin.agentId, model: origin.model, effort },
        pickedBy: { kind: 'default_session' },
        reason: null,
      }
    }
    const agent = agents.find((a) => a.id === setting.agentId)
    if (!agent || agent.missing || agent.disabled || !STEP_HARNESSES.has(agent.harness)) {
      return null
    }
    if (setting.model.trim() === '') return null
    const listed =
      agent.models !== null && agent.models.some((m) => m.value === setting.model && !m.custom)
    let effort = setting.effort ?? null
    if (effort !== null && listed) {
      const offered = effortsOf(agent, setting.model)
      if (offered !== null) {
        effort = offered.length > 0 ? carriedEffort(offered, effort) : null
      }
    }
    return {
      by: { agentId: setting.agentId, model: setting.model, effort },
      pickedBy: { kind: 'default_pinned' },
      reason: null,
    }
  }

  /**
   * 交叉审查第 3 顺位保护：当该步配置了 `reviewOf` 且默认策略选出的模型与被审步骤同 Agent + 同模型时，
   * 优先从当前可用池挑出另一不同 Agent 或不同模型；若本机仅存在一种可用模型则例外放行并注明原因。
   */
  private applyCrossReviewAvoidance(
    task: TaskRecord,
    step: WorkflowStep,
    base: HeldPick,
    agents: readonly WorkflowAgent[],
  ): HeldPick {
    if (step.reviewOf.length === 0) return base
    const reviewedDone = reviewed(task, step)
    const same = reviewedDone.some(
      (done) => done.agentId === base.by.agentId && done.model === base.by.model,
    )
    if (!same) return base
    const now = this.core.now()
    const ignorePlanLimits = task.ignorePlanLimits === true
    const inherited = this.inheritedPick(task)
    const candidates = agents.filter(
      (agent) => !agent.disabled && !agent.missing && STEP_HARNESSES.has(agent.harness),
    )
    // 优先寻找不同的 Agent（默认模型），其次寻找同一 Agent 下的不同模型。
    for (const candidate of candidates) {
      if (candidate.id === base.by.agentId) continue
      const pick = resolveStepPick(
        { agentId: candidate.id, model: null, effort: null },
        inherited,
        candidate,
      )
      const collides = reviewedDone.some(
        (done) => done.agentId === pick.agentId && done.model === pick.model,
      )
      if (!collides && blockedFor(candidate, pick, step, now, { ignorePlanLimits }) === null) {
        return {
          by: pick,
          pickedBy: base.pickedBy,
          reason: `Cross-review switched to ${candidate.name} to avoid reviewing with the same model`,
        }
      }
    }
    for (const candidate of candidates) {
      const models = candidate.models ?? []
      for (const m of models) {
        if (m.byDefault) continue
        const pick: StepPick = { agentId: candidate.id, model: m.value, effort: null }
        const collides = reviewedDone.some(
          (done) => done.agentId === pick.agentId && done.model === pick.model,
        )
        if (!collides && blockedFor(candidate, pick, step, now, { ignorePlanLimits }) === null) {
          return {
            by: pick,
            pickedBy: base.pickedBy,
            reason: `Cross-review switched to ${candidate.name} (${m.value}) to avoid reviewing with the same model`,
          }
        }
      }
    }
    return {
      ...base,
      reason:
        'Only one usable model is available on this host; allowing cross-review with same model',
    }
  }

  /**
   * 按任务级显式锁定策略解析步骤执行规格：
   * - 原样保留锁定的 Agent 与模型（含自定义/中转模型 ID）；
   * - 对已知目录模型按目标支持的思考层级做兼容映射；自定义模型或未加载目录时原样透传 effort。
   */
  resolveLockedStepPick(pick: StepPick, agents: readonly WorkflowAgent[]): HeldPick {
    const agent = agents.find((a) => a.id === pick.agentId)
    const model = pick.model
    const listed =
      agent !== undefined &&
      model !== null &&
      agent.models !== null &&
      agent.models.some((m) => m.value === model && !m.custom)
    let effort = pick.effort
    if (effort !== null && agent && (listed || model === null)) {
      const offered = effortsOf(agent, model)
      if (offered !== null) {
        effort = offered.length > 0 ? carriedEffort(offered, effort) : null
      }
    }
    return {
      by: {
        agentId: pick.agentId,
        model,
        effort,
        ...(pick.host !== undefined ? { host: pick.host } : {}),
        ...(pick.project !== undefined ? { project: pick.project } : {}),
      },
      pickedBy: { kind: 'default_pinned' },
      reason: null,
    }
  }

  private resolveDefaultStepPick(
    task: TaskRecord,
    step: WorkflowStep,
    workflowPins: Record<string, StepPick>,
    agents: readonly WorkflowAgent[],
  ): HeldPick | null {
    if (step.by !== 'agent' || this.parts.hosts.isRemoteStep(task, step)) return null
    if (task.stepModel?.mode === 'locked') {
      // 任务级全流程锁定优先于宿主默认策略、步骤角色与交叉审查自动换模，仅单步显式 Pin 可覆盖。
      if (task.pins[step.id] || workflowPins[step.id]) return null
      return this.resolveLockedStepPick(task.stepModel.pick, agents)
    }
    if (task.stepModel?.mode === 'auto') return null
    if (this.isExplicitStep(task, step, workflowPins)) return null
    if (task.stepModel?.mode === 'follow') {
      const origin =
        task.stepModel.pick ?? (task.origin !== undefined ? task.origin : this.inheritedPick(task))
      const base = this.resolveDefaultStepPickFor(
        { mode: 'session' },
        origin,
        task.from !== null,
        agents,
      )
      if (!base) return null
      return this.applyCrossReviewAvoidance(task, step, base, agents)
    }
    const setting = this.deps.defaultStepAgent?.() ?? DEFAULT_WORKFLOW_STEP_AGENT
    const origin = task.origin !== undefined ? task.origin : this.inheritedPick(task)
    const base = this.resolveDefaultStepPickFor(setting, origin, task.from !== null, agents)
    if (!base) return null
    return this.applyCrossReviewAvoidance(task, step, base, agents)
  }

  /** Whether `task` executes unpinned steps in Auto mode (as opposed to follow/session/locked). */
  isAutoModeTask(task: Pick<TaskRecord, 'stepModel'>): boolean {
    if (task.stepModel?.mode === 'locked' || task.stepModel?.mode === 'follow') return false
    if (task.stepModel?.mode === 'auto') return true
    return (this.deps.defaultStepAgent?.() ?? DEFAULT_WORKFLOW_STEP_AGENT).mode === 'auto'
  }

  /** Effective workflow-level pin for `stepId`, honoring any task-level "Back to Auto" override. */
  private effectiveWorkflowPin(
    task: TaskRecord,
    workflowPins: Record<string, StepPick>,
    stepId: string,
  ): StepPick | null {
    if (task.ignoredWorkflowPins?.includes(stepId)) return null
    return workflowPins[stepId] ?? null
  }

  /** Picks the best usable `(Agent, Model)` from a restricted pool for `step`. */
  selectCandidateFromPool(
    pool: readonly AutoModelCandidate[],
    step: WorkflowStep,
    agents: readonly WorkflowAgent[],
    now: number,
    ignorePlanLimits: boolean,
    preferred: StepPick | null = null,
    exclude: readonly { agentId: AgentId; model: string | null }[] = [],
  ): StepPick | null {
    const evaluation = evaluateAutoModelPool(
      pool,
      step,
      agents,
      (agent) => this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
      now,
      { ignorePlanLimits },
    )
    const usable =
      exclude.length > 0
        ? evaluation.usable.filter(
            (entry) =>
              !exclude.some(
                (done) =>
                  done.agentId === entry.candidate.agentId && done.model === entry.candidate.model,
              ),
          )
        : evaluation.usable
    if (usable.length === 0) return null
    const chosen =
      (preferred && preferred.model !== null
        ? usable.find(
            (u) =>
              u.candidate.agentId === preferred.agentId && u.candidate.model === preferred.model,
          )
        : undefined) ??
      (preferred ? usable.find((u) => u.candidate.agentId === preferred.agentId) : undefined) ??
      usable.find((u) => !u.agent.apiKey) ??
      usable[0]!
    let effort: string | null = null
    if (
      preferred &&
      preferred.effort !== null &&
      preferred.agentId === chosen.candidate.agentId &&
      preferred.model === chosen.candidate.model
    ) {
      const offered = effortsOf(chosen.agent, chosen.candidate.model)
      effort =
        offered !== null
          ? offered.length > 0
            ? carriedEffort(offered, preferred.effort)
            : null
          : preferred.effort
    }
    return {
      agentId: chosen.candidate.agentId,
      model: chosen.candidate.model,
      effort,
    }
  }

  /**
   * Resolves a step strictly within `pool`, enforcing host Auto permissions, step capability,
   * plan limits, and cross-review separation. Never falls back outside `pool`.
   */
  pickFromAutoPool(
    task: TaskRecord,
    step: WorkflowStep,
    agents: readonly WorkflowAgent[],
    pool: readonly AutoModelCandidate[],
    pickedBy: PickedBy,
    preferred: StepPick | null = null,
    reason: string | null = null,
  ): HeldPick | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const now = this.core.now()
    const ignorePlanLimits = task.ignorePlanLimits === true
    const evaluation = evaluateAutoModelPool(
      pool,
      step,
      agents,
      (agent) => this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
      now,
      { ignorePlanLimits },
    )
    if (evaluation.usable.length === 0) {
      return { blocked: poolUnavailableReason(pool, evaluation.issues) }
    }
    const reviewedDone = step.reviewOf.length > 0 ? reviewed(task, step) : []
    const allowShared = task.allowSharedReviewSteps?.includes(step.id) === true
    const exclude = allowShared ? [] : reviewedDone
    const selected = this.selectCandidateFromPool(
      pool,
      step,
      agents,
      now,
      ignorePlanLimits,
      preferred,
      exclude,
    )
    if (!selected) {
      return {
        blocked: {
          kind: 'pool_conflict',
          conflict: 'review',
          ...(reviewedDone[0]
            ? { agentId: reviewedDone[0].agentId, model: reviewedDone[0].model }
            : {}),
          reviewedSteps: reviewedDone.map((done) => done.stepId),
        },
      }
    }
    return { by: selected, pickedBy, reason }
  }

  /** Checks whether a pinned pick stays inside the task's locked Auto pool when Auto pool mode is active. */
  private checkPinAgainstPool(
    task: TaskRecord,
    pick: StepPick,
    agent: WorkflowAgent | undefined,
    pool: readonly AutoModelCandidate[],
  ): { pick: StepPick } | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const concrete = resolveConcretePick(pick, this.inheritedPick(task), agent)
    if (!isInAutoModelPool(pool, concrete.agentId, concrete.model)) {
      return {
        blocked: {
          kind: 'pool_conflict',
          conflict: 'pin',
          agentId: concrete.agentId,
          model: concrete.model,
        },
      }
    }
    return { pick: concrete }
  }

  /** Who does a step, by the order the design gives; null with why when nobody can yet. */
  whoFor(
    task: TaskRecord,
    step: WorkflowStep,
    waiting: WaitingRecord,
    agents: readonly WorkflowAgent[],
  ): HeldPick | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const inherited = this.inheritedPick(task)
    const workflowPins = this.deps.library.pins(task.workflowId)
    const pool = effectiveAutoPool(task)
    const autoModeTask = this.isAutoModeTask(task)
    const enforcePool = pool !== null && (autoModeTask || step.role !== undefined)
    const now = this.core.now()
    const ignorePlanLimits = task.ignorePlanLimits === true
    const resolve = (pick: StepPick): StepPick =>
      resolveStepPick(
        pick,
        inherited,
        agents.find((a) => a.id === pick.agentId),
      )
    const previous = task.rounds.findLast((r) => r.stepId === step.id && r.by !== null)
    const resolvePin = (pick: StepPick, kind: 'task_pin' | 'workflow_pin'): StepPick => {
      // Keep the previous round's pick when the same unset pin already ran before agent options
      // were cached, so populating default options later does not break session reuse on send-back.
      if (
        pick.model === null &&
        pick.effort === null &&
        (pick.fast ?? null) === null &&
        !pick.serviceTier &&
        pick.agentId === task.first.agentId &&
        previous?.by &&
        previous.pickedBy.kind === kind &&
        previous.by.agentId === pick.agentId &&
        previous.by.model === null
      ) {
        return { ...previous.by }
      }
      return resolve(pick)
    }
    const pinned = task.pins[step.id]
    if (pinned) {
      const resolvedPin = resolvePin(pinned, 'task_pin')
      if (pool !== null && autoModeTask) {
        const checked = this.checkPinAgainstPool(
          task,
          resolvedPin,
          agents.find((a) => a.id === resolvedPin.agentId),
          pool,
        )
        if ('blocked' in checked) return checked
        return { by: checked.pick, pickedBy: { kind: 'task_pin' }, reason: null }
      }
      return { by: resolvedPin, pickedBy: { kind: 'task_pin' }, reason: null }
    }
    const workflowPin = this.effectiveWorkflowPin(task, workflowPins, step.id)
    if (workflowPin) {
      const resolvedPin = resolvePin(workflowPin, 'workflow_pin')
      if (pool !== null && autoModeTask) {
        const checked = this.checkPinAgainstPool(
          task,
          resolvedPin,
          agents.find((a) => a.id === resolvedPin.agentId),
          pool,
        )
        if ('blocked' in checked) return checked
        return { by: checked.pick, pickedBy: { kind: 'workflow_pin' }, reason: null }
      }
      return {
        by: resolvedPin,
        pickedBy: { kind: 'workflow_pin' },
        reason: null,
      }
    }
    if (previous?.by) {
      if (enforcePool && pool !== null) {
        const prevAgent = agents.find((a) => a.id === previous.by!.agentId)
        const concrete = resolveConcretePick(previous.by, inherited, prevAgent)
        const prevAllowed =
          prevAgent !== undefined &&
          !prevAgent.disabled &&
          !prevAgent.missing &&
          STEP_HARNESSES.has(prevAgent.harness) &&
          this.deps.library.autoPick(prevAgent.id, prevAgent.apiKey).allowed &&
          isInAutoModelPool(pool, concrete.agentId, concrete.model) &&
          (prevAgent.models === null || prevAgent.models.some((m) => m.value === concrete.model)) &&
          blockedFor(prevAgent, concrete, step, now, { ignorePlanLimits }) === null
        if (prevAllowed) {
          return {
            by: concrete,
            pickedBy: { kind: 'previous', roundId: previous.id },
            reason: null,
          }
        }
        return this.pickFromAutoPool(
          task,
          step,
          agents,
          pool,
          { kind: 'previous', roundId: previous.id },
          concrete,
          'Switched within the Auto candidate pool because the previous model is unavailable',
        )
      }
      return {
        by: { ...previous.by },
        pickedBy: { kind: 'previous', roundId: previous.id },
        reason: null,
      }
    }
    if (stepIndex(task.workflow, step.id) === 0 && task.rounds.length === 0) {
      const defaultPick = this.resolveDefaultStepPick(task, step, workflowPins, agents)
      if (defaultPick) return defaultPick
      if (enforcePool && pool !== null) {
        return this.pickFromAutoPool(task, step, agents, pool, { kind: 'first' }, inherited)
      }
      return {
        by: inherited,
        pickedBy: { kind: 'first' },
        reason: null,
      }
    }
    const held = task.ahead[step.id]
    if (held) {
      if (enforcePool && pool !== null) {
        const heldAgent = agents.find((a) => a.id === held.by.agentId)
        const concrete = resolveConcretePick(held.by, inherited, heldAgent)
        const heldValid =
          heldAgent !== undefined &&
          !heldAgent.disabled &&
          !heldAgent.missing &&
          STEP_HARNESSES.has(heldAgent.harness) &&
          this.deps.library.autoPick(heldAgent.id, heldAgent.apiKey).allowed &&
          isInAutoModelPool(pool, concrete.agentId, concrete.model) &&
          (heldAgent.models === null || heldAgent.models.some((m) => m.value === concrete.model))
        if (!heldValid) {
          delete task.ahead[step.id]
          return this.pickFromAutoPool(task, step, agents, pool, { ...held.pickedBy }, concrete)
        }
        return { by: concrete, pickedBy: { ...held.pickedBy }, reason: held.reason }
      }
      return { by: { ...held.by }, pickedBy: { ...held.pickedBy }, reason: held.reason }
    }
    const defaultPick = this.resolveDefaultStepPick(task, step, workflowPins, agents)
    if (defaultPick) return defaultPick
    if (waiting.picker) return { blocked: { kind: 'picking', roundId: waiting.picker } }
    // When a local Auto step follows a remote, structured-report, triggered input, or user-completed
    // collab predecessor (which cannot call pick_step_agents), auto-pick from ready local agents.
    const autoPickPrev = this.latestAutoPickPredecessor(task, step)
    if (autoPickPrev) {
      return this.autoPickLocal(task, step, agents, autoPickPrev)
    }
    if (waiting.userInput && autoModeTask) {
      const prevDone = task.rounds.findLast((r) => r.state === 'done' && r.by !== null) ?? null
      return this.autoPickLocal(task, step, agents, prevDone)
    }
    if (enforcePool && pool !== null) {
      const prevDone = task.rounds.findLast((r) => r.state === 'done' && r.by !== null)
      const pickedBy: PickedBy = prevDone?.by
        ? {
            kind: 'agent',
            stepId: prevDone.stepId,
            roundId: prevDone.id,
            agentId: prevDone.by.agentId,
          }
        : { kind: 'first' }
      return this.pickFromAutoPool(task, step, agents, pool, pickedBy, inherited)
    }
    return { blocked: { kind: 'no_picker' } }
  }

  /** Finds the latest completed predecessor that could not call pick_step_agents when handing off to `step`. */
  private latestAutoPickPredecessor(task: TaskRecord, step: WorkflowStep): RoundRecord | null {
    const visited = new Set<string>()
    const incoming = (stepId: string): WorkflowStep[] =>
      task.workflow.steps.filter(
        (s) =>
          s.id !== stepId &&
          !visited.has(s.id) &&
          s.outcomes.some((o) => !isBackArrow(task.workflow, s.id, o) && o.to.includes(stepId)),
      )
    const queue = incoming(step.id)
    const predecessorIds = new Set<string>()
    while (queue.length > 0) {
      const candidate = queue.shift()!
      if (visited.has(candidate.id)) continue
      visited.add(candidate.id)
      predecessorIds.add(candidate.id)
      if (candidate.by === 'you') {
        queue.push(...incoming(candidate.id))
      }
    }
    return (
      task.rounds.findLast(
        (r) =>
          r.state === 'done' &&
          predecessorIds.has(r.stepId) &&
          (Boolean(r.hostId || r.structuredReport || r.userInput) ||
            isInteractiveStep(task, r.stepId)),
      ) ?? null
    )
  }

  /** Engine-side local auto-pick after a predecessor that cannot call pick_step_agents. */
  private autoPickLocal(
    task: TaskRecord,
    step: WorkflowStep,
    agents: readonly WorkflowAgent[],
    prev: RoundRecord | null,
  ): HeldPick | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const pickedBy: PickedBy = prev?.by
      ? {
          kind: 'agent',
          stepId: prev.stepId,
          roundId: prev.id,
          agentId: prev.by.agentId,
        }
      : { kind: 'first' }
    const pool = effectiveAutoPool(task)
    if (pool !== null) {
      return this.pickFromAutoPool(task, step, agents, pool, pickedBy, this.inheritedPick(task))
    }
    const now = this.core.now()
    const inherited = this.inheritedPick(task)
    const candidates = agents.filter(
      (agent) =>
        !agent.disabled &&
        !agent.missing &&
        STEP_HARNESSES.has(agent.harness) &&
        this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
    )
    if (candidates.length === 0) return { blocked: { kind: 'no_agent' } }

    const reviewedDone = reviewed(task, step)
    const preferOrder = [
      ...candidates.filter((a) => a.id === inherited.agentId),
      ...candidates.filter((a) => a.id !== inherited.agentId),
    ]
    const buildPick = (agent: WorkflowAgent): StepPick =>
      resolveStepPick({ agentId: agent.id, model: null, effort: null }, inherited, agent)
    const ignorePlanLimits = task.ignorePlanLimits === true
    const usable = preferOrder
      .map((agent) => ({ agent, pick: buildPick(agent) }))
      .filter(
        ({ agent, pick }) => blockedFor(agent, pick, step, now, { ignorePlanLimits }) === null,
      )
    const distinct = usable.find(
      ({ pick }) =>
        !reviewedDone.some((done) => done.agentId === pick.agentId && done.model === pick.model),
    )
    const chosen = distinct ?? usable[0]
    if (!chosen) {
      const firstBlocked = blockedFor(preferOrder[0], buildPick(preferOrder[0]!), step, now, {
        ignorePlanLimits,
      })
      return { blocked: firstBlocked ?? { kind: 'no_agent' } }
    }
    return { by: chosen.pick, pickedBy, reason: null }
  }

  /** The steps the reporting round must pick for: Auto steps its arrow makes ready now. */
  picksNeeded(task: TaskRecord, round: RoundRecord, outcome: WorkflowOutcome): string[] {
    // Remote and structured-report rounds cannot call local pick_step_agents; the engine auto-picks.
    if (round.hostId || round.structuredReport) return []
    if (outcome.end !== null || isBackArrow(task.workflow, round.stepId, outcome)) return []
    const candidates: string[] = []
    for (const id of outcome.to) {
      const step = stepOf(task.workflow, id)
      if (!step) continue
      if (step.by === 'agent') {
        candidates.push(id)
        continue
      }
      // Behind a person's step, the agent before it picks ahead for what follows it.
      for (const o of step.outcomes) {
        if (isBackArrow(task.workflow, step.id, o)) continue
        for (const next of o.to)
          if (stepOf(task.workflow, next)?.by === 'agent') candidates.push(next)
      }
    }
    const pins = this.deps.library.pins(task.workflowId)
    const agents = this.deps.agents()
    const pool = effectiveAutoPool(task)
    const now = this.core.now()
    const except = new Set([round.id])
    return [...new Set(candidates)].filter((id) => {
      const step = stepOf(task.workflow, id)
      if (!step) return false
      // Target host is remote: let the engine select a ready agent on the remote host instead.
      if (this.parts.hosts.isRemoteStep(task, step)) return false
      if (task.pins[id] || this.effectiveWorkflowPin(task, pins, id) || task.ahead[id]) return false
      if (task.rounds.some((r) => r.stepId === id && r.by !== null)) return false
      // Unpinned steps without an explicit role follow the host default when it can run them.
      if (this.resolveDefaultStepPick(task, step, pins, agents) !== null) return false
      if (!this.parts.flow.joinReady(task, id, except)) return false
      // If a restricted Auto pool has no valid candidate for this step (unavailable or review conflict),
      // skip picking so `advance()` pauses the target step with structured diagnostics instead of
      // making the reporting agent loop into `picks_refused`.
      if (pool !== null) {
        const reviewedDone = step.reviewOf.length > 0 ? reviewed(task, step) : []
        const allowShared = task.allowSharedReviewSteps?.includes(step.id) === true
        const selected = this.selectCandidateFromPool(
          pool,
          step,
          agents,
          now,
          task.ignorePlanLimits === true,
          null,
          allowShared ? [] : reviewedDone,
        )
        if (!selected) return false
      }
      return true
    })
  }

  /** Whether an automatic plan-limit account handoff to `(agentId, model)` stays inside the step's Auto pool. */
  allowsAutoFallback(sessionId: string, agentId: AgentId, model: string): boolean {
    const found = this.core.roundOfSession(sessionId)
    if (!found) return true
    const { task, round } = found
    const step = stepOf(task.workflow, round.stepId)
    if (!step) return true
    const pool = effectiveAutoPool(task)
    if (pool === null) return true
    if (!this.isAutoModeTask(task) && step.role === undefined) return true
    if (!isInAutoModelPool(pool, agentId, model)) return false
    const agent = this.deps.agents().find((a) => a.id === agentId)
    if (!agent || agent.disabled || agent.missing || !STEP_HARNESSES.has(agent.harness)) {
      return false
    }
    if (!this.deps.library.autoPick(agent.id, agent.apiKey).allowed) return false
    if (step.reviewOf.length > 0 && !task.allowSharedReviewSteps?.includes(step.id)) {
      if (reviewed(task, step).some((done) => done.agentId === agentId && done.model === model)) {
        return false
      }
    }
    return true
  }

  // Helpers.

  /** Resolves effective step permission: pin override > task/agent-default base narrowed by step ceiling. */
  async stepPermissionOf(
    task: TaskRecord,
    stepId: string,
    targetAgentId?: AgentId,
    useLocalDefault = true,
  ): Promise<TaskPermissionPolicy | null> {
    const taskPin = task.pins[stepId]
    const wfPin = this.deps.library.pins(task.workflowId)[stepId]
    const override =
      taskPin?.permissionMode !== undefined
        ? taskPin.permissionMode
        : (wfPin?.permissionMode ?? null)
    const taskPolicy = task.permission ?? null
    const fallback =
      override === null &&
      useLocalDefault &&
      targetAgentId &&
      needsStepDefaultPermissionFallback(taskPolicy, targetAgentId)
        ? ((await this.deps.defaultPermission?.(targetAgentId)) ?? null)
        : null
    const cap = stepOf(task.workflow, stepId)?.permission
    const stepCap = cap
      ? { level: stepPermissionCapMode(cap), ...(cap === 'read-only' ? { readOnly: true } : {}) }
      : null
    return resolveStepEffectivePermission(taskPolicy, override, fallback, stepCap)
  }

  async factsFor(task: TaskRecord, stepIds: string[]): Promise<PickFacts> {
    const steps = stepIds.map((id) => stepOf(task.workflow, id)!).filter(Boolean)
    const roles = new Map<string, RoleHint>()
    for (const ref of new Set(steps.flatMap((step) => (step.role ? [step.role] : [])))) {
      const hint = await this.deps.roleHint?.(ref)
      if (hint) roles.set(ref, hint)
    }
    return factsFor(
      task,
      steps,
      this.deps.agents(),
      (agent) => this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
      (stepId) => historyOf(this.core.tasks.values(), task.workflowId, stepId),
      roles,
      this.inheritedPick(task),
      effectiveAutoPool(task),
    )
  }
}
