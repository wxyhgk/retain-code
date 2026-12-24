// The plugins: their service, their scripts in the plugin host, their hooks, channels, views, refs,
// storage, secrets and remote calls, and the roles and commands they bring.

import { PluginActivityStore } from '../plugin-runtime/activity'
import { PluginSystemBridge } from '../plugin-runtime/system-bridge'
import { createPluginControl } from './plugin-control'
import { createPluginData } from './plugin-data'
import { createPluginDomains } from './plugin-domains'
import { createPluginNative } from './plugin-native'
import {
  PLUGIN_LOG_BUFFER_LIMIT,
  type AgentToPluginHost,
  type PluginDeadline,
} from '@shared/plugin-host'
import { parseBotAccountContext } from '@shared/bots'
import { writeLog, logSecrets } from '@shared/log/process-log'
import { channelTrigger, PLUGIN_CHANNEL_EVENT } from '@shared/plugin-channels'
import {
  PLUGIN_REMOTE_MESSAGE_EVENT,
  type PluginRemoteAnswer,
  type PluginRemoteCall,
} from '@shared/plugin-remote'
import type { PluginSyncBackendCall } from '@shared/plugin-sync'
import { PLUGIN_THEMES_FILE } from '@shared/plugin-themes'
import type { InstalledKettuPlugin } from '@shared/plugins'
import type { PortChannel } from '@shared/port-channel'
import { PRODUCT_NAME } from '@shared/product'
import os from 'node:os'
import path from 'node:path'
import { CommandsService } from '../commands/service'
import { HostError } from '../errors'
import { t } from '../i18n'
import { parseMarketKeys } from '../marketplace/servers'
import { PluginChannels } from '../plugin-runtime/channels'
import { PluginHostClient } from '../plugin-runtime/client'
import { PluginFiles } from '../plugin-runtime/files'
import { createPluginApi, type ColorMode } from '../plugin-runtime/functions'
import { PluginHooks } from '../plugin-runtime/hooks'
import { InstalledScripts } from '../plugin-runtime/installed'
import { PluginMemoryBackendDispatcher } from '../plugin-runtime/memory-backend'
import { PluginRefs } from '../plugin-runtime/refs'
import { PluginStorage } from '../plugin-runtime/storage'
import { PluginSyncBackendDispatcher } from '../plugin-runtime/sync-backend'
import { PluginTools } from '../plugin-runtime/tools'
import type { PluginWebSockets } from '../plugin-runtime/ws'
import { PluginsService } from '../plugins/service'
import { pluginsFile as kettuPluginsFile } from '../plugins/store'
import { PluginThemeIndex } from '../plugins/theme-index'
import { RolesService } from '../roles/service'
import { threadSecrets } from '../sessions/secret-scrub'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { createRedactor, type Redactor } from '@shared/log/redact'
import { connectorUrl } from './helpers'
import type { MemoryProvidersConfig } from '@shared/memory'
import { OutboundFiles } from '../plugin-runtime/outbound-files'
import { PluginEventSender } from './plugin-events'
import { WorkspaceWatch } from '../plugin-runtime/workspace-watch'
import { createPluginViews } from './plugin-views'
import { PluginInterface } from './plugin-interface'
import { PluginQuotaSourceDispatcher } from '../plugin-runtime/quota-source'
import { ExternalQuotaRegistry } from '../external-quotas'
import { PluginRecalls, recallsFile } from '../plugins/recalls'
import { findListing } from '../plugins/requirements'
import type { AgentId } from '@shared/thread'
import { type PluginHostParts, optionParts } from './plugin-domains'
import { PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS, PLUGIN_REMOTE_TIMEOUT_MS } from './timings'
import { pluginChoiceHandlers } from './plugin-choices'
import { pluginReportCall } from '../plugins/report'

export class HostPlugins {
  /** 插件远程数据原语调用挂起表（`host:plugin-remote-call` ↔ `plugin-remote-result`）。 */
  private readonly pluginRemoteCalls = new Map<number, (answer: PluginRemoteAnswer) => void>()
  private nextPluginRemoteCall = 1
  private lastPluginStateJson = ''
  private enabledPluginIds = new Set<string>()
  /** The secrets the plugins declare, by plugin then key, as main's key store holds them. */
  pluginSecrets: Record<string, Record<string, string>> = {}

  /**
   * The memory routing an undoable uninstall reset, by plugin: what it was and what the reset left,
   * so Undo can put it back while nothing changed it since.
   */
  readonly heldRouting = new Map<
    string,
    { before: MemoryProvidersConfig; after: MemoryProvidersConfig }
  >()
  /** Plugin secret changes awaiting main's answer: null once the store holds it, else why not. */
  private readonly pluginSecretCalls = new Map<number, (error: string | null) => void>()
  private nextPluginSecretCall = 1
  private _plugins!: PluginsService
  /** Kettu's own slash commands: the plugins' and the user's own. */
  private _commands!: CommandsService
  /** Kettu's own roles: the plugins' and the user's own. */
  private _roles!: RolesService
  /** What each plugin's script keeps for itself, in its own folder. */
  private readonly pluginStorage = new PluginStorage(
    (pluginId) => this._plugins.folderOf(pluginId),
    (level, message) => writeLog(level, 'plugins', message),
  )

  /** The files of the messages plugins are sending now, which `network.upload` reads. */
  readonly outboundFiles = new OutboundFiles()
  /** The themes the plugins that are on bring, listed where main or the daemon reads them. */
  private _pluginThemes!: PluginThemeIndex
  /** What plugins downloaded with `network.download`, until they hand it to Kettu. */
  private readonly _pluginFiles = new PluginFiles()
  /** What each plugin did, as its calls report it. */
  readonly pluginActivity = new PluginActivityStore({
    folder: (pluginId) => this.plugins.folderOf(pluginId),
    clean: (target) => this.redactPluginLog(target),
    log: (level, message) => writeLog(level, 'plugins', message),
  })

  /** Projects, sessions and use as plugins may see them. */
  readonly pluginData = createPluginData(() => ({
    platform: this.options.platform,
    projects: this.core.projects,
    sessions: this.core.sessions,
    usage: this.parts.machine.usage,
    scratch: (folder) => this.core.scratch.contains(folder),
  }))

  /** Sessions as plugins may start and steer them, and what the user set about each plugin. */
  readonly pluginControl = createPluginControl(() => ({
    activity: this.pluginActivity,
    agents: this.core.agents,
    defaultAgent: this.core.settings.defaultAgent,
    optionsOf: (agentId) => this.parts.lightTasks.toolAgentOptions(agentId),
    plugins: this.plugins,
    projects: this.core.projects,
    sessions: this.core.sessions,
    dispatcher: this.parts.remote.dispatcher,
  }))

  /** The parts of Kettu plugins may use, each with what it cleans up when a plugin stops. */
  readonly pluginDomains = createPluginDomains(() => this.pluginParts())

  /** What plugins ask of the system, which main does and answers. */
  readonly pluginSystem = new PluginSystemBridge((message) => this.options.send(message))

  /** The plugin host, which runs the scripts of the installed plugins that are on. */
  private readonly _pluginHost = new PluginHostClient({
    want: (run) => this.options.send({ type: 'host:plugin-host', run }),
    functions: createPluginApi({
      locale: () => this.core.settings.locale,
      colorMode: () => this.colorMode,
      sessions: { ...this.pluginData.sessions, ...this.pluginControl.sessions },
      own: {
        setting: (pluginId, key) => this._plugins.settingValue(pluginId, key),
        secret: (pluginId, key) => this.pluginSecret(pluginId, key),
        storage: this.pluginStorage,
        setStatus: (pluginId, value) => this._plugins.setStatus(pluginId, value),
      },
      channels: {
        answer: (pluginId, request, decision, from) =>
          this._pluginChannels.answer(pluginId, request, decision, from),
      },
      transport: (request) => this.parts.web.pluginNet.text(request),
      customOrigins: (pluginId) => this.pluginNetworkOrigins(pluginId),
      customTransport: (request) => this.parts.web.pluginNet.customText(request),
      isSyncBackend: (pluginId) => this._plugins.syncBackendOf(pluginId) !== null,
      answered: (pluginId, status) => this.pluginSyncBackends.noteAnswer(pluginId, status),
      files: this._pluginFiles,
      outboundFiles: this.outboundFiles,
      binaryTransport: (request) => this.parts.web.pluginNet.binary(request),
      customBinaryTransport: (request) => this.parts.web.pluginNet.customBinary(request),
      ws: new Proxy({} as PluginWebSockets, {
        get: (_, prop) => {
          const target = this.parts.web.pluginWebSockets as unknown as Record<PropertyKey, unknown>
          const val = target[prop]
          return typeof val === 'function' ? val.bind(this.parts.web.pluginWebSockets) : val
        },
      }),
      bots: {
        list: (pluginId, options) =>
          this.parts.bots.bots.channels.handlePluginList(pluginId, options),
        inbound: (pluginId, message) =>
          this.parts.bots.bots.channels.handlePluginInbound(pluginId, message),
        channelStatus: (pluginId, options) =>
          this.parts.bots.bots.channels.handlePluginStatus(pluginId, options),
        credentials: (pluginId, options) =>
          this.parts.bots.bots.channels.handlePluginCredentials(pluginId, options),
      },
      connector: {
        session: async () => {
          const res = await this.parts.remote.botRemoteCall({ kind: 'account_context' })
          const { hostId, accessToken } = parseBotAccountContext(res, os.hostname())
          return {
            signedIn: accessToken !== null,
            connectorUrl: connectorUrl(),
            hostId,
            accessToken,
          }
        },
      },
      remote: {
        call: (pluginId, call) => this.pluginRemoteCall(pluginId, call),
      },
      usage: {
        hostId: () => os.hostname(),
        cachedLimits: (agentId) => this.core.agents.cachedUsageLimits(agentId),
        agentOrder: () => this.core.settings.agentOrder,
        buckets: this.pluginData.buckets,
      },
      providers: {
        list: () => this.parts.providers.providerLibrary.list(),
      },
      quota: {
        hasQuotaSource: (pluginId) => this._plugins.quotaSourceOf(pluginId) !== null,
        onInvalidate: (pluginId) => this.externalQuotas.invalidatePlugin(pluginId),
      },
      projects: {
        add: (call, input) => this.parts.web.pluginProjectAdds.add(call, input),
      },
      projectRefs: this.pluginData.refs,
      domains: this.pluginDomains.calls,
    }),
    activity: { record: (pluginId, fact) => this.pluginActivity.record(pluginId, fact) },
    onStatus: (statuses, dropped = []) => {
      const active = new Set<string>()
      for (const st of statuses) {
        if (st.state === 'active') {
          active.add(st.id)
          this.pluginDomains.loaded(st.id)
        } else {
          this.parts.web.pluginWebSockets.closeAll(st.id)
          this._pluginFiles.clear(st.id)
          this.parts.web.pluginProjectAdds.pluginStopped(st.id)
          this.pluginDomains.stopped(st.id)
        }
      }
      for (const id of dropped) {
        if (active.has(id)) continue
        this.parts.web.pluginWebSockets.closeAll(id)
        this._pluginFiles.clear(id)
        this.parts.web.pluginProjectAdds.pluginStopped(id)
        this.pluginDomains.stopped(id)
      }
      // Wait for an in-flight script reload pass to finish before broadcasting so windows never
      // read during the unregister -> register window.
      if (!this._pluginScripts.syncing) {
        this.parts.memory.memory.invalidateOverviewCache()
        this.externalQuotas?.reconcileSources()
        this.core.hub.broadcast({ type: 'plugins.changed' })
      }
    },
    log: (level, message) => writeLog(level, 'plugins', message),
    redact: (_pluginId, text) => this.redactPluginLog(text),
  })
  private readonly _pluginScripts = new InstalledScripts(this._pluginHost, (pluginId, error) =>
    writeLog('warn', 'plugins', `Could not unload ${pluginId}: ${(error as Error).message}`),
  )
  readonly pluginNative = createPluginNative(
    () => this.pluginParts(),
    this._pluginScripts,
    this.pluginDomains,
  )
  /** Waits for any queued script sync to settle before waking a plugin script. */
  private readonly _readyPluginHost = {
    activate: async (pluginId: string, trigger: string): Promise<void> => {
      await this._pluginScripts.whenReady()
      return this._pluginHost.activate(pluginId, trigger)
    },
    call: (pluginId: string, name: string, args: unknown[]) =>
      this._pluginHost.call(pluginId, name, args),
    hookReply: (pluginId: string, name: string, payload: unknown, deadline?: PluginDeadline) =>
      this._pluginHost.hookReply(pluginId, name, payload, deadline),
  }
  /** The tools of the plugins that are on, which Kettu's MCP service lists. */
  private readonly _pluginTools = new PluginTools({
    installed: () => this._plugins.tools(),
    agentOf: (sessionId) => this.core.sessions.sessionAgent(sessionId),
    holdOf: (sessionId) => this.core.sessions.routineHold(sessionId),
    client: this._readyPluginHost,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** What a plugin's mention sources and links ask of its script, and what it answers. */
  readonly pluginRefs = new PluginRefs({
    client: this._readyPluginHost,
    source: (pluginId) => this._plugins.refSources().find((s) => s.pluginId === pluginId) ?? null,
    permissions: (pluginId) => this._plugins.permissionsOf(pluginId),
    customOrigins: (pluginId) => this._plugins.customOrigins(pluginId),
    images: { resolve: (raw, auth) => this.parts.web.cardImages.resolve(raw, auth) },
    locale: () => this.core.settings.locale,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** The window's color mode, from main; null under the daemon, which has no window. */
  private colorMode: ColorMode | null = null
  private pluginSyncSeq = 0
  private lastPluginTools = ''
  pluginSecretsLoaded = false
  private pluginLogRedactor: Redactor | null = null
  readonly pendingPluginSecrets = new Map<string, number>()

  readonly pluginEvents = new PluginEventSender(this.pluginHost, (level, message) =>
    writeLog(level, 'plugins', message),
  )

  /** Tells plugins which of the lists they read changed. */
  readonly pluginWorkspace = new WorkspaceWatch({
    wanted: () => this.pluginHooks.wants('workspace.changed'),
    tell: (lists) => this.pluginHooks.emit('workspace.changed', null, { lists }),
    fromPlugins: (kind) => this.plugins.resources(kind),
  })
  /** Kettu's own events as the plugins that name them hear of them. */
  private readonly _pluginHooks = new PluginHooks({
    client: this._pluginHost,
    refs: this.pluginRefs,
    infos: this.pluginData.infos,
    ...this.pluginControl.hooks,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Kettu's notices as the channels of plugins hear of them, and the answers relayed from there. */
  private readonly _pluginChannels = new PluginChannels({
    routes: () => this._plugins.channelRoutes(),
    deliver: (pluginId, channel, notice) =>
      this._pluginHooks.tell(pluginId, channelTrigger(channel), PLUGIN_CHANNEL_EVENT, notice),
    relay: (sessionId, requestId, optionId, relay) =>
      this.core.sessions.relayPermission(sessionId, requestId, optionId, relay),
    title: (pluginId) => this._plugins.titleOf(pluginId),
    plain: (kind) =>
      ({
        permission: t('plugins.channelTitle.permission'),
        turnEnded: t('plugins.channelTitle.turnEnded'),
        error: t('plugins.channelTitle.error'),
        routines: t('plugins.channelTitle.routines'),
        planLimits: t('plugins.channelTitle.planLimits'),
      })[kind],
  })
  /** What a plugin's views are asked of its script, and what it answers. */
  readonly pluginViews = createPluginViews(() => this.pluginParts(), {
    client: this.readyPluginHost,
    images: { resolve: (raw, auth) => this.parts.web.cardImages.resolve(raw, auth) },
    inFolder: (folder, sessionId, read) => this.parts.files.filesReadCall(folder, sessionId, read),
  })

  /** What plugins put into the interface, and the clicks they answer. */
  readonly pluginInterface = new PluginInterface(() => this.pluginParts(), this.pluginViews)
  /** 第三方插件提供的可插拔 E2EE 云同步存储后端调度器。 */
  private readonly pluginSyncBackends = new PluginSyncBackendDispatcher({
    client: this._readyPluginHost,
    syncBackendOf: (pluginId) => this._plugins.syncBackendOf(pluginId),
    log: (level, message) => writeLog(level, 'plugins', message),
  })

  /** Dispatcher for pluggable `quotaSource` plugins. */
  readonly pluginQuotaSources = new PluginQuotaSourceDispatcher({
    client: this.readyPluginHost,
    quotaSourceOf: (pluginId) => this.plugins.quotaSourceOf(pluginId, this.core.settings.locale),
    log: (level, message) => writeLog(level, 'plugins', message),
    redact: (text) => this.redactPluginLog(text),
  })

  /** Unified registry for external quota sources (Tier 2 `quotaSource` plugins + HTTP `quotaSpec`). */
  externalQuotas!: ExternalQuotaRegistry
  /** Dispatcher for pluggable `memoryBackend` plugins. */
  private readonly _pluginMemoryBackends = new PluginMemoryBackendDispatcher({
    client: this._readyPluginHost,
    memoryBackendOf: (pluginId) => this._plugins.memoryBackendOf(pluginId),
    log: (level, message) => writeLog(level, 'plugins', message),
  })

  pluginRecalls!: PluginRecalls

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'agents'
      | 'artifacts'
      | 'bots'
      | 'files'
      | 'git'
      | 'lightTasks'
      | 'machine'
      | 'market'
      | 'mcpRouter'
      | 'memory'
      | 'providers'
      | 'remote'
      | 'routines'
      | 'service'
      | 'settings'
      | 'web'
      | 'workflows'
    >,
  ) {}

  get plugins(): PluginsService {
    return this._plugins
  }

  get commands(): CommandsService {
    return this._commands
  }

  get roles(): RolesService {
    return this._roles
  }

  get pluginThemes(): PluginThemeIndex {
    return this._pluginThemes
  }

  get pluginFiles(): PluginFiles {
    return this._pluginFiles
  }

  get pluginHost(): PluginHostClient {
    return this._pluginHost
  }

  get pluginScripts(): InstalledScripts {
    return this._pluginScripts
  }

  get readyPluginHost(): typeof this._readyPluginHost {
    return this._readyPluginHost
  }

  get pluginTools(): PluginTools {
    return this._pluginTools
  }

  get pluginHooks(): PluginHooks {
    return this._pluginHooks
  }

  get pluginChannels(): PluginChannels {
    return this._pluginChannels
  }

  get pluginMemoryBackends(): PluginMemoryBackendDispatcher {
    return this._pluginMemoryBackends
  }

  /** Builds `pluginThemes`, `plugins`, `roles` and `commands`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const { net } = this.core
    this.externalQuotas = new ExternalQuotaRegistry({
      locale: () => this.core.settings.locale,
      pluginQuotaSources: (locale) => this.plugins.quotaSources(locale),
      readPluginQuota: (pluginId, reason, force) =>
        this.pluginQuotaSources.read(pluginId, reason, force),
      listProviders: () => this.parts.providers.providerLibrary.list(),
      providerSecretKey: (providerId) =>
        this.parts.providers.providerLibrary.getSecretKey(providerId),
      fetchFn: this.core.net,
      log: (level, message) => writeLog(level, 'usage', message),
    })
    this.externalQuotas.onChange(() =>
      this.core.hub.broadcast({ type: 'usage.externalQuotasChanged' }),
    )
    this._pluginThemes = new PluginThemeIndex({
      file: path.join(options.userDataPath, PLUGIN_THEMES_FILE),
      resources: () => this._plugins.resources('themes'),
      changed: () => options.send({ type: 'host:plugin-themes' }),
      log: (level, message) => writeLog(level, 'plugins', message),
    })
    this._plugins = new PluginsService({
      userDataPath: options.userDataPath,
      file: kettuPluginsFile(options.userDataPath, log),
      unpacked: this.parts.market.marketSkills.unpacked,
      log,
      appVersion: options.appVersion,
      platform,
      settings: async () => {
        const { marketplace } = (await this.parts.settings.settingsCall({ kind: 'read' })).file
        return { skills: marketplace.skills, servers: marketplace.mcp }
      },
      editSettings: async ({ skills, servers }) => {
        await this.parts.settings.settingsCall({
          kind: 'change',
          plugins: true,
          patch: {
            marketplace: {
              ...(skills ? { skillsEdit: skills } : {}),
              ...(servers ? { mcpEdit: servers } : {}),
            },
          },
        })
      },
      keepSkill: (id, name, files) => this.parts.market.marketSkills.keepFiles(id, name, files),
      workflows: {
        install: (text, origin) => this.parts.workflows.workflowLibrary.installPlugin(text, origin),
        remove: (pluginId, keep) =>
          this.parts.workflows.workflowLibrary.removePlugin(pluginId, keep),
        changed: () => this.parts.workflows.workflowLibrary.pluginChanged(),
      },
      kettu: (id) => this.parts.market.marketCommunity.download(id, 'agent-plugin'),
      listing: (id) => this.parts.market.marketCommunity.listing(id),
      listingNamed: (publisher, name) =>
        findListing((query) => this.parts.market.marketCommunity.directory(query), publisher, name),
      settingTargets: {
        homeDir: options.homeDir ?? os.homedir(),
        platform,
        hasAgent: (id) => this.core.agents.has(id as AgentId),
        hasProvider: (id) => this.parts.providers.providerLibrary.get(id) !== null,
      },
      count: (id, version, reason) =>
        void this.parts.market.marketCommunity.count(id, version, reason),
      page: (pluginId) => this.pluginDomains.page(pluginId),
      scriptState: (pluginId) =>
        this._pluginHost.status().find((plugin) => plugin.id === pluginId)?.state ?? 'idle',
      desktop: options.isDesktopApp === true,
      program: (pluginId) => this.pluginNative.programs.status(pluginId),
      secretsSet: (pluginId) => Object.keys(this.pluginSecrets[pluginId] ?? {}),
      removed: (pluginId, options) => this.pluginRemoved(pluginId, options?.keepSecrets === true),
      purged: (pluginId) => {
        this.heldRouting.delete(pluginId)
        this.clearPluginSecrets(pluginId)
      },
      activeMemoryLayers: (pluginId) => this.parts.memory.memory.activeLayersForPlugin(pluginId),
      settingChanged: async (pluginId, key) => {
        await this.pluginSettingEvent(pluginId, key, false)
        void this.parts.bots.bots.syncChannels()
      },
      autoUpdateSafeExtensions: () => this.core.settings.autoUpdateSafeExtensions !== false,
      changed: () => {
        this.syncPluginsChanged()
        void this._pluginThemes.sync()
        void this.parts.bots.bots.syncChannels()
      },
      fetch: net,
      recalls: { list: () => this.pluginRecalls.list(), fresh: () => this.pluginRecalls.fresh() },
    })
    this.pluginRecalls = new PluginRecalls({
      file: recallsFile(options.userDataPath, log),
      fetch: (etag) => this.parts.market.marketCall({ kind: 'recalls', etag }),
      allowed: () => this.core.settings.marketplaceCatalog !== false,
      apply: (list) => {
        this.applyRecalls()
        options.send({ type: 'host:plugin-recalls', list })
      },
      log,
    })
    this._roles = new RolesService({
      userDataPath: options.userDataPath,
      plugins: () => this._plugins.resources('roles'),
      kept: () => ({
        skills: this.core.settings.marketplace.skills,
        mcp: this.core.settings.marketplace.mcp,
      }),
      changed: () => this.pluginWorkspace.note('roles'),
      log,
    })
    this._commands = new CommandsService({
      userDataPath: options.userDataPath,
      plugins: () => this._plugins.resources('commands'),
      kept: () => ({
        skills: this.core.settings.marketplace.skills,
        mcp: this.core.settings.marketplace.mcp,
      }),
      log,
    })
  }

  /** `host:color-mode`: the window's color mode, from main at start and whenever it changes. */
  setColorMode(mode: ColorMode): void {
    if (this.colorMode === mode) return
    this.colorMode = mode
    this.pluginEvents.toAll('app.colorMode', { colorMode: mode })
  }

  /** What the parts of the plugin API reach of the host. */
  pluginParts(): PluginHostParts {
    return {
      ...optionParts(this.options),
      settings: this.core.settings,
      updateSettings: (next) => this.parts.settings.updateSettings(next),
      agents: this.core.agents,
      agentOptions: this.pluginControl.agentOptions,
      artifacts: this.parts.artifacts.artifacts,
      artifactService: this.parts.service.artifactService,
      bots: this.parts.bots.bots,
      commands: this.commands,
      files: this.parts.files.files,
      git: this.parts.git.git,
      hostFs: this.parts.files.hostFs,
      hub: this.core.hub,
      memory: this.parts.memory.memory,
      native: this.pluginNative.programs,
      pluginHost: this.pluginHost,
      plugins: this.plugins,
      pluginViews: this.pluginViews,
      pluginFrames: this.pluginInterface.frames,
      pluginTools: this.pluginTools,
      projects: this.core.projects,
      projectRefs: this.pluginData.refs,
      providers: this.parts.providers.providerLibrary,
      roles: this.roles,
      routines: this.parts.routines.routines,
      sessions: this.core.sessions,
      sessionInfos: this.pluginData.infos,
      sessionStarts: this.pluginControl.starts,
      tasks: this.parts.workflows.tasks,
      usage: this.parts.machine.usage,
      workflows: this.parts.workflows.workflowLibrary,
      activity: this.pluginActivity,
      ...this.pluginInterface.shown,
      http: (request) => this.parts.web.pluginNet.open(request),
      customOrigins: (pluginId) => this.pluginNetworkOrigins(pluginId),
      downloads: this.pluginFiles,
      secret: (pluginId, key) => this.pluginSecret(pluginId, key),
      light: {
        preferred: () => this.parts.lightTasks.preferredAgent(null),
        candidates: () => this.parts.lightTasks.lightCandidates(null),
        withProvider: (target, run) =>
          this.parts.lightTasks.runLightWithProvider(target, null, null, run),
      },
      providerRemoved: (providerId) => this.parts.providers.providerReferences.removed(providerId),
      agentRemoved: async (agentId) => {
        if (!this.core.agents.has(agentId)) return
        await this.core.agents.removePluginAgent(agentId)
        await this.core.sessions.agentsRemoved([agentId])
      },
      system: this.pluginSystem,
      wake: (pluginId, trigger) => this.readyPluginHost.activate(pluginId, trigger),
      trash: (paths) => this.parts.files.trash(paths),
      tell: (pluginId, event, payload) => this.pluginEvents.to(pluginId, event, payload),
      env: this.core.env,
      processes: this.parts.agents.trees,
      redact: (text) => this.redactPluginLog(text),
      log: (level, message) => writeLog(level, 'plugins', message),
    }
  }

  /** A secret a plugin's script reads; null while it is not set. */
  private pluginSecret(pluginId: string, key: string): string | null {
    if (!this._plugins.declaresSecret(pluginId, key)) {
      throw new Error(t('plugins.noSecret', { key: key.slice(0, 100) }))
    }
    return this.pluginSecrets[pluginId]?.[key] ?? null
  }

  /**
   * Syncs plugin scripts first, then broadcasts `plugins.changed` and notifies live MCP sessions
   * when plugin tools changed so clients never hit an unload/register race window.
   */
  private syncPluginsChanged(): void {
    // 若有插件被禁用或卸载，立即通知远端宿主清理其归属的活跃端口隧道
    const currentEnabled = new Set(Object.keys(this.plugins.pluginPermissionSnapshot().permissions))
    for (const prevId of this.enabledPluginIds) {
      if (!currentEnabled.has(prevId)) {
        this.options.send({ type: 'host:plugin-tunnels-close', pluginId: prevId })
      }
    }
    this.enabledPluginIds = currentEnabled

    const seq = ++this.pluginSyncSeq
    this.parts.memory.memory.invalidateOverviewCache()
    this.parts.mcpRouter.marketKeysChanged()
    this.externalQuotas?.reconcileSources()
    void this.pluginScripts.sync(this.plugins.scripts()).then(() => {
      if (seq !== this.pluginSyncSeq) return
      void this.pluginDomains.listed()
      this.pushPluginState()
      this.core.hub.broadcast({ type: 'plugins.changed' })
      this.core.sessions.toolPluginsChanged(this.pluginHooks.wants('session.beforeTool'))
      const nextTools = JSON.stringify(this.plugins.tools())
      if (nextTools !== this.lastPluginTools) {
        this.lastPluginTools = nextTools
        void this.parts.service.artifactService.notifyToolsChanged()
      }
    })
    // A program that is to end does so at once; one that starts waits for its script.
    this.pluginNative.programs.sync()
  }

  /** 向主进程上报当前已启用插件的同步后端列表与权限快照（带序列化去重）。 */
  pushPluginState(): void {
    const listed = this.plugins.syncBackends(this.core.settings.locale)
    const syncBackends = this.pluginSyncBackends.withRevisions(listed)
    const { permissions, titles } = this.plugins.pluginPermissionSnapshot()
    const installed = this.plugins.installedFingerprint()
    const payload = { syncBackends, permissions, titles, installed }
    const serialized = JSON.stringify(payload)
    if (serialized === this.lastPluginStateJson) return
    this.lastPluginStateJson = serialized
    this.options.send({ type: 'host:plugin-state', ...payload })
  }

  /** Sets or, with null, clears a secret of a plugin in the key store, which main or the daemon keeps. */
  async setPluginSecret(
    pluginId: string,
    key: string,
    value: string | null,
  ): Promise<InstalledKettuPlugin> {
    if (!this._plugins.declaresSecret(pluginId, key)) {
      throw new HostError('invalid_params', t('plugins.noSecret', { key }))
    }
    const before = this.pluginSecrets[pluginId]?.[key] ?? null
    this.pendingPluginSecrets.set(pluginId, (this.pendingPluginSecrets.get(pluginId) ?? 0) + 1)
    try {
      await this.askPluginSecret(pluginId, key, value)
    } finally {
      const left = (this.pendingPluginSecrets.get(pluginId) ?? 1) - 1
      if (left <= 0) this.pendingPluginSecrets.delete(pluginId)
      else this.pendingPluginSecrets.set(pluginId, left)
    }
    if (before !== value) {
      await this.pluginSettingEvent(pluginId, key, true)
      const updated = await this._plugins.secretChanged(pluginId)
      void this.parts.bots.bots.syncChannels()
      if (updated) return updated
    }
    return this._plugins.view(pluginId)
  }

  /**
   * The origins outside its `network:` domains a plugin with `network.custom` may reach: those its
   * URL settings and its Bot channel connections name.
   */
  pluginNetworkOrigins(pluginId: string): string[] {
    return [
      ...new Set([
        ...this._plugins.customOrigins(pluginId),
        ...this.parts.bots.bots.channels.connectionOrigins(pluginId),
      ]),
    ]
  }

  /** Redacts secret values, common credential shapes, and the home directory in plugin logs. */
  redactPluginLog(text: string): string {
    if (!this.pluginLogRedactor) {
      this.pluginLogRedactor = createRedactor({
        home: os.homedir(),
        platform: this.options.platform,
        secrets: () => this.allPluginSecretValues(),
      })
    }
    return this.pluginLogRedactor(text)
  }

  private *allPluginSecretValues(): Iterable<string> {
    yield* logSecrets()
    for (const values of Object.values(this.pluginSecrets)) yield* Object.values(values)
  }

  /** Holds the installed plugins against the recalls, behind whatever else changes them. */
  applyRecalls(): void {
    void this.plugins
      .applyRecalls()
      .catch((error: unknown) =>
        writeLog('error', 'plugins', `Could not apply the recalls: ${(error as Error).message}`),
      )
  }

  /** A removed plugin takes what it kept: its secrets, storage, and active memory routing. */
  private async pluginRemoved(pluginId: string, keepSecrets = false): Promise<void> {
    // Wait for the script unload queued by `syncPluginsChanged()` so the runtime is stopped before
    // `PluginsService` deletes the plugin's folder on disk.
    await this.pluginScripts.whenReady()
    await this.pluginNative.programs.gone(pluginId)
    this.pluginStorage.forget(pluginId)
    await this.pluginActivity.close(pluginId)
    this.pluginChannels.forget(pluginId)
    this.parts.web.pluginWebSockets.closeAll(pluginId)
    this.pluginFiles.clear(pluginId)
    this.pluginHost.clearLogs(pluginId)
    this.options.send({ type: 'host:plugin-tunnels-close', pluginId })
    this.heldRouting.delete(pluginId)
    const before = this.parts.memory.memory.providersConfig()
    await this.parts.memory.memory
      .onPluginUninstalled(pluginId)
      .then((reset) => {
        if (reset && keepSecrets) {
          this.heldRouting.set(pluginId, {
            before,
            after: this.parts.memory.memory.providersConfig(),
          })
        }
      })
      .catch((error: unknown) =>
        writeLog(
          'warn',
          'memory',
          `Could not reset memory routing after removing ${pluginId}: ${(error as Error).message}`,
        ),
      )
    if (!keepSecrets) this.clearPluginSecrets(pluginId)
  }

  /** Clears an uninstalled plugin's secrets from the key store. */
  private clearPluginSecrets(pluginId: string): void {
    if (this.pluginSecrets[pluginId] === undefined) return
    this.askPluginSecret(pluginId, null, null).catch((error: unknown) =>
      writeLog(
        'warn',
        'plugins',
        `Could not clear the secrets of ${pluginId}: ${(error as Error).message}`,
      ),
    )
  }

  async askPluginSecret(pluginId: string, key: string | null, value: string | null): Promise<void> {
    const callId = this.nextPluginSecretCall++
    const error = await new Promise<string | null>((resolve) => {
      this.pluginSecretCalls.set(callId, resolve)
      this.options.send({ type: 'host:plugin-secret', callId, pluginId, key, value })
    })
    if (error !== null) throw new HostError('unavailable', `${t('plugins.secretNotKept')} ${error}`)
  }

  /** `plugin-secret-result`: main's or the daemon's answer to a secret's change. */
  pluginSecretResult(callId: number, error: string | null): void {
    const resolve = this.pluginSecretCalls.get(callId)
    if (!resolve) return
    this.pluginSecretCalls.delete(callId)
    resolve(error)
  }

  /** Tells a plugin whose script is loaded that one of its settings changed; a secret only by key. */
  private async pluginSettingEvent(pluginId: string, key: string, secret: boolean): Promise<void> {
    if (this.pluginSyncBackends.noteSettings(pluginId)) this.pushPluginState()
    await this.pluginDomains.changed(pluginId, 'settings')
    if (this.pluginHost.status().find((plugin) => plugin.id === pluginId)?.state !== 'active') {
      return
    }
    const value = secret ? null : this.plugins.settingValue(pluginId, key)
    await this.pluginHost
      .deliverEvent(pluginId, 'settings.changed', { key, secret, value })
      .catch((error: unknown) =>
        writeLog(
          'warn',
          'plugins',
          `Could not tell ${pluginId} of ${key}: ${(error as Error).message}`,
        ),
      )
  }

  /** `host:sync-backend-call`: 响应主进程发起的第三方插件云同步后端调用并回传结果。 */
  async handleSyncBackendCall(requestId: number, call: PluginSyncBackendCall): Promise<void> {
    const answer = await this.pluginSyncBackends.invoke(call)
    this.options.send({ type: 'host:sync-backend-result', requestId, answer })
  }

  /** 将插件发起的远程数据原语调用转发给主进程（或测试直连回调），并实施超时保护。 */
  pluginRemoteCall(pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer> {
    if (this.options.pluginRemote) {
      return this.options.pluginRemote(pluginId, call)
    }
    const callId = this.nextPluginRemoteCall++
    const timeoutMs =
      call.kind === 'inbox.send' ? PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS : PLUGIN_REMOTE_TIMEOUT_MS
    return new Promise<PluginRemoteAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pluginRemoteCalls.delete(callId)) return
        resolve({
          ok: false,
          code: 'timeout',
          message: `Plugin remote call timed out after ${timeoutMs} ms (${call.kind}).`,
        })
      }, timeoutMs)
      timer.unref?.()
      this.pluginRemoteCalls.set(callId, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      this.options.send({ type: 'host:plugin-remote-call', callId, pluginId, call })
    })
  }

  /** `plugin-remote-result`: 接收主进程返回的插件远程数据原语执行结果。 */
  pluginRemoteResult(callId: number, answer: PluginRemoteAnswer): void {
    const resolve = this.pluginRemoteCalls.get(callId)
    if (!resolve) return
    this.pluginRemoteCalls.delete(callId)
    resolve(answer)
  }

  /** `host:plugin-remote-message`: 将远端同插件发来的 Tier 2 轻量消息按命名空间隔离投递。 */
  deliverPluginRemoteMessage(
    pluginId: string,
    fromHostId: string,
    channel: string,
    payload: unknown,
  ): void {
    if (!this._plugins.on(pluginId)) return
    if (!this._plugins.permissionsOf(pluginId).includes('remote.stream')) return
    this._pluginHooks.tell(pluginId, PLUGIN_REMOTE_MESSAGE_EVENT, PLUGIN_REMOTE_MESSAGE_EVENT, {
      fromHostId,
      channel,
      payload,
    })
  }

  /** `host:plugin-port`: the plugin host is ready and this is its port. */
  connectPluginHost(port: PortChannel<AgentToPluginHost>): void {
    this._pluginHost.attach(port)
  }

  handlers(): HandlersOf<`plugins.${string}` | `commands.${string}` | `roles.${string}`> {
    return {
      'plugins.list': async () => ({ plugins: await this._plugins.list() }),
      'plugins.inspect': ({ source }) => this._plugins.inspect(source),
      'plugins.install': async ({ token, acceptRecall, required }) => {
        const plugin = await this.plugins.install(token, acceptRecall, required)
        await this.pluginScripts.whenReady()
        return plugin
      },
      'plugins.discard': ({ token }) => this._plugins.discard(token),
      'plugins.uninstall': async ({ pluginId, undoable }) => {
        await this.plugins.uninstall(pluginId, { undoable: undoable === true })
        await this.pluginScripts.whenReady()
      },
      'plugins.setSecret': ({ pluginId, key, value }) => this.setPluginSecret(pluginId, key, value),
      'plugins.logs': ({ pluginId }) => ({
        logs: this._pluginHost.logs(pluginId),
        limit: PLUGIN_LOG_BUFFER_LIMIT,
      }),
      'plugins.clearLogs': ({ pluginId }) => {
        this._pluginHost.clearLogs(pluginId)
      },
      'plugins.pendingProjectAdds': () => ({
        asks: this.parts.web.pluginProjectAdds.pendingAsks(),
      }),
      'plugins.answerProjectAdd': ({ requestId, allow }, { portId }) =>
        this.parts.web.pluginProjectAdds.answer(requestId, allow, portId),
      'plugins.checkUpdates': async ({ pluginId }) => {
        const plugins = await this._plugins.checkUpdates(pluginId)
        await this._pluginScripts.whenReady()
        return { plugins }
      },
      'plugins.applyUpdate': async ({ pluginId }) => {
        const plugin = await this._plugins.applyUpdate(pluginId)
        await this._pluginScripts.whenReady()
        return plugin
      },
      'plugins.declineUpdate': ({ pluginId }) => this._plugins.declineUpdate(pluginId),
      'plugins.rollBack': async ({ pluginId }) => {
        const plugin = await this._plugins.rollBack(pluginId)
        await this._pluginScripts.whenReady()
        return plugin
      },
      'plugins.editorPage': ({ pluginId, editorId }) =>
        this._plugins.editorPage(pluginId, editorId),
      'plugins.refs': () => ({ plugins: this._plugins.refSources() }),
      'plugins.mentionSearch': ({ pluginId, source, query }) =>
        this.pluginRefs.search(pluginId, source, query),
      'plugins.linkCard': ({ pluginId, link, url }) => this.pluginRefs.card(pluginId, link, url),
      'plugins.resources': async ({ kind }) => ({ items: await this._plugins.resources(kind) }),
      'plugins.templates': async () => ({
        templates: (await this.parts.service.pluginTemplates.list()).map((template) => ({
          id: template.id,
          pluginId: template.pluginId,
          name: template.id.slice(template.id.indexOf(':') + 1),
          title: template.title,
          summary: template.summary,
          type: template.type,
          files: template.files.map((file) => file.path),
        })),
      }),
      'commands.list': async () => ({ commands: await this._commands.list() }),
      'roles.list': async () => ({ roles: await this._roles.list() }),
      'roles.listEditable': async () => {
        const [roles, occupiedSlugs] = await Promise.all([
          this.roles.listEditable(),
          this.roles.listOccupiedUserSlugs(),
        ])
        return {
          roles,
          rolesDir: this.roles.userDir,
          occupiedSlugs,
        }
      },
      'roles.save': async (params) => ({ role: await this._roles.save(params) }),
      'roles.delete': ({ slug }) => this.roles.delete(slug),
      'plugins.restore': async ({ pluginId }) => {
        const plugin = await this.plugins.restore(pluginId)
        await this.pluginScripts.whenReady()
        const routing = this.heldRouting.get(pluginId)
        this.heldRouting.delete(pluginId)
        if (routing) {
          await this.parts.memory.memory
            .restoreProviders(routing.after, routing.before)
            .catch((error: unknown) =>
              writeLog(
                'warn',
                'memory',
                `Could not put back memory routing for ${pluginId}: ${(error as Error).message}`,
              ),
            )
        }
        return plugin
      },
      ...this.pluginNative.handlers,
      ...pluginChoiceHandlers(this.plugins, this.pluginDomains),
      'plugins.restoreUpdate': ({ pluginId }) => this.plugins.restoreUpdate(pluginId),
      ...this.pluginInterface.handlers,
      'plugins.activity': async ({ pluginId }) => {
        await this.plugins.view(pluginId)
        return { entries: await this.pluginActivity.list(pluginId) }
      },
      'plugins.clearActivity': async ({ pluginId }) => {
        await this.plugins.view(pluginId)
        await this.pluginActivity.clear(pluginId)
      },
      'plugins.report': async ({ pluginId, ...report }) => {
        const [plugin, fingerprint] = await Promise.all([
          this.plugins.view(pluginId),
          this.plugins.fingerprint(pluginId),
        ])
        await this.parts.market.marketCommunity.report(
          pluginReportCall(plugin, fingerprint, report),
        )
      },
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failRemoteCalls(): void {
    for (const resolve of this.pluginRemoteCalls.values()) {
      resolve({
        ok: false,
        code: 'unavailable',
        message: `${PRODUCT_NAME} stopped before the remote host answered.`,
      })
    }
    this.pluginRemoteCalls.clear()
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failSecretCalls(): void {
    for (const resolve of this.pluginSecretCalls.values())
      resolve(`${PRODUCT_NAME} stopped before it answered.`)
    this.pluginSecretCalls.clear()
  }

  /** Whether main has sent the plugins' secrets yet. */
  secretsLoaded(): boolean {
    return this.pluginSecretsLoaded
  }

  /** The secrets main holds for a plugin. */
  secretsOf(pluginId: string): Record<string, string> {
    return this.pluginSecrets[pluginId] ?? {}
  }

  /** Whether main holds a value for a plugin's secret. */
  hasSecret(pluginId: string, key: string): boolean {
    return Boolean(this.pluginSecrets[pluginId]?.[key])
  }

  /** Main's copy of the plugins' secrets. */
  secretsPushed(raw: unknown): void {
    const secrets = parseMarketKeys(raw ?? {})
    if (secrets) {
      const held = Object.fromEntries(
        [...secrets].map(([id, inputs]) => [id, Object.fromEntries(inputs)]),
      )
      const firstLoad = !this.pluginSecretsLoaded
      this.pluginSecretsLoaded = true
      const changedIds = [
        ...new Set([...Object.keys(this.pluginSecrets), ...Object.keys(held)]),
      ].filter(
        (id) => JSON.stringify(this.pluginSecrets[id] ?? {}) !== JSON.stringify(held[id] ?? {}),
      )
      if (changedIds.length > 0) {
        this.pluginSecrets = held
        threadSecrets.setSource(
          'plugins',
          Object.values(held).flatMap((values) => Object.values(values)),
        )
        this.parts.mcpRouter.marketKeysChanged()
        const external = changedIds.filter((id) => !this.pendingPluginSecrets.has(id))
        if (firstLoad) {
          this.parts.memory.memory.invalidateOverviewCache()
          this.core.hub.broadcast({ type: 'plugins.changed' })
        } else if (external.length > 0) {
          for (const id of external) {
            void this.pluginDomains.changed(id, 'settings')
            void this._plugins.secretChanged(id)
          }
        }
      }
    }
  }

  /** Remembers the plugins' tools as they started, to tell later when they change. */
  recordTools(): void {
    this.lastPluginTools = JSON.stringify(this._plugins.tools())
  }

  /** Remembers which plugins are on as they started, to tell later when that changes. */
  recordEnabled(): void {
    this.enabledPluginIds = new Set(
      Object.keys(this._plugins.pluginPermissionSnapshot().permissions),
    )
  }
}
