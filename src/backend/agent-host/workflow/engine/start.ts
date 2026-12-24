// Starting a task: its workflow, its folder, its worktree, its permission and who does its first
// step.

import { harnessOf } from '@shared/agents'
import {
  CODEX_COLLABORATION_OPTION_ID,
  type TaskPermissionPolicy,
  explicitTaskPermission,
  modeOptionIdFor,
} from '@shared/permission-modes'
import {
  type AutoModelCandidate,
  type AutoPoolSource,
  DEFAULT_WORKFLOW_STEP_AGENT,
  type StepPick,
  type TaskCircuitBreaker,
  type TaskStart,
  type TaskStepModelPolicy,
  type TaskView,
  type WorkflowDefaultStepAgent,
  isInAutoModelPool,
  normalizeAutoModelPool,
  withStepRoles,
  stepName,
} from '@shared/workflow'
import { HostError } from '../../errors'
import { t } from '../../i18n'
import { SYNTHETIC_MODE_ID } from '../../session-updates'
import { mergeWorkflowOptions } from '../host-agents'
import type { ResolvedWorkflow } from '../library'
import { TASK_ID, type TaskRecord } from '../model'
import { STEP_HARNESSES, blockedFor, resolveConcretePick } from '../picks'
import { isSelfHostRef } from '../remote'
import type { TaskEngineDeps } from './deps'
import { MAIN } from './helpers'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import type { WorktreeRecord } from '../../storage'
import { firstLine } from '@shared/outline'
import { missingRolesText } from '../role-check'
import { cutText } from '@shared/whole-text'

export class TaskStarts {
  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      | 'agents'
      | 'defaultPermission'
      | 'defaultStepAgent'
      | 'git'
      | 'library'
      | 'log'
      | 'optionsOf'
      | 'pickOf'
      | 'remote'
      | 'resolveProject'
      | 'sourceAgent'
      | 'sourceOptions'
      | 'sourcePermission'
      | 'titleTask'
      | 'worktrees'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<
      TaskParts,
      'breakers' | 'flow' | 'hosts' | 'picks' | 'roles' | 'titles'
    >,
  ) {}

  /**
   * Starts a task through a library workflow, or through `resolved`, one the user approved on a
   * card, such as a session's agent wrote for this requirement alone. `from.outside` when someone
   * else's text set off the turn that asked for it, which every step then keeps.
   */
  async start(
    params: TaskStart,
    from?: { sessionId: string; outside?: boolean; channel?: boolean },
    given?: ResolvedWorkflow,
  ): Promise<TaskView> {
    const approved = given ?? (await this.deps.library.resolve(params.workflowId))
    const resolved: ResolvedWorkflow = {
      ...approved,
      workflow: withStepRoles(approved.workflow, params.stepRoles),
    }
    const projectPath = await this.deps.resolveProject(params.projectPath)
    const first = resolved.workflow.steps[0]!
    const initialPins: Record<string, StepPick> = {
      ...(params.pins ?? {}),
      ...(params.stepOverrides ?? {}),
    }
    const workflowPins = this.deps.library.pins(resolved.id)
    // A start from a session, a routine's or a Bot's among them, has nobody to choose another role.
    // One deleted after the client's own check fails its step, as one deleted mid-task does.
    if (params.rolesChecked !== true) {
      const { missing } = await this.parts.roles.rolesMissing(
        resolved.workflow,
        initialPins,
        workflowPins,
      )
      if (missing.length > 0) {
        throw new HostError(
          'restricted',
          missingRolesText(missing, (id) => stepName(resolved.workflow, id)),
        )
      }
    }
    const firstHostSpec =
      initialPins[first.id]?.host ?? workflowPins[first.id]?.host ?? first.host ?? null
    const firstIsRemote =
      first.by === 'agent' &&
      firstHostSpec !== null &&
      !isSelfHostRef(
        firstHostSpec,
        this.deps.remote?.selfHostId() ?? '',
        this.deps.remote?.selfHostName() ?? '',
      )
    const agents = this.deps.agents()
    const hostDefaultPool = this.deps.library.autoModelPool()
    const explicitTaskPool = params.stepModel?.mode === 'auto' ? params.stepModel.pool : undefined
    const hasExplicitTaskPool = explicitTaskPool !== undefined
    const effectivePool: AutoModelCandidate[] | null = hasExplicitTaskPool
      ? normalizeAutoModelPool(explicitTaskPool)
      : hostDefaultPool !== null
        ? hostDefaultPool.map((c) => ({ ...c }))
        : null
    const autoPoolSource: AutoPoolSource | null = hasExplicitTaskPool
      ? 'override'
      : hostDefaultPool !== null
        ? 'settings'
        : null
    const rawDefaultStepAgent = this.deps.defaultStepAgent?.() ?? DEFAULT_WORKFLOW_STEP_AGENT
    const defaultStepAgent: WorkflowDefaultStepAgent =
      params.stepModel?.mode === 'auto'
        ? { mode: 'auto' }
        : params.stepModel?.mode === 'follow'
          ? { mode: 'session' }
          : rawDefaultStepAgent
    let origin: StepPick | null = null
    if (params.stepModel?.mode === 'follow' && params.stepModel.pick) {
      origin = { ...params.stepModel.pick }
    } else if (from) {
      const sourceAgentId =
        this.deps.sourceAgent !== undefined
          ? await this.deps.sourceAgent(from.sessionId)
          : params.agentId
      if (sourceAgentId) {
        const sourceOpts = (await this.deps.sourceOptions?.(from.sessionId, sourceAgentId)) ?? {}
        origin = this.deps.pickOf(sourceAgentId, sourceOpts)
      }
    } else if (!params.autoAgent) {
      // 从新建会话页主动发起且未切 Auto 时，记录托盘所选 Agent/自定义模型/Effort 供 Follow session 沿用。
      origin = this.deps.pickOf(params.agentId, params.options)
    }
    // Snapshot Auto/Follow policy onto stepModel so subsequent Settings edits never mutate this task.
    const stepModel: TaskStepModelPolicy | null = params.stepModel
      ? params.stepModel.mode === 'auto'
        ? {
            mode: 'auto',
            pool: effectivePool ? effectivePool.map((c) => ({ ...c })) : null,
            ...(autoPoolSource ? { poolSource: autoPoolSource } : {}),
          }
        : params.stepModel.mode === 'follow'
          ? {
              mode: 'follow',
              ...(origin ? { pick: { ...origin } } : {}),
            }
          : structuredClone(params.stepModel)
      : defaultStepAgent.mode === 'auto' && effectivePool !== null
        ? {
            mode: 'auto',
            pool: effectivePool.map((c) => ({ ...c })),
            ...(autoPoolSource ? { poolSource: autoPoolSource } : {}),
          }
        : null
    const ignorePlanLimits = params.ignorePlanLimits === true

    // Capture explicit permission intent from the caller's original params before any agent switch.
    const rawModeKey = modeOptionIdFor(params.agentId)
    const rawUnrankedModeKey =
      rawModeKey === null && typeof params.options.mode === 'string' ? 'mode' : null
    const explicitModeValue =
      rawModeKey !== null && typeof params.options[rawModeKey] === 'string'
        ? (params.options[rawModeKey] as string)
        : rawUnrankedModeKey !== null
          ? (params.options[rawUnrankedModeKey] as string)
          : typeof params.options[SYNTHETIC_MODE_ID] === 'string'
            ? (params.options[SYNTHETIC_MODE_ID] as string)
            : undefined
    const codexPlanning =
      harnessOf(params.agentId) === 'codex' &&
      params.options[CODEX_COLLABORATION_OPTION_ID] === 'plan'
    const explicitOrSourcePermission: TaskPermissionPolicy | null =
      params.permissionMode !== undefined && params.permissionMode !== 'inherit'
        ? explicitTaskPermission({ permissionMode: params.permissionMode })
        : params.permissionMode !== 'inherit' && codexPlanning
          ? explicitTaskPermission({ permissionMode: 'ask' })
          : params.permissionMode !== 'inherit' && explicitModeValue !== undefined
            ? explicitTaskPermission({ agentId: params.agentId, mode: explicitModeValue })
            : from
              ? ((await this.deps.sourcePermission?.(from.sessionId)) ?? null)
              : null

    const firstPinned = Boolean(initialPins[first.id] || workflowPins[first.id])
    const firstExplicit = firstPinned || first.role !== undefined
    const firstDefault =
      first.by === 'agent' && !firstIsRemote && !firstPinned
        ? stepModel?.mode === 'locked'
          ? this.parts.picks.resolveLockedStepPick(stepModel.pick, agents)
          : !firstExplicit
            ? this.parts.picks.resolveDefaultStepPickFor(
                defaultStepAgent,
                origin,
                Boolean(from),
                agents,
              )
            : null
        : null

    let effectiveAgentId = firstDefault ? firstDefault.by.agentId : params.agentId
    let firstPoolPick: StepPick | null = null
    let firstPoolBlocked = false
    const firstIsAutoMode =
      stepModel?.mode === 'auto' ||
      (stepModel === null && defaultStepAgent.mode === 'auto') ||
      (stepModel?.mode !== 'follow' && stepModel?.mode !== 'locked' && params.autoAgent === true)
    const firstUsesAuto =
      first.by === 'agent' &&
      !firstIsRemote &&
      !firstPinned &&
      stepModel?.mode !== 'locked' &&
      stepModel?.mode !== 'follow' &&
      (firstIsAutoMode || first.role !== undefined)
    const firstPinConflictsPool = (() => {
      if (!firstPinned || effectivePool === null || !firstIsAutoMode || firstIsRemote) return false
      const pin = initialPins[first.id] ?? workflowPins[first.id]
      if (!pin) return false
      const agent = agents.find((a) => a.id === pin.agentId)
      const callerPick = this.deps.pickOf(params.agentId, params.options)
      const concrete = resolveConcretePick(pin, callerPick, agent)
      return !isInAutoModelPool(effectivePool, concrete.agentId, concrete.model)
    })()

    if (firstUsesAuto && effectivePool !== null) {
      const now = this.core.now()
      const callerPick = params.autoAgent ? null : this.deps.pickOf(params.agentId, params.options)
      const selected = this.parts.picks.selectCandidateFromPool(
        effectivePool,
        first,
        agents,
        now,
        ignorePlanLimits,
        callerPick,
      )
      if (selected) {
        effectiveAgentId = selected.agentId
        firstPoolPick = selected
      } else {
        firstPoolBlocked = true
      }
    } else if (!firstDefault && first.by === 'agent' && !firstIsRemote && !firstPinned) {
      const now = this.core.now()
      const currentAgent = agents.find((a) => a.id === effectiveAgentId)
      const currentUnusable =
        blockedFor(
          currentAgent,
          { agentId: effectiveAgentId, model: null, effort: null },
          first,
          now,
        )?.kind === 'unusable'
      // Auto-pick from the allowed pool when requested, or when a host/task default strategy
      // falls back to Auto and the caller's agent cannot run workflow steps.
      if (
        params.autoAgent ||
        (!firstExplicit &&
          (defaultStepAgent.mode !== 'auto' || stepModel?.mode === 'auto') &&
          currentUnusable)
      ) {
        const pool = agents.filter(
          (a) =>
            !a.disabled &&
            !a.missing &&
            STEP_HARNESSES.has(a.harness) &&
            this.deps.library.autoPick(a.id, a.apiKey).allowed &&
            blockedFor(a, { agentId: a.id, model: null, effort: null }, first, now, {
              ignorePlanLimits,
            }) === null,
        )
        const preferred = pool.find((a) => !a.apiKey) ?? pool[0]
        if (preferred) effectiveAgentId = preferred.id
      }
    }

    // Fall back to Settings > Harness > New session mode when neither explicit params nor the
    // originating session supplied a permission policy.
    const permission: TaskPermissionPolicy | null =
      explicitOrSourcePermission ??
      (await this.deps.defaultPermission?.(effectiveAgentId)) ??
      (effectiveAgentId !== params.agentId
        ? ((await this.deps.defaultPermission?.(params.agentId)) ?? null)
        : null)

    let startOptions: Record<string, string | boolean>
    if (firstDefault) {
      startOptions = this.deps.optionsOf(firstDefault.by)
    } else if (firstPoolPick) {
      startOptions = this.deps.optionsOf(firstPoolPick)
    } else {
      const inheritedOptions = from
        ? ((await this.deps.sourceOptions?.(from.sessionId, effectiveAgentId)) ?? {})
        : {}
      const strippedOptions: Record<string, string | boolean> = {}
      if (effectiveAgentId === params.agentId) {
        for (const [id, value] of Object.entries(params.options)) {
          if (
            id === SYNTHETIC_MODE_ID ||
            (rawModeKey !== null && id === rawModeKey) ||
            (rawUnrankedModeKey !== null && id === rawUnrankedModeKey) ||
            (codexPlanning && id === CODEX_COLLABORATION_OPTION_ID)
          ) {
            continue
          }
          strippedOptions[id] = value
        }
      }
      startOptions = mergeWorkflowOptions(null, effectiveAgentId, inheritedOptions, strippedOptions)
    }
    if (first.by === 'agent' && !firstIsRemote && !firstPoolBlocked && !firstPinConflictsPool) {
      const pick = firstDefault
        ? firstDefault.by
        : firstPoolPick
          ? firstPoolPick
          : this.deps.pickOf(effectiveAgentId, startOptions)
      const agent = agents.find((a) => a.id === pick.agentId)
      const blocked = blockedFor(agent, pick, first, this.core.now())
      if (blocked && blocked.kind === 'unusable') {
        throw new HostError(
          'restricted',
          t('tasks.cannotStep', { agent: agent?.name ?? effectiveAgentId }),
        )
      }
    }
    const anyRemote = resolved.workflow.steps.some((step) => {
      if (step.by !== 'agent') return false
      const spec = initialPins[step.id]?.host ?? workflowPins[step.id]?.host ?? step.host ?? null
      return (
        spec !== null &&
        !isSelfHostRef(
          spec,
          this.deps.remote?.selfHostId() ?? '',
          this.deps.remote?.selfHostName() ?? '',
        )
      )
    })
    if (anyRemote) await this.parts.hosts.refreshRemoteTargets(true)
    if (this.core.closed) throw new Error('Workflow engine is closed')
    const explicitTitle = params.title?.trim()
    const shouldGenerateDirectTitle = !explicitTitle && !from
    const worktrees = this.deps.worktrees
    const requestedWorktree = params.worktree
    const hasWorktree =
      worktrees !== null &&
      requestedWorktree !== false &&
      (Boolean(requestedWorktree?.repositories?.length) ||
        (await this.deps.git.isRepo(projectPath)))
    if (this.core.closed) throw new Error('Workflow engine is closed')
    const titlePromise: Promise<string> = explicitTitle
      ? Promise.resolve(explicitTitle)
      : from
        ? Promise.resolve()
            .then(() => this.deps.titleTask(from.sessionId, params.text, params.language))
            .then((title) => title ?? resolved.name)
        : Promise.resolve(firstLine(params.text) || resolved.name)
    const worktreePromise: Promise<WorktreeRecord | null> = hasWorktree
      ? Promise.resolve().then(() =>
          worktrees.create(
            projectPath,
            {
              base: (requestedWorktree && requestedWorktree.base) || 'HEAD',
              ...(requestedWorktree && requestedWorktree.branch
                ? { branch: requestedWorktree.branch }
                : {}),
              ...(requestedWorktree && requestedWorktree.repositories
                ? { repositories: requestedWorktree.repositories }
                : {}),
              text: params.text,
            },
            { agentId: effectiveAgentId, options: startOptions },
          ),
        )
      : Promise.resolve(null)
    const [titleResult, worktreeResult] = await Promise.allSettled([titlePromise, worktreePromise])
    const createdWorktree = worktreeResult.status === 'fulfilled' ? worktreeResult.value : null
    const cleanupCreatedWorktree = async (): Promise<void> => {
      if (!createdWorktree || !worktrees) return
      const target = { projectPath, record: createdWorktree, into: [] }
      const result = await worktrees.remove(target, 'delete')
      if (!result.removed) {
        this.deps.log('warn', `Kept an orphaned task worktree at ${createdWorktree.path}`)
      }
    }
    if (worktreeResult.status === 'rejected') {
      throw worktreeResult.reason
    }
    if (titleResult.status === 'rejected') {
      await cleanupCreatedWorktree()
      throw titleResult.reason
    }
    const title = titleResult.value
    const worktree = createdWorktree
    const now = this.core.now()
    const effectiveMaxRounds =
      params.maxRounds !== undefined ? params.maxRounds : (resolved.workflow.maxRounds ?? null)
    const effectiveMaxDurationMinutes =
      params.maxDurationMinutes !== undefined
        ? params.maxDurationMinutes
        : (resolved.workflow.maxDurationMinutes ?? null)
    const circuitBreaker: TaskCircuitBreaker | null =
      effectiveMaxRounds !== null || effectiveMaxDurationMinutes !== null
        ? {
            maxRounds: effectiveMaxRounds,
            maxDurationMinutes: effectiveMaxDurationMinutes,
            tripped: null,
            pausedMs: 0,
          }
        : null
    const task: TaskRecord = {
      id: `t-${this.core.random().padEnd(12, '0').slice(0, 12)}`,
      projectPath,
      title: cutText(title, 120),
      ...(explicitTitle ? { titleManuallySet: true } : {}),
      ...(params.language ? { language: params.language } : {}),
      text: params.text,
      workflowId: resolved.id,
      workflowName: resolved.name,
      workflowSource: resolved.source,
      workflowHash: resolved.hash,
      workflow: resolved.workflow,
      first: { agentId: effectiveAgentId, options: { ...startOptions } },
      origin,
      ...(permission ? { permission } : {}),
      ...(stepModel ? { stepModel } : {}),
      ...(effectivePool !== null ? { autoPool: effectivePool.map((c) => ({ ...c })) } : {}),
      ...(autoPoolSource !== null ? { autoPoolSource } : {}),
      ...(ignorePlanLimits ? { ignorePlanLimits: true } : {}),
      ...(circuitBreaker ? { circuitBreaker } : {}),
      pins: structuredClone(initialPins),
      status: 'running',
      end: null,
      rounds: [],
      waiting: [],
      lanes: [{ id: MAIN, parent: null, worktree, base: null, state: 'open', createdAt: now }],
      arrows: {},
      extra: {},
      ahead: {},
      notes: [],
      ending: null,
      needing: false,
      from: from ? { sessionId: from.sessionId } : null,
      outside: from?.outside === true,
      ...(from?.channel ? { channel: true as const } : {}),
      pinnedAt: null,
      archivedAt: null,
      unread: false,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    }
    let inserted = false
    let view: TaskView
    try {
      if (!TASK_ID.test(task.id)) throw new Error('Bad task id')
      view = await this.core.locked(() => {
        if (this.core.closed) throw new Error('Workflow engine is closed')
        this.core.tasks.set(task.id, task)
        inserted = true
        this.parts.flow.activate(task, first.id, MAIN, {})
        this.parts.flow.advance(task)
        this.core.save(task)
        this.parts.breakers.armBreakerTimer()
        this.parts.flow.pump()
        return this.core.view(task)
      })
    } catch (error) {
      if (!inserted) await cleanupCreatedWorktree()
      throw error
    }
    if (shouldGenerateDirectTitle) {
      const startPick = this.deps.pickOf(effectiveAgentId, startOptions)
      void this.parts.titles.generateTaskTitle(task.id, params.text, params.language, {
        agentId: effectiveAgentId,
        model: startPick.model,
      })
    }
    return view
  }
}
