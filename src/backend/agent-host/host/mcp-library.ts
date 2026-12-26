// The MCP library: its tools in Kettu's MCP service, the discovery of servers in agents' files, the
// drafts and installs, and the terminal takeover of agents' MCP files.

import { isKettuServer } from '@shared/mcp-call'
import { MARKET_NAME, serverFor } from '@shared/marketplace'
import type { McpConfigSource, McpDiscoveryRow, McpImportChoice } from '@shared/mcp-discovery'
import { servedInProject } from '@shared/mcp-insight'
import {
  formatMcpTerminalError,
  isTerminalTarget,
  MCP_TERMINAL_APPS,
  terminalApp,
  type McpTerminalApp,
  type McpTerminalTarget,
} from '@shared/mcp-terminal'
import type { AgentId } from '@shared/thread'
import { randomUUID as mcpId } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { findCommand, isExecutableFile, type Env } from '../../../common/node/find-command'
import type { AgentManager } from '../agents'
import { backupKey } from '../agent-config/config-backup'
import { HostError } from '../errors'
import {
  EXTENSION_WAIT_MS,
  ExtensionStaleUndo,
  ExtensionTools,
} from '../marketplace/extension-tools'
import { importedServer, type ConfiguredMcp, type McpConfigFile } from '../marketplace/mcp-config'
import { mcpConfigPaths } from '../marketplace/mcp-config-paths'
import {
  McpDiscoveryService,
  seenMcpFile,
  type PreparedMcpImport,
} from '../marketplace/mcp-discovery'
import { parseMcpPaste } from '../marketplace/mcp-paste'
import {
  bridgeDataArg,
  McpTerminal,
  McpTerminalStale,
  terminalGets,
  terminalLedgerFile,
} from '../marketplace/mcp-terminal'
import { installedTerminalApps } from '../marketplace/mcp-terminal-apps'
import { MCP_WAIT_MS, McpStaleUndo, McpTools } from '../marketplace/mcp-tools'
import type { RouterCaller } from '../mcp-router/router'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { fromDevice } from './helpers'
import { missingSecrets } from '../marketplace/plugin-keys'
import { approveForAgent } from '../workflow/agent-approval'

export class HostMcpLibrary {
  private _mcpDiscovery!: McpDiscoveryService
  private readonly mcpDrafts = new Map<string, Map<string, ConfiguredMcp>>()
  private readonly mcpInstallCalls = new Map<number, (error: string | null) => void>()
  private nextMcpInstall = 1
  private _mcpTerminal!: McpTerminal
  private appsSeen: { at: number; apps: Promise<McpTerminalApp[]> } | null = null
  private backupKey: Buffer | null = null
  private readonly mcpBackupKeyCalls = new Map<number, (error: string | null) => void>()
  /** Who waits for the library to hold a change, checked as each settings change arrives. */
  private libraryWaiters = new Set<() => boolean>()
  /** The MCP library tools of Kettu's MCP service. */
  private _mcpTools!: McpTools
  /** Built-in Marketplace extension tools (Plugins, Skills, Themes). */
  private _extensionTools!: ExtensionTools

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'externalMcp' | 'market' | 'mcpRouter' | 'plugins' | 'settings' | 'workflows'
    >,
  ) {}

  get mcpDiscovery(): McpDiscoveryService {
    return this._mcpDiscovery
  }

  get mcpTerminal(): McpTerminal {
    return this._mcpTerminal
  }

  get mcpTools(): McpTools {
    return this._mcpTools
  }

  get extensionTools(): ExtensionTools {
    return this._extensionTools
  }

  /** Builds `mcpTools` and `extensionTools`. */
  buildTools(): void {
    this._mcpTools = new McpTools({
      servers: () => this.core.settings.marketplace.mcp,
      insight: (serverId) => this.parts.mcpRouter.mcpInsight(serverId)[0] ?? null,
      lastCheck: (serverId) => this.parts.mcpRouter.lastCheck(serverId),
      check: (server, project) =>
        this.parts.mcpRouter.checkMcpServer(
          server,
          this.parts.mcpRouter.marketKeysOf(server.id),
          project,
        ),
      failedCalls: (serverId, limit) =>
        this.parts.mcpRouter.mcpCalls.list({ serverId, failed: true, limit }),
      logs: (serverId) => this.parts.mcpRouter.mcpLogs().filter((log) => log.serverId === serverId),
      mask: (serverId) => this.parts.mcpRouter.mcpMask(serverId),
      keysSet: (serverId) => this.parts.mcpRouter.keysSet(serverId),
      waitsFor: (server) => missingSecrets(server, this.parts.mcpRouter.marketKeys.get(server.id)),
      agents: () => this.core.agents.statuses(),
      project: async (value) => {
        const found = this.core.projects.find(value)
        if (found) return found.path
        const canonical = await this.core.projects.resolveDirectory(value).catch(() => null)
        return canonical === null ? null : (this.core.projects.find(canonical)?.path ?? null)
      },
      sessionFolder: (sessionId) =>
        this.core.sessions.sessionFolder(sessionId) ?? this.core.sessions.sessionProject(sessionId),
      detectSignIn: (url) => this.parts.mcpRouter.marketConnections.detect(url, {}),
      catalogServer: async (id) => {
        const catalog = await this.parts.market.marketCatalog.catalog(false, true)
        const listed = catalog.sections.flatMap((section) => section.items)
        const found = listed.find((item) => item.id === id)
        if (found) return found
        const search = await this.parts.market.marketCatalog.search(id.split('/').pop() ?? id)
        return search.items.find((item) => item.id === id) ?? null
      },
      put: async (servers) => {
        await this.parts.settings.settingsCall({
          kind: 'change',
          patch: { marketplace: { mcpEdit: { put: servers } } },
        })
      },
      directSwitch: (sessionId) => this.core.sessions.directConfigAccess(sessionId),
      gate: (sessionId, action) => this.core.sessions.gate(sessionId, action),
      recorded: (sessionId, ask, restore) =>
        this.core.sessions.mcpRecorded(sessionId, ask, restore),
      ask: (sessionId, ask) => this.core.sessions.mcpAsked(sessionId, ask, MCP_WAIT_MS),
      settle: (sessionId, entryId, outcome, restore) =>
        this.core.sessions.mcpSettled(sessionId, entryId, outcome, restore),
    })
    this._extensionTools = new ExtensionTools({
      searchCommunity: (query) => this.parts.market.marketCommunity.directory(query),
      getListing: (id) => this.parts.market.marketCommunity.listing(id),
      skillCatalog: async () => {
        const res = await this.parts.market.marketSkills.skills(false, true)
        return { catalog: res.catalog, error: res.error }
      },
      searchMcpCatalog: async (query) => {
        if (query) {
          const res = await this.parts.market.marketCatalog.search(query)
          return { items: res.items, error: res.error }
        }
        const catalog = await this.parts.market.marketCatalog.catalog(false, true)
        const seen = new Set<string>()
        const items = catalog.sections.flatMap((section) =>
          section.items.filter((item) => {
            if (seen.has(item.id)) return false
            seen.add(item.id)
            return true
          }),
        )
        return { items, error: catalog.error }
      },
      mcpServers: () => this.core.settings.marketplace.mcp,
      listPlugins: () => this.parts.plugins.plugins.list(),
      inspectPlugin: (source) => this.parts.plugins.plugins.inspect(source),
      pluginChanges: (token) => this.parts.plugins.plugins.changes(token),
      installPlugin: async (token) => {
        const plugin = await this.parts.plugins.plugins.install(token)
        await this.parts.plugins.pluginScripts.whenReady()
        // A script stopped for crashing runs again once its folder is loaded again.
        if (plugin.contents.script) await this.parts.plugins.pluginHost.enable(plugin.id)
        return this.parts.plugins.plugins.view(plugin.id)
      },
      startPlugin: async (id) => {
        const script = this.parts.plugins.plugins.scripts().find((item) => item.id === id)
        if (!script) return 'no-script'
        const trigger = script.activation[0]
        if (trigger === undefined) return 'no-trigger'
        await this.parts.plugins.pluginHost.activate(id, trigger)
        return 'started'
      },
      pluginLogs: (id) => this.parts.plugins.pluginHost.logs(id),
      pluginView: (id, view, params) => this.parts.plugins.pluginViews.data(id, view, params),
      pluginAction: (id, action) => this.parts.plugins.pluginViews.run(id, action),
      discardPlugin: (token) => this.parts.plugins.plugins.discard(token),
      uninstallPlugin: (id) => this.parts.plugins.plugins.uninstall(id),
      setPluginEnabled: (id, enabled) => this.parts.plugins.pluginNative.setEnabled(id, enabled),
      setPluginToolAgents: (id, agents) => this.parts.plugins.plugins.setToolAgents(id, agents),
      listSkills: () => this.core.settings.marketplace.skills,
      builtinSkills: () => this.parts.market.marketSkills.builtinSkills().skills,
      disabledBuiltinSkills: () => this.core.settings.marketplace.disabledBuiltinSkills ?? [],
      previewLocalSkill: (folder) => this.parts.market.marketSkills.previewLocalSkill(folder),
      releaseLocalSkill: (folder) => this.parts.market.marketSkills.releaseLocal(folder),
      addSkill: (source) => this.parts.market.marketSkills.add(source),
      putSkills: async (skills) => {
        await this.parts.settings.settingsCall({
          kind: 'change',
          patch: { marketplace: { skillsEdit: { put: skills } } },
        })
        await this.parts.market.marketSkills.sync()
      },
      removeSkills: async (ids) => {
        await this.parts.settings.settingsCall({
          kind: 'change',
          patch: { marketplace: { skillsEdit: { remove: ids } } },
        })
        await this.parts.market.marketSkills.sync()
      },
      setDisabledBuiltinSkills: async (names) => {
        await this.parts.settings.settingsCall({
          kind: 'change',
          patch: { marketplace: { disabledBuiltinSkills: names } },
        })
      },
      listThemes: async () => {
        const res = await this.parts.settings.themeCall({ kind: 'list' })
        if (res.kind !== 'list') throw new Error('Unexpected theme list response.')
        return { chosen: res.chosen, themes: res.themes }
      },
      installMarketplaceTheme: async (listingId, use) => {
        const res = await this.parts.settings.themeCall({
          kind: 'installMarketplace',
          listingId,
          use,
        })
        if (res.kind !== 'installMarketplace') {
          throw new Error('Unexpected theme install response.')
        }
        return { result: res.result, chosen: res.chosen }
      },
      removeTheme: async (id) => {
        const res = await this.parts.settings.themeCall({ kind: 'remove', id })
        if (res.kind !== 'remove') throw new Error('Unexpected theme remove response.')
        return res.removed
      },
      setActiveTheme: async (id) => {
        await this.parts.settings.settingsCall({
          kind: 'change',
          patch: { appearance: { colorTheme: id } },
        })
      },
      agents: () => this.core.agents.statuses(),
      directAccess: (sessionId) => this.core.sessions.directConfigAccess(sessionId),
      gate: (sessionId, action) => this.core.sessions.gate(sessionId, action),
      fullAccess: (sessionId) => this.core.sessions.isSessionFullAccess(sessionId),
      isBotWork: (sessionId) => this.core.sessions.isBotWork(sessionId),
      approvePluginWorkflows: (call, workflowIds, version) =>
        approveForAgent(
          {
            library: this.parts.workflows.workflowLibrary,
            record: (sessionId, approved) =>
              this.core.sessions.workflowApproved(sessionId, approved),
          },
          call,
          (entry) => workflowIds.includes(entry.id),
          { version },
        ),
      recorded: (sessionId, ask, outcome, restore) =>
        this.core.sessions.extensionRecorded(sessionId, ask, outcome, restore),
      ask: (sessionId, ask) => this.core.sessions.extensionAsked(sessionId, ask, EXTENSION_WAIT_MS),
      settle: (sessionId, entryId, outcome, restore, install) =>
        this.core.sessions.extensionSettled(sessionId, entryId, outcome, restore, install),
    })
  }

  /** Builds `mcpDiscovery` and `mcpTerminal`. */
  buildTakeover(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const home = os.homedir()
    this._mcpDiscovery = new McpDiscoveryService({
      seen: seenMcpFile(options.userDataPath, log),
      files: () =>
        mcpConfigPaths(
          platform,
          home,
          this.core.agents.mcpDiscoveryAgents(),
          this.core.projects
            .list()
            .filter((project) => project.archivedAt == null)
            .map(({ path }) => path),
          (name, agent) => this.core.env.get(name, agent),
        ),
      library: () => this.core.settings.marketplace.mcp,
      changed: () => {
        this.core.hub.broadcast({ type: 'market.discoveryChanged' })
        void this._mcpTerminal.rows().catch(() => {})
      },
    })
    const settingsUnread = (): boolean => this.core.settings.unread === true
    this._mcpTerminal = new McpTerminal({
      settingsUnread,
      dataPath: options.userDataPath,
      log,
      ledger: terminalLedgerFile(options.userDataPath, log),
      library: () => this.core.settings.marketplace.mcp,
      owners: async () => [
        ...this.core.agents
          .mcpDiscoveryAgents()
          .map(({ id, harness, folder }) => ({ id, harness, app: null, folder })),
        ...(await this.terminalApps()).map((app) => ({
          id: `app:${app}` as const,
          harness: null,
          app,
          folder: null,
        })),
      ],
      files: (target) => {
        const app = terminalApp(target)
        const paths = (
          agents: ReturnType<AgentManager['mcpDiscoveryAgents']>,
          agentOnly: boolean,
        ): McpConfigFile[] =>
          mcpConfigPaths(
            platform,
            home,
            agents,
            [],
            (name, agent) => this.core.env.get(name, agent),
            agentOnly,
          )
        return app
          ? paths([], false).filter((file) => file.app === MCP_TERMINAL_APPS[app] && !file.project)
          : paths(
              this.core.agents.mcpDiscoveryAgents().filter(({ id }) => id === target),
              true,
            )
      },
      claudeSettings: (agentId) => {
        const configured = this.core.env.get('CLAUDE_CONFIG_DIR', agentId)?.trim()
        const folder =
          this.core.agents.configFolder(agentId) ??
          (configured ? path.resolve(home, configured) : path.join(home, '.claude'))
        return path.join(folder, 'settings.json')
      },
      launch: () => {
        const command = this.parts.externalMcp.mcpCommand ?? this.parts.externalMcp.mcpBridge
        return command ? { command, args: ['mcp', 'connect'] } : null
      },
      dataArg: () => bridgeDataArg(platform, home, process.env, options.userDataPath),
      key: () => this.backupKey,
      importOwn: (target, items) => this.importOwnMcp(target, items),
      giveTo: (agentId, serverIds) => this.giveMcpTo(agentId, serverIds),
      changed: () => this.core.hub.broadcast({ type: 'market.discoveryChanged' }),
    })
  }

  /** Undo on the line of an agent's MCP switches: they go back, unless one changed again since. */
  async undoMcp(sessionId: string, entryId: string): Promise<void> {
    const restore = this.core.sessions.mcpChange(sessionId, entryId)
    try {
      await this._mcpTools.undo(restore)
    } catch (error) {
      if (error instanceof McpStaleUndo) {
        this.core.sessions.mcpSettled(sessionId, entryId, { kind: 'done', stale: true })
        throw new HostError('conflict', error.message)
      }
      throw new HostError('unavailable', (error as Error).message)
    }
    this.core.sessions.mcpSettled(sessionId, entryId, { kind: 'done', undone: true })
  }

  /** Undo on an extension install or switch line: reverts unless modified externally since. */
  async undoExtension(sessionId: string, entryId: string): Promise<void> {
    const restore = this.core.sessions.extensionChange(sessionId, entryId)
    try {
      await this._extensionTools.undo(restore)
    } catch (error) {
      if (error instanceof ExtensionStaleUndo) {
        this.core.sessions.extensionSettled(sessionId, entryId, { kind: 'done', stale: true })
        throw new HostError('conflict', error.message)
      }
      throw new HostError('unavailable', (error as Error).message)
    }
    this.core.sessions.extensionSettled(sessionId, entryId, { kind: 'done', undone: true })
  }

  previewMcp(text: string, portId: string): McpDiscoveryRow[] {
    this.mcpDrafts.delete(portId)
    const drafts = new Map(parseMcpPaste(text).map((entry) => [mcpId(), entry]))
    this.mcpDrafts.set(portId, drafts)
    const names = new Set(this.core.settings.marketplace.mcp.map(({ name }) => name))
    return [...drafts].map(([id, { name, spec, secrets }]) => ({
      id,
      name,
      spec,
      sources: [{ id, path: '', name, keys: Object.keys(secrets) }],
      differentKeys: [],
      existing: [],
      isNew: false,
      nameConflict: !MARKET_NAME.test(name) || names.has(name) || isKettuServer(name),
    }))
  }

  async addMcp(choices: McpImportChoice[], portId: string): Promise<string[]> {
    const drafts = this.mcpDrafts.get(portId)
    const selected = new Set<string>()
    const entries = choices.map(({ id, name, agents }) => {
      const draft = drafts?.get(id)
      if (!draft || selected.has(id) || !MARKET_NAME.test(name) || isKettuServer(name)) {
        throw new HostError(
          'invalid_params',
          'Review each MCP server and choose an available name.',
        )
      }
      selected.add(id)
      const server = importedServer('manual:' + mcpId(), draft, name, agents, [])
      delete server.importedFrom
      return { server, secrets: draft.secrets }
    })
    const ids = await this.installMcp(entries)
    if (this.mcpDrafts.get(portId) === drafts) this.mcpDrafts.delete(portId)
    return ids
  }

  async installMcp(entries: PreparedMcpImport[]): Promise<string[]> {
    const callId = this.nextMcpInstall++
    const error = await new Promise<string | null>((resolve) => {
      this.mcpInstallCalls.set(callId, resolve)
      this.options.send({ type: 'host:mcp-install', callId, entries })
    })
    if (error) throw new HostError('unavailable', error)
    for (const { server, secrets, project } of entries) {
      void this.parts.mcpRouter.checkMcpServer(server, new Map(Object.entries(secrets)), project)
    }
    this.core.hub.broadcast({ type: 'market.discoveryChanged' })
    return entries.map(({ server }) => server.id)
  }

  /** A takeover call, its failures told apart: a file that changed, or one Kettu cannot write. */
  async mcpTerminalCall<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof HostError) throw error
      if (error instanceof McpTerminalStale) {
        throw new HostError('conflict', formatMcpTerminalError(error))
      }
      throw new HostError('unavailable', formatMcpTerminalError(error))
    }
  }

  mcpBackupKeyResult(callId: number, error: string | null): void {
    const resolve = this.mcpBackupKeyCalls.get(callId)
    this.mcpBackupKeyCalls.delete(callId)
    resolve?.(error)
  }

  /** Has main make the key store's backup key, which arrives with host:market-keys. */
  async ensureBackupKey(): Promise<void> {
    if (this.backupKey) return
    const callId = this.nextMcpInstall++
    const error = await new Promise<string | null>((resolve) => {
      this.mcpBackupKeyCalls.set(callId, resolve)
      this.options.send({ type: 'host:mcp-backup-key', callId })
    })
    if (error) throw new HostError('unavailable', error)
    if (!this.backupKey) throw new HostError('unavailable', 'The key store sent no backup key')
  }

  /** Settles once the library holds what `done` looks for, or fails after a while. */
  private waitForLibrary(done: () => boolean): Promise<void> {
    if (done()) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.libraryWaiters.delete(check)
        reject(new HostError('unavailable', 'The MCP library did not change in time'))
      }, 15_000)
      const check = (): boolean => {
        if (!done()) return false
        clearTimeout(timer)
        resolve()
        return true
      }
      this.libraryWaiters.add(check)
    })
  }

  /** The apps a takeover can change that are installed, looked for again after a minute. */
  private terminalApps(): Promise<McpTerminalApp[]> {
    const now = Date.now()
    if (!this.appsSeen || now - this.appsSeen.at > 60_000) {
      const { platform } = this.options
      this.appsSeen = {
        at: now,
        apps: installedTerminalApps({
          platform,
          home: this.options.homeDir ?? os.homedir(),
          env: this.core.env.agentEnv(),
          find: (command) =>
            findCommand(command, {
              platform,
              env: this.core.env.agentEnv() as Env,
              isExecutable: (file) => isExecutableFile(file, platform),
            }),
        }),
      }
    }
    return this.appsSeen.apps
  }

  /**
   * A file's own entries into the library, as the import window would: an agent's for it alone,
   * an app's for every agent, as the import window offers them.
   */
  private async importOwnMcp(
    target: McpTerminalTarget,
    items: readonly { source: McpConfigSource; name: string }[],
  ): Promise<void> {
    const discovery = await this._mcpDiscovery.scan()
    const choices: McpImportChoice[] = items.map(({ source, name }) => {
      for (const row of discovery.servers) {
        const found = row.sources.find(
          (item) =>
            item.path === source.path &&
            item.agentId === source.agentId &&
            item.app === source.app &&
            item.name === source.entryName &&
            !item.project,
        )
        if (found) {
          const agents = terminalApp(target) ? ('all' as const) : [target as AgentId]
          return { id: row.id, sourceId: found.id, name, agents }
        }
      }
      throw new McpTerminalStale(`${source.entryName ?? name} changed. Review it again.`)
    })
    const ids = await this.installMcp(this._mcpDiscovery.prepare(choices))
    await this.waitForLibrary(() =>
      ids.every((id) => this.core.settings.marketplace.mcp.some((server) => server.id === id)),
    )
  }

  /** Library servers given to `agentId` too, for the agent's own entries they are. */
  private async giveMcpTo(agentId: AgentId, serverIds: readonly string[]): Promise<void> {
    const put = this.core.settings.marketplace.mcp
      .filter((server) => serverIds.includes(server.id) && server.agents !== 'all')
      .map((server) => ({
        ...server,
        agents: [...new Set([...(server.agents as AgentId[]), agentId])],
      }))
    if (put.length === 0) return
    await this.parts.settings.settingsCall({
      kind: 'change',
      patch: { marketplace: { mcpEdit: { put } } },
    })
    await this.waitForLibrary(() =>
      serverIds.every((id) => {
        const server = this.core.settings.marketplace.mcp.find((item) => item.id === id)
        return !server || serverFor(server, agentId)
      }),
    )
  }

  /**
   * Who a terminal's bridge stands for: the agent it names, while its takeover is on, in the
   * folder it runs in, with the servers that agent gets there. Null answers it with no tools.
   */
  terminalCaller(agent: string | null, cwd: string): RouterCaller | null {
    if (!agent || !isTerminalTarget(agent) || !this._mcpTerminal.isOn(agent)) return null
    const app = terminalApp(agent)
    const folder = path.isAbsolute(cwd) ? path.resolve(cwd) : (this.options.homeDir ?? os.homedir())
    const project = this.core.projects
      .list()
      .map((item) => item.path)
      .filter(
        (item) =>
          folder === item || folder.startsWith(item.endsWith(path.sep) ? item : item + path.sep),
      )
      .sort((a, b) => b.length - a.length)[0]
    const servers = this.core.settings.marketplace.mcp.filter(
      (server) => terminalGets(server, agent) && servedInProject(server.projects, project ?? ''),
    )
    return {
      key: `terminal:${mcpId()}`,
      sessionId: null,
      folder,
      servers: new Set(servers.map((server) => server.id)),
      terminal: app ? { agentId: null, app } : { agentId: agent as AgentId },
    }
  }

  mcpInstallResult(callId: number, error: string | null): void {
    const resolve = this.mcpInstallCalls.get(callId)
    this.mcpInstallCalls.delete(callId)
    resolve?.(error)
  }

  handlers(): HandlersOf<
    | 'market.discoverMcp'
    | 'market.dismissMcpNotice'
    | 'market.importMcp'
    | 'market.mcpTerminal'
    | 'market.mcpTerminalPlan'
    | 'market.mcpTerminalOn'
    | 'market.mcpTerminalOffPlan'
    | 'market.mcpTerminalOff'
    | 'market.mcpTerminalDrift'
    | 'market.mcpTerminalResolve'
    | 'market.mcpTerminalBackups'
    | 'market.mcpTerminalRestore'
    | 'market.previewMcp'
    | 'market.addMcp'
    | 'market.answerMcpChange'
    | 'market.undoMcpChange'
    | 'market.answerExtensionChange'
    | 'market.undoExtensionChange'
  > {
    return {
      'market.discoverMcp': () => this._mcpDiscovery.scan(),
      'market.dismissMcpNotice': ({ id }) => this._mcpDiscovery.dismiss(id),
      'market.importMcp': ({ choices }) => this.installMcp(this._mcpDiscovery.prepare(choices)),
      'market.mcpTerminal': () => this._mcpTerminal.rows(),
      'market.mcpTerminalPlan': async ({ target }) => {
        await this.ensureBackupKey()
        return this.mcpTerminalCall(() => this._mcpTerminal.plan(target))
      },
      'market.mcpTerminalOn': async ({ target, planId }) => {
        await this.ensureBackupKey()
        await this.mcpTerminalCall(() => this._mcpTerminal.turnOn(target, planId))
      },
      'market.mcpTerminalOffPlan': ({ target }) =>
        this.mcpTerminalCall(() => this._mcpTerminal.offPlan(target)),
      'market.mcpTerminalOff': ({ target }) =>
        this.mcpTerminalCall(() => this._mcpTerminal.turnOff(target)),
      'market.mcpTerminalDrift': ({ target }) =>
        this.mcpTerminalCall(() => this._mcpTerminal.drifts(target)),
      'market.mcpTerminalResolve': ({ target, choices }) =>
        this.mcpTerminalCall(() => this._mcpTerminal.resolve(target, choices)),
      'market.mcpTerminalBackups': ({ target }) =>
        this.mcpTerminalCall(() => this._mcpTerminal.backups(target)),
      'market.mcpTerminalRestore': ({ target, backupId }) =>
        this.mcpTerminalCall(() => this._mcpTerminal.restore(target, backupId)),
      'market.previewMcp': ({ text }, { portId }) => this.previewMcp(text, portId),
      'market.addMcp': ({ choices }, { portId }) => this.addMcp(choices, portId),
      'market.answerMcpChange': ({ sessionId, entryId, decision }, { device }) =>
        this.core.sessions.answerMcp(sessionId, entryId, decision, fromDevice(device)),
      'market.undoMcpChange': ({ sessionId, entryId }) => this.undoMcp(sessionId, entryId),
      'market.answerExtensionChange': ({ sessionId, entryId, decision }, { device }) =>
        this.core.sessions.answerExtension(sessionId, entryId, decision, fromDevice(device)),
      'market.undoExtensionChange': ({ sessionId, entryId }) =>
        this.undoExtension(sessionId, entryId),
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.mcpInstallCalls.values()) resolve('The host stopped.')
    this.mcpInstallCalls.clear()
  }

  /** Main's backup key for the MCP library's config backups. */
  backupKeyPushed(sealKey: unknown): void {
    this.backupKey = backupKey(sealKey)
  }

  /** The backup key main sent, if any. */
  heldBackupKey(): Buffer | null {
    return this.backupKey
  }

  /** The library changed: wakes the waiters it now satisfies. */
  libraryChanged(): void {
    for (const waiter of [...this.libraryWaiters]) if (waiter()) this.libraryWaiters.delete(waiter)
  }

  /** A client's port closed: its unsaved drafts go. */
  portClosed(portId: string): void {
    this.mcpDrafts.delete(portId)
  }
}
