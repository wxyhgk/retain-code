// The MCP router that runs the library's servers for the agents: their sign-ins, keys, checks, tool
// changes and logs, and the servers of a folder's own files.

import type { DiagnosticsBundle } from '@shared/agent-host'
import { redactLogText } from '@shared/log/process-log'
import { serverFor, type MarketConnection, type MarketServer, runOf } from '@shared/marketplace'
import type { McpCheck } from '@shared/mcp-discovery'
import {
  carryOf,
  toolInfos,
  turnTokens,
  type McpRunState,
  type McpServerInsight,
  type McpToolInfo,
  type SessionMcpServer,
  servedInProject,
} from '@shared/mcp-insight'
import { PRODUCT_NAME } from '@shared/product'
import type { HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { HostError } from '../errors'
import { MarketConnectionsService } from '../marketplace/connections'
import {
  ALL_TRANSPORTS,
  GATED_SERVER_BYTES,
  keyState,
  libraryServers,
  serverCommand,
  serverHeaders,
  serverMasker,
  type MarketKeys,
} from '../marketplace/servers'
import { Answers, answersFile, specDigest } from '../mcp-router/answers'
import { McpCalls } from '../mcp-router/calls'
import { McpRouter } from '../mcp-router/router'
import {
  PROJECT_SERVER,
  ToolChanges,
  toolGuard,
  toolsFile,
  trustedSource,
} from '../mcp-router/tool-changes'
import type { FolderServer } from '../projects/project-settings'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import type { McpHanded, SessionToolNames } from './helpers'
import { TranslationRuns } from '@shared/thought-auto-translate'
import { FAILURE_CHECK_MS } from './timings'
import type { SessionMcp } from '../sessions/deps'
import { skillFor } from '../marketplace/skills'
import { withPluginSecrets } from '../marketplace/plugin-keys'
import { serverSecretKeys } from '@shared/plugin-secret-refs'
import { t } from '../i18n'

/** Who was shown a server's tools, when it was this computer and no paired device. */
const THIS_COMPUTER = 'this-computer'

export class HostMcpRouter {
  /** The values of the Marketplace servers' inputs from main, held only in memory. */
  marketKeys: MarketKeys = new Map()

  /** The servers' own inputs in the key store; `marketKeys` has the plugins' secrets as well. */
  marketInputs: MarketKeys = new Map()
  /**
   * Servers of a folder's own files the user let start, which Kettu runs as it does the library's,
   * by id, with the values their files give; kept in memory only, and read again at each attach.
   */
  private readonly projectServers = new Map<string, MarketServer>()
  private readonly projectKeys = new Map<string, ReadonlyMap<string, string>>()
  readonly mcpCheckStates = new Map<string, McpCheck>()
  /** The checks going now, by server id, which a second ask joins. */
  private readonly mcpChecking = new Map<string, Promise<McpCheck>>()

  readonly inFlightListingTranslations = new Map<string, Promise<{ translation: string }>>()

  readonly thoughtTranslations = new TranslationRuns<{
    translation: string
    agent: string
    model: string | null
    fallbackFrom?: string
  }>()
  /** When each server was last checked after a failed call. */
  private readonly failureChecks = new Map<string, number>()
  /** The sign-ins of the Marketplace's OAuth servers. */
  private _marketConnections!: MarketConnectionsService
  private _mcpAnswers!: Answers
  private _mcpToolChanges!: ToolChanges
  private _mcpRouter!: McpRouter
  /** The record of tool calls through the router. */
  private _mcpCalls!: McpCalls
  /** The library servers each session's agent was handed at its last attach, by server id. */
  readonly sessionMcp = new Map<string, Map<string, McpHanded>>()

  /** The tools those servers gave it as last known, by server id. */
  private readonly sessionToolNames = new Map<string, Map<string, SessionToolNames>>()
  /** The sign-ins sent to main that no push has carried back yet, by server id. */
  private readonly unkept = new Map<string, { state: string | null; pushes: number }>()
  /** 等待主进程或 daemon 应答的宿主机浏览器打开请求。 */
  private readonly openBrowserCalls = new Map<number, (ok: boolean) => void>()
  private nextOpenBrowserCall = 1

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'agents' | 'externalMcp' | 'market' | 'plugins'>,
  ) {}

  get marketConnections(): MarketConnectionsService {
    return this._marketConnections
  }

  get mcpAnswers(): Answers {
    return this._mcpAnswers
  }

  get mcpToolChanges(): ToolChanges {
    return this._mcpToolChanges
  }

  get mcpRouter(): McpRouter {
    return this._mcpRouter
  }

  get mcpCalls(): McpCalls {
    return this._mcpCalls
  }

  /** Builds `marketConnections`, `mcpCalls`, `mcpAnswers`, `mcpToolChanges` and `mcpRouter`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const { net } = this.core
    const { publicNet } = this.core
    this._marketConnections = new MarketConnectionsService({
      log,
      servers: () => this.core.settings.marketplace.mcp,
      headers: (server) =>
        serverHeaders(server, this.marketKeys, { env: this.core.env.agentEnv(), platform }),
      keep: (serverId, state) => this.keepSignIn(serverId, state),
      changed: (serverId, connection, loginId, error) =>
        this.connectionChanged(serverId, connection, loginId, error),
      openBrowser: (url) => this.openBrowser(url),
      focusWindow: () => this.focusWindow(),
      fetch: net,
      publicFetch: publicNet,
    })
    const signsIn = (server: MarketServer): boolean =>
      this._marketConnections.access(server) === 'proxy'
    this._mcpCalls = new McpCalls(path.join(options.userDataPath, 'state', 'mcp-calls'), log)
    const home = options.homeDir ?? os.homedir()
    this._mcpAnswers = new Answers(answersFile(options.userDataPath, log))
    this._mcpToolChanges = new ToolChanges(toolsFile(options.userDataPath, log), {
      changed: (serverId) => this.mcpToolsChanged(serverId),
      redefined: (serverId) => this.tellMcpToolChanges(serverId),
    })
    this._mcpRouter = new McpRouter({
      servers: () => this.routedServers(),
      command: (server) =>
        serverCommand(
          server,
          this.routedKeys(),
          this.core.env.agentEnv(),
          options.nodeRuntime,
          platform,
        ),
      headers: (server) =>
        serverHeaders(server, this.routedKeys(), { env: this.core.env.agentEnv(), platform }),
      mask: (serverId) => this.mcpMask(serverId),
      signsIn,
      token: (serverId) => this._marketConnections.token(serverId),
      refused: (serverId, used) => this._marketConnections.refused(serverId, used),
      answers: this._mcpAnswers,
      tools: this._mcpToolChanges,
      called: ({ serverId, sessionId, outcome, terminal }) => {
        if (outcome.result === 'error') this.checkAfterFailure(serverId, sessionId)
        void this._mcpCalls.add({
          at: outcome.at,
          serverId,
          sessionId,
          agentId: sessionId
            ? this.core.sessions.sessionAgent(sessionId)
            : (terminal?.agentId ?? null),
          ...(terminal ? { folder: terminal.folder } : {}),
          ...(terminal?.app ? { app: terminal.app } : {}),
          tool: outcome.tool,
          ms: outcome.ms,
          bytes: outcome.bytes,
          result: outcome.result,
          ...(outcome.error !== undefined ? { error: this.mcpMask(serverId)(outcome.error) } : {}),
        })
      },
      appVersion: options.appVersion,
      home,
      log,
      fetch: net,
      publicFetch: publicNet,
      declaredLocal: (server) => this.parts.plugins.plugins.declaresLocal(server),
      processes: { platform, trees: this.parts.agents.trees },
    })
  }

  /** 请求主进程在宿主机系统默认浏览器中打开 http(s) 登录链接；无响应或超时时安全返回 false。 */
  private async openBrowser(url: string): Promise<boolean> {
    const parsed = URL.parse(url)
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false
    if (this.options.openBrowser) {
      return this.options.openBrowser(url).catch(() => false)
    }
    const callId = this.nextOpenBrowserCall++
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.openBrowserCalls.delete(callId)) return
        resolve(false)
      }, 5_000)
      timer.unref?.()
      this.openBrowserCalls.set(callId, (ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
      this.options.send({ type: 'host:open-browser', callId, url })
    })
  }

  /** `open-browser-result`：接收主进程或无头 daemon 对宿主机打开浏览器请求的应答。 */
  openBrowserResult(callId: number, ok: boolean): void {
    const resolve = this.openBrowserCalls.get(callId)
    if (!resolve) return
    this.openBrowserCalls.delete(callId)
    resolve(ok)
  }

  private focusWindow(): void {
    if (this.options.focusWindow) {
      this.options.focusWindow()
      return
    }
    this.options.send({ type: 'host:focus-window' })
  }

  /**
   * A call through the router failed: the server is checked once, as an agent would connect, so
   * its page says why; not again within a minute, however many calls fail meanwhile.
   */
  private checkAfterFailure(serverId: string, sessionId: string | null): void {
    const server = this.core.settings.marketplace.mcp.find((item) => item.id === serverId)
    if (!server) return
    const now = Date.now()
    if (now - (this.failureChecks.get(serverId) ?? 0) < FAILURE_CHECK_MS) return
    this.failureChecks.set(serverId, now)
    const folder = sessionId
      ? (this.core.sessions.sessionFolder(sessionId) ??
        this.core.sessions.sessionProject(sessionId))
      : null
    void this.checkMcpServer(
      server,
      this.marketKeys.get(serverId) ?? new Map(),
      folder ?? undefined,
    )
  }

  /** Checks a server, or joins the check already going, and gives what it found. */
  checkMcpServer(
    server: MarketServer,
    keys: ReadonlyMap<string, string>,
    project?: string,
  ): Promise<McpCheck> {
    const going = this.mcpChecking.get(server.id)
    if (going) return going
    const changed = (check: McpCheck): McpCheck => {
      this.mcpCheckStates.set(server.id, check)
      this.core.hub.broadcast({ type: 'market.mcpCheckChanged', serverId: server.id, check })
      return check
    }
    changed({ state: 'checking' })
    const env = this.core.env.agentEnv()
    const token =
      server.spec.type === 'http' && server.spec.oauth
        ? this.marketConnections.token(server.id)
        : null
    const checked = Promise.all([token, import('../marketplace/mcp-check')])
      .then(([bearer, { checkMcp }]) =>
        checkMcp(server, keys, {
          env,
          home: this.options.homeDir ?? os.homedir(),
          platform: this.options.platform,
          project: project ?? server.importedWith?.project ?? server.importedFrom?.[0]?.project,
          node: this.options.nodeRuntime,
          bearer: bearer ?? undefined,
          fetch: this.core.net,
          publicFetch: this.core.publicNet,
          declaredLocal: this.parts.plugins.plugins.declaresLocal(server),
          listed: (tools) => this.mcpToolChanges.seen(server.id, tools, 'list'),
        }),
      )
      .then(changed, () => changed({ state: 'error', reason: 'cannot-connect' }))
      .finally(() => this.mcpChecking.delete(server.id))
    this.mcpChecking.set(server.id, checked)
    return checked
  }

  /**
   * Main's copy of the sign-ins. Every message to main is answered with one, so a sign-in two
   * pushes have not carried back was refused: it keeps working until the host restarts.
   */
  signInsPushed(signIns: Record<string, string>): void {
    const before = this._marketConnections.view()
    this._marketConnections.load(signIns)
    for (const [serverId, sent] of this.unkept) {
      const kept = Object.hasOwn(signIns, serverId) ? signIns[serverId]! : null
      if (kept === sent.state) {
        this.unkept.delete(serverId)
      } else if (++sent.pushes >= 2) {
        this.unkept.delete(serverId)
        this.core.diagnostics.log(
          'warn',
          `Main did not keep the sign-in of ${serverId}; it lasts until the host restarts`,
        )
      }
    }
    const after = this._marketConnections.view()
    for (const [serverId, connection] of Object.entries(after)) {
      if (JSON.stringify(before[serverId]) !== JSON.stringify(connection)) {
        this.connectionChanged(serverId, connection)
      }
    }
  }

  /** Asks main to keep a server's sign-in, or to forget it with null. */
  private keepSignIn(serverId: string, state: string | null): void {
    this.unkept.set(serverId, { state, pushes: 0 })
    this.options.send({ type: 'host:market-oauth', serverId, state })
  }

  /**
   * A server's sign-in changed: the clients hear of it, and the prepared sessions of its agents
   * are replaced, since they started with the server or without it.
   */
  private connectionChanged(
    serverId: string,
    connection: MarketConnection,
    loginId?: string,
    error?: string,
  ): void {
    this.core.hub.broadcast({
      type: 'market.connectionChanged',
      serverId,
      connection,
      ...(loginId !== undefined ? { loginId } : {}),
      ...(error !== undefined ? { error } : {}),
    })
    const server = this.core.settings.marketplace.mcp.find((item) => item.id === serverId)
    if (server) this.core.sessions.libraryChanged((agentId) => serverFor(server, agentId))
  }

  /**
   * The Marketplace's servers or keys may have changed from `servers` and `keys`: each agent whose
   * servers differ now has its prepared sessions replaced.
   */
  /** The servers the router runs: the library's, then the folders' own the user let start. */
  routedServers(): MarketServer[] {
    const library = this.core.settings.marketplace.mcp
    return this.projectServers.size > 0 ? [...library, ...this.projectServers.values()] : library
  }

  routedKeys(): MarketKeys {
    return this.projectKeys.size > 0
      ? new Map([...this.marketKeys, ...this.projectKeys])
      : this.marketKeys
  }

  /**
   * A folder's own server as the router runs it: by an id from its folder and content, so the
   * same server of two folders, whose values may differ, runs as two. Its tool changes are held
   * like those of a server added by hand.
   */
  projectServer(server: FolderServer, folder: string): MarketServer {
    const id = `${PROJECT_SERVER}${createHash('sha256')
      .update(JSON.stringify([server.files, server.digest, server.secrets]))
      .digest('hex')
      .slice(0, 24)}`
    const entry: MarketServer = {
      id,
      name: server.name,
      title: server.name,
      source: 'manual',
      version: null,
      spec: server.spec,
      agents: 'all',
      on: true,
    }
    this.projectServers.set(id, entry)
    const keys = new Map(Object.entries(server.secrets))
    this.projectKeys.set(id, keys)
    // The list a first check sees once the user allowed it is what is accepted; later changes
    // are held for the user in the session's context popover.
    if (this._mcpToolChanges.latest(id) === null) void this.checkMcpServer(entry, keys, folder)
    return entry
  }

  /** Masks a server's keys and fixed values, the host's own secrets and the home folder. */
  mcpMask(serverId: string): (text: string) => string {
    const server = this.routedServers().find((item) => item.id === serverId)
    return serverMasker(server, this.routedKeys(), redactLogText, {
      env: this.core.env.agentEnv(),
      platform: this.options.platform,
    })
  }

  private mcpState(server: MarketServer): McpRunState {
    const signs = server.spec.type === 'http' && server.spec.oauth !== undefined
    if (signs && this._marketConnections.access(server) === null) return { state: 'needs-sign-in' }
    return this._mcpRouter.state(server)
  }

  /** Each library server's state, its tools as last listed and what each agent pays for them. */
  mcpInsight(serverId?: string): McpServerInsight[] {
    return this.core.settings.marketplace.mcp
      .filter((server) => serverId === undefined || server.id === serverId)
      .map((server) => {
        const known = this._mcpRouter.knownTools(server)
        const changes = this._mcpToolChanges.changes(server.id, toolGuard(server))
        const tools = this.mcpToolInfos(server, known, changes)
        const big = known === null || JSON.stringify(known).length > GATED_SERVER_BYTES
        const agents = this.core.agents.ids().map((agentId) => {
          const carry = carryOf(agentId, this.core.agents.toolGateway(agentId) && big)
          return { agentId, carry, tokens: tools ? turnTokens(tools, carry, server.name) : 0 }
        })
        return { serverId: server.id, state: this.mcpState(server), tools, agents, changes }
      })
  }

  /**
   * A server's tools as its page lists them: as the router last heard them, with the new ones a
   * check saw since; as the check saw them alone for a server the router never listed.
   */
  private mcpToolInfos(
    server: MarketServer,
    known: readonly unknown[] | null,
    changes: ReturnType<ToolChanges['changes']>,
  ): McpToolInfo[] | null {
    const latest = this._mcpToolChanges.latest(server.id)
    const listed: readonly unknown[] | null = known ?? latest
    if (!listed) return null
    const names = new Set(
      listed.flatMap((tool) =>
        typeof tool === 'object' && tool !== null && 'name' in tool ? [String(tool.name)] : [],
      ),
    )
    const added = (latest ?? []).filter(
      (tool) => changes?.added.includes(tool.name) === true && !names.has(tool.name),
    )
    return toolInfos([...listed, ...added], server.toolsOff, {
      trusted: trustedSource(server),
      changes,
    })
  }

  /** A server's tools differ from what was accepted in another way: clients and agents hear. */
  private mcpToolsChanged(serverId: string): void {
    const server = this.tellMcpToolChanges(serverId)
    if (server && toolGuard(server) === 'hold') this.mcpRouter.heldChanged(serverId)
  }

  /** Clients hear how a server's tools differ from what was accepted. */
  private tellMcpToolChanges(serverId: string): MarketServer | undefined {
    const server = this.routedServers().find((item) => item.id === serverId)
    const changes = server ? this.mcpToolChanges.changes(serverId, toolGuard(server)) : null
    this.core.hub.broadcast({ type: 'market.mcpToolsChanged', serverId, changes })
    return server
  }

  /**
   * What decides the servers and skills an agent of the record is handed as it starts. Kettu's own
   * tools are not in it: a running agent hears of those by itself.
   */
  extensionPrint(record: Parameters<SessionMcp['library']>[1]): string {
    const { mcp, skills, disabledBuiltinSkills } = this.core.settings.marketplace
    const { agentId, projectPath } = record
    return createHash('sha256')
      .update(
        JSON.stringify([
          mcp
            .filter(
              (server) =>
                serverFor(server, agentId) && servedInProject(server.projects, projectPath),
            )
            .map((server) => [server.id, server.name, server.spec, runOf(server).mode === 'agent']),
          this.parts.market.marketSkills.loadsSkills(agentId)
            ? [
                skills
                  .filter((skill) => skillFor(skill, agentId))
                  .map((skill) => [skill.id, skill.name, skill.version]),
                disabledBuiltinSkills ?? [],
              ]
            : [],
        ]),
      )
      .digest('hex')
  }

  /**
   * The tools each server handed to the session gives it, null while they are not known. They are
   * remembered per session, as those of a server that is removed or changed can no longer be read.
   */
  toolNamesOf(sessionId: string): ReadonlyMap<string, readonly string[] | null> {
    const kept = this.sessionToolNames.get(sessionId) ?? new Map<string, SessionToolNames>()
    this.sessionToolNames.set(sessionId, kept)
    const servers = this.routedServers()
    const out = new Map<string, readonly string[] | null>()
    for (const id of this.sessionMcp.get(sessionId)?.keys() ?? []) {
      const before = kept.get(id)
      const server = servers.find((item) => item.id === id)
      const digest = server ? specDigest(server.spec) : null
      if (server && digest && (!before || before.digest === digest)) {
        const changes = this.mcpToolChanges.changes(id, toolGuard(server))
        const tools = this.mcpToolInfos(server, this.mcpRouter.knownTools(server), changes)
        const names = tools
          ? tools.filter((tool) => !tool.off && !tool.held).map((tool) => tool.name)
          : null
        kept.set(id, { digest, names: names ?? before?.names ?? null })
      }
      out.set(id, kept.get(id)?.names ?? null)
    }
    return out
  }

  /** The library servers a session's agent was handed at its last attach. */
  sessionMcpServers(sessionId: string): SessionMcpServer[] {
    const handed = this.sessionMcp.get(sessionId)
    if (!handed) return []
    const agentId = this.core.sessions.sessionAgent(sessionId)
    const off = this._mcpRouter.offIn(sessionId)
    const out: SessionMcpServer[] = []
    const servers = this.routedServers()
    for (const [id, { name, how }] of handed) {
      const server = servers.find((item) => item.id === id)
      if (!server) continue
      const known = this._mcpRouter.knownTools(server)
      const changes = this._mcpToolChanges.changes(server.id, toolGuard(server))
      const tools = this.mcpToolInfos(server, known, changes)
      const carry = agentId ? carryOf(agentId, how === 'gateway') : 'full'
      const project = this.projectServers.has(id)
      out.push({
        serverId: id,
        ...(project ? { project: true as const, changes } : {}),
        // The library's name, though the agent may know it by another, such as with -kettu.
        name: server.name,
        title: server.title,
        site: server.spec.type === 'http' ? server.spec.url : null,
        state: how === 'agent' ? { state: 'by-agent' } : this.mcpState(server),
        tools: tools ? tools.filter((tool) => !tool.off && !tool.held).length : null,
        tokens: tools ? turnTokens(tools, carry, name) : null,
        off: off.has(id),
        routed: how !== 'agent',
      })
    }
    return out
  }

  async sessionMcpServer(
    sessionId: string,
    serverId: string,
    action: 'reconnect' | 'off' | 'on',
  ): Promise<void> {
    const handed = this.sessionMcp.get(sessionId)?.get(serverId)
    if (!handed) throw new HostError('not_found', 'The session was not handed this server')
    if (handed.how === 'agent') {
      throw new HostError(
        'conflict',
        `The agent runs this server itself, so ${PRODUCT_NAME} cannot change it`,
      )
    }
    if (action === 'reconnect') return this._mcpRouter.reconnect(sessionId, serverId)
    this._mcpRouter.setSessionOff(sessionId, serverId, action === 'off')
  }

  /** Every MCP server instance's stderr for a problem report, with keys masked. */
  mcpLogs(): NonNullable<DiagnosticsBundle['mcpLogs']> {
    const servers = this.routedServers()
    return this._mcpRouter.logsOf().map((log) => {
      const server = servers.find((item) => item.id === log.serverId)
      return {
        ...log,
        server: server?.name ?? log.serverId,
        folder: redactLogText(log.folder),
        text: this.mcpMask(log.serverId)(log.text),
      }
    })
  }

  /**
   * The servers, their inputs or the secrets their plugins may use changed: what the servers get
   * follows. A server already checked is checked again when its plugin's secret changed.
   */
  marketKeysChanged(servers = this.core.settings.marketplace.mcp): void {
    const before = this.marketKeys
    const now = this.core.settings.marketplace.mcp
    const next = withPluginSecrets(this.marketInputs, now, (pluginId, key) =>
      this.parts.plugins.plugins.usesSecret(pluginId, key)
        ? (this.parts.plugins.pluginSecrets[pluginId]?.[key] ?? null)
        : null,
    )
    const values = (held: MarketKeys) => JSON.stringify([...held].map(([id, of]) => [id, ...of]))
    if (servers === now && values(before) === values(next)) return
    this.marketKeys = next
    this.marketChanged(servers, before)
    for (const server of now) {
      if (!server.on || serverSecretKeys(server).length === 0) continue
      const held = (keys: MarketKeys) => JSON.stringify([...(keys.get(server.id) ?? [])])
      if (held(before) === held(next) || !this.mcpCheckStates.has(server.id)) continue
      const again = () => {
        const current = this.core.settings.marketplace.mcp.find((item) => item.id === server.id)
        if (current?.on)
          void this.checkMcpServer(current, this.marketKeys.get(server.id) ?? new Map())
      }
      const going = this.mcpChecking.get(server.id)
      if (going) void going.then(again)
      else again()
    }
  }

  marketChanged(servers: HostSettings['marketplace']['mcp'], keys: MarketKeys): void {
    // Routed servers compare by where they go, without a session's token.
    const oauth = { access: (server: MarketServer) => this._marketConnections.access(server) }
    const router = { origin: '', token: '', allow: () => undefined }
    const options = {
      platform: this.options.platform,
      oauth,
      router,
      bridge: this.parts.externalMcp.mcpBridge,
      env: this.core.env.agentEnv(),
      node: this.options.nodeRuntime,
    }
    const of = (list: typeof servers, held: MarketKeys, agentId: AgentId): string =>
      JSON.stringify(libraryServers(list, held, agentId, ALL_TRANSPORTS, options))
    const now = this.core.settings.marketplace.mcp
    if (servers === now && keys === this.marketKeys) return
    // A process runs with the keys and the command it started with, so a change stops it.
    const before = new Map(servers.map((server) => [server.id, server]))
    const changed = new Set(
      now
        .filter((server) => {
          const was = before.get(server.id)
          const runs = (item: MarketServer) => JSON.stringify([item.name, item.spec, item.run])
          const inputs = (held: MarketKeys) => JSON.stringify([...(held.get(server.id) ?? [])])
          return !was || runs(was) !== runs(server) || inputs(keys) !== inputs(this.marketKeys)
        })
        .map((server) => server.id),
    )
    this._mcpRouter.serversChanged(changed)
    // Projects do not change what an agent is handed in general, only which sessions get it.
    const projects = (list: typeof servers, agentId: AgentId): string =>
      JSON.stringify(
        list.filter((server) => serverFor(server, agentId)).map((server) => server.projects),
      )
    this.core.sessions.libraryChanged(
      (agentId) =>
        of(servers, keys, agentId) !== of(now, this.marketKeys, agentId) ||
        projects(servers, agentId) !== projects(now, agentId),
    )
  }

  handlers(): HandlersOf<
    | 'market.keys'
    | 'market.checkMcp'
    | 'market.mcpChecks'
    | 'market.connect'
    | 'market.openConnect'
    | 'market.detectSignIn'
    | 'market.cancelConnect'
    | 'market.disconnect'
    | 'market.connections'
    | 'market.mcpInsight'
    | 'market.mcpInstances'
    | 'market.mcpCalls'
    | 'market.mcpLogs'
    | 'market.mcpToolChanges'
    | 'market.mcpToolDiff'
    | 'market.acceptMcpTools'
    | 'market.mcpStop'
  > {
    return {
      'market.keys': () => keyState(this.core.settings.marketplace.mcp, this.marketKeys),
      'market.checkMcp': ({ serverId }) => {
        const server = this.core.settings.marketplace.mcp.find(({ id }) => id === serverId)
        if (!server) throw new HostError('not_found', 'This MCP server is no longer installed.')
        void this.checkMcpServer(server, this.marketKeys.get(server.id) ?? new Map())
      },
      'market.mcpChecks': () => Object.fromEntries(this.mcpCheckStates),
      'market.connect': ({ serverId, openOnHost }) =>
        this._marketConnections.connect(
          serverId,
          openOnHost === undefined ? undefined : { openOnHost },
        ),
      'market.openConnect': ({ loginId }) => this._marketConnections.openConnect(loginId),
      'market.detectSignIn': async ({ url, headers }) => ({
        oauth: await this._marketConnections.detect(
          url,
          Object.fromEntries(headers.map((header) => [header.name, header.value])),
        ),
      }),
      'market.cancelConnect': ({ loginId }) => this._marketConnections.cancel(loginId),
      'market.disconnect': ({ serverId }) => this._marketConnections.disconnect(serverId),
      'market.connections': () => this._marketConnections.view(),
      'market.mcpInsight': ({ serverId }) => this.mcpInsight(serverId),
      'market.mcpInstances': ({ serverId }) => this._mcpRouter.instancesOf(serverId),
      'market.mcpCalls': async (query) => ({ calls: await this._mcpCalls.list(query) }),
      'market.mcpLogs': ({ serverId }) => this.mcpLogs().filter((log) => log.serverId === serverId),
      'market.mcpToolChanges': () =>
        this.core.settings.marketplace.mcp.flatMap(
          (server) => this._mcpToolChanges.changes(server.id, toolGuard(server)) ?? [],
        ),
      'market.mcpToolDiff': ({ serverId }, { device }) =>
        this.mcpToolChanges.show(serverId, device?.id ?? THIS_COMPUTER),
      'market.acceptMcpTools': ({ serverId, names, shown }, { device }) => {
        if (!this.routedServers().some((server) => server.id === serverId)) {
          throw new HostError('not_found', 'This MCP server is no longer installed.')
        }
        const saw = shown
          ? new Map(shown.map((tool) => [tool.name, tool.digest]))
          : this.mcpToolChanges.shownTo(device?.id ?? THIS_COMPUTER, serverId)
        if (this.mcpToolChanges.accept(serverId, names, saw) === 'not-shown') {
          throw new HostError('conflict', t('hostError.mcpToolsChangedAgain'))
        }
      },
      'market.mcpStop': async ({ serverId, instance }) => {
        if (!(await this._mcpRouter.stopInstance(serverId, instance))) {
          throw new HostError('not_found', 'The server has no such instance')
        }
      },
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.openBrowserCalls.values()) resolve(false)
    this.openBrowserCalls.clear()
  }

  /** The keys main holds for a library server. */
  marketKeysOf(serverId: string): ReadonlyMap<string, string> {
    return this.marketKeys.get(serverId) ?? new Map()
  }

  /** Which of a library server's keys are set. */
  keysSet(serverId: string): string[] {
    return keyState(this.core.settings.marketplace.mcp, this.marketKeys)[serverId] ?? []
  }

  /** The last check of a library server, if any. */
  lastCheck(serverId: string): McpCheck | null {
    return this.mcpCheckStates.get(serverId) ?? null
  }

  /** A session's MCP servers as they were handed to it. */
  sessionMcpHanded(sessionId: string, handed: Map<string, McpHanded>): void {
    this.sessionMcp.set(sessionId, handed)
    this.sessionToolNames.delete(sessionId)
  }
}
