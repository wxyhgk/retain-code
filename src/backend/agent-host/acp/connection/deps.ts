// What an ACP connection is made with: its stream and the hooks of the agent behind it.

import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import type { Env } from '../../../../common/node/find-command'
import type { LaunchSpec, MovedAccounts } from '../../catalog'
import type { ConnectionHooks } from '../../connection'
import type { ProcessControl, ProcessId } from '../../system/process-tree'
import type { AgyTailReader } from '../agy-background-wait'
import type { AgySessionCleaner } from '../agy-clean'
import type { AgyContextEstimator } from '../agy-context'
import type { AgyStepReader } from '../agy-metrics'
import type { AgyStore } from '../agy-subagents'
import type { AcpTransport } from './transport'
import type { RequestLog } from '../acp-metrics'
import type { AcpStderrTracker } from '../crow-mcp'

/** What ACP needs to know of the agent behind it, besides the neutral hooks. */
export interface AcpOptions {
  /** The catalog's agent, whose adapter's `_meta` and hidden-session removal apply. */
  agentId?: AgentId
  /** Its name, for an error about it. */
  name?: string
  /** Accounts its vendor moved to another harness, whose refusal is no sign-in to ask for. */
  movedAccounts?: MovedAccounts
  /** Its commands that stack at the start of a message, as its definition lists them. */
  stackableCommands?: readonly string[]
  /** Where agy's sub-agents are read from, its own conversation store unless given. */
  agyStore?: AgyStore
  /** Explicit `--gemini-dir` of a provider-isolated agy process, so live summary reads follow its mirror. */
  agyGeminiDir?: string
  /** 启动该代理的可执行命令与参数，用于执行 agy 的只读查询子命令（如 /skills）。 */
  spec?: LaunchSpec
  /** 启动该代理时的环境变量。 */
  env?: Env
  /** 宿主操作系统平台。 */
  platform?: Platform
  /** 启动该代理主进程时的 PID 与启动时间，用于定位后台子进程。 */
  process?: ProcessId
  /** 可选进程控制注入，便于单元测试模拟进程树终止。 */
  processControl?: ProcessControl
  /**
   * An added agy agent's own folder, given to its process with `--gemini-dir`: agy's files are
   * read under it, and its print mode runs with it as the home folder.
   */
  home?: string
  /** An administrator's agy settings file elsewhere than its usual place, injectable for tests. */
  agyAdminSettings?: string
  /** 读取 agy transcript 单步用量的函数，便于单元测试注入。 */
  agyStepReader?: AgyStepReader
  /** The agent's own record of its model requests, for one that reports only a turn's total. */
  requestLog?: RequestLog
  /** agy 上下文定义估算器，便于单元测试注入。 */
  agyContext?: AgyContextEstimator
  /** Optional agy transcript tail reader for background-wait detection, injectable for tests. */
  agyTailReader?: AgyTailReader | null
  /** Optional settle delay (ms) for agy background-wait detection, injectable for tests. */
  agyWaitSettleMs?: number
  /** Optional settle delay (ms) for OMP background-wait detection, injectable for tests. */
  ompWaitSettleMs?: number
  /** Optional fallback quiet delay (ms) for agy background-wait detection, injectable for tests. */
  agyWaitFallbackMs?: number
  /** Optional transcript-flush retry delays (ms) for agy background-wait detection, injectable for tests. */
  agyWaitRetryDelaysMs?: readonly number[]
  /** Optional backoff delays (ms) for transient agy HTTP 404 retries, injectable for tests. */
  agyNotFoundRetryDelaysMs?: readonly number[]
  /** Optional total transient agy HTTP 404 retry cap per turn, injectable for tests. */
  agyNotFoundMaxRetriesPerTurn?: number
  /** Optional resolver for which agy `app_data_dir` owns a session, injectable for tests. */
  agyAppDataDir?: (sessionId: string) => Promise<string | null>
  /** 可注入的 agy 隐藏会话清理器，便于单元测试验证清理流程。 */
  agyCleaner?: AgySessionCleaner | null
  /** 可选的 agy Swarm 磁盘监听防抖毫秒数，便于单元测试注入。 */
  agySwarmDebounceMs?: number
  /** 可选的 agy Swarm 磁盘轮询兜底毫秒数，便于单元测试注入。 */
  agySwarmPollMs?: number
  /** Optional poll interval (ms) for reconciling exited agy background commands; 0 disables. */
  agyCommandReconcileMs?: number
  /** Optional poll interval (ms) for watching agy acp-server logs for model stream retries; 0 disables. */
  agyStreamRetryPollMs?: number
  /** ACP protocol selection for dual-stack negotiation: auto-negotiate (default), v1, or v2. */
  protocol?: 'auto' | 1 | 2
  /** Bounded stderr tracker for the child process, used for harness-specific startup diagnostics. */
  stderr?: AcpStderrTracker
  /** Optional settle delay (ms) waiting for in-flight stderr on crow-cli `session/new` errors. */
  crowMcpStderrSettleMs?: number
}

export type AcpHooks = ConnectionHooks & AcpOptions

/** What every part of an ACP connection may be given. */
export interface AcpDeps {
  readonly transport: AcpTransport
  readonly hooks: AcpHooks
}
