// Kettu's MCP service as clients outside Kettu reach it: the external HTTP endpoint, its token, the
// bridge program and the connect file terminals read.

import type { McpStatus } from '@shared/agent-host'
import {
  EXTERNAL_MCP_SERVER_NAME,
  resolveExternalMcpSettings,
  type ExternalMcpStatus,
  isExternalStarter,
} from '@shared/external-mcp'
import { PRODUCT_NAME, withProductName } from '@shared/product'
import os from 'node:os'
import path from 'node:path'
import { isExecutableFile } from '../../../common/node/find-command'
import { SERVICE_NAME } from '../artifacts/service'
import {
  loadOrCreateExternalMcpToken,
  readExternalMcpToken,
  rotateExternalMcpToken,
} from '../agent-config/external-mcp-token'
import { bridgeDataArg, newTerminalKey, writeConnectFile } from '../marketplace/mcp-terminal'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { type CliSessionEvent, cliAgentsCommand } from '../cli-agents'
import { resolveCliAgentsSettings, type CliAgentsCommand } from '@shared/cli-agents'
import type { AgentId } from '@shared/thread'
import { pluginOfCaller } from '@shared/plugin-caller'

export class HostExternalMcp {
  /** The connect file's key, which a terminal's bridge brings; new at each start of the service. */
  private _terminalKey: string | null = null
  /** 外部 MCP 本地 HTTP 端点的独立 Bearer Token 内存缓存。 */
  externalMcpToken: string | null = null
  /** 串行追踪最新一次外部 MCP 配置同步，确保状态查询总能读到落稳结果。 */
  private externalMcpSyncChain: Promise<void> = Promise.resolve()

  /** Active event-driven listeners for local `kettu agents wait` requests. */
  readonly cliSessionListeners = new Set<(event: CliSessionEvent) => void>()
  /** The bridge program, once it is found where main said; null without one. */
  private _mcpBridge: string | null = null
  /** The daemon's `kettu`, which its entries in agents' files run in place of the bridge. */
  private _mcpCommand: string | null = null

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'browser' | 'computer' | 'service' | 'ssh' | 'surfaces'
    >,
  ) {}

  get terminalKey(): string | null {
    return this._terminalKey
  }

  get mcpBridge(): string | null {
    return this._mcpBridge
  }

  get mcpCommand(): string | null {
    return this._mcpCommand
  }

  /** 通知主进程当前内置 MCP 端口与外部 HTTP MCP 端口，防止浏览器页面访问本机服务端点。 */
  sendServicePorts(): void {
    this.options.send({
      type: 'host:service-port',
      port: this.parts.service.artifactService.listeningPort,
      externalPort: this.parts.service.artifactService.externalListeningPort,
    })
  }

  emitCliSessionEvent(event: CliSessionEvent): void {
    for (const listener of [...this.cliSessionListeners]) {
      try {
        listener(event)
      } catch {
        // Keep session broadcasts resilient to listener errors.
      }
    }
  }

  syncCliAgents(): void {
    this.parts.service.artifactService.configureCliAgents(
      resolveCliAgentsSettings(this.core.settings.cli?.agents),
    )
  }

  /** 将 `mcp.kettu.external` 设置同步到 `ArtifactService`（必要时生成 0600 令牌并启停独立 HTTP 服务）。 */
  syncExternalMcp(): Promise<void> {
    const task = this.externalMcpSyncChain.then(async () => {
      const external = resolveExternalMcpSettings(this.core.settings.mcp.kettu.external)
      if (external.enabled && external.httpEnabled) {
        this.externalMcpToken = await loadOrCreateExternalMcpToken(this.options.userDataPath)
      } else if (this.externalMcpToken === null) {
        this.externalMcpToken = await readExternalMcpToken(this.options.userDataPath)
      }
      await this.parts.service.artifactService.configureExternal(external, this.externalMcpToken)
      this.sendServicePorts()
    })
    this.externalMcpSyncChain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  /** 响应 daemon 主进程的状态查询或令牌轮换请求，等待配置落稳后回传最新状态。 */
  async externalMcpStatusForHost(requestId: number, rotateToken = false): Promise<void> {
    if (rotateToken) {
      const task = this.externalMcpSyncChain.then(async () => {
        this.externalMcpToken = await rotateExternalMcpToken(this.options.userDataPath)
        const external = resolveExternalMcpSettings(this.core.settings.mcp.kettu.external)
        await this.parts.service.artifactService.configureExternal(external, this.externalMcpToken)
        this.sendServicePorts()
      })
      this.externalMcpSyncChain = task.then(
        () => undefined,
        () => undefined,
      )
      await task
    }
    const status = await this.externalMcpStatus()
    this.options.send({ type: 'host:external-mcp-status', requestId, status })
  }

  /** The agent a tool's caller stands for: a caller without a session, the user's default one. */
  callerAgent(callerId: string): AgentId | null {
    return isExternalStarter(callerId) || pluginOfCaller(callerId) !== null
      ? (this.core.settings.defaultAgent ?? 'claude-code')
      : this.core.sessions.sessionAgent(callerId)
  }

  /** 将外部 MCP 客户端传入的工作目录解析为最深匹配的已注册项目与规范目录。 */
  resolveExternalMcpContext(rawDir: string | null): { project: string; folder: string } {
    const trimmed = rawDir?.trim() ?? ''
    if (!trimmed || !path.isAbsolute(trimmed)) return { project: '', folder: '' }
    const folder = path.resolve(trimmed)
    const project = this.core.projects
      .list()
      .map((item) => item.path)
      .filter(
        (item) =>
          folder === item || folder.startsWith(item.endsWith(path.sep) ? item : item + path.sep),
      )
      .sort((a, b) => b.length - a.length)[0]
    return { project: project ?? '', folder }
  }

  /** 外部 MCP 连接断开或插件停用时回收其占用的设备租约、终端、浏览器标签、桌面操控与 SSH 连接，防止资源泄漏。 */
  async releaseExternalMcpResources(connId: string): Promise<void> {
    this.parts.ssh.sshTools.cleanupSession(connId)
    this.parts.computer.computer?.forget(connId)
    this.parts.computer.computerRouter.forget(connId)
    const tasks: Promise<unknown>[] = []
    tasks.push(
      this.parts.surfaces
        .deviceCall({ kind: 'list', sessionId: connId })
        .then(async (answer) => {
          if (!('result' in answer)) return
          const devices = (
            answer.result.value as { devices?: { id: string; sessionId: string | null }[] }
          )?.devices
          if (!Array.isArray(devices)) return
          for (const device of devices) {
            if (device.sessionId === connId) {
              await this.parts.surfaces
                .deviceCall({
                  kind: 'close',
                  sessionId: connId,
                  deviceId: device.id,
                  shutdown: false,
                })
                .catch(() => {})
            }
          }
        })
        .catch(() => {}),
    )
    tasks.push(
      this.parts.surfaces
        .terminalCall({ kind: 'list', sessionId: connId })
        .then(async (answer) => {
          if (!('result' in answer) || answer.result.kind !== 'list') return
          for (const terminal of answer.result.terminals) {
            if (terminal.opener === 'agent') {
              await this.parts.surfaces
                .terminalCall({
                  kind: 'stop',
                  sessionId: connId,
                  terminalId: terminal.id,
                  close: true,
                })
                .catch(() => {})
            }
          }
        })
        .catch(() => {}),
    )
    this.parts.browser.browserRoutes.removeSessions([connId])
    if (this.parts.browser.usesBrowser(connId) || pluginOfCaller(connId) !== null) {
      this.parts.browser.browserTurnEnded(connId)
      this.parts.browser.forgetBrowser(connId)
      if (this.options.hasMainBrowser === true) {
        tasks.push(
          this.parts.browser
            .mainBrowserCall({
              callId: -Math.floor(Math.random() * 1_000_000_000) - 1,
              sessionId: connId,
              tool: 'browser_tabs',
              args: { action: 'list' },
              projectPath: '',
            })
            .then(async (answer) => {
              if (!('result' in answer)) return
              const tabs = (answer.result.value as { tabs?: { id: string }[] })?.tabs
              if (!Array.isArray(tabs)) return
              for (const tab of tabs) {
                await this.parts.browser
                  .mainBrowserCall({
                    callId: -Math.floor(Math.random() * 1_000_000_000) - 1,
                    sessionId: connId,
                    tool: 'browser_tabs',
                    args: { action: 'close', tabId: tab.id },
                    projectPath: '',
                  })
                  .catch(() => {})
              }
            })
            .catch(() => {}),
        )
      }
    }
    await Promise.allSettled(tasks)
  }

  /** 汇总对外开放 Kettu MCP 的当前状态与连接配置，供界面与 CLI 展示。 */
  private async externalMcpStatus(): Promise<ExternalMcpStatus> {
    await this.externalMcpSyncChain
    const config = resolveExternalMcpSettings(this.core.settings.mcp.kettu.external)
    if (config.enabled && config.httpEnabled && this.externalMcpToken === null) {
      this.externalMcpToken = await loadOrCreateExternalMcpToken(this.options.userDataPath)
    } else if (this.externalMcpToken === null) {
      this.externalMcpToken = await readExternalMcpToken(this.options.userDataPath)
    }
    if (this.mcpCommand === null && this.mcpBridge === null) {
      await this.findBridge(this.options.mcpBridgePath ?? null)
    }
    const command = this.mcpCommand ?? this.mcpBridge
    const dataArg = this.bridgeData()
    const bridgeArgs = [
      'mcp',
      'connect',
      EXTERNAL_MCP_SERVER_NAME,
      ...(dataArg ? ['--data', dataArg] : []),
    ]
    return {
      enabled: config.enabled,
      httpEnabled: config.httpEnabled,
      configuredPort: config.port,
      httpUrl: this.parts.service.artifactService.externalHttpUrl,
      httpPort: this.parts.service.artifactService.externalListeningPort,
      httpToken: config.enabled && config.httpEnabled ? this.externalMcpToken : null,
      httpError: this.parts.service.artifactService.externalError,
      bridgeCommand: command,
      bridgeArgs,
      toolCount: this.parts.service.artifactService.externalTools().length,
      activeConnections: this.parts.service.artifactService.externalActiveConnections,
    }
  }

  /** The data folder a copied command names, or null where it finds this host's by itself. */
  private bridgeData(): string | null {
    return bridgeDataArg(
      this.options.platform ?? process.platform,
      this.options.homeDir ?? os.homedir(),
      process.env,
      this.options.userDataPath,
    )
  }

  /** What runs `kettu agents` on this computer, for the switch that turns it on. */
  private async cliCommand(): Promise<CliAgentsCommand | null> {
    if (this.mcpCommand === null && this.mcpBridge === null) {
      await this.findBridge(this.options.mcpBridgePath ?? null)
    }
    return cliAgentsCommand({
      daemonCommand: this.mcpCommand,
      bridge: this.mcpBridge,
      appImage: this.options.appImagePath ?? null,
      dataArg: this.bridgeData(),
    })
  }

  /** The connect file a terminal's bridge reads: this start's port and a fresh key. */
  async writeConnect(): Promise<void> {
    const url = this.parts.service.artifactService.url
    if (!url) return
    this._terminalKey ??= newTerminalKey()
    try {
      await writeConnectFile(this.options.userDataPath, new URL(url).origin, this._terminalKey)
    } catch (error) {
      this.core.diagnostics.log(
        'warn',
        `Could not write the MCP bridge's file: ${(error as Error).message}`,
      )
    }
  }

  /**
   * The bridge where main or the daemon said it is; a build without one hands commands as
   * before.
   */
  async findBridge(file: string | null): Promise<void> {
    const command = this.options.mcpCommandPath
    if (command && (await isExecutableFile(command, this.options.platform))) {
      this._mcpCommand = command
    }
    if (file && (await isExecutableFile(file, this.options.platform))) {
      this._mcpBridge = file
      return
    }
    this.core.diagnostics.log(
      'warn',
      `The MCP bridge is not in this build${file ? ` (${file})` : ''}; agents that speak only stdio get commands to run themselves`,
    )
  }

  /** For Settings › MCP servers, in the interface's words: Kettu's own server and where each agent keeps its own. */
  async mcpStatus(): Promise<McpStatus> {
    const service = this.parts.service.artifactService
    return {
      servers: [
        {
          name: SERVICE_NAME,
          title: PRODUCT_NAME,
          builtIn: true,
          running: service.listeningPort !== null,
          error: service.error,
          tools: service
            .toolSummaries()
            .map((tool) => ({ ...tool, description: withProductName(tool.description) })),
        },
      ],
      places: await this.core.agents.mcpPlaces(),
      external: await this.externalMcpStatus(),
      cli: await this.cliCommand(),
    }
  }

  handlers(): HandlersOf<`mcp.${string}`> {
    return {
      'mcp.status': () => this.mcpStatus(),
      'mcp.retry': async () => {
        await this.parts.service.artifactService.start()
        await this.syncExternalMcp()
        await this.writeConnect()
        return this.mcpStatus()
      },
      'mcp.rotateExternalToken': async () => {
        this.externalMcpToken = await rotateExternalMcpToken(this.options.userDataPath)
        const external = resolveExternalMcpSettings(this.core.settings.mcp.kettu.external)
        await this.parts.service.artifactService.configureExternal(external, this.externalMcpToken)
        this.sendServicePorts()
        return this.mcpStatus()
      },
    }
  }
}
