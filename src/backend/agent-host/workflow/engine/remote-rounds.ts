// Rounds that run on another host: their launch, the events of their sessions, and how they are
// checked and settled.

import type { SessionSummary } from '@shared/agent-host'
import {
  ACTIVE_DISPATCH_STATUSES,
  type HostBridgeEvent,
  type RemoteAgentCatalog,
  type RemoteSessionInspect,
  type RemoteSessionSummary,
} from '@shared/host-dispatch'
import { PRODUCT_NAME } from '@shared/product'
import type { BlockedReason } from '@shared/workflow'
import { stepOf } from '../graph'
import type { RoundRecord, TaskRecord } from '../model'
import {
  parseRemoteStepReport,
  remoteAgainPrompt,
  remoteReminderPrompt,
  remoteStepPrompt,
  holdsWholeReport,
} from '../prompts'
import { remoteSessionKey, remoteSessionOptions } from '../remote'
import { LIVE } from '../views'
import type { TaskEngineDeps } from './deps'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { isInteractiveStep } from '../round-state'
import { stillAsks, takeAnswer, questionIn } from '../ask-user'
import { beginLaunch, launchUnanswered, startMissed } from '../remote-launch'
import type { FromSession } from '@shared/thread'

interface RemoteRoundRuntime {
  sawActive: boolean
  baseLastTurnAt: number | null
  inspecting: boolean
  /** The host came back while the round was being inspected, so what fails then runs again. */
  again?: boolean
  sendToken?: number
}

export class RemoteRounds {
  /** 远端步骤轮次按 `${hostId}:${sessionId}` 索引，与本机会话彻底隔离。 */
  readonly byRemoteSession = new Map<string, { taskId: string; roundId: string }>()
  /** 活跃远端轮次的运行时状态，用于防止复用会话时将旧回复误判为新回合完结。 */
  readonly remoteRuntime = new Map<string, RemoteRoundRuntime>()

  private nextRemoteSendToken = 0
  remoteDeferred = false
  pendingBootRemoteRefresh = false
  pendingBootReconcile: { taskId: string; roundId: string }[] = []
  /** Remote rounds marked stuck because their host was unreachable on boot; auto-recovered on reconnect. */
  readonly interruptedRemoteOnBoot = new Set<string>()

  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'documents' | 'remote'>,
    private readonly core: TaskCore,
    private readonly parts: Pick<
      TaskParts,
      'flow' | 'hosts' | 'lanes' | 'launch' | 'picks' | 'reads' | 'reports' | 'steps'
    >,
  ) {}

  /** Indexes a remote round by its host and session, as loading the tasks finds it. */
  track(hostId: string, sessionId: string, ref: { taskId: string; roundId: string }): void {
    this.byRemoteSession.set(remoteSessionKey(hostId, sessionId), ref)
  }

  /** Whether remote work waits for `startRemote`. */
  deferred(): boolean {
    return this.remoteDeferred
  }

  /** Makes remote work wait for `startRemote`, or not. */
  defer(deferred: boolean): void {
    this.remoteDeferred = deferred
  }

  /** The round worked on its host when this one stopped: it is checked once the host is ready. */
  reconcileAfterBoot(roundId: string): void {
    this.remoteRuntime.set(roundId, {
      sawActive: true,
      baseLastTurnAt: null,
      inspecting: false,
    })
  }

  /** What loading found to do on other hosts; it starts now unless remote work waits. */
  loaded(needsRefresh: boolean, toReconcile: { taskId: string; roundId: string }[]): void {
    this.pendingBootRemoteRefresh = needsRefresh
    this.pendingBootReconcile = toReconcile
    if (!this.remoteDeferred) {
      this.startRemote()
    }
  }

  /** The round no longer works: its session's turns are no longer followed. */
  stopWatching(roundId: string): void {
    this.remoteRuntime.delete(roundId)
  }

  /** The round is no longer one its host's absence at startup stopped. */
  clearInterrupted(roundId: string): void {
    this.interruptedRemoteOnBoot.delete(roundId)
  }

  /** Forgets a round of a deleted task. */
  forgetDeleted(round: RoundRecord): void {
    this.interruptedRemoteOnBoot.delete(round.id)
    this.remoteRuntime.delete(round.id)
    if (round.sessionId && round.hostId) {
      // 遵守绝不远程删除历史会话的约束，仅清理本机内存索引。
      this.byRemoteSession.delete(remoteSessionKey(round.hostId, round.sessionId))
    }
  }

  /** Forgets the remote rounds' state and what startup left to do. */
  close(): void {
    this.remoteRuntime.clear()
    this.interruptedRemoteOnBoot.clear()
    this.pendingBootRemoteRefresh = false
    this.pendingBootReconcile = []
  }

  /**
   * Starts deferred remote target discovery, queued remote launches, and boot reconciliation.
   * Called after `host:ready` so startup never awaits cross-host IPC.
   */
  startRemote(): void {
    const wasDeferred = this.remoteDeferred
    this.remoteDeferred = false
    if (this.core.closed) return
    const needsRefresh = this.pendingBootRemoteRefresh
    this.pendingBootRemoteRefresh = false
    const toReconcile = this.pendingBootReconcile.splice(0)
    if (wasDeferred) {
      void this.core.locked(() => this.parts.flow.pump())
    }
    if (needsRefresh) {
      void this.parts.hosts.refreshRemoteTargets(true).then((refreshed) => {
        if (refreshed && !this.core.closed) this.parts.flow.recheck()
      })
    }
    for (const item of toReconcile) {
      void this.reconcileRemoteRound(item.taskId, item.roundId, { onStartup: true })
    }
  }

  /** 接收跨机桥推送的主机上下线与远端会话状态事件。 */
  onRemoteEvent(event: HostBridgeEvent): void {
    if (this.core.closed) return
    if (event.kind === 'host_online') {
      const existing = this.parts.hosts.target(event.hostId)
      if (existing) {
        existing.online = true
        existing.name = event.hostName
      }
      const toReconcile: { taskId: string; roundId: string }[] = []
      for (const task of this.core.tasks.values()) {
        if (task.status !== 'running' || task.circuitBreaker?.tripped) continue
        for (const round of task.rounds) {
          if (round.pausedByCircuitBreaker) continue
          if (
            round.hostId === event.hostId &&
            (round.state === 'working' ||
              (round.state === 'stuck' && this.interruptedRemoteOnBoot.has(round.id))) &&
            round.sessionId !== null
          ) {
            toReconcile.push({ taskId: task.id, roundId: round.id })
          }
        }
      }
      void this.parts.hosts.refreshRemoteTargets(true).then(() => {
        if (this.core.closed) return
        this.parts.flow.recheck()
        for (const item of toReconcile) {
          void this.reconcileRemoteRound(item.taskId, item.roundId)
        }
      })
      return
    }
    if (event.kind === 'host_offline') {
      const existing = this.parts.hosts.target(event.hostId)
      if (existing) existing.online = false
      return
    }
    if (event.kind === 'session_removed') {
      const key = remoteSessionKey(event.hostId, event.sessionId)
      void this.core.locked(() => {
        const found = this.roundOfRemoteSession(event.hostId, event.sessionId)
        this.byRemoteSession.delete(key)
        if (!found) return
        const { task, round } = found
        this.interruptedRemoteOnBoot.delete(round.id)
        this.remoteRuntime.delete(round.id)
        round.asking = false
        if (task.status === 'running' && LIVE.has(round.state) && round.state !== 'reviewing') {
          this.parts.flow.stick(round, 'session_gone', null)
        }
        for (const r of task.rounds) {
          if (r.hostId === event.hostId && r.sessionId === event.sessionId) r.sessionId = null
        }
        this.core.save(task)
        this.parts.hosts.syncRemoteEvents()
        this.parts.flow.pump()
      })
      return
    }
    if (event.kind === 'session_update') {
      void this.core.locked(() => {
        const found = this.roundOfRemoteSession(event.hostId, event.summary.id)
        if (!found) return
        const { task, round } = found
        if (task.status !== 'running') return
        if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
        const resumingInterrupted =
          round.state === 'stuck' && this.interruptedRemoteOnBoot.has(round.id)
        if (round.state !== 'working' && round.state !== 'starting' && !resumingInterrupted) return
        if (resumingInterrupted) {
          this.interruptedRemoteOnBoot.delete(round.id)
          round.state = 'working'
          round.stuck = null
          this.core.save(task)
        }

        const summary = event.summary
        const asking = summary.permissionCount > 0 || summary.status === 'awaiting_permission'
        if (round.asking !== asking) {
          round.asking = asking
          this.core.save(task)
        }
        const rt = this.remoteRuntime.get(round.id) ?? {
          sawActive: false,
          baseLastTurnAt: null,
          inspecting: false,
        }
        this.remoteRuntime.set(round.id, rt)
        const active = ACTIVE_DISPATCH_STATUSES.has(summary.status)
        if (active) {
          rt.sawActive = true
          const answered = !stillAsks(round, summary) && takeAnswer(round)
          if (answered || round.awaitingUser) {
            delete round.awaitingUser
            this.core.save(task)
          }
          return
        }
        if (round.state !== 'working' || asking || rt.inspecting) return
        const lastTurnAt = summary.lastTurn?.endedAt ?? null
        const turnAdvanced = lastTurnAt !== null && lastTurnAt !== rt.baseLastTurnAt
        if (!rt.sawActive && !turnAdvanced) return
        rt.inspecting = true
        void this.inspectAndSettleRemoteRound(task.id, round.id)
      })
    }
  }

  private roundOfRemoteSession(
    hostId: string,
    sessionId: string,
  ): { task: TaskRecord; round: RoundRecord } | null {
    const ref = this.byRemoteSession.get(remoteSessionKey(hostId, sessionId))
    if (!ref) return null
    const found = this.core.roundOf(ref.taskId, ref.roundId)
    if (!found) return null
    const latest = found.task.rounds.findLast(
      (r) => r.hostId === hostId && r.sessionId === sessionId,
    )
    return latest ? { task: found.task, round: latest } : found
  }

  /** Starts or reuses a remote step session while validating launch state under `this.core.locked()`. */
  async launchRemote(taskId: string, roundId: string): Promise<void> {
    const remote = this.deps.remote
    const initial = await this.core.locked(() => {
      const found = this.core.roundOf(taskId, roundId)
      if (!found) return null
      const { task, round } = found
      if (!this.core.isStartingRound(taskId, roundId, task, round)) {
        this.core.pauseStartingRoundOnBreaker(task, round)
        return null
      }
      if (!remote) {
        this.parts.flow.stick(
          round,
          'start_failed',
          'Cross-host bridge is not available on this host.',
        )
        this.core.save(task)
        this.parts.hosts.syncRemoteEvents()
        this.parts.flow.pump()
        return null
      }
      const hostId = round.hostId!
      const hostName = round.hostName ?? hostId
      const coordinatorName = remote.selfHostName() || remote.selfHostId() || PRODUCT_NAME
      round.startedAt = this.core.now()
      return {
        task,
        round,
        hostId,
        hostName,
        coordinatorName,
        where: {
          hostName,
          coordinatorName,
          folder: round.projectPath ?? null,
        },
        // Set when an earlier try of this start got no answer.
        again: round.launch ?? null,
        sessionId: round.launch ? round.launch.sessionId : round.sessionId,
      }
    })
    if (!initial || !remote) return
    const { task, round, hostId, hostName, coordinatorName, where } = initial
    let again = initial.again

    try {
      const remoteResolveAttachment = await this.parts.steps.resolveRemotePromptAttachments(
        taskId,
        roundId,
        task,
        round,
        coordinatorName,
      )
      const remotePromptOptions = remoteResolveAttachment
        ? { resolveAttachment: remoteResolveAttachment }
        : undefined
      let sessionId = initial.sessionId
      let baseLastTurnAt: number | null = null
      let sawActive = false
      let reused = false
      // A repeated prompt's session, whose turn may be over by now.
      let resumed: RemoteSessionSummary | null = null

      if (sessionId) {
        const inspect = await this.parts.hosts.callRemote(
          {
            kind: 'inspect_session',
            hostId,
            sessionId,
          },
          this.parts.hosts.remoteCallTimeoutMs(),
        )
        if (inspect.ok && inspect.data) {
          const data = inspect.data as RemoteSessionInspect
          baseLastTurnAt = data.summary.lastTurn?.endedAt ?? null
          // Another round of the session: what changed before it is not this one's.
          const record =
            !round.pathsRecorded &&
            Boolean(stepOf(task.workflow, round.stepId)?.allowedPaths?.length)
          if (record) {
            const recorded = await this.parts.hosts.callRemote(
              { kind: 'record_step_paths', hostId, sessionId },
              this.parts.hosts.remotePathsTimeoutMs(),
            )
            if (!recorded.ok && recorded.code === 'offline') {
              await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
              return
            }
            if (!recorded.ok && recorded.code !== 'not_found') throw new Error(recorded.message)
          }
          const sendPayload = await this.core.locked(() => {
            if (!this.core.isStartingRound(taskId, roundId, task, round)) {
              this.core.pauseStartingRoundOnBreaker(task, round)
              return null
            }
            if (record) {
              // Kept before the prompt goes, so a restart does not record over the step's changes.
              round.pathsRecorded = true
            }
            if (again) baseLastTurnAt = again.baseLastTurnAt
            const { asked, requestId } = beginLaunch(round, again, sessionId, baseLastTurnAt)
            this.core.save(task)
            const own = !task.rounds.some(
              (r) => r !== round && r.hostId === hostId && r.sessionId === sessionId,
            )
            return {
              text: own
                ? remoteStepPrompt(task, asked, where, remotePromptOptions)
                : remoteAgainPrompt(task, asked, where, remotePromptOptions),
              from: this.remoteStepFrom(task),
              requestId,
            }
          })
          if (!sendPayload) return
          await this.core.pendingSaves.get(task.id)
          const sendAns = await this.parts.hosts.callRemote(
            {
              kind: 'send_session',
              hostId,
              sessionId,
              text: sendPayload.text,
              from: sendPayload.from,
              requestId: sendPayload.requestId,
            },
            this.parts.hosts.remoteLaunchTimeoutMs(),
          )
          if (!sendAns.ok) {
            if (!launchUnanswered(sendAns, again !== null)) delete round.launch
            if (sendAns.code === 'offline') {
              await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
              return
            }
            if (sendAns.code !== 'not_found') {
              throw new Error(sendAns.message)
            }
            sessionId = null
            again = null
          } else {
            reused = true
            if (again) resumed = await this.remoteSummary(hostId, sessionId)
          }
        } else if (!inspect.ok && inspect.code === 'offline') {
          await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
          return
        } else {
          sessionId = null
          again = null
          delete round.launch
        }
      }

      let createdSummary: SessionSummary | null = null
      if (!reused) {
        const agentIdForCatalog = await this.core.locked(() => {
          if (!this.core.isStartingRound(taskId, roundId, task, round)) {
            this.core.pauseStartingRoundOnBreaker(task, round)
            return null
          }
          return round.by!.agentId
        })
        if (!agentIdForCatalog) return

        let catalog: RemoteAgentCatalog | null = null
        const catalogAns = await this.parts.hosts.callRemote(
          {
            kind: 'list_agents',
            hostId,
            agentId: agentIdForCatalog,
          },
          this.parts.hosts.remoteTargetsTimeoutMs(),
        )
        if (catalogAns.ok && catalogAns.data) {
          catalog = catalogAns.data as RemoteAgentCatalog
        }
        const createParams = await this.core.locked(async () => {
          if (!this.core.isStartingRound(taskId, roundId, task, round)) {
            this.core.pauseStartingRoundOnBreaker(task, round)
            return null
          }
          const step = stepOf(task.workflow, round.stepId)!
          const { asked } = beginLaunch(round, again, null, null)
          this.core.save(task)
          const stepPermission = await this.parts.picks.stepPermissionOf(
            task,
            round.stepId,
            round.by!.agentId,
            false,
          )
          const options = remoteSessionOptions(round.by!, stepPermission, catalog)
          return {
            agentId: round.by!.agentId,
            projectPath: round.projectPath ?? null,
            options,
            ...(stepPermission?.level ? { permissionMode: stepPermission.level } : {}),
            ...(step.allowedPaths && step.allowedPaths.length > 0
              ? { allowedPaths: [...step.allowedPaths] }
              : {}),
            prompt: [
              {
                type: 'text' as const,
                text: remoteStepPrompt(task, asked, where, remotePromptOptions),
              },
            ],
            title:
              this.parts.reads.stepFallbackTitle(task, round) ?? `${task.title} · ${step.name}`,
            ...(step.role === undefined ? {} : { role: step.role }),
            remoteStartedBy: {
              hostId: remote.selfHostId(),
              hostName: coordinatorName,
              sessionId: task.from?.sessionId ?? task.id,
            },
            ...(task.outside ? { from: this.remoteStepFrom(task) } : {}),
          }
        })
        if (!createParams) return
        await this.core.pendingSaves.get(task.id)

        const createAns = await this.parts.hosts.callRemote(
          {
            kind: 'create_session',
            hostId,
            params: createParams,
            requestId: round.launch!.requestId,
          },
          this.parts.hosts.remoteLaunchTimeoutMs() +
            (createParams.allowedPaths ? this.parts.hosts.remotePathsTimeoutMs() : 0),
        )
        if (!createAns.ok) {
          if (!launchUnanswered(createAns, again !== null)) delete round.launch
          if (createAns.code === 'offline') {
            await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
            return
          }
          throw new Error(createAns.message)
        }
        createdSummary = createAns.data as SessionSummary
        sessionId = createdSummary.id
        sawActive = ACTIVE_DISPATCH_STATUSES.has(createdSummary.status)
        baseLastTurnAt = sawActive ? (createdSummary.lastTurn?.endedAt ?? null) : null
      }

      let inspectImmediately = false
      await this.core.locked(() => {
        delete round.launch
        const taskPresent = this.core.tasks.get(taskId) === task
        const active = this.core.isStartingRound(taskId, roundId, task, round)
        if (!active) {
          if (sessionId) void this.parts.hosts.stopRemoteSession(hostId, sessionId)
          if (
            taskPresent &&
            !this.core.closed &&
            task.status === 'running' &&
            task.circuitBreaker?.tripped &&
            round.state === 'starting'
          ) {
            round.sessionId = sessionId
            if (sessionId) {
              this.byRemoteSession.set(remoteSessionKey(hostId, sessionId), {
                taskId: task.id,
                roundId: round.id,
              })
            }
            round.state = 'working'
            round.pausedByCircuitBreaker = true
            this.core.save(task)
          }
          return
        }
        round.sessionId = sessionId
        if (createdSummary?.projectPath) {
          round.projectPath = createdSummary.projectPath
        }
        this.byRemoteSession.set(remoteSessionKey(hostId, sessionId!), {
          taskId: task.id,
          roundId: round.id,
        })
        const rt: RemoteRoundRuntime = {
          sawActive,
          baseLastTurnAt,
          inspecting: false,
        }
        this.remoteRuntime.set(round.id, rt)
        round.state = 'working'
        round.startedAt ??= this.core.now()
        this.core.save(task)
        this.parts.launch.stepEvent(task, round, 'started')
        this.parts.hosts.syncRemoteEvents()

        const now = createdSummary ?? resumed
        if (again && round.retryNote && round.retryNote !== again.note) {
          // Written after the prompt that may be there already, which does not have it.
          const sendToken = this.resetRemoteRuntimeForSend(
            round.id,
            now?.lastTurn?.endedAt ?? baseLastTurnAt,
          )
          const note = round.retryNote
          void this.parts.hosts.deliverRemoteRoundMessage(
            taskId,
            roundId,
            hostId,
            sessionId!,
            note,
            {
              sendToken,
            },
          )
          return
        }
        // Nothing more is heard of a repeated start whose turn is over, or waits for an answer.
        const missed = again
          ? startMissed(now, createdSummary !== null, baseLastTurnAt)
          : createdSummary && !sawActive && createdSummary.status !== 'awaiting_permission'
        if (missed) {
          rt.inspecting = true
          inspectImmediately = true
        }
      })
      if (inspectImmediately) {
        void this.inspectAndSettleRemoteRound(task.id, round.id)
      }
    } catch (error) {
      await this.core.locked(() => {
        if (!this.core.isStartingRound(taskId, roundId, task, round)) {
          this.core.pauseStartingRoundOnBreaker(task, round)
          return
        }
        this.parts.flow.stick(round, 'start_failed', (error as Error).message)
        this.core.save(task)
        this.parts.hosts.syncRemoteEvents()
        this.parts.flow.pump()
      })
    }
  }

  private async remoteSummary(
    hostId: string,
    sessionId: string,
  ): Promise<RemoteSessionSummary | null> {
    const answer = await this.parts.hosts.callRemote(
      { kind: 'inspect_session', hostId, sessionId },
      this.parts.hosts.remoteCallTimeoutMs(),
    )
    return answer.ok ? ((answer.data as RemoteSessionInspect | null)?.summary ?? null) : null
  }

  /** Requeues a remote round when its target host is offline at launch time. */
  private async requeueOfflineRemoteRound(
    task: TaskRecord,
    round: RoundRecord,
    hostName: string,
    hostId: string,
  ): Promise<void> {
    await this.core.locked(() => {
      if (!this.core.isStartingRound(task.id, round.id, task, round)) {
        this.core.pauseStartingRoundOnBreaker(task, round)
        return
      }
      round.state = 'stopped'
      round.endedAt = this.core.now()
      const existing = this.parts.hosts.target(hostId)
      if (existing) existing.online = false
      const already = task.waiting.find((w) => w.stepId === round.stepId)
      const blocked: BlockedReason = { kind: 'host_offline', host: hostName, hostId }
      const { launch } = round
      delete round.launch
      if (already) {
        already.blocked = blocked
        if (launch) already.launch = launch
      } else {
        task.waiting.push({
          stepId: round.stepId,
          since: this.core.now(),
          arrivals: [round.lane],
          sentBack: round.sentBack,
          retryNote: round.retryNote,
          ...(round.userInput ? { userInput: structuredClone(round.userInput) } : {}),
          blocked,
          ...(launch ? { launch } : {}),
          picker: null,
        })
      }
      this.core.save(task)
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
    })
  }

  /** Reconciles a remote round after restart or host reconnect. */
  async reconcileRemoteRound(
    taskId: string,
    roundId: string,
    options?: { onStartup?: boolean },
  ): Promise<void> {
    const remote = this.deps.remote
    if (!remote || this.core.closed) return
    const snapshot = await this.core.locked(() => {
      const found = this.core.roundOf(taskId, roundId)
      const canReconcile =
        found &&
        found.task.status === 'running' &&
        (found.round.state === 'working' ||
          (found.round.state === 'stuck' && this.interruptedRemoteOnBoot.has(roundId))) &&
        Boolean(found.round.hostId) &&
        Boolean(found.round.sessionId)
      if (!canReconcile || !found) {
        return null
      }
      const rt = this.remoteRuntime.get(roundId) ?? {
        sawActive: true,
        baseLastTurnAt: null,
        inspecting: false,
      }
      if (rt.inspecting) {
        rt.again = true
        return null
      }
      rt.inspecting = true
      this.remoteRuntime.set(roundId, rt)
      return { hostId: found.round.hostId!, sessionId: found.round.sessionId! }
    })
    if (!snapshot) return
    await this.inspectAndSettleRemoteRound(taskId, roundId, options)
  }

  /** Inspects a remote session's latest reply and advances or settles the step. */
  private async inspectAndSettleRemoteRound(
    taskId: string,
    roundId: string,
    options?: { onStartup?: boolean },
  ): Promise<void> {
    const remote = this.deps.remote
    if (!remote || this.core.closed) return
    const ref = await this.core.locked(() => {
      const found = this.core.roundOf(taskId, roundId)
      const canReconcile =
        found &&
        found.task.status === 'running' &&
        (found.round.state === 'working' ||
          (found.round.state === 'stuck' && this.interruptedRemoteOnBoot.has(roundId))) &&
        Boolean(found.round.hostId) &&
        Boolean(found.round.sessionId)
      if (!canReconcile || !found) {
        return null
      }
      return {
        hostId: found.round.hostId!,
        sessionId: found.round.sessionId!,
        projectPath: found.task.projectPath,
        step: stepOf(found.task.workflow, found.round.stepId)!,
        task: found.task,
        round: found.round,
      }
    })
    if (!ref) return

    const answer = await this.parts.hosts.callRemote(
      {
        kind: 'inspect_session',
        hostId: ref.hostId,
        sessionId: ref.sessionId,
      },
      this.parts.hosts.remoteCallTimeoutMs(),
    )
    if (this.core.closed) return

    if (!answer.ok) {
      await this.core.locked(() => {
        const rt = this.remoteRuntime.get(roundId)
        if (rt) rt.inspecting = false
        const found = this.core.roundOf(taskId, roundId)
        if (!found || found.task.status !== 'running') return
        const { task, round } = found
        const canSettle =
          round.state === 'working' ||
          (round.state === 'stuck' && this.interruptedRemoteOnBoot.has(round.id))
        if (!canSettle) return
        if (answer.code === 'not_found') {
          this.interruptedRemoteOnBoot.delete(round.id)
          this.byRemoteSession.delete(remoteSessionKey(ref.hostId, ref.sessionId))
          this.remoteRuntime.delete(roundId)
          round.sessionId = null
          this.parts.flow.stick(round, 'session_gone', null)
          this.core.save(task)
          this.parts.hosts.syncRemoteEvents()
          this.parts.flow.pump()
        } else if (options?.onStartup && round.state === 'working' && !round.question) {
          // Stale remote step could not be verified on boot; surface as stuck for recovery while
          // keeping sessionId so a later host_online event can still reconcile it automatically.
          const hostLabel = round.hostName ?? ref.hostId
          this.parts.flow.stick(
            round,
            'start_failed',
            `Interrupted by restart; host "${hostLabel}" was unreachable (${answer.message}).`,
          )
          this.interruptedRemoteOnBoot.add(round.id)
          this.core.save(task)
          this.parts.hosts.syncRemoteEvents()
          this.parts.flow.pump()
        }
      })
      return
    }

    const inspect = answer.data as RemoteSessionInspect
    const summary = inspect.summary
    const asking = summary.permissionCount > 0 || summary.status === 'awaiting_permission'
    const active = ACTIVE_DISPATCH_STATUSES.has(summary.status) || asking
    // As for a local step, the question stays open however a turn ends that the user did not write in.
    if (active || stillAsks(ref.round, summary)) {
      await this.core.locked(() => {
        const found = this.core.roundOf(taskId, roundId)
        const rt = this.remoteRuntime.get(roundId)
        if (rt) {
          rt.inspecting = false
          rt.sawActive = active
          if (!active) rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
        }
        if (!found || found.task.status !== 'running') return
        let changed = false
        if (found.round.state === 'stuck' && this.interruptedRemoteOnBoot.delete(found.round.id)) {
          found.round.state = 'working'
          found.round.stuck = null
          changed = true
        }
        if (found.round.asking !== asking) {
          found.round.asking = asking
          changed = true
        }
        if (!asking && !stillAsks(found.round, summary) && takeAnswer(found.round)) changed = true
        if (changed) {
          this.core.save(found.task)
          this.parts.hosts.syncRemoteEvents()
        }
      })
      return
    }

    const parsed = parseRemoteStepReport(inspect.lastReply ?? '')
    const question = questionIn(inspect.lastReply)
    const outside =
      parsed.ok && !question && summary.lastTurn?.reason !== 'cancelled'
        ? await this.parts.lanes.remoteOutsideFiles(ref.task, ref.round)
        : null
    if (this.core.closed) return
    if (outside?.offline) {
      // The report waits for the computer to come back, as when its session cannot be read.
      const again = await this.core.locked(() => {
        const rt = this.remoteRuntime.get(roundId)
        if (!rt) return false
        const cameBack = rt.again === true
        rt.inspecting = false
        delete rt.again
        return cameBack
      })
      if (again) void this.reconcileRemoteRound(taskId, roundId)
      return
    }
    let prebuiltDocument: RoundRecord['document'] = null
    let documentError: string | null = null
    if (parsed.ok && ref.step.handIn === 'document' && parsed.document) {
      if (this.deps.documents.createFromRemote) {
        try {
          prebuiltDocument = await this.deps.documents.createFromRemote({
            projectPath: ref.projectPath,
            sessionId: ref.sessionId,
            title: parsed.document.title,
            content: parsed.document.content,
            note: parsed.note ?? undefined,
          })
        } catch (error) {
          documentError = `Could not save remote document artifact: ${(error as Error).message}`
        }
      } else {
        documentError = 'This host cannot store a remote document artifact.'
      }
    }

    const reminderToSend = await this.core.locked(
      async (): Promise<{ text: string; sendToken: number } | null> => {
        const found = this.core.roundOf(taskId, roundId)
        const rt = this.remoteRuntime.get(roundId)
        if (rt) rt.inspecting = false
        if (!found || found.task.status !== 'running') return null
        if (found.task.circuitBreaker?.tripped || found.round.pausedByCircuitBreaker) return null
        const resumingInterrupted =
          found.round.state === 'stuck' && this.interruptedRemoteOnBoot.has(found.round.id)
        if (found.round.state !== 'working' && !resumingInterrupted) return null
        const { task, round } = found
        if (resumingInterrupted) {
          this.interruptedRemoteOnBoot.delete(round.id)
          round.state = 'working'
          round.stuck = null
        }
        const step = stepOf(task.workflow, round.stepId)!

        if (round.asking) round.asking = false

        if (summary.lastTurn?.reason === 'cancelled') {
          // 远端步骤会话被手动取消时直接收敛为 stuck，不再发送 reminder 重新拉起。
          this.parts.flow.stick(round, 'no_report', null)
          this.core.save(task)
          this.parts.hosts.syncRemoteEvents()
          this.parts.flow.pump()
          return null
        }

        const remoteInteractive = isInteractiveStep(task, round.stepId)
        if (
          !holdsWholeReport(inspect.lastReply, remoteInteractive) &&
          (summary.status === 'failed' || summary.lastTurn?.reason === 'failed')
        ) {
          // As for a local step, a failed turn is no missing report: it waits with its error.
          const detail = summary.lastTurn?.error ?? 'Remote step failed'
          this.parts.flow.stick(round, 'no_report', detail)
          this.core.save(task)
          this.parts.hosts.syncRemoteEvents()
          this.parts.flow.pump()
          return null
        }

        takeAnswer(round)
        if (question) {
          round.question = question
          round.askedAt = summary.lastTurn?.endedAt
          if (rt) {
            rt.sawActive = false
            rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
          }
          this.core.save(task)
          this.parts.flow.pump()
          return null
        }

        if (remoteInteractive && !parsed.ok && parsed.reason === 'missing') {
          // 远端交互式步骤正常结束回复且未附汇报块：保持存活等待用户多轮对话，不催促也不标 stuck。
          round.awaitingUser = true
          round.reminded = false
          if (rt) {
            rt.sawActive = false
            rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
          }
          this.core.save(task)
          this.parts.flow.pump()
          return null
        }

        if (!parsed.ok || documentError) {
          const failureText = documentError ?? (parsed.ok ? '' : parsed.detail)
          if (!round.reminded) {
            round.reminded = true
            const sendToken = this.resetRemoteRuntimeForSend(
              round.id,
              summary.lastTurn?.endedAt ?? rt?.baseLastTurnAt ?? null,
            )
            this.core.save(task)
            return {
              text: remoteReminderPrompt(step, failureText ? [failureText] : []),
              sendToken,
            }
          } else {
            this.parts.flow.stick(round, 'no_report', failureText || null)
            this.core.save(task)
            this.parts.hosts.syncRemoteEvents()
            this.parts.flow.pump()
          }
          return null
        }

        const reportResult = await this.parts.reports.applyReport(
          task,
          round,
          ref.sessionId,
          {
            outcome: parsed.outcome,
            note: parsed.note,
            artifactId: prebuiltDocument?.artifactId ?? null,
            deliverables: parsed.deliverables,
          },
          { remote: true, prebuiltDocument, ...(outside ? { prechecked: { outside } } : {}) },
        )
        if (reportResult.next.kind === 'stuck') {
          this.remoteRuntime.delete(round.id)
          this.parts.hosts.syncRemoteEvents()
        } else if (!reportResult.accepted) {
          const failures = reportResult.checks.filter((c) => !c.ok).map((c) => c.detail ?? c.check)
          if (!round.reminded) {
            round.reminded = true
            const sendToken = this.resetRemoteRuntimeForSend(
              round.id,
              summary.lastTurn?.endedAt ?? rt?.baseLastTurnAt ?? null,
            )
            this.core.save(task)
            return {
              text: remoteReminderPrompt(step, failures),
              sendToken,
            }
          } else {
            this.parts.flow.stick(round, 'no_report', failures.join('; ') || null)
            this.core.save(task)
            this.parts.hosts.syncRemoteEvents()
            this.parts.flow.pump()
          }
        } else {
          this.remoteRuntime.delete(round.id)
          this.parts.hosts.syncRemoteEvents()
        }
        return null
      },
    )

    if (reminderToSend) {
      await this.parts.hosts.deliverRemoteRoundMessage(
        taskId,
        roundId,
        ref.hostId,
        ref.sessionId,
        reminderToSend.text,
        { sendToken: reminderToSend.sendToken },
      )
    }
  }

  resetRemoteRuntimeForSend(roundId: string, baseLastTurnAt?: number | null): number {
    const prev = this.remoteRuntime.get(roundId)
    const sendToken = ++this.nextRemoteSendToken
    this.remoteRuntime.set(roundId, {
      sawActive: false,
      baseLastTurnAt:
        baseLastTurnAt !== undefined ? baseLastTurnAt : (prev?.baseLastTurnAt ?? null),
      inspecting: false,
      sendToken,
    })
    return sendToken
  }

  /** The task as the sender of what its steps on a paired computer are sent. */
  remoteStepFrom(task: TaskRecord): FromSession {
    const hostId = this.deps.remote?.selfHostId() ?? ''
    return {
      sessionId: task.from?.sessionId ?? task.id,
      title: task.title,
      hostId,
      hostName: this.deps.remote?.selfHostName() || hostId || 'Kettu',
      report: false,
      ...(task.outside ? { outside: true as const } : {}),
    }
  }
}
