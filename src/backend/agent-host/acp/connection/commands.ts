// agy's background commands: followed through their turns, shown on the session's board, bound to
// their processes, stopped and read on request.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
import { AgentRequestError, type SessionTarget } from '../../connection'
import { t } from '../../i18n'
import {
  findCommandRoots,
  findUniqueDirectChild,
  processControl,
  type ProcessId,
  stopCommandInTree,
} from '../../system/process-tree'
import { findToolEntryId } from '../../session-updates'
import { AgyCommands } from '../agy-commands'
import { DEFAULT_AGY_APP_DATA_DIR, resolveAgyAppDataDir } from '../agy-store'
import {
  AGY_TASK_OUTPUT_BYTES,
  agyTaskLogFileFromTaskId,
  findAgyTaskCompletionFromTranscript,
  findAgyTaskLogFromTranscript,
  readFileLogSlice,
  resolveSafeAgyTaskLogFile,
} from '../agy-task-log'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import type { ToolEntry, Patch, BackgroundTaskView } from '@shared/thread'
import type { AgyTaskTranscriptCompletion } from '../agy-task-log'
import { isProcess } from '../../system/process-tree'

/** `session-router` 在会话打开/恢复/分支响应 `_meta` 中回传的当前会话专属子进程身份键。 */
const SESSION_PROCESS_META = 'sh.kettu/session-process'

/** 从 ACP 响应 `_meta` 中安全读取当前会话子进程的 `{ pid, startedAt }`。 */
export function readSessionProcessMeta(meta: unknown): ProcessId | null {
  if (typeof meta !== 'object' || meta === null) return null
  const raw = (meta as Record<string, unknown>)[SESSION_PROCESS_META]
  if (typeof raw !== 'object' || raw === null) return null
  const { pid, startedAt } = raw as { pid?: unknown; startedAt?: unknown }
  if (
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 1 ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt) ||
    startedAt <= 0
  ) {
    return null
  }
  return { pid, startedAt }
}

/** Default interval (ms) for reconciling running agy background commands against process/transcript state. */
const DEFAULT_AGY_COMMAND_RECONCILE_MS = 5_000

export class AcpCommands {
  /** Periodic liveness reconciler timers per agy session while background commands are running. */
  private readonly agyCommandReconcilers = new Map<string, ReturnType<typeof setInterval>>()
  /** Single-flight guard preventing overlapping background-command reconciliations per session. */
  private readonly agyReconciling = new Set<string>()
  /** agy's commands, by session: the turn's, and those that outlived theirs. */
  private readonly agyCommands = new Map<string, AgyCommands>()
  /** 各会话专属底层子进程身份（由 session-router 注入），用于精准限定进程树停止边界。 */
  private readonly sessionProcesses = new Map<string, ProcessId>()
  /** 已执行过一次性 OS 进程绑定探测的 agy 后台命令 toolCallId（按 sessionId 分组防重复）。 */
  private readonly agyBoundProbed = new Map<string, Set<string>>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'access' | 'stores' | 'subagents'>,
  ) {}

  /**
   * Follows agy's commands in a session, and shows those that outlived their turn on its board
   * while they run on. Once the last ends, a full access switch that waited for it is made.
   */
  noteCommand(sessionId: string, update: SessionUpdate, target: SessionTarget): void {
    if (!this.core.agy) return
    if (
      update.sessionUpdate === 'session_message' ||
      update.sessionUpdate === 'session_message_chunk'
    ) {
      if (target.context().replaying) return
      const commands = this.agyCommands.get(sessionId)
      if (!commands) return
      const result = commands.followSessionMessage(update, Date.now())
      if (result.boardChanged) {
        this.showCommands(target, commands, result.settled)
      } else if (result.settled.length > 0) {
        this.settleCommandEntries(target, result.settled)
      }
      this.syncAgyCommandReconciler(sessionId, commands)
      if (result.unmatchedCompletion) {
        void this.reconcileBackgroundCommands(sessionId, commands, { checkTranscript: true })
      }
      if (
        (result.boardChanged || result.settled.length > 0) &&
        !this.core.prompting.has(sessionId) &&
        !this.runsCommands(sessionId)
      ) {
        this.parts.access.triggerSwitchPending(sessionId)
      }
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (target.context().replaying) return
    const inTurn = this.core.prompting.has(sessionId)
    let commands = this.agyCommands.get(sessionId)
    if (!commands) {
      if (!inTurn) return
      commands = new AgyCommands({
        onChange: () => {
          const current = this.core.targets.get(sessionId)
          const tracked = this.agyCommands.get(sessionId)
          if (!current || !tracked || tracked !== commands) return
          this.showCommands(current, tracked)
          this.syncAgyCommandReconciler(sessionId, tracked)
          if (!this.core.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
            this.parts.access.triggerSwitchPending(sessionId)
          }
        },
      })
      this.agyCommands.set(sessionId, commands)
    }
    const changed = commands.follow(update, inTurn, Date.now())
    this.bindBackgroundCommands(sessionId, commands)
    this.syncAgyCommandReconciler(sessionId, commands)
    if (!changed) return
    this.showCommands(target, commands)
    if (!inTurn && !this.runsCommands(sessionId)) this.parts.access.triggerSwitchPending(sessionId)
  }

  /** The turn ended: the commands still running carry on, on the session board. */
  carryCommands(sessionId: string, aborted = false): void {
    const commands = this.agyCommands.get(sessionId)
    const target = this.core.targets.get(sessionId)
    if (!commands || !target) return
    const changed = commands.turnEnded(aborted)
    this.syncAgyCommandReconciler(sessionId, commands)
    if (!changed) return
    this.bindBackgroundCommands(sessionId, commands)
    this.showCommands(target, commands)
  }

  private stopAgyCommandReconciler(sessionId: string): void {
    const timer = this.agyCommandReconcilers.get(sessionId)
    if (timer) {
      clearInterval(timer)
      this.agyCommandReconcilers.delete(sessionId)
    }
    this.agyReconciling.delete(sessionId)
  }

  /** Clears stale background command tracking when a session process reloads or restarts. */
  clearSessionCommands(sessionId: string): void {
    this.stopAgyCommandReconciler(sessionId)
    this.agyBoundProbed.delete(sessionId)
    const prev = this.agyCommands.get(sessionId)
    if (!prev) return
    const hadVisible = prev.tasks().length > 0 || prev.running || prev.scheduledCount > 0
    prev.dispose()
    this.agyCommands.delete(sessionId)
    if (!hadVisible) return
    const target = this.core.targets.get(sessionId)
    if (!target) return
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [] },
        { kind: 'backgroundRunning', running: false, listed: false },
        { kind: 'scheduled', jobs: 0 },
      ],
    })
  }

  /** Marks all tracked background tasks stopped after agy reports an internal server restart. */
  stopSessionCommandsForRestart(sessionId: string): void {
    const commands = this.agyCommands.get(sessionId)
    if (!commands) return
    const changed = commands.markAllStopped(t('session.backgroundTaskAlreadyExited'), Date.now())
    this.syncAgyCommandReconciler(sessionId, commands)
    if (!changed) return
    const target = this.core.targets.get(sessionId)
    if (target) this.showCommands(target, commands)
    if (!this.core.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
      this.parts.access.triggerSwitchPending(sessionId)
    }
  }

  /** Arms or disarms the periodic liveness reconciler while agy has running background commands. */
  syncAgyCommandReconciler(sessionId: string, commands: AgyCommands): void {
    if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) {
      this.stopAgyCommandReconciler(sessionId)
      return
    }
    const intervalMs = this.deps.hooks.agyCommandReconcileMs ?? DEFAULT_AGY_COMMAND_RECONCILE_MS
    if (!commands.hasRunningBackgroundCommands || intervalMs <= 0) {
      this.stopAgyCommandReconciler(sessionId)
      return
    }
    if (this.agyCommandReconcilers.has(sessionId)) return
    const timer = setInterval(() => {
      const current = this.agyCommands.get(sessionId)
      if (
        this.core.isClosed ||
        !current ||
        current !== commands ||
        !current.hasRunningBackgroundCommands
      ) {
        this.stopAgyCommandReconciler(sessionId)
        return
      }
      void this.reconcileBackgroundCommands(sessionId, current, { checkTranscript: true })
    }, intervalMs)
    timer.unref?.()
    this.agyCommandReconcilers.set(sessionId, timer)
  }

  /** Resolves a task's transcript completion record, discovering its log path first if missing. */
  private async resolveAgyTaskCompletion(
    sessionId: string,
    toolCallId: string,
    task: { command: string; startedAt: number; taskId: string | null; logPath: string | null },
    commands: AgyCommands,
  ): Promise<AgyTaskTranscriptCompletion | null> {
    const appDataDir =
      this.parts.stores.agyAppDataDirOf(sessionId) ??
      (this.deps.hooks.agyAppDataDir
        ? await this.deps.hooks.agyAppDataDir(sessionId)
        : await resolveAgyAppDataDir(sessionId, this.deps.hooks.home)) ??
      DEFAULT_AGY_APP_DATA_DIR
    let logPath = task.logPath
    if (!task.taskId && !logPath) {
      const discovered = await findAgyTaskLogFromTranscript(
        sessionId,
        task.command,
        task.startedAt,
        this.deps.hooks.home,
        appDataDir,
      )
      if (discovered) {
        commands.setResolvedLogPath(toolCallId, discovered)
        logPath = discovered
      }
    }
    if (!task.taskId && !logPath) return null
    return await findAgyTaskCompletionFromTranscript(
      sessionId,
      task.taskId,
      logPath,
      this.deps.hooks.home,
      appDataDir,
    )
  }

  /**
   * Reconciles running agy background commands against the OS process tree and `transcript.jsonl`.
   * Converges tasks whose bound process exited, whose session root died, or whose transcript
   * confirms completion/cancellation so exited commands never remain stuck in running state.
   */
  private async reconcileBackgroundCommands(
    sessionId: string,
    commands: AgyCommands,
    options: { checkTranscript: boolean },
  ): Promise<void> {
    if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) return
    if (this.agyReconciling.has(sessionId)) return
    const active = commands.activeBackgroundCommands()
    if (active.length === 0) {
      this.stopAgyCommandReconciler(sessionId)
      return
    }
    this.agyReconciling.add(sessionId)
    try {
      const root = this.sessionProcessRoot(sessionId)
      const platform = this.deps.hooks.platform ?? (process.platform as Platform)
      const control = this.deps.hooks.processControl ?? processControl(platform)
      let changed = false
      let transcriptCandidates: typeof active = []

      if (root && control.listWithCommand) {
        const rows = await control.listWithCommand().catch(() => null)
        if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) return
        if (rows) {
          const rootGone = rows.length > 0 && !rows.some((row) => isProcess(row, root))
          if (rootGone) {
            for (const item of active) {
              const completed = options.checkTranscript
                ? await this.resolveAgyTaskCompletion(sessionId, item.toolCallId, item, commands)
                : null
              if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) return
              if (
                commands.markEnded(
                  item.toolCallId,
                  completed?.status ?? 'stopped',
                  completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
                )
              ) {
                changed = true
              }
            }
          } else {
            const unresolved: typeof active = []
            for (const item of active) {
              if (item.boundProcess) {
                const stillAlive = rows.some(
                  (row) =>
                    row.pid > 1 &&
                    row.pid !== root.pid &&
                    row.pid !== process.pid &&
                    isProcess(row, item.boundProcess!),
                )
                if (stillAlive) continue
                const fallbackRoots = findCommandRoots(
                  rows,
                  root,
                  control.platform,
                  item.command,
                  item.startedAt,
                )
                if (fallbackRoots.length > 0) continue
                const completed = options.checkTranscript
                  ? await this.resolveAgyTaskCompletion(sessionId, item.toolCallId, item, commands)
                  : null
                if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) return
                if (
                  commands.markEnded(
                    item.toolCallId,
                    completed?.status ?? 'completed',
                    completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
                  )
                ) {
                  changed = true
                }
                continue
              }
              const roots = findCommandRoots(
                rows,
                root,
                control.platform,
                item.command,
                item.startedAt,
              )
              if (roots.length === 1) {
                commands.setBoundProcess(item.toolCallId, {
                  pid: roots[0]!.pid,
                  startedAt: roots[0]!.startedAt,
                })
              } else {
                unresolved.push(item)
              }
            }
            if (unresolved.length === 1 && commands.unboundBackgroundCommands().length === 1) {
              const item = unresolved[0]!
              const uniqueChild = findUniqueDirectChild(
                rows,
                root,
                control.platform,
                item.startedAt,
                commands.boundProcesses(),
              )
              if (uniqueChild) {
                commands.setBoundProcess(item.toolCallId, {
                  pid: uniqueChild.pid,
                  startedAt: uniqueChild.startedAt,
                })
                unresolved.length = 0
              }
            }
            transcriptCandidates = unresolved
          }
        } else {
          transcriptCandidates = active.filter((item) => !item.boundProcess)
        }
      } else {
        transcriptCandidates = active
      }

      if (options.checkTranscript) {
        for (const item of transcriptCandidates) {
          if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) return
          const completed = await this.resolveAgyTaskCompletion(
            sessionId,
            item.toolCallId,
            item,
            commands,
          )
          if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) return
          if (!completed) continue
          if (
            commands.markEnded(
              item.toolCallId,
              completed.status,
              completed.summary ?? t('session.backgroundTaskAlreadyExited'),
            )
          ) {
            changed = true
          }
        }
      }

      if (changed) {
        const target = this.core.targets.get(sessionId)
        if (target) this.showCommands(target, commands)
        if (!this.core.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
          this.parts.access.triggerSwitchPending(sessionId)
        }
      }
      this.syncAgyCommandReconciler(sessionId, commands)
    } finally {
      this.agyReconciling.delete(sessionId)
    }
  }

  /** Patches linked tool entries to their terminal status when background tasks settle or refine. */
  private settleCommandEntries(
    target: SessionTarget,
    settled: readonly {
      toolCallId: string
      status: Exclude<BackgroundTaskView['status'], 'running'>
    }[],
  ): void {
    const ctx = target.context()
    const patches: Patch[] = []
    for (const item of settled) {
      const entryId = findToolEntryId(ctx, item.toolCallId) ?? `t:${item.toolCallId}`
      const entry = ctx.thread.byId[entryId]
      if (entry?.kind !== 'tool') continue
      const nextStatus: ToolEntry['status'] =
        item.status === 'failed' ? 'failed' : item.status === 'stopped' ? 'cancelled' : 'completed'
      if (entry.status === nextStatus) continue
      patches.push({ op: 'entry.update', id: entryId, changes: { status: nextStatus } })
    }
    if (patches.length > 0) target.apply({ patches, effects: [] })
  }

  /** 记录 `session-router` 回传的当前会话专属子进程身份。 */
  recordSessionProcess(sessionId: string, meta: unknown): void {
    const proc = readSessionProcessMeta(meta)
    if (proc) this.sessionProcesses.set(sessionId, proc)
  }

  /** 返回当前会话对应的进程树根：优先采用 session-router 专属子进程，缺失时回退整条连接进程。 */
  sessionProcessRoot(sessionId: string): ProcessId | undefined {
    return (
      this.sessionProcesses.get(sessionId) ??
      this.sessionProcesses.get(this.parts.subagents.agyRootOf(sessionId)) ??
      this.deps.hooks.process
    )
  }

  /**
   * 对新进入后台态（carried / shownInWait / 已分配 taskId）且尚未探测过的运行中命令，
   * 异步执行一次轻量进程树扫描；仅在唯一命中时绑定 `(pid, startedAt)`，供后续停止与提前退出确认使用。
   */
  bindBackgroundCommands(sessionId: string, commands: AgyCommands): void {
    if (this.core.isClosed) return
    const root = this.sessionProcessRoot(sessionId)
    if (!root) return
    const platform = this.deps.hooks.platform ?? (process.platform as Platform)
    const control = this.deps.hooks.processControl ?? processControl(platform)
    if (!control.listWithCommand) return

    let probed = this.agyBoundProbed.get(sessionId)
    const pending = commands
      .unboundBackgroundCommands()
      .filter((item) => !probed?.has(item.toolCallId))
    if (pending.length === 0) return

    if (!probed) {
      probed = new Set<string>()
      this.agyBoundProbed.set(sessionId, probed)
    }
    for (const item of pending) probed.add(item.toolCallId)

    void control
      .listWithCommand()
      .then((rows) => {
        if (this.core.isClosed || this.agyCommands.get(sessionId) !== commands) return
        const unresolved: typeof pending = []
        for (const item of pending) {
          const roots = findCommandRoots(rows, root, control.platform, item.command, item.startedAt)
          if (roots.length === 1) {
            commands.setBoundProcess(item.toolCallId, {
              pid: roots[0]!.pid,
              startedAt: roots[0]!.startedAt,
            })
          } else {
            unresolved.push(item)
          }
        }
        // 保守兜底：对任意会通过脚本 `exec` 彻底改写 argv 的启动器，仅在当前所有未绑定活跃后台任务
        // 恰好仅剩 1 条、且 `root.pid` 下恰好仅新增了 1 个未绑定的时间窗内直接子进程时绑定，避免误杀。
        if (unresolved.length === 1 && commands.unboundBackgroundCommands().length === 1) {
          const item = unresolved[0]!
          const uniqueChild = findUniqueDirectChild(
            rows,
            root,
            control.platform,
            item.startedAt,
            commands.boundProcesses(),
          )
          if (uniqueChild) {
            commands.setBoundProcess(item.toolCallId, {
              pid: uniqueChild.pid,
              startedAt: uniqueChild.startedAt,
            })
          }
        }
      })
      .catch(() => {})
  }

  showCommands(
    target: SessionTarget,
    commands: AgyCommands,
    settled?: readonly {
      toolCallId: string
      status: Exclude<BackgroundTaskView['status'], 'running'>
    }[],
  ): void {
    const ctx = target.context()
    const refinedIds = settled?.length ? new Set(settled.map((item) => item.toolCallId)) : null
    const patches: Patch[] = []
    const tasks = commands.tasks().map((task) => {
      if (!task.entryId) return task
      const entryId = findToolEntryId(ctx, task.id)
      const resolvedId = entryId ?? task.entryId
      if (task.status !== 'running') {
        const entry = ctx.thread.byId[resolvedId]
        const nextStatus: ToolEntry['status'] =
          task.status === 'failed'
            ? 'failed'
            : task.status === 'stopped'
              ? 'cancelled'
              : 'completed'
        if (
          entry?.kind === 'tool' &&
          entry.status !== nextStatus &&
          (entry.status === 'pending' ||
            entry.status === 'in_progress' ||
            refinedIds?.has(task.id) === true)
        ) {
          patches.push({ op: 'entry.update', id: resolvedId, changes: { status: nextStatus } })
        }
      }
      return entryId && entryId !== task.entryId ? { ...task, entryId } : task
    })
    target.apply({
      patches,
      effects: [
        { kind: 'tasks', tasks },
        { kind: 'backgroundRunning', running: commands.running, listed: false },
        { kind: 'scheduled', jobs: commands.scheduledCount },
      ],
    })
  }

  /**
   * Whether one of agy's commands or scheduled jobs outlived its turn and runs on, or one of its
   * sub-agents runs, which a restart would stop.
   */
  runsCommands(sessionId: string): boolean {
    const commands = this.agyCommands.get(sessionId)
    return (
      commands?.running === true ||
      (commands?.scheduledCount ?? 0) > 0 ||
      this.parts.subagents.hasRunning(sessionId)
    )
  }

  /** The prompt that cancels one of agy's scheduled jobs, which has no process of its own. */
  cancelTaskPrompt(sessionId: string, taskId: string): string | null {
    return this.agyCommands.get(sessionId)?.cancelPrompt(taskId) ?? null
  }

  /** Stops one of agy's background commands through the host's process tree. */
  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const hooks = this.deps.hooks
    const platform = hooks.platform ?? (process.platform as Platform)
    const commands = this.agyCommands.get(sessionId)
    const task = commands?.inspect(taskId)
    if (!commands || !task) {
      throw new AgentRequestError('agent_error', t('session.noBackgroundTask'))
    }
    if (task.status !== 'running') {
      throw new AgentRequestError('agent_error', t('session.backgroundTaskEnded'))
    }
    if (task.entryKind !== 'command') {
      throw new AgentRequestError(
        'agent_error',
        t('session.backgroundTaskNotStoppable', {
          agent: this.deps.hooks.name ?? t('agent.theAgent'),
        }),
      )
    }
    const finalizeEnded = (
      status: Exclude<BackgroundTaskView['status'], 'running'>,
      summary: string | null,
    ): void => {
      commands.markEnded(taskId, status, summary)
      const target = this.core.targets.get(sessionId)
      if (target) this.showCommands(target, commands)
      this.syncAgyCommandReconciler(sessionId, commands)
      if (!this.core.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
        this.parts.access.triggerSwitchPending(sessionId)
      }
    }
    const root = this.sessionProcessRoot(sessionId)
    if (!root) {
      const completed = await this.resolveAgyTaskCompletion(sessionId, taskId, task, commands)
      this.deps.hooks.log(
        'warn',
        `Background agy command ${taskId} has no live session process root; reconciling board state`,
      )
      finalizeEnded(
        completed?.status ?? 'stopped',
        completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
      )
      return
    }
    const control =
      this.deps.hooks.processControl ?? processControl(this.deps.hooks.platform ?? platform)
    const outcome = await stopCommandInTree(control, root, task.command, task.startedAt, {
      boundProcess: task.boundProcess,
    })
    if (outcome.status === 'exited') {
      const completed = await this.resolveAgyTaskCompletion(sessionId, taskId, task, commands)
      this.deps.hooks.log(
        'info',
        `Background agy command ${taskId} (pid: ${outcome.pid}) had already exited; reconciling board state`,
      )
      finalizeEnded(
        completed?.status ?? 'completed',
        completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
      )
      return
    }
    if (outcome.status === 'missing') {
      const completed = await this.resolveAgyTaskCompletion(sessionId, taskId, task, commands)
      if (completed) {
        this.deps.hooks.log(
          'info',
          `Background agy command ${taskId} confirmed finished via transcript (${completed.status}); reconciling board state`,
        )
        finalizeEnded(
          completed.status,
          completed.summary ?? t('session.backgroundTaskAlreadyExited'),
        )
        return
      }
      // Process is absent from the agent process tree; converge stale running state instead
      // of trapping the entry in a permanent running state on Stop.
      this.deps.hooks.log(
        'warn',
        `Background agy command ${taskId} was not found in the agent process tree; reconciling stale running state`,
      )
      finalizeEnded('stopped', t('session.backgroundTaskAlreadyExited'))
      return
    }
    if (outcome.status === 'ambiguous') {
      throw new AgentRequestError('agent_error', t('session.backgroundTaskProcessAmbiguous'))
    }
    if (outcome.status === 'failed') {
      throw new AgentRequestError(
        'agent_error',
        outcome.failures[0]?.error ?? t('session.backgroundTaskProcessMissing'),
      )
    }
    this.deps.hooks.log(
      'info',
      `Stopped agy background command ${taskId} (pids: ${outcome.pids.join(', ')})`,
    )
    finalizeEnded('stopped', t('session.backgroundTaskStoppedByUser'))
  }

  /** Reads a background command's local log by byte offsets. */
  async taskLog(
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ): Promise<import('@shared/agent-host').TaskLogResult> {
    const hooks = this.deps.hooks
    const commands = this.agyCommands.get(sessionId)
    const task = commands?.inspect(taskId)
    if (!commands || !task) {
      throw new AgentRequestError('agent_error', t('session.noBackgroundTask'))
    }
    if (task.entryKind !== 'command') {
      throw new AgentRequestError(
        'agent_error',
        t('session.noBackgroundTaskOutput', {
          agent: this.deps.hooks.name ?? t('agent.theAgent'),
        }),
      )
    }
    const appDataDir =
      this.parts.stores.agyAppDataDirOf(sessionId) ??
      (this.deps.hooks.agyAppDataDir
        ? await this.deps.hooks.agyAppDataDir(sessionId)
        : await resolveAgyAppDataDir(sessionId, hooks.home)) ??
      DEFAULT_AGY_APP_DATA_DIR
    let logFile =
      resolveSafeAgyTaskLogFile(task.logPath, sessionId, hooks.home, appDataDir) ??
      agyTaskLogFileFromTaskId(task.taskId, sessionId, hooks.home, appDataDir)
    if (!logFile) {
      logFile = await findAgyTaskLogFromTranscript(
        sessionId,
        task.command,
        task.startedAt,
        hooks.home,
        appDataDir,
      )
      if (logFile && commands.setResolvedLogPath(taskId, logFile)) {
        const target = this.core.targets.get(sessionId)
        if (target) this.showCommands(target, commands)
        this.syncAgyCommandReconciler(sessionId, commands)
        if (!this.core.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
          this.parts.access.triggerSwitchPending(sessionId)
        }
      }
    }
    if (!logFile) {
      return {
        output: '',
        startOffset: 0,
        endOffset: 0,
        totalBytes: 0,
        hasEarlier: false,
        logPath: null,
      }
    }
    return await readFileLogSlice(logFile, options, hooks.home)
  }

  /** The last 8 KiB of a background command's live log. */
  async taskOutput(
    sessionId: string,
    taskId: string,
  ): Promise<{ output: string; truncated: boolean }> {
    const slice = await this.taskLog(sessionId, taskId, { maxBytes: AGY_TASK_OUTPUT_BYTES })
    return { output: slice.output, truncated: slice.hasEarlier }
  }

  /** The commands agy session `sessionId` runs. */
  agyCommandsOf(sessionId: string): AgyCommands | undefined {
    return this.agyCommands.get(sessionId)
  }

  /** The process ids of the sessions the agent reported one for. */
  processPids(): number[] {
    return [...this.sessionProcesses.values()].map((proc) => proc.pid)
  }

  /** Whether some session still runs in process `pid`. */
  hasProcess(pid: number): boolean {
    return [...this.sessionProcesses.values()].some((proc) => proc.pid === pid)
  }

  /** Forgets a session Kettu let go of. */
  forget(sessionId: string): void {
    this.stopAgyCommandReconciler(sessionId)
    this.agyCommands.get(sessionId)?.dispose()
    this.agyCommands.delete(sessionId)
    this.sessionProcesses.delete(sessionId)
    this.agyBoundProbed.delete(sessionId)
  }

  close(): void {
    for (const timer of this.agyCommandReconcilers.values()) clearInterval(timer)
    this.agyCommandReconcilers.clear()
    this.agyReconciling.clear()
    for (const commands of this.agyCommands.values()) commands.dispose()
    this.agyCommands.clear()
    this.sessionProcesses.clear()
    this.agyBoundProbed.clear()
  }
}
