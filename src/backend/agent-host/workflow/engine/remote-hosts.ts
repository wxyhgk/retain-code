// The other hosts a step can run on: the targets they offer, the calls to them, and whether their
// events are needed.

import type { TaskParts } from './parts'
import {
  type HostBridgeAnswer,
  type HostBridgeCall,
  type HostBridgeTarget,
  STEP_PATHS_TIMEOUT_MS,
} from '@shared/host-dispatch'
import type { BlockedReason, WorkflowStep, StuckReason } from '@shared/workflow'
import { stepOf } from '../graph'
import type { TaskRecord } from '../model'
import {
  findRemoteTarget,
  isSelfHostRef,
  resolveRemoteProject,
  stepTargetSpecs,
  remoteSessionKey,
} from '../remote'
import { LIVE } from '../views'
import type { TaskEngineDeps } from './deps'
import type { TaskCore } from './core'

/** Remote target snapshot cache TTL (ms), refreshed on expiry or host events. */
const REMOTE_TARGETS_TTL_MS = 30_000

/** Bound remote target discovery so slow or stalled bridges fall back to local state. */
const REMOTE_TARGETS_TIMEOUT_MS = 5_000

/** Bound remote inspection/control calls so a stalled bridge cannot wedge reconciliation. */
const REMOTE_CALL_TIMEOUT_MS = 15_000

/** Bound remote session launch calls, allowing a connecting host time to open. */
const REMOTE_LAUNCH_TIMEOUT_MS = 30_000

/** Longer than a paired computer gives itself to record or compare a step's files. */
const REMOTE_PATHS_TIMEOUT_MS = STEP_PATHS_TIMEOUT_MS + 30_000

export class RemoteHosts {
  remoteTargets: HostBridgeTarget[] = []
  private remoteTargetsFetchedAt = 0
  private remoteTargetsInFlight: Promise<boolean> | null = null
  private remoteEventsNeeded = false
  /** Cancel callbacks for in-flight bounded remote bridge calls, drained on close(). */
  private readonly pendingRemoteCalls = new Set<() => void>()

  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'library' | 'log' | 'remote'>,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow' | 'remote'>,
  ) {}

  /** The target the host offered when its targets were last read. */
  target(hostId: string): HostBridgeTarget | undefined {
    return this.remoteTargets.find((t) => t.hostId === hostId)
  }

  /** Ends the calls to other hosts still running, and no longer asks for their events. */
  close(): void {
    for (const cancel of [...this.pendingRemoteCalls]) cancel()
    this.pendingRemoteCalls.clear()
    if (this.remoteEventsNeeded) {
      this.remoteEventsNeeded = false
      this.deps.remote?.onEventsNeeded?.(false)
    }
  }

  /** 判断某步骤当前是否指向远端主机（而非本机）。 */
  isRemoteStep(task: TaskRecord, step: WorkflowStep): boolean {
    if (step.by !== 'agent') return false
    const specs = stepTargetSpecs(task, step, this.deps.library.pins(task.workflowId))
    if (specs.host === null) return false
    return !isSelfHostRef(
      specs.host,
      this.deps.remote?.selfHostId() ?? '',
      this.deps.remote?.selfHostName() ?? '',
    )
  }

  /** 判断整条 Task 是否包含任何远端步骤或活跃远端轮次。 */
  taskUsesRemote(task: TaskRecord): boolean {
    if (task.rounds.some((r) => Boolean(r.hostId) && LIVE.has(r.state))) return true
    return task.workflow.steps.some((step) => this.isRemoteStep(task, step))
  }

  /** 解析步骤的目标主机与远端项目信息。 */
  resolveStepHost(
    task: TaskRecord,
    step: WorkflowStep,
  ):
    | { kind: 'local' }
    | { kind: 'blocked'; reason: BlockedReason; refresh?: boolean }
    | {
        kind: 'remote'
        target: HostBridgeTarget
        hostId: string
        hostName: string
        projectPath: string | null
      } {
    const specs = stepTargetSpecs(task, step, this.deps.library.pins(task.workflowId))
    const selfId = this.deps.remote?.selfHostId() ?? ''
    const selfName = this.deps.remote?.selfHostName() ?? ''
    if (specs.host === null || isSelfHostRef(specs.host, selfId, selfName)) {
      return { kind: 'local' }
    }
    if (!this.deps.remote) {
      return { kind: 'blocked', reason: { kind: 'host_offline', host: specs.host, hostId: null } }
    }
    const target = findRemoteTarget(this.remoteTargets, specs.host)
    const stale = this.core.now() - this.remoteTargetsFetchedAt > REMOTE_TARGETS_TTL_MS
    if (!target) {
      return {
        kind: 'blocked',
        reason: { kind: 'host_unknown', host: specs.host },
        refresh: stale || this.remoteTargetsFetchedAt === 0,
      }
    }
    if (!target.online || !target.hostId) {
      return {
        kind: 'blocked',
        reason: { kind: 'host_offline', host: target.name, hostId: target.hostId },
        refresh: stale,
      }
    }
    const resolvedProject = resolveRemoteProject(target, specs.project, task.projectPath)
    if ('blocked' in resolvedProject) {
      return {
        kind: 'blocked',
        reason: resolvedProject.blocked,
        refresh: stale,
      }
    }
    return {
      kind: 'remote',
      target,
      hostId: target.hostId,
      hostName: target.name,
      projectPath: resolvedProject.projectPath,
    }
  }

  remoteTargetsTimeoutMs(): number {
    return this.deps.remote?.targetsTimeoutMs ?? REMOTE_TARGETS_TIMEOUT_MS
  }

  remoteCallTimeoutMs(): number {
    return this.deps.remote?.callTimeoutMs ?? REMOTE_CALL_TIMEOUT_MS
  }

  remoteLaunchTimeoutMs(): number {
    return this.deps.remote?.callTimeoutMs ?? REMOTE_LAUNCH_TIMEOUT_MS
  }

  remotePathsTimeoutMs(): number {
    return this.deps.remote?.callTimeoutMs ?? REMOTE_PATHS_TIMEOUT_MS
  }

  /** Executes a cross-host bridge call with a hard timeout and clean close() cancellation. */
  callRemote(call: HostBridgeCall, timeoutMs: number): Promise<HostBridgeAnswer> {
    const remote = this.deps.remote
    if (!remote || this.core.closed) {
      return Promise.resolve({
        ok: false,
        code: 'offline',
        message: 'Cross-host bridge is not available on this host.',
      })
    }
    return new Promise<HostBridgeAnswer>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (answer: HostBridgeAnswer): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.pendingRemoteCalls.delete(cancel)
        resolve(answer)
      }
      const cancel = (): void => {
        finish({
          ok: false,
          code: 'offline',
          message: `Remote bridge call "${call.kind}" aborted because the task engine closed.`,
        })
      }
      this.pendingRemoteCalls.add(cancel)
      timer = setTimeout(() => {
        finish({
          ok: false,
          code: 'offline',
          message: `Remote bridge call "${call.kind}" timed out after ${timeoutMs} ms.`,
          remoteCode: 'timeout',
        })
      }, timeoutMs)
      timer.unref?.()
      Promise.resolve()
        .then(() => remote.call(call))
        .then(
          (answer) => finish(answer),
          (error: unknown) =>
            finish({
              ok: false,
              code: 'failed',
              message: error instanceof Error ? error.message : String(error),
            }),
        )
    })
  }

  /** Refreshes paired remote target snapshot (deduplicated, bounded by timeout). */
  async refreshRemoteTargets(force = false): Promise<boolean> {
    const remote = this.deps.remote
    if (!remote || this.core.closed) return false
    if (
      !force &&
      this.remoteTargetsFetchedAt > 0 &&
      this.core.now() - this.remoteTargetsFetchedAt < REMOTE_TARGETS_TTL_MS
    ) {
      return true
    }
    if (this.remoteTargetsInFlight) return this.remoteTargetsInFlight
    const task = (async (): Promise<boolean> => {
      try {
        const answer = await this.callRemote(
          { kind: 'list_targets' },
          this.remoteTargetsTimeoutMs(),
        )
        if (this.core.closed) return false
        if (answer.ok && Array.isArray(answer.data)) {
          this.remoteTargets = answer.data as HostBridgeTarget[]
          this.remoteTargetsFetchedAt = this.core.now()
          return true
        }
        this.deps.log(
          'warn',
          `Could not refresh remote workflow targets: ${answer.ok ? 'invalid response' : answer.message}`,
        )
        return false
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not refresh remote workflow targets: ${(error as Error).message}`,
        )
        return false
      } finally {
        this.remoteTargetsInFlight = null
      }
    })()
    this.remoteTargetsInFlight = task
    return task
  }

  /** 根据当前活跃或等待中的远端步骤，通知宿主是否需要持续转发远端事件。 */
  syncRemoteEvents(): void {
    const remote = this.deps.remote
    if (!remote) return
    let needed = false
    if (!this.core.closed) {
      for (const task of this.core.tasks.values()) {
        if (task.status !== 'running') continue
        if (task.rounds.some((r) => Boolean(r.hostId) && LIVE.has(r.state))) {
          needed = true
          break
        }
        if (
          task.waiting.some((w) => {
            if (
              w.blocked?.kind === 'host_offline' ||
              w.blocked?.kind === 'host_unknown' ||
              w.blocked?.kind === 'project_unknown'
            ) {
              return true
            }
            const step = stepOf(task.workflow, w.stepId)
            return step ? this.isRemoteStep(task, step) : false
          })
        ) {
          needed = true
          break
        }
      }
    }
    if (needed === this.remoteEventsNeeded) return
    this.remoteEventsNeeded = needed
    remote.onEventsNeeded?.(needed)
  }

  async sendRemoteMessage(
    hostId: string,
    sessionId: string,
    text: string,
  ): Promise<HostBridgeAnswer> {
    if (this.core.closed) {
      return {
        ok: false,
        code: 'offline',
        message: 'Task engine is closed.',
      }
    }
    const ref = this.parts.remote.byRemoteSession.get(remoteSessionKey(hostId, sessionId))
    const task = ref && this.core.tasks.get(ref.taskId)
    const from = task?.outside ? { from: this.parts.remote.remoteStepFrom(task) } : {}
    const answer = await this.callRemote(
      { kind: 'send_session', hostId, sessionId, text, ...from },
      this.remoteCallTimeoutMs(),
    )
    if (!answer.ok && !this.core.closed) {
      this.deps.log('warn', `Could not message remote step session ${sessionId}: ${answer.message}`)
    }
    return answer
  }

  async deliverRemoteRoundMessage(
    taskId: string,
    roundId: string,
    hostId: string,
    sessionId: string,
    text: string,
    options?: { sendToken?: number; onlyOnNotFound?: boolean },
  ): Promise<HostBridgeAnswer> {
    const answer = await this.sendRemoteMessage(hostId, sessionId, text)
    if (this.core.closed || answer.ok) return answer
    if (options?.onlyOnNotFound && answer.code !== 'not_found') return answer
    await this.core.locked(() => {
      if (this.core.closed) return
      const found = this.core.roundOf(taskId, roundId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
      if (round.state !== 'working' && round.state !== 'picking') return
      if (round.hostId !== hostId || round.sessionId !== sessionId) return
      if (answer.code === 'not_found') {
        this.parts.remote.interruptedRemoteOnBoot.delete(round.id)
        this.parts.remote.byRemoteSession.delete(remoteSessionKey(hostId, sessionId))
        round.sessionId = null
        this.parts.flow.stick(round, 'session_gone', null)
      } else {
        const rt = this.parts.remote.remoteRuntime.get(round.id)
        if (options?.sendToken !== undefined && rt?.sendToken !== options.sendToken) return
        // An RPC timeout can lose the ack after the remote session already began executing.
        if (answer.code === 'offline' && rt && ((rt.sawActive && !round.asking) || rt.inspecting)) {
          return
        }
        this.parts.remote.interruptedRemoteOnBoot.delete(round.id)
        const reason: StuckReason =
          answer.code === 'offline' && this.deps.remote
            ? round.picks
              ? 'no_pick'
              : 'no_report'
            : 'start_failed'
        const hostLabel = round.hostName ?? hostId
        const detail =
          answer.code === 'offline' && this.deps.remote
            ? `Could not reach remote host "${hostLabel}" (${answer.message}).`
            : answer.message || `Could not message remote step session on "${hostLabel}".`
        this.parts.flow.stick(round, reason, detail)
      }
      this.core.save(task)
      this.syncRemoteEvents()
      this.parts.flow.pump()
    })
    return answer
  }

  async stopRemoteSession(hostId: string, sessionId: string): Promise<void> {
    if (!this.deps.remote || this.core.closed) return
    await this.callRemote(
      { kind: 'stop_session', hostId, sessionId, cascade: true },
      this.remoteCallTimeoutMs(),
    )
  }
}
