// Cancelling a turn, the background tasks it left running, and what ends with the agent's process:
// its tasks, extension UI and pending settings.

import {
  backgroundTaskOutputReadable,
  backgroundTaskStopCapability,
  type BackgroundTaskView,
  type Patch,
  type StopReason,
} from '@shared/thread'
import { sliceTextAsTaskLog } from '../acp/agy-task-log'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import type { AgentConnection } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionManagerDeps } from './deps'
import { type Live, type Turn, type TurnCancelTrace, elapsedCancelMs } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { callsRunningOn, defaultCancelTaskPrompt } from './agent-tasks'
import type { SessionRecord } from '../storage'

export class SessionCancel {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'diagnostics' | 'turnStopped'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'compact'
      | 'create'
      | 'failures'
      | 'permissions'
      | 'recovery'
      | 'removal'
      | 'replays'
      | 'subagents'
      | 'switching'
      | 'turns'
      | 'waits'
    >,
  ) {}

  /** 输出单次会话取消的端到端阶段耗时打点（cancel 下发、prompt 退出与 endTurn 收敛耗时）。 */
  logCancelCompleted(live: Live, turn: Turn, stopReason: StopReason | 'failed'): void {
    const trace = turn.cancelTrace
    if (!trace) return
    turn.cancelTrace = undefined
    const endTurnAt = performance.now()
    const cancelDispatchMs =
      trace.dispatchedAt !== null ? elapsedCancelMs(trace.requestedAt, trace.dispatchedAt) : null
    const promptExitMs =
      trace.promptExitedAt !== null
        ? elapsedCancelMs(trace.requestedAt, trace.promptExitedAt)
        : null
    const endTurnMs = elapsedCancelMs(trace.requestedAt, endTurnAt)
    const convergeMs =
      trace.promptExitedAt !== null ? elapsedCancelMs(trace.promptExitedAt, endTurnAt) : null
    const dispatchOutcome = trace.dispatchOutcome ?? (trace.fallbackTriggered ? null : 'raced')
    this.deps.diagnostics.log(
      trace.fallbackTriggered ? 'warn' : 'info',
      'session cancel completed',
      {
        sessionId: live.id,
        acpSessionId: live.record.acpSessionId,
        agentId: live.record.agentId,
        stopReason,
        dispatchOutcome,
        cancelDispatchMs,
        promptOutcome: trace.promptOutcome,
        promptExitMs,
        convergeMs,
        endTurnMs,
        fallbackTriggered: trace.fallbackTriggered,
      },
    )
  }

  /** Lets go of a session whose replay was stopped, so its next open restores it whole. */
  async letGoReplayed(record: SessionRecord): Promise<void> {
    await this.parts.removal.settled(record.id)
    if (this.core.has(record.id)) {
      await this.parts.removal.closeAll(
        [...this.core.descendants(record.id, 'subagent'), record],
        true,
      )
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const live = this.core.live.get(sessionId)
    // Nothing runs in a session that is not live.
    if (!live) return void this.core.recordOf(sessionId)
    if (
      live.record.origin === 'subagent' &&
      !(
        live.turn &&
        !live.turn.ended &&
        this.parts.subagents.isLiveDirectPromptableSwarmWorker(sessionId)
      )
    ) {
      if (!live.thread.session.subagent?.canCancel) {
        throw new HostError('restricted', t('session.subagent.noCancel'))
      }
      this.parts.permissions.clearPermissions(live, 'cancelled')
      await live.connection?.cancel(live.record.acpSessionId).catch((error: unknown) => {
        throw agentError(error)
      })
      this.core.touch(live.id)
      return
    }
    if (live.proactiveCompact) {
      await this.parts.compact.abortProactiveCompact(live)
    }
    const turn = live.turn
    if (!turn || turn.ended) {
      if (this.parts.replays.stop([sessionId])) return this.letGoReplayed(live.record)
      if (live.startSignal?.aborted && live.heldFirst) live.heldFirst = null
      // Settle out-of-turn blocking requests (such as Codex/Antigravity plan approval cards asked
      // after the planning turn finished) so Stop returns the session cleanly to ready.
      const hadBlockingWait =
        this.parts.compact.blockingWaitingCount(live) > 0 ||
        live.thread.session.status === 'awaiting_permission'
      if (hadBlockingWait) {
        this.parts.permissions.clearPermissions(live, 'cancelled', true)
      }
      if (live.agentTurn && live.connection && live.record.acpSessionId) {
        await live.connection.cancel(live.record.acpSessionId).catch((error: unknown) => {
          throw agentError(error)
        })
        this.core.touch(live.id)
        return
      }
      if (hadBlockingWait) {
        this.core.persist(live)
        this.core.touch(live.id)
      }
      return
    }
    if (turn.cancelRequested) {
      if (live.startSignal?.aborted && live.heldFirst) live.heldFirst = null
      if (this.parts.compact.blockingWaitingCount(live) > 0) {
        this.parts.permissions.clearPermissions(live, 'cancelled', true)
        if (live.thread.session.status === 'awaiting_permission') {
          this.core.update(live, { status: 'running' })
        }
        this.core.touch(live.id)
      }
      return
    }
    turn.cancelRequested = true
    this.deps.turnStopped?.(live.id)
    const cancelTrace: TurnCancelTrace = {
      requestedAt: performance.now(),
      dispatchedAt: null,
      dispatchOutcome: null,
      promptExitedAt: null,
      promptOutcome: null,
      fallbackTriggered: false,
    }
    turn.cancelTrace = cancelTrace
    this.parts.failures.abortAgyPoisonRetryWait(turn)
    this.parts.waits.disarmSilentStall(turn)
    this.parts.waits.disarmModelWait(turn)
    if (live.thread.session.modelWait) this.parts.waits.setModelWait(live, null)
    if (live.thread.session.thinkingTokens != null) this.core.update(live, { thinkingTokens: null })
    // Exclude user-cancelled turns from the persisted running snapshot immediately.
    this.parts.recovery.syncRunningSnapshot()
    if (!live.connection || turn.promptDispatched === false) {
      // Still attaching or preparing the prompt: abort any in-flight attach and end the turn
      // immediately so an idle adapter never receives a late prompt after Stop. Leave any
      // in-flight `applyRewind` connect untouched so the pending rewind cut still settles cleanly.
      cancelTrace.dispatchOutcome = !live.connection ? 'no_connection' : 'before_prompt'
      if (!live.rewinding) {
        const abort = live.attachAbort
        live.attachAbort = null
        live.attaching = null
        if (abort && !abort.signal.aborted) abort.abort(new Error('Cancelled'))
      }
      if (!live.connection) {
        void this.deps.agents
          .probeUnresponsive?.(live.record.agentId, `cancel before attach for ${live.id}`)
          ?.catch(() => {})
      }
      this.parts.turns.endTurn(live, turn, 'cancelled', null)
      return
    }
    // Arm the fallback timer before awaiting connection.cancel(): an unresponsive agent process
    // (such as a wedged Claude CLI that never answers `interrupt`) would otherwise block cancel()
    // indefinitely and prevent subsequent Stop attempts from taking effect.
    const ended = new Promise<void>((resolve) => turn.ends.push(resolve))
    turn.fallback = setTimeout(() => {
      if (turn.ended) return
      cancelTrace.fallbackTriggered = true
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.core.nextId(live),
            severity: 'warning',
            title: t('notice.cancelUnconfirmed.title', {
              agent: this.deps.agents.name(live.record.agentId),
            }),
            description: t('notice.cancelUnconfirmed.description', {
              seconds: String(Math.round(this.core.timings.cancelFallbackMs / 1000)),
            }),
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      const runtime = this.deps.agents.runtime(live.record.agentId)
      if (
        live.connection &&
        runtime?.init.capabilities.closeSession &&
        this.parts.failures.canReopen(live)
      ) {
        // Tear down the unresponsive session so the next turn reopens a clean process instead of
        // remaining wedged with `turnRunning`.
        void this.parts.failures.detachStale(live)
      } else {
        // The agent may still report the stopped prompt's usage long after the turn is over.
        live.unansweredCancel = turn
      }
      void this.deps.agents
        .probeUnresponsive?.(live.record.agentId, `cancel timed out for ${live.id}`)
        ?.catch(() => {})
      this.parts.turns.endTurn(live, turn, 'cancelled', null)
    }, this.core.timings.cancelFallbackMs)
    const cancelling = live.connection.cancel(live.record.acpSessionId).then(() => {
      cancelTrace.dispatchedAt = performance.now()
      cancelTrace.dispatchOutcome = 'sent'
      if (!turn.ended) {
        this.deps.diagnostics.log('info', 'session cancel dispatched', {
          sessionId: live.id,
          acpSessionId: live.record.acpSessionId,
          agentId: live.record.agentId,
          cancelDispatchMs: elapsedCancelMs(cancelTrace.requestedAt, cancelTrace.dispatchedAt),
        })
      }
    })
    // Suppress unhandled rejection if fallback closes the query and aborts an in-flight interrupt.
    void cancelling.catch(() => {})
    // Unblock pending approval/question/elicitation requests immediately after dispatching cancel
    // so request-response adapters (e.g. Claude Code SDK's `query.interrupt()` while blocked on
    // `canUseTool`) cannot stall awaiting the approval response until `cancelFallbackMs`.
    if (!turn.ended) {
      this.parts.permissions.clearPermissions(live, 'cancelled', true)
      if (live.thread.session.status === 'awaiting_permission')
        this.core.update(live, { status: 'running' })
      this.core.touch(live.id)
    }
    try {
      await Promise.race([cancelling, ended])
    } catch (error) {
      if (turn.ended) return
      cancelTrace.dispatchedAt = performance.now()
      cancelTrace.dispatchOutcome = 'failed'
      this.deps.diagnostics.log('warn', 'session cancel dispatch failed', {
        sessionId: live.id,
        acpSessionId: live.record.acpSessionId,
        agentId: live.record.agentId,
        cancelDispatchMs: elapsedCancelMs(cancelTrace.requestedAt, cancelTrace.dispatchedAt),
        error: error instanceof Error ? error.message : String(error),
      })
      turn.cancelTrace = undefined
      if (turn.fallback) clearTimeout(turn.fallback)
      turn.fallback = null
      turn.cancelRequested = false
      this.parts.recovery.syncRunningSnapshot()
      throw agentError(error)
    }
    if (turn.ended) return
    // The protocol requires pending requests of a cancelled turn to be answered `cancelled`,
    // including any late requests that arrived while awaiting cancel dispatch.
    this.parts.permissions.clearPermissions(live, 'cancelled', true)
    if (live.thread.session.status === 'awaiting_permission')
      this.core.update(live, { status: 'running' })
    this.core.touch(live.id)
  }

  /** The agent's background work ended with its process: its tasks are gone from the list. */
  endBackground(live: Live): void {
    this.endCallsRunningOn(live)
    live.background = false
    live.backgroundListed = false
    live.scheduled = 0
    live.scheduledRecurring = 0
    if (live.thread.session.background?.length || live.thread.session.waitingBackground) {
      this.core.update(live, {
        ...(live.thread.session.background?.length ? { background: [] } : {}),
        ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
      })
    }
    this.parts.activity.showStillRunning(live)
    this.parts.recovery.syncRunningSnapshot()
    this.deps.agents.sessionActivityChanged?.(live.record.agentId)
  }

  /** Ephemeral extension UI belongs to the live agent process and clears on teardown. */
  clearExtensionUi(live: Live): void {
    if (live.thread.session.extensionUi) {
      this.core.update(live, { extensionUi: null })
    }
  }

  /** Clears stale pending config-switch badges once the underlying connection has been detached. */
  clearPendingConfig(live: Live): void {
    const baseThought = live.pendingModelSwitch?.baseThoughtLevel
    live.pendingModelSwitch = null
    live.pendingProviderSwitch = null
    const config = live.thread.session.config
    const hasPendingOption = config.some((option) => option.pending !== undefined)
    const hasPendingProvider = Boolean(live.thread.session.pendingProvider)
    const restoredConfig = this.parts.switching.restoreBaseThoughtLevel(
      config.map((option) => {
        if (option.pending === undefined) return option
        const rest = { ...option }
        delete rest.pending
        return rest
      }),
      baseThought,
    )
    const configChanged =
      hasPendingOption || JSON.stringify(restoredConfig) !== JSON.stringify(config)
    if (!configChanged && !hasPendingProvider) return
    this.core.update(live, {
      ...(configChanged ? { config: restoredConfig } : {}),
      ...(hasPendingProvider ? { pendingProvider: null } : {}),
    })
  }

  /** The commands that ran on past their turn in their calls stop with the agent's session. */
  endCallsRunningOn(live: Live): void {
    const running = callsRunningOn(live.thread.session)
    if (running.size === 0) return
    const patches: Patch[] = []
    for (const id of running) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress')
      ) {
        patches.push({ op: 'entry.update', id, changes: { status: 'cancelled' } })
      }
    }
    if (patches.length > 0) this.core.emit(live, patches)
    const now = this.core.now()
    this.core.update(live, {
      background: (live.thread.session.background ?? []).map((task) =>
        task.entryId !== undefined && running.has(task.entryId)
          ? { ...task, status: 'stopped', endedAt: now }
          : task,
      ),
    })
  }

  /** 查找会话当前连接及指定的后台任务记录（不再将停止能力与输出读取强绑定）。 */
  private backgroundTask(
    sessionId: string,
    taskId: string,
  ): { live: Live; connection: AgentConnection; task: BackgroundTaskView } {
    const live = this.core.live.get(sessionId)
    if (!live?.connection) throw new HostError('busy', t('session.openFirst'))
    const { connection } = live
    const tasks = live.thread.session.background
    if (tasks === undefined) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTasks', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    const task = tasks.find((item) => item.id === taskId)
    if (!task) throw new HostError('not_found', t('session.noBackgroundTask'))
    return { live, connection, task }
  }

  /** Stops a background task the session lists as running. */
  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if (task.status !== 'running') throw new HostError('conflict', t('session.backgroundTaskEnded'))
    const agent = this.deps.agents.name(live.record.agentId)
    const capability = backgroundTaskStopCapability(task)
    if (capability === 'none') {
      throw new HostError('restricted', t('session.backgroundTaskNotStoppable', { agent }))
    }
    if (capability === 'ask_agent') {
      const promptText =
        connection.cancelTaskPrompt?.(live.record.acpSessionId, taskId) ??
        defaultCancelTaskPrompt(task)
      await this.parts.create.sendFromKettu(
        sessionId,
        promptText,
        () =>
          this.core.live
            .get(sessionId)
            ?.thread.session.background?.some(
              (item) => item.id === taskId && item.status === 'running',
            ) === true,
        { wakeInterruptible: true },
      )
      return
    }
    if (!connection.stopTask) {
      throw new HostError('restricted', t('session.backgroundTaskNotStoppable', { agent }))
    }
    try {
      await connection.stopTask(live.record.acpSessionId, taskId)
    } catch (error) {
      throw agentError(error)
    }
  }

  /** The end of the output of a background task the session lists, running or ended. */
  async taskOutput(
    sessionId: string,
    taskId: string,
  ): Promise<{ output: string; truncated: boolean }> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if (!connection.taskOutput || !backgroundTaskOutputReadable(task)) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTaskOutput', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    try {
      return await connection.taskOutput(live.record.acpSessionId, taskId)
    } catch (error) {
      throw agentError(error)
    }
  }

  /** 按字节偏移分段读取后台任务完整运行日志；底层未实现 `taskLog` 时自动回退到 `taskOutput`。 */
  async taskLog(
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ): Promise<import('@shared/agent-host').TaskLogResult> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if ((!connection.taskLog && !connection.taskOutput) || !backgroundTaskOutputReadable(task)) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTaskOutput', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    try {
      if (connection.taskLog) {
        return await connection.taskLog(live.record.acpSessionId, taskId, options)
      }
      const fallback = await connection.taskOutput!(live.record.acpSessionId, taskId)
      return sliceTextAsTaskLog(fallback.output, options, {
        truncatedPrefix: fallback.truncated,
      })
    } catch (error) {
      throw agentError(error)
    }
  }
}
