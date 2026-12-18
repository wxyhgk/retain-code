// One ACP v1 connection to an agent process, through the official SDK.
//
// The host uses the SDK's `unstable` entrypoint: its client validates every
// `session/update` against the schema of the entrypoint before any handler runs, and the
// stable schema has no `subagent_update` or `session_message`, which sub-sessions need.
// Only the unstable features the architecture allows are used (subagents, the prompt
// response's `usage`, and `session/fork` with its fork point in `_meta`); nothing else
// unstable is advertised or called.
//
// The work is done by the parts in `connection/`, one for each topic; this is what the rest of the
// host sees of them.

import type { PlanLimit } from '@shared/agent-host'
import type { ContextBreakdown, ContextEstimates } from '@shared/context'
import type { ConfigOption } from '@shared/thread'
import type {
  AgentConnection,
  AgentInit,
  CollectedTurn,
  ForkPoint,
  ListedSession,
  OpenedSession,
  PromptBlock,
  PromptResult,
  RewindPoint,
  RewoundSession,
  SessionOptions,
  SessionSetup,
  SessionTarget,
  SignInClient,
} from '../connection'
import type { AgentTransport } from '../driver'
import type { AcpCore } from './connection/core'
import type { AcpHooks } from './connection/deps'
import { createAcpParts, type AcpParts } from './connection/parts'
import { acpTransport, type AcpTransport } from './connection/transport'

export { type AcpHooks, type AcpOptions } from './connection/deps'
export { v1ClientCapabilities } from './connection/initialize'
export { isAgyServerRestartNotice } from './connection/replies'
export { mcpServers } from './connection/sessions'
export {
  type AcpTransport,
  type InProcessAgentConnector,
  inProcessTransport,
  processTransport,
} from './connection/transport'

/** Each method is explained where a part implements it. */
export class AcpConnection implements AgentConnection {
  private readonly core: AcpCore
  private readonly parts: AcpParts
  /** Exposed only for Antigravity connections, where full access depends on the router flag. */
  readonly offersFullAccess?: () => boolean
  /** Exposed for Antigravity connections to query refreshed plan limits in-process via ACP `/usage`. */
  readonly readLiveLimits?: (existingLimits?: readonly PlanLimit[]) => Promise<PlanLimit[] | null>
  /** 仅在 Antigravity 连接上挂载：从本地轨迹库只读获取官方精确上下文分类构成。 */
  readonly readContext?: (
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ) => Promise<ContextBreakdown | null>
  /** 仅在 Antigravity 连接上挂载：估算当前会话可加载的 Skills 与 MCP 工具定义大小。 */
  readonly readContextEstimates?: (sessionId: string, cwd: string) => Promise<ContextEstimates>
  /** 仅在 Antigravity 连接上挂载：通过宿主进程树安全终止单个后台命令子进程。 */
  readonly stopTask?: (sessionId: string, taskId: string) => Promise<void>
  /** 仅在 Antigravity 连接上挂载：为无独立 OS 进程的定时任务生成取消指令文本。 */
  readonly cancelTaskPrompt?: (sessionId: string, taskId: string) => string | null
  /** 仅在 Antigravity 连接上挂载：读取后台命令实时日志的尾部 8 KiB 输出。 */
  readonly taskOutput?: (
    sessionId: string,
    taskId: string,
  ) => Promise<{ output: string; truncated: boolean }>
  /** 仅在 Antigravity 连接上挂载：按字节偏移分段读取后台命令的完整本地日志文件。 */
  readonly taskLog?: (
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ) => Promise<import('@shared/agent-host').TaskLogResult>
  /** Mounted only on Antigravity connections: rewinds via native per-turn `session/fork`. */
  readonly rewindSession?: (
    sessionId: string,
    cwd: string,
    point: RewindPoint,
    title: string | null,
  ) => Promise<RewoundSession>

  private constructor(
    private readonly transport: AcpTransport,
    hooks: AcpHooks,
  ) {
    const { core, parts } = createAcpParts({ transport, hooks })
    this.core = core
    this.parts = parts
    core.connection = parts.wire.connect()
    if (core.agy) {
      this.offersFullAccess = () => parts.access.fullAccess
      this.readLiveLimits = (existingLimits) => parts.usage.readAgyLiveLimits(existingLimits)
      this.rewindSession = (sessionId, cwd, point) =>
        parts.sessions.rewindAgySession(sessionId, cwd, point)
      this.readContext = (sessionId) => parts.context.readAgyContext(sessionId)
      this.readContextEstimates = (sessionId, cwd) =>
        parts.context.readContextEstimates(sessionId, cwd)
      this.cancelTaskPrompt = (sessionId, taskId) =>
        parts.commands.cancelTaskPrompt(sessionId, taskId)
      this.stopTask = (sessionId, taskId) => parts.commands.stopTask(sessionId, taskId)
      this.taskLog = (sessionId, taskId, options) =>
        parts.commands.taskLog(sessionId, taskId, options)
      this.taskOutput = (sessionId, taskId) => parts.commands.taskOutput(sessionId, taskId)
    }
    if (core.codebuddy) {
      this.readContext = (sessionId) => parts.context.readCodebuddyContext(sessionId)
    }
  }

  static connect(transport: AcpTransport | AgentTransport, hooks: AcpHooks): AcpConnection {
    return new AcpConnection(acpTransport(transport), hooks)
  }

  rootOf(id: string): string {
    return this.parts.updates.rootOf(id)
  }

  register(sessionId: string, target: SessionTarget): void {
    this.parts.updates.register(sessionId, target)
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    this.parts.updates.unregister(sessionId, target, options)
  }

  reopen(sessionId: string): void {
    this.parts.updates.reopen(sessionId)
  }

  get closed(): Promise<void> {
    return this.core.closed
  }

  get isClosed(): boolean {
    return this.core.isClosed
  }

  get systemPromptAppend(): boolean {
    return this.parts.sessions.systemPromptAppend
  }

  get reportsBack(): boolean {
    return this.core.reportsBack
  }

  initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    return this.parts.init.initialize(appVersion, signal)
  }

  ensureSubagentLoaded(childId: string, parentId: string, quiet?: boolean): Promise<void> {
    return this.parts.subagents.ensureSubagentLoaded(childId, parentId, quiet)
  }

  newSession(cwd: string, options?: SessionOptions): Promise<OpenedSession> {
    return this.parts.sessions.newSession(cwd, options)
  }

  loadSession(sessionId: string, cwd: string, options?: SessionOptions): Promise<SessionSetup> {
    return this.parts.sessions.loadSession(sessionId, cwd, options)
  }

  loadStandaloneSubagent(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    return this.parts.sessions.loadStandaloneSubagent(sessionId, cwd, options)
  }

  resumeSession(sessionId: string, cwd: string, options?: SessionOptions): Promise<SessionSetup> {
    return this.parts.sessions.resumeSession(sessionId, cwd, options)
  }

  forkSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    return this.parts.sessions.forkSession(sessionId, cwd, options, point)
  }

  closeSession(sessionId: string, options?: { waitExit?: boolean }): Promise<void> {
    return this.parts.sessions.closeSession(sessionId, options)
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.parts.sessions.deleteSession(sessionId)
  }

  listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    return this.parts.stores.listSessions(cwd, cursor)
  }

  prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    return this.parts.turns.prompt(sessionId, prompt)
  }

  collect(sessionId: string, prompt: string | readonly PromptBlock[]): Promise<string[]> {
    return this.parts.hidden.collect(sessionId, prompt)
  }

  collectWithUsage(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
  ): Promise<CollectedTurn> {
    return this.parts.hidden.collectWithUsage(sessionId, prompt)
  }

  steer(sessionId: string, prompt: readonly PromptBlock[]): Promise<'injected' | 'promptRequired'> {
    return this.parts.turns.steer(sessionId, prompt)
  }

  cancel(sessionId: string): Promise<void> {
    return this.parts.turns.cancel(sessionId)
  }

  setMode(sessionId: string, modeId: string): Promise<void> {
    return this.parts.config.setMode(sessionId, modeId)
  }

  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    return this.parts.config.setConfigOption(sessionId, optionId, value)
  }

  isAgySessionPoisoned(sessionId: string): boolean {
    return this.parts.agyModels.isAgySessionPoisoned(sessionId)
  }

  authenticate(methodId: string, client?: SignInClient): Promise<void> {
    return this.parts.auth.authenticate(methodId, client)
  }

  readAuthStatus(): Promise<void> {
    return this.parts.auth.readAuthStatus()
  }

  logout(): Promise<void> {
    return this.parts.auth.logout()
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    return this.core.request<T>(method, params)
  }

  get hiddenSessions(): boolean {
    return this.parts.hidden.hiddenSessions
  }

  get unpromptedSessions(): boolean {
    return this.parts.hidden.unpromptedSessions
  }

  get allowsKettuTools(): boolean {
    return this.core.allowsKettuTools
  }

  removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    return this.parts.hidden.removeHidden(sessionId, log)
  }

  close(): void {
    this.parts.config.configQueues.clear()
    this.parts.config.cancelAllPromptConfigWaiters()
    this.parts.turns.cancelTraces.clear()
    this.core.prompting.clear()
    for (const commands of this.parts.commands.agyCommands.values()) commands.dispose()
    this.parts.commands.agyCommands.clear()
    this.parts.commands.sessionProcesses.clear()
    this.parts.commands.agyBoundProbed.clear()
    this.parts.usage.agyUsageGuest = null
    this.parts.usage.agyPromptUsageCapture.clear()
    this.parts.metrics.agyMetrics?.stop()
    this.parts.metrics.acpMetrics?.stop()
    this.parts.waits.agyWait?.stop()
    this.parts.waits.ompWait?.stop()
    this.parts.subagents.agySwarm?.stop()
    this.parts.subagents.loadedSubagents.clear()
    this.parts.subagents.healingSubagents.clear()
    this.parts.subagents.healRetryAfter.clear()
    this.parts.context.agyWindows.clear()
    this.parts.replies.agySuggestions.clear()
    this.parts.replies.agyPendingCompact.clear()
    for (const retry of this.parts.replies.agyNotFoundRetry.values()) retry.close()
    this.parts.replies.agyNotFoundRetry.clear()
    this.parts.replies.agyCleanResumes.clear()
    this.parts.replies.agySuppressedMessages.clear()
    this.parts.agyModels.agySessionConfigs.clear()
    this.parts.agyModels.agyPoisonedSessions.clear()
    this.parts.grok.grokAccess.clear()
    this.parts.omp.ompAccess.clear()
    this.parts.config.cursorBooleanSelects.clear()
    this.parts.config.legacyModelSessions.clear()
    this.parts.config.sessionModelConfigs.clear()
    this.parts.config.hermesConfigOption = null
    this.core.connection.close()
    this.transport.close()
  }
}
