// What the task engine is given (the store, the library, the sessions, the worktrees and the other
// hosts) and what a step's session tells it.

import { stat } from 'node:fs/promises'
import type { SessionSummary, KettuRole, ContinuePausedInfo } from '@shared/agent-host'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import type { TaskPermissionPolicy } from '@shared/permission-modes'
import type { AgentId, SessionProviderView } from '@shared/thread'
import type {
  SessionTaskRef,
  StepPick,
  TaskStart,
  TaskSummary,
  TaskView,
  WorkflowDefaultStepAgent,
  StepInputAttachment,
} from '@shared/workflow'
import type { LogFn, WorktreeRecord } from '../../storage'
import type { TaskGit } from '../git'
import type { WorkflowLibrary } from '../library'
import type { TaskRecord } from '../model'
import type { RoleHint, WorkflowAgent } from '../picks'
import type { ResolveAgentInboxOptions } from '../../inbox/store'
import type { PendingSessionRequest } from '../ask-user'
import type { TaskWorktreeRemoval } from '../branch-worktrees'
import type { MaterializedStepAttachment } from '../../files/attachments'

/** What the engine asks of the session manager for a step's session. */
export interface TaskStepStart {
  agentId: AgentId
  projectPath: string
  worktree: WorktreeRecord | null
  /** The worktree is new, so the session prepares it before its first message. */
  prepare: boolean
  options: Record<string, string | boolean>
  /** Optional explicit model provider override (or null for official). */
  provider?: SessionProviderView | null
  /** Task-level permission policy resolved at task start, applied safely to this step's harness. */
  permission?: TaskPermissionPolicy | null
  prompt: string
  /** Fallback first prompt when the session attaches without Kettu's MCP server. */
  fallbackPrompt?: string
  title: string | null
  task: SessionTaskRef
  /** The step's role, by its reference; its session is given the role's instructions. */
  role?: string
  /** Optional relative file/folder allowlist constraining edits inside this step session. */
  allowedPaths?: string[]
}

/** How a Kettu-originated prompt to a step session was handled. */
export type StepSendDelivery = 'sent' | 'steered' | 'queued' | 'dropped'

export interface StepSendOptions {
  /** Wake an active turn blocked only in an interruptible wait (such as clock.sleep). */
  wakeInterruptible?: boolean
  /**
   * Called as a queued prompt leaves the queue; the agent gets the prompt once it resolves, and
   * not when it rejects. Called again when the prompt went back to the queue meanwhile.
   */
  beforeDelivery?: () => Promise<void>
  /** Called once a queued prompt is actually delivered (sent or steered) into the session. */
  onDelivered?: () => void
  /** Called if a queued prompt is dropped or removed before delivery. */
  onDropped?: () => void
}

export interface TaskSessions {
  createStep(params: TaskStepStart): Promise<SessionSummary>
  /**
   * Sends a message from Kettu, or queues it while the session works; a queued one goes out only
   * if `due`, asked when its turn comes, still says so. Returns how it was delivered when known.
   */
  send(
    sessionId: string,
    text: string,
    due?: () => boolean,
    options?: StepSendOptions,
  ): Promise<StepSendDelivery | void>
  /** Stops the session's turn, if one runs, and its carry-on planned for a plan limit's reset. */
  cancel(sessionId: string): Promise<void>
  /**
   * Withdraws pending requests that outlast a turn (non-blocking requests, or any request left
   * open while idle) so a finished or stopped step cannot stay held or be woken by a stale card.
   */
  withdrawPending(sessionId: string): void
  /** 检查会话在内存中是否仍有活跃的待答请求卡片（用于强对账 round.asking 防止死锁）。 */
  hasPending?(sessionId: string): boolean
  /** Lists live pending permission/question requests for asking reconciliation and diagnostics. */
  pendingRequests?(sessionId: string): readonly PendingSessionRequest[]
  delete(sessionId: string): Promise<void>
  has(sessionId: string): boolean
  /** Whether a step session lacks Kettu MCP and reports via a fenced JSON block. */
  usesStructuredReport?(sessionId: string): boolean
  /** Updates structured workflow step metadata (dynamic title, task title, round) on the session. */
  updateTaskMeta?(
    sessionId: string,
    patch: Partial<
      Pick<SessionTaskRef, 'taskTitle' | 'generatedTitle' | 'titleLocked' | 'round' | 'outside'>
    >,
  ): void
}

export interface TaskWorktrees extends TaskWorktreeRemoval {
  create(
    projectPath: string,
    request: { base: string; branch?: string; repositories?: string[]; text: string },
    first?: Pick<TaskStart, 'agentId' | 'options'>,
  ): Promise<WorktreeRecord>
}

export type WrittenDocument =
  | { ok: true; version: number; title: string }
  | { ok: false; why: 'not_found' | 'not_document' | 'not_written' }

export interface TaskDocuments {
  /** The document artifact, when `sessionId` wrote a version of it at or after `since`. */
  written(artifactId: string, sessionId: string, since: number): Promise<WrittenDocument>
  /** The open comments on it, for a review sent back. */
  openComments(artifactId: string): Promise<string[]>
  /** 将远端步骤回报的 Markdown 文档落盘为本机 document artifact，供审阅与后续步骤引用。 */
  createFromRemote?(params: {
    projectPath: string
    sessionId: string
    title: string
    content: string
    note?: string
  }): Promise<{ artifactId: string; version: number; title: string }>
}

/** Minimal dependency interface for TaskEngine to reuse the cross-host dispatch bridge. */
export interface TaskRemoteBridge {
  selfHostId(): string
  selfHostName(): string
  call(call: HostBridgeCall): Promise<HostBridgeAnswer>
  onEventsNeeded?(needed: boolean): void
  /** Optional timeout override (ms) for `list_targets` refreshes. */
  targetsTimeoutMs?: number
  /** Optional timeout override (ms) for other remote step bridge calls. */
  callTimeoutMs?: number
}

/** A step of a task as its start and its end are told: no note, report or text of the task. */
export interface TaskStepEvent {
  taskId: string
  title: string
  workflowName: string
  projectPath: string
  stepId: string
  stepName: string
  /** The round of the step, from 1. */
  round: number
  agentId: AgentId | null
  /** The outcome the step ended with; null for a step that started or was sent back. */
  outcome: string | null
}

export interface TaskEvents {
  /** A step started working, or ended: its outcome was followed or the person sent it back. */
  step?(event: 'started' | 'ended', info: TaskStepEvent): void
  changed(view: TaskView): void
  removed(taskId: string): void
  /** The task starts to need the user, or it ended or was cancelled. */
  attention(task: TaskSummary, kind: 'needs-you' | 'ended'): void
  /**
   * The task ended, done, dropped or cancelled, as it stands then; `written` when it ran on a
   * workflow an agent wrote for it alone.
   */
  ended?(view: TaskView, written: boolean): void
  /** 工作流步骤会话完成绑定时触发，用于向已连接的 MCP 会话推送工具列表更新通知。 */
  sessionBound?(sessionId: string): void
}

export interface TaskAttachments {
  /** Validates an uploaded host attachment id and materializes it into a durable readable file path. */
  materialize(attachmentId: string): Promise<MaterializedStepAttachment>
  /** Releases draft attachment records once the task has persisted their materialized paths. */
  release?(ids: readonly string[]): Promise<void>
  /**
   * Reads bounded UTF-8 text from an uploaded attachment already materialized inside this host's
   * sent folder, for forwarding into remote workflow steps that cannot read the coordinator's disk.
   */
  readRemoteText?(attachment: StepInputAttachment, maxBytes: number): Promise<string | null>
}

export interface TaskEngineDeps {
  store: {
    put(task: TaskRecord): Promise<null>
    all(): Promise<TaskRecord[]>
    remove(taskId: string): Promise<null>
  }
  library: WorkflowLibrary
  sessions: TaskSessions
  /** Writes a suggested task title, with the source session as its fallback when provided. */
  titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null>
  /** Writes a concise dynamic suffix title for a workflow step round (without prefix). */
  titleStep?(params: {
    sessionId?: string | null
    agentId: AgentId
    model?: string | null
    stepName: string
    summary: string
    language?: string
  }): Promise<string | null>
  /** Null on a host that makes no worktrees: every step works in the project folder. */
  worktrees: TaskWorktrees | null
  git: TaskGit
  documents: TaskDocuments
  /** The canonical folder of a project, which must exist. */
  resolveProject(projectPath: string): Promise<string>
  /** The host's agents as picks are checked against them. */
  agents(): WorkflowAgent[]
  /** Whether someone else's text set off a session's last turn, for a task stored without it. */
  fromOutside?(sessionId: string): boolean
  /** Probes an agent's options on demand when a pick names a model before its cache is populated. */
  readAgentOptions?(agentId: AgentId): Promise<void>
  /** The option values that start an agent's session with a pick's model and effort. */
  optionsOf(pick: StepPick): Record<string, string | boolean>
  /** The pick the tray's option values stand for. */
  pickOf(agentId: AgentId, options: Record<string, string | boolean>): StepPick
  /** Agent currently running the originating session when a task starts from one. */
  sourceAgent?(sessionId: string): Promise<AgentId | null> | AgentId | null
  /**
   * The model and reasoning-effort options inherited from the source session when a task starts
   * from one, already checked for compatibility with `agentId`.
   */
  sourceOptions?(
    sessionId: string,
    agentId: AgentId,
  ): Promise<Record<string, string | boolean>> | Record<string, string | boolean>
  /** Effective permission policy captured from the originating session when a task starts from one. */
  sourcePermission?(
    sessionId: string,
  ): Promise<TaskPermissionPolicy | null> | TaskPermissionPolicy | null
  /** Default permission policy from Settings > Harness > New session mode when no parent mode applies. */
  defaultPermission?(
    agentId: AgentId,
  ): Promise<TaskPermissionPolicy | null> | TaskPermissionPolicy | null
  /** What a role, by its reference, suggests; null when no role has it. */
  roleHint?(ref: string): Promise<RoleHint | null>
  /** This computer's roles, to tell before a start which ones its steps name are missing. */
  roles?(): Promise<KettuRole[]>
  events: TaskEvents
  /** Optional non-blocking Agent inbox callbacks to resolve or clean up task/step cards. */
  agentInbox?: {
    resolveOpenForTask(
      taskId: string,
      sessionIds: readonly string[],
      options?: ResolveAgentInboxOptions,
    ): void
    resolveOpenForSessions?(sessionIds: readonly string[], options?: ResolveAgentInboxOptions): void
    removeForTask?(taskId: string): void
  }
  /** Step sessions working at once across every task, as the user set it. */
  workingLimit?(): number
  /** Host-level default agent strategy for workflow steps without an explicit pin or role. */
  defaultStepAgent?(): WorkflowDefaultStepAgent
  /** The pull requests the sessions opened or found on their branches, as URLs. */
  pullRequests?(sessionIds: readonly string[]): string[]
  /** Whether a file or folder a report hands over is there. */
  exists?(path: string): Promise<boolean>
  /** Optional host attachment store bridge for step input / retrigger `attachmentId` resolution. */
  attachments?: TaskAttachments
  /** 可选：跨主机步骤调度桥（接入主进程 HostSessions 或 Daemon 主机连接池）。 */
  remote?: TaskRemoteBridge
  log: LogFn
  now?(): number
  random?(): string
}

/** A used-up plan limit stopped the session's last turn; it carries on at `continuesAt`, if ever. */
export interface StepLimit {
  continuesAt: number | null
  continuePaused?: ContinuePausedInfo
  limitResetsAt?: number | null
}

/** How a step session's hooks reach the engine; set once it exists. */
export interface TaskSessionHooks {
  /** The step's session exists, before anything is sent. */
  sessionCreated(sessionId: string, ref: SessionTaskRef): void
  /**
   * A turn of the session started; `byUser` when the user's own message started it rather than
   * Kettu or a card answer.
   */
  turnStarted(sessionId: string, turn: { byUser: boolean }): void
  /**
   * A turn of the session ended; `byUser` when the user's own message started it, `cancelled` when
   * the turn was explicitly stopped rather than interrupted for a queued send-now message, `limit`
   * when a used-up plan limit stopped it, `output` carries the turn reply text for structured
   * reports.
   */
  turnEnded(
    sessionId: string,
    turn: {
      byUser: boolean
      /** 该回合是否因手动或外部取消而结束（且非队列抢占续发）。 */
      cancelled?: boolean
      /** 该回合是否因异常报错、进程崩溃或上下文溢出等真实错误中止。 */
      error?: string | null
      limit?: StepLimit | null
      output?: string | null
      structuredReport?: boolean
    },
  ): void
  /**
   * What the session's last turn ended on changed after it ended: a plan limit turned out to stop
   * it, its carry-on moved or was dropped, or, with null, another turn started.
   */
  turnLimit(sessionId: string, limit: StepLimit | null): void
  /** The user's own message went into the turn that runs. */
  userJoined?(sessionId: string): void
  /** A request waits for the user in the session, or the last was answered. */
  waiting(sessionId: string, waiting: boolean): void
  /** 步骤会话通过接手切换为新 Agent 时触发，同步更新轮次执行者。 */
  sessionAgentChanged?(
    sessionId: string,
    agentId: AgentId,
    options: Record<string, string | boolean>,
  ): void
  sessionGone(sessionId: string): void
  /** The session works for its step now, so its requests are answered in the step's scope. */
  working(sessionId: string): boolean
  /** Whether an automatic plan-limit account handoff to `(agentId, model)` stays inside this step's Auto pool. */
  allowsAutoFallback?(sessionId: string, agentId: AgentId, model: string): boolean
  /** Called when the user manually renames a step session, locking its dynamic title suffix. */
  stepRenamed?(sessionId: string, title: string | null): void
}

export interface TaskSessionHooksRef {
  current: TaskSessionHooks | null
}

export async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}
