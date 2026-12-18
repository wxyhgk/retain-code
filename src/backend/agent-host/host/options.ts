// What the agent host is started with.

import type { HostToMain, NodeRuntime } from '@shared/host-control'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import type { Platform } from '@shared/platform'
import type { PluginRemoteAnswer, PluginRemoteCall } from '@shared/plugin-remote'
import type { HostSettings } from '@shared/settings'
import type { Env } from '../../../common/node/find-command'
import type { SystemProxyResolver } from '../../../common/node/proxy-resolve'
import type { AgentLauncher, AgentManagerDeps, AgentTimings } from '../agents'
import type { SpawnBridgeHelper } from '../bridge'
import type { GitServiceApi, GitServiceDeps } from '../git/api'
import type { AgentHost } from '../host'
import type { OutsideReader } from '../lifecycle/outside-sessions'
import type { ProcessControl } from '../system/process-tree'
import type { CacheTtlReader } from '../agent-config/prompt-cache'
import type { RoutineTimings } from '../routines/manager'
import type { RoutineClock } from '../routines/scheduler'
import type { SessionTimings } from '../sessions'
import type { EnvironmentServiceDeps } from '../system/shell-env'
import type { ThreadWorkerFactory } from '../threads/store'
import type { UsageTimings } from '../usage/manager'
import type { LogReader } from '../usage/model'
import type { UsageWorkerFactory } from '../usage/store'

export interface HostOptions {
  userDataPath: string
  appVersion: string
  platform: Platform
  nodeRuntime: NodeRuntime
  fakeAgentPath: string | null
  /** The session router's bundle, which a per-session agent's process runs under. */
  sessionRouterPath?: string | null
  /** The bundle of the process that runs Cline's SDK; without it Cline runs over ACP. */
  clineHostPath?: string | null
  /**
   * The MCP bridge, which stdio-only agents reach the library's servers by; without it they get
   * commands.
   */
  mcpBridgePath?: string | null
  /**
   * The installed protocol converter's binary, downloaded first when missing; without it main or
   * the daemon is asked through host:protocol-bridge.
   */
  ensureProtocolBridge?: (onProgress: (percent: number) => void) => Promise<string>
  /** Optional protocol conversion sidecar spawner override for tests. */
  spawnProtocolBridge?: SpawnBridgeHelper
  /**
   * What the daemon's own entries in agents' files run, its `kettu` command; the desktop app's
   * run the bridge itself.
   */
  mcpCommandPath?: string | null
  settings: HostSettings
  baseEnv: Env
  send(message: HostToMain): void
  /** The git service, or how to make one with the host's log; without it every `git.*` fails. */
  git?: GitServiceApi | ((deps: GitServiceDeps) => GitServiceApi) | null
  launcher?: AgentLauncher
  resolveEnv?: EnvironmentServiceDeps['resolve']
  probeNode?: EnvironmentServiceDeps['probe']
  detect?: AgentManagerDeps['detect']
  /** Each agent's protocol over the catalog's, as a test runs the fake ACP agent under its id. */
  protocols?: AgentManagerDeps['protocols']
  /** Drivers over the built-in ones, as a test's own. */
  drivers?: AgentManagerDeps['drivers']
  agentTimings?: Partial<AgentTimings>
  sessionTimings?: Partial<SessionTimings>
  /** How long a minute of a run's time limit lasts, shortened by tests. */
  routineTimings?: Partial<RoutineTimings>
  /** The scheduler's clock and timer; the system's by default, or a test's. */
  routineClock?: RoutineClock
  /** How long after an agent's traffic its process tree is listed again. */
  treeNoteMs?: number
  /** How long a reached limit notice waits for a failed turn to merge with it. */
  limitMergeMs?: number
  /** Lists and stops the agents' process trees; the system's tools by default. */
  processControl?: ProcessControl
  mirrorTraffic?: boolean
  /** Starts the worker that owns the thread database; without it no thread is stored. */
  threadWorker?: ThreadWorkerFactory
  /** Starts the worker that owns the usage database; without it no usage is kept. */
  usageWorker?: UsageWorkerFactory
  /** 可选跨机调度桥覆盖（测试可直接直连另一台 TestHost，无需经过 Electron 主进程）。 */
  hostBridge?: (call: HostBridgeCall) => Promise<HostBridgeAnswer>
  /** 可选插件远程数据原语调用覆盖（便于单元测试直连模拟端，无需经主进程转发）。 */
  pluginRemote?: (pluginId: string, call: PluginRemoteCall) => Promise<PluginRemoteAnswer>
  usageTimings?: Partial<UsageTimings>
  /** The agents' log readers, for the manager; the worker has its own. */
  usageReaders?: readonly LogReader[]
  /** Where the agents' logs are looked for; the user's home by default. */
  homeDir?: string
  /** Where harness packages are installed; `~/.kettu/harnesses` by default, which apps share. */
  harnessesDir?: string
  /** Reads a session's prompt cache lifetime; Claude Code's transcripts by default. */
  cacheTtl?: CacheTtlReader
  /** Reads Claude Code sessions run outside Kettu; tests pass their own. */
  outside?: OutsideReader
  /** The desktop app's computer use; the daemon has none. */
  computer?: ComputerHostOptions | null
  /** 可选：测试或宿主注入的本地文件管理器定位回调；默认经 `host:reveal-path` 发往主进程。 */
  revealPath?: (targetPath: string, isDirectory: boolean) => Promise<boolean>
  /** 可选：测试或宿主注入的系统默认浏览器打开回调；默认经 `host:open-browser` 发往主进程。 */
  openBrowser?: (url: string) => Promise<boolean>
  /** What the host's requests to Kettu's download service say they are: the app or the daemon. */
  userAgent?: string
  /** Initial active Kettu account id for artifact ownership and isolation; null when signed out. */
  accountId?: string | null
  /** Whether the parent process answers `host:resolve-proxy` for OS system proxy lookups. */
  canResolveSystemProxy?: boolean
  /** Optional injected OS system proxy resolver (primarily for tests); defaults to `host:resolve-proxy`. */
  resolveSystemProxy?: SystemProxyResolver
  /** 当前宿主主进程是否自带内置浏览器（桌面端为 true，无头 daemon 为 false）。 */
  hasMainBrowser?: boolean
  /** True when hosted by the Electron desktop app; false/absent under the headless daemon. */
  isDesktopApp?: boolean
  /** Whether a consumer reads `host:live-activity` snapshots; defaults to true when omitted. */
  liveActivityEnabled?: boolean
  /** Invoked as soon as the host instance is constructed, so IPC replies never deadlock startup. */
  onCreated?: (host: AgentHost) => void
}

/** What the desktop app gives the host for computer use. */
export interface ComputerHostOptions {
  /** The `cua-driver` program in the app's resources, which may be missing in a checkout. */
  driverPath: string
  /** Kettu's own process and app ids, which computer use never touches. */
  selfPid: number
  selfIds: string[]
}
