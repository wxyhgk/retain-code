// The plugins: their service, their scripts in the plugin host, their hooks, channels, views, refs,
// storage, secrets and remote calls, and the roles and commands they bring.

import { PLUGIN_LOG_BUFFER_LIMIT } from '@shared/plugin-host'
import { parseBotAccountContext } from '@shared/bots'
import { writeLog } from '@shared/log/process-log'
import { channelTrigger, PLUGIN_CHANNEL_EVENT } from '@shared/plugin-channels'
import type { AgentToPluginHost, PluginDeadline } from '@shared/plugin-host'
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
import { createPluginApi, type ColorMode, type PLUGIN_EVENTS } from '../plugin-runtime/functions'
import { PluginHooks } from '../plugin-runtime/hooks'
import { InstalledScripts } from '../plugin-runtime/installed'
import { PluginMemoryBackendDispatcher } from '../plugin-runtime/memory-backend'
import { PluginRefs } from '../plugin-runtime/refs'
import { PluginStorage } from '../plugin-runtime/storage'
import { PluginSyncBackendDispatcher } from '../plugin-runtime/sync-backend'
import { PluginTools } from '../plugin-runtime/tools'
import { PluginViews } from '../plugin-runtime/views'
import type { PluginWebSockets } from '../plugin-runtime/ws'
import { PluginsService } from '../plugins/service'
import { pluginsFile as kettuPluginsFile } from '../plugins/store'
import { PluginThemeIndex } from '../plugins/theme-index'
import { RolesService } from '../roles/service'
import { threadSecrets } from '../sessions/secret-scrub'
import { connectorUrl } from './common'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { createRedactor } from '@shared/log/redact'
import type { Redactor } from '@shared/log/redact'

/** 插件常规远程数据原语调用超时（毫秒）。 */
const PLUGIN_REMOTE_TIMEOUT_MS = 30_000

/** 插件流式文件发送（`remote.inbox.send`）调用超时（毫秒）。 */
const PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS = 120_000

export class HostPlugins {
  /** 插件远程数据原语调用挂起表（`host:plugin-remote-call` ↔ `plugin-remote-result`）。 */
  private readonly pluginRemoteCalls = new Map<number, (answer: PluginRemoteAnswer) => void>()
  private nextPluginRemoteCall = 1
  private lastPluginStateJson = ''
  private enabledPluginIds = new Set<string>()
  /** The secrets the plugins declare, by plugin then key, as main's key store holds them. */
  private pluginSecrets: Record<string, Record<string, string>> = {}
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
  /** The themes the plugins that are on bring, listed where main or the daemon reads them. */
  private _pluginThemes!: PluginThemeIndex
  /** What plugins downloaded with `network.download`, until they hand it to Kettu. */
  private readonly _pluginFiles = new PluginFiles()
  /** The plugin host, which runs the scripts of the installed plugins that are on. */
  private readonly _pluginHost = new PluginHostClient({
    want: (run) => this.options.send({ type: 'host:plugin-host', run }),
    functions: createPluginApi({
      locale: () => this.core.settings.locale,
      colorMode: () => this.colorMode,
      sessions: {
        list: () => this.core.sessions.list(),
        turns: (sessionId, before, limit) =>
          this.core.sessions.historyTurnPage(sessionId, before, limit),
        info: (sessionId) => this.core.sessions.sessionInfo(sessionId),
        summary: (sessionId) => this.core.sessions.summary(sessionId),
        startedBy: (starter) => this.core.sessions.startedBy(starter),
        agents: () => this.core.agents.statuses(),
        defaultAgent: () => this.core.settings.defaultAgent,
        project: (path) => {
          try {
            return this.core.projects.match(path).path
          } catch {
            throw new Error(`${path.slice(0, 200)} is not a project of the user's`)
          }
        },
        start: (pluginId, params) => this.core.sessions.startFromPlugin(pluginId, params),
        send: (pluginId, sessionId, text) =>
          this.core.sessions.sendFromPlugin(pluginId, sessionId, text),
        now: () => Date.now(),
        platform: () => this.options.platform,
      },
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
      transport: (request) => this.parts.web.pluginTransport(request),
      customOrigins: (pluginId) => this.pluginNetworkOrigins(pluginId),
      customTransport: (request) => this.parts.web.pluginCustomTransport(request),
      files: this._pluginFiles,
      binaryTransport: (request) => this.parts.web.pluginBinaryTransport(request),
      customBinaryTransport: (request) => this.parts.web.pluginCustomBinaryTransport(request),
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
      },
      projects: {
        add: (call, input) => this.parts.web.pluginProjectAdds.add(call, input),
      },
    }),
    onStatus: (statuses, dropped = []) => {
      const active = new Set<string>()
      for (const st of statuses) {
        if (st.state === 'active') {
          active.add(st.id)
        } else {
          this.parts.web.pluginWebSockets.closeAll(st.id)
          this._pluginFiles.clear(st.id)
          this.parts.web.pluginProjectAdds.pluginStopped(st.id)
        }
      }
      for (const id of dropped) {
        if (active.has(id)) continue
        this.parts.web.pluginWebSockets.closeAll(id)
        this._pluginFiles.clear(id)
        this.parts.web.pluginProjectAdds.pluginStopped(id)
      }
      // Wait for an in-flight script reload pass to finish before broadcasting so windows never
      // read during the unregister -> register window.
      if (!this._pluginScripts.syncing) {
        this.parts.memory.memory.invalidateOverviewCache()
        this.core.hub.broadcast({ type: 'plugins.changed' })
      }
    },
    log: (level, message) => writeLog(level, 'plugins', message),
    redact: (_pluginId, text) => this.redactPluginLog(text),
  })
  private readonly _pluginScripts = new InstalledScripts(this._pluginHost, (pluginId, error) =>
    writeLog('warn', 'plugins', `Could not unload ${pluginId}: ${(error as Error).message}`),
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
    client: this._readyPluginHost,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** What a plugin's mention sources and links ask of its script, and what it answers. */
  private readonly pluginRefs = new PluginRefs({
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
  private pluginSecretsLoaded = false
  private pluginLogRedactor: Redactor | null = null
  private readonly pendingPluginSecrets = new Map<string, number>()
  /** Kettu's own events as the plugins that name them hear of them. */
  private readonly _pluginHooks = new PluginHooks({
    client: this._pluginHost,
    refs: this.pluginRefs,
    title: (pluginId) => this._plugins.titleOf(pluginId),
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
  private readonly pluginViews = new PluginViews({
    client: this._readyPluginHost,
    views: (pluginId) => this._plugins.views(pluginId),
    actions: (pluginId) => this._plugins.actions(pluginId),
    locale: () => this.core.settings.locale,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** 第三方插件提供的可插拔 E2EE 云同步存储后端调度器。 */
  private readonly pluginSyncBackends = new PluginSyncBackendDispatcher({
    client: this._readyPluginHost,
    syncBackendOf: (pluginId) => this._plugins.syncBackendOf(pluginId),
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Dispatcher for pluggable `memoryBackend` plugins. */
  private readonly _pluginMemoryBackends = new PluginMemoryBackendDispatcher({
    client: this._readyPluginHost,
    memoryBackendOf: (pluginId) => this._plugins.memoryBackendOf(pluginId),
    log: (level, message) => writeLog(level, 'plugins', message),
  })

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'bots' | 'market' | 'memory' | 'remote' | 'service' | 'settings' | 'web' | 'workflows'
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
    this._pluginThemes = new PluginThemeIndex({
      file: path.join(options.userDataPath, PLUGIN_THEMES_FILE),
      resources: () => this._plugins.resources('themes'),
      changed: () => options.send({ type: 'host:plugin-themes' }),
      log: (level, message) => writeLog(level, 'plugins', message),
    })
    this._plugins = new PluginsService({
      userDataPath: options.userDataPath,
      file: kettuPluginsFile(options.userDataPath, log),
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
      count: (id, version, reason) =>
        void this.parts.market.marketCommunity.count(id, version, reason),
      scriptState: (pluginId) =>
        this._pluginHost.status().find((plugin) => plugin.id === pluginId)?.state ?? 'idle',
      secretsSet: (pluginId) => Object.keys(this.pluginSecrets[pluginId] ?? {}),
      removed: (pluginId) => this.pluginRemoved(pluginId),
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
    })
    this._roles = new RolesService({
      userDataPath: options.userDataPath,
      plugins: () => this._plugins.resources('roles'),
      kept: () => ({
        skills: this.core.settings.marketplace.skills,
        mcp: this.core.settings.marketplace.mcp,
      }),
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
    this.pluginEvent('app.colorMode', { colorMode: mode })
  }

  /** Tells every plugin whose script is loaded; one that is not loaded reads the value when it is. */
  pluginEvent(name: (typeof PLUGIN_EVENTS)[number], payload: unknown): void {
    for (const plugin of this._pluginHost.status()) {
      if (plugin.state !== 'active') continue
      this._pluginHost.deliverEvent(plugin.id, name, payload).catch((error: unknown) => {
        writeLog(
          'warn',
          'plugins',
          `Could not tell ${plugin.id} of ${name}: ${(error as Error).message}`,
        )
      })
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
    const currentEnabled = new Set(
      Object.keys(this._plugins.pluginPermissionSnapshot().permissions),
    )
    for (const prevId of this.enabledPluginIds) {
      if (!currentEnabled.has(prevId)) {
        this.options.send({ type: 'host:plugin-tunnels-close', pluginId: prevId })
      }
    }
    this.enabledPluginIds = currentEnabled

    const seq = ++this.pluginSyncSeq
    this.parts.memory.memory.invalidateOverviewCache()
    void this._pluginScripts.sync(this._plugins.scripts()).then(() => {
      if (seq !== this.pluginSyncSeq) return
      this.pushPluginState()
      this.core.hub.broadcast({ type: 'plugins.changed' })
      const nextTools = JSON.stringify(this._plugins.tools())
      if (nextTools !== this.lastPluginTools) {
        this.lastPluginTools = nextTools
        void this.parts.service.artifactService.notifyToolsChanged()
      }
    })
  }

  /** 向主进程上报当前已启用插件的同步后端列表与权限快照（带序列化去重）。 */
  pushPluginState(): void {
    const syncBackends = this._plugins.syncBackends(this.core.settings.locale)
    const { permissions, titles } = this._plugins.pluginPermissionSnapshot()
    const installed = this._plugins.installedFingerprint()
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
  private redactPluginLog(text: string): string {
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
    for (const map of Object.values(this.pluginSecrets)) {
      for (const value of Object.values(map)) {
        if (value) yield value
      }
    }
  }

  /** A removed plugin takes what it kept: its secrets, storage, and active memory routing. */
  private async pluginRemoved(pluginId: string): Promise<void> {
    // Wait for the script unload queued by `syncPluginsChanged()` so the runtime is stopped before
    // `PluginsService` deletes the plugin's folder on disk.
    await this.pluginScripts.whenReady()
    this.pluginStorage.forget(pluginId)
    this._pluginChannels.forget(pluginId)
    this.parts.web.pluginWebSockets.closeAll(pluginId)
    this._pluginFiles.clear(pluginId)
    this._pluginHost.clearLogs(pluginId)
    this.options.send({ type: 'host:plugin-tunnels-close', pluginId })
    await this.parts.memory.memory
      .onPluginUninstalled(pluginId)
      .catch((error: unknown) =>
        writeLog(
          'warn',
          'memory',
          `Could not reset memory routing after removing ${pluginId}: ${(error as Error).message}`,
        ),
      )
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
    if (this._pluginHost.status().find((plugin) => plugin.id === pluginId)?.state !== 'active') {
      return
    }
    const value = secret ? null : this._plugins.settingValue(pluginId, key)
    await this._pluginHost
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
      'plugins.install': async ({ token }) => {
        const plugin = await this._plugins.install(token)
        await this._pluginScripts.whenReady()
        return plugin
      },
      'plugins.discard': ({ token }) => this._plugins.discard(token),
      'plugins.uninstall': async ({ pluginId }) => {
        await this._plugins.uninstall(pluginId)
        await this._pluginScripts.whenReady()
      },
      'plugins.setEnabled': async ({ pluginId, enabled }) => {
        const plugin = await this._plugins.setEnabled(pluginId, enabled)
        await this._pluginScripts.whenReady()
        if (enabled) {
          await this._pluginHost.enable(pluginId)
          return this._plugins.view(pluginId)
        }
        return plugin
      },
      'plugins.setSetting': ({ pluginId, key, value }) =>
        this._plugins.setSetting(pluginId, key, value),
      'plugins.setSecret': ({ pluginId, key, value }) => this.setPluginSecret(pluginId, key, value),
      'plugins.setChannelKinds': ({ pluginId, channel, kinds }) =>
        this._plugins.setChannelKinds(pluginId, channel, kinds),
      'plugins.setToolAgents': ({ pluginId, agents }) =>
        this._plugins.setToolAgents(pluginId, agents),
      'plugins.reload': async ({ pluginId }) => {
        await this._plugins.reload(pluginId)
        await this._pluginScripts.whenReady()
        await this._pluginHost.enable(pluginId)
        return this._plugins.view(pluginId)
      },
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
      'plugins.viewData': ({ pluginId, viewId, params }) =>
        this.pluginViews.data(pluginId, viewId, params ?? {}),
      'plugins.viewAction': ({ pluginId, viewId, params, ...input }) =>
        this.pluginViews.act(pluginId, viewId, params ?? {}, input),
      'plugins.editorPage': ({ pluginId, editorId }) =>
        this._plugins.editorPage(pluginId, editorId),
      'plugins.actionRun': ({ pluginId, actionId }) => this.pluginViews.run(pluginId, actionId),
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
      'roles.listEditable': async () => ({
        roles: await this._roles.listEditable(),
        rolesDir: this._roles.userDir,
      }),
      'roles.save': async (params) => ({ role: await this._roles.save(params) }),
      'roles.delete': async ({ slug }) => {
        await this._roles.delete(slug)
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
        const external = changedIds.filter((id) => !this.pendingPluginSecrets.has(id))
        if (firstLoad) {
          this.parts.memory.memory.invalidateOverviewCache()
          this.core.hub.broadcast({ type: 'plugins.changed' })
        } else if (external.length > 0) {
          for (const id of external) void this._plugins.secretChanged(id)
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
