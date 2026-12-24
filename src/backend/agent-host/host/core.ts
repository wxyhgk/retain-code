// What every part of the agent host shares: its options and settings, the diagnostics, the agents'
// environment and network, and the services nearly every part uses: the hub, the sessions, the
// agents and the projects. The hub, sessions and agents are built by the parts that wire them, so
// they are set once the host is built.

import type { HostEvent } from '@shared/agent-host'
import type { HostSettings } from '@shared/settings'
import path from 'node:path'
import { hasDeviceTools } from '../../device-host/discovery'
import type { SystemProxyResolver } from '../../../common/node/proxy-resolve'
import type { AgentManager } from '../agents'
import { buildCatalog, configFolders, type AgentDefinition } from '../catalog'
import { Diagnostics } from '../agent-config/diagnostics'
import { createExec, type ExecRunner } from '../git/exec'
import { setLocale, t } from '../i18n'
import { createPublicFetch } from '../marketplace/mcp-fetch'
import { Projects } from '../projects/projects'
import type { RoutineSessionHooksRef } from '../routines/hooks'
import type { PortHub } from '../rpc'
import { ScratchFolders } from '../projects/scratch'
import type { SessionManager } from '../sessions'
import { EnvironmentService } from '../system/shell-env'
import { projectsFile } from '../storage'
import type { TaskSessionHooksRef } from '../workflow/engine'
import type { HostOptions } from './options'
import { randomBytes } from 'node:crypto'
import { HostNetwork, installNetwork } from '../network'
import { ProxyHealthMonitor } from '../proxy-health'
import type { ProjectFolderMove } from '@shared/project-move'
import { writeLog } from '@shared/log/process-log'
import { invalidParams } from '../errors'

export class HostCore {
  readonly routineHooks: RoutineSessionHooksRef = { current: null }
  readonly taskHooks: TaskSessionHooksRef = { current: null }
  readonly diagnostics: Diagnostics
  readonly env: EnvironmentService
  /** 主机上是否找到了设备工具；探测完成前为 null，按找到处理。 */
  devicesFound: boolean | null = null
  projects!: Projects

  scratch!: ScratchFolders
  agents!: AgentManager
  sessions!: SessionManager
  hub!: PortHub

  /** This start of the host, told with what counts from it: the sessions' snapshots and patches. */
  readonly epoch = randomBytes(6).toString('base64url')
  settings: HostSettings
  /** Runs git for the project's files, with the agent environment. */
  readonly execRunner: ExecRunner
  /** How the host's own requests go out, through the proxy the user or the system set. */
  readonly network: HostNetwork
  readonly viaProxy: ReturnType<HostNetwork['route']>
  /** The host's proxy-aware fetch and anti-DNS-rebinding public fetch for remote MCP checks. */
  readonly net: typeof fetch

  readonly releaseNetwork: () => void
  readonly publicNet: typeof fetch

  /** Tracks active proxy TCP reachability, recovery polling, and Settings connection tests. */
  readonly proxyHealth: ProxyHealthMonitor
  /** Pending OS system proxy lookups awaiting main's or the daemon's answer. */
  private readonly proxyCalls = new Map<number, (proxy: string | null) => void>()
  private nextProxyCall = 1
  readonly catalog: readonly AgentDefinition[]

  constructor(
    private readonly options: HostOptions,
    private readonly folderMoves: readonly ProjectFolderMove[],
  ) {
    const { platform } = options
    this.settings = options.settings
    setLocale(options.settings.locale)
    this.diagnostics = new Diagnostics({ mirrorTraffic: options.mirrorTraffic ?? false })
    const log = this.diagnostics.log.bind(this.diagnostics)
    this.env = new EnvironmentService({
      platform,
      nodeRuntime: options.nodeRuntime,
      baseEnv: options.baseEnv,
      terminalShellPath: options.settings.terminalShellPath ?? null,
      onGitBashWarning: (warning) => log('warn', warning),
      // On a fresh Windows install, read registry PATH once so newly installed CLIs are visible.
      ...(!options.settings.initialSetupDone ? { readRegistryOnStart: true } : {}),
      ...(options.resolveEnv ? { resolve: options.resolveEnv } : {}),
      ...(options.probeNode ? { probe: options.probeNode } : {}),
    })
    const catalog = buildCatalog(options.fakeAgentPath)
    this.catalog = catalog
    this.env.setProxy(options.settings.proxy)
    this.env.setOwnRelayUrls(
      options.settings.ownRelayUrls ??
        (options.settings.ownRelayUrl ? [options.settings.ownRelayUrl] : []),
    )
    this.env.setAgentProxies(options.settings.agentProxies ?? {})
    this.env.setConfigFolders(configFolders(catalog, options.settings))
    // 只查文件，在 shell 环境就绪后探测一次：没有设备工具的主机不必向 agent 列出 device_* 工具。
    void this.env
      .ready()
      .then(() => hasDeviceTools(this.env.agentEnv(), platform))
      .then(
        (found) => {
          this.devicesFound = found
        },
        (error: unknown) =>
          log('warn', `Cannot look for device tools: ${(error as Error).message}`),
      )
    this.execRunner = createExec(() => this.env.agentEnv() as NodeJS.ProcessEnv)
    const resolveSystemProxy: SystemProxyResolver | undefined =
      options.resolveSystemProxy || options.canResolveSystemProxy
        ? (url) => this.resolveSystemProxy(url)
        : undefined
    this.network = new HostNetwork({
      env: this.env,
      platform,
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
    })
    this.releaseNetwork = installNetwork(this.network)
    this.proxyHealth = new ProxyHealthMonitor({
      settings: () => this.settings,
      env: (agentId) => this.env.agentEnv(agentId),
      platform,
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      agentIds: () => this.agents?.ids() ?? [],
      onChange: (status) => this.hub.broadcast({ type: 'proxy.healthChanged', status }),
      onRecovered: (info) => this.agents?.onProxyRecovered(info),
      log: (level, message) => writeLog(level, 'proxy', message),
    })
    this.net = this.network.fetch
    this.viaProxy = this.network.route()
    this.publicNet = createPublicFetch(this.viaProxy)
  }

  /** Builds `projects` and `scratch`. */
  buildFolders(): void {
    const { options } = this
    const { platform } = options
    const log = this.diagnostics.log.bind(this.diagnostics)
    this.projects = new Projects({
      file: projectsFile(options.userDataPath, log),
      platform,
      exec: this.execRunner.exec,
      moves: this.folderMoves,
      checkFolder: (canonical) => {
        if (this.scratch.conflictsWithActiveDirectRoot(canonical)) {
          throw invalidParams(t('project.conflictsWithDirectScratch', { path: canonical }))
        }
      },
    })
    this.scratch = new ScratchFolders(
      path.join(options.userDataPath, 'scratch'),
      platform,
      undefined,
      {
        customRoot: options.settings.scratchRoot ?? null,
        sessionSubdirs: options.settings.scratchSessionSubdirs ?? true,
        registeredProjectPaths: () => this.projects.paths(),
      },
    )
  }

  broadcast(event: HostEvent): void {
    this.hub.broadcast(event)
  }

  /** Asks main or the daemon to resolve the OS system proxy for an http(s) URL. */
  async resolveSystemProxy(url: string): Promise<string | null> {
    if (this.options.resolveSystemProxy) {
      return this.options.resolveSystemProxy(url).catch(() => null)
    }
    if (!this.options.canResolveSystemProxy) return null
    const callId = this.nextProxyCall++
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.proxyCalls.delete(callId)) return
        resolve(null)
      }, 1_500)
      timer.unref?.()
      this.proxyCalls.set(callId, (proxy) => {
        clearTimeout(timer)
        resolve(proxy)
      })
      this.options.send({ type: 'host:resolve-proxy', callId, url })
    })
  }

  /** `proxy-result`: main's or the daemon's answer to an OS system proxy lookup. */
  proxyResult(callId: number, proxy: string | null): void {
    const resolve = this.proxyCalls.get(callId)
    if (!resolve) return
    this.proxyCalls.delete(callId)
    resolve(proxy)
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failProxyCalls(): void {
    for (const resolve of this.proxyCalls.values()) resolve(null)
    this.proxyCalls.clear()
  }
}
