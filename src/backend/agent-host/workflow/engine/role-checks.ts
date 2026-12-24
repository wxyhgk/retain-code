// Whether the roles a workflow's steps name are there on the computers the steps run on.

import type { HostParams, KettuRole } from '@shared/agent-host'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import { type RoleCheck, type StepPick, type Workflow, withStepRoles } from '@shared/workflow'
import { parseWorkflow } from '../format'
import { findRemoteTarget, isSelfHostRef, stepTargetSpecs } from '../remote'
import { checkRoleUses, type RoleHost, type RoleUse } from '../role-check'
import type { TaskEngineDeps } from './deps'
import type { TaskParts } from './parts'

export class RoleChecks {
  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'agents' | 'library' | 'remote' | 'roles'>,
    private readonly parts: Pick<TaskParts, 'hosts'>,
  ) {}

  /** What `tasks.checkRoles` answers, for a library workflow or the text of one not saved yet. */
  async checkRoles(params: HostParams<'tasks.checkRoles'>): Promise<RoleCheck> {
    const pins = { ...(params.pins ?? {}), ...(params.stepOverrides ?? {}) }
    if ('workflowId' in params) {
      const { id, workflow } = await this.deps.library.resolve(params.workflowId)
      return this.rolesMissing(
        withStepRoles(workflow, params.stepRoles),
        pins,
        this.deps.library.pins(id),
      )
    }
    // Text that does not read has no steps to check; saving it says what is wrong with it.
    const { workflow } = parseWorkflow(params.text)
    if (!workflow) return { missing: [], unchecked: [] }
    return this.rolesMissing(withStepRoles(workflow, params.stepRoles), pins, {})
  }

  async rolesMissing(
    workflow: Workflow,
    pins: Record<string, StepPick>,
    workflowPins: Record<string, StepPick>,
  ): Promise<RoleCheck> {
    const localRoles = this.deps.roles
    const naming = workflow.steps.flatMap((step) =>
      step.by === 'agent' && step.role !== undefined
        ? [{ step, role: step.role, spec: stepTargetSpecs({ pins }, step, workflowPins).host }]
        : [],
    )
    if (!localRoles || naming.length === 0) return { missing: [], unchecked: [] }
    const selfId = this.deps.remote?.selfHostId() ?? ''
    const selfName = this.deps.remote?.selfHostName() ?? ''
    const remote = naming.some(({ spec }) => !isSelfHostRef(spec, selfId, selfName))
    const refreshed = remote && (await this.parts.hosts.refreshRemoteTargets(true))
    const hosts = new Map<string, Promise<RoleHost>>()
    const uses = await Promise.all(
      naming.map(async ({ step, role, spec }): Promise<RoleUse> => {
        const local = isSelfHostRef(spec, selfId, selfName)
        const target =
          local || !refreshed ? null : findRemoteTarget(this.parts.hosts.remoteTargets, spec!)
        const key = local ? '' : (target?.hostId ?? spec!.toLowerCase())
        const host =
          hosts.get(key) ??
          (local
            ? localRoles().then((roles) => ({
                hostId: null,
                name: null,
                roles,
                agents: this.deps.agents().filter((agent) => !agent.disabled && !agent.missing),
              }))
            : this.remoteRoles(spec!, target))
        hosts.set(key, host)
        return { stepId: step.id, role, host: await host }
      }),
    )
    return checkRoleUses(uses)
  }

  private async remoteRoles(spec: string, target: HostBridgeTarget | null): Promise<RoleHost> {
    const hostId = target?.hostId ?? null
    const ready = (target?.agents ?? []).filter((agent) => agent.ready)
    const host = { hostId, name: target?.name ?? spec, agents: ready }
    if (!target) return { ...host, roles: 'failed' }
    if (!target.online || hostId === null) return { ...host, roles: 'offline' }
    const answer = await this.parts.hosts.callRemote(
      { kind: 'list_roles', hostId },
      this.parts.hosts.remoteTargetsTimeoutMs(),
    )
    if (!answer.ok) return { ...host, roles: answer.code === 'offline' ? 'offline' : 'failed' }
    if (answer.data === null) return { ...host, roles: 'unsupported' }
    return { ...host, roles: Array.isArray(answer.data) ? (answer.data as KettuRole[]) : 'failed' }
  }
}
