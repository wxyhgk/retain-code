// The settings tools of Kettu's MCP service and the calls through main or the daemon that read and
// change the settings and themes, and the settings main sends the host.

import { atLimitSettingsChanged } from '../sessions/at-limit'
import type { HostParams } from '@shared/agent-host'
import { harnessOf, isAgentId, takesOptionalPermissionModes, takesStartMode } from '@shared/agents'
import { resolveExternalMcpSettings } from '@shared/external-mcp'
import type {
  SettingFacts,
  SettingsCall,
  SettingsCallAnswer,
  SettingsSnapshot,
  ThemeCall,
  ThemeCallAnswer,
  ThemeCallResult,
} from '@shared/host-control'
import { addLogSecret, writeLog } from '@shared/log/process-log'
import { PRODUCT_NAME } from '@shared/product'
import { piPermissionModesEnabled, type HostSettings, type SettingsPatch } from '@shared/settings'
import { toolId, type SettingId } from '@shared/settings-catalog'
import { type AgentId, MULTI_AGENT_HARNESSES } from '@shared/thread'
import { randomUUID as mcpId } from 'node:crypto'
import os from 'node:os'
import { configFolders } from '../catalog'
import { HostError, invalidParams, notFound } from '../errors'
import { threadSecrets } from '../sessions/secret-scrub'
import { setLocale, tSettings, tSettingsEnglish } from '../i18n'
import {
  SETTINGS_WAIT_MS,
  SettingsTools,
  StaleUndo,
  type LocalFacts,
  type SettingsTarget,
} from '../settings/tools'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { isMemoryToolName } from '../memory/tools'
import { fromDevice } from './helpers'
import { memoryRowPatch } from '../settings/memory-rows'
import { namedModel } from '../turns/model-names'
import { modelOption } from '../workflow/host-agents'
import { shouldExcludeArchivedBotWorkFromSearch } from '@shared/bots'
import { resolveCliAgentsSettings } from '@shared/cli-agents'
import type { MarketSkill } from '@shared/marketplace'
import type {
  RegisterImportConfigDirParams,
  RegisterImportConfigDirResult,
} from '@shared/session-import'
import { realpath, stat } from 'node:fs/promises'
import {
  canonicalizeConfigDir,
  primaryConfigDirFor,
  suggestAgentNameForConfigDir,
} from '../session-import/config-dirs'
import { pluginCatalog } from './plugin-catalog'

/** How long a web page has to say what its browser keeps of the settings. */
const PAGE_SETTINGS_MS = 4_000

export class HostSettingsAccess {
  /** Settings calls awaiting main's or the daemon's answer. */
  readonly settingsCalls = new Map<number, (answer: SettingsCallAnswer) => void>()
  nextSettingsCall = 1
  /** Calls to web pages about what their browser keeps, each answered only by the page asked. */
  private readonly pageCalls = new Map<
    string,
    { portId: string; settle: (answer: HostParams<'settings.pageAnswer'>) => void }
  >()
  /** Theme calls awaiting main's or the daemon's answer. */
  private readonly themeCalls = new Map<number, (answer: ThemeCallAnswer) => void>()
  private nextThemeCall = 1
  /** The settings tools of Kettu's MCP service. */
  private _settingsTools!: SettingsTools

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'agents'
      | 'artifacts'
      | 'bots'
      | 'clients'
      | 'computer'
      | 'externalMcp'
      | 'git'
      | 'lightTasks'
      | 'machine'
      | 'market'
      | 'mcpLibrary'
      | 'mcpRouter'
      | 'memory'
      | 'plugins'
      | 'providers'
      | 'service'
      | 'sessions'
      | 'stores'
      | 'workflows'
    >,
  ) {}

  get settingsTools(): SettingsTools {
    return this._settingsTools
  }

  /** Builds `settingsTools`. */
  build(): void {
    const { options } = this
    const { platform } = options
    this._settingsTools = new SettingsTools({
      platform,
      read: () => this.settingsCall({ kind: 'read' }),
      apply: (patch) => this.settingsCall({ kind: 'change', patch }),
      pluginCeiling: (id, agentId) => this.core.sessions.steering.ceiling(id, agentId, null),
      page: (sessionId, patch) => this.pageSettings(sessionId, patch),
      setPluginSetting: async (pluginId, key, value) => {
        await this.parts.plugins.plugins.setSettingScalar(pluginId, key, value)
      },
      setMemorySetting: async (id, value) => {
        const patch = memoryRowPatch(id, value)
        if (patch) await this.parts.memory.memory.setProviders({ patch })
        this.core.hub.broadcast({ type: 'plugins.changed' })
      },
      local: () => this.settingsLocal(),
      directAccess: (sessionId) => this.core.sessions.directConfigAccess(sessionId),
      gate: (sessionId, action) => this.core.sessions.gate(sessionId, action),
      isBotWork: (sessionId) => this.core.sessions.isBotWork(sessionId),
      secretAccess: (sessionId) => this.core.sessions.secretAccess(sessionId),
      actions: {
        request: (method, params) => this.parts.clients.own(method, params),
        owner: async (method, params) => {
          const answer = await this.parts.providers.settingsCallRaw({
            kind: 'action',
            method,
            params,
          })
          if ('error' in answer) throw new Error(answer.error)
          return answer.answer ?? null
        },
        file: async () => {
          const { file } = await this.settingsCall({ kind: 'read' })
          return { ...file }
        },
        change: (patch) => this.settingsCall({ kind: 'change', patch }),
        model: (agentId, model) => {
          if (!isAgentId(agentId)) return model
          const listed = modelOption(this.parts.lightTasks.toolAgentOptions(agentId))?.choices ?? []
          const values = listed.map((choice) => choice.value)
          return namedModel(values, model) ?? model
        },
      },
      hideSecret: (value) => {
        addLogSecret(value)
        threadSecrets.add(value)
      },
      setSecret: (id, item, value) => this.setSecret(id, item, value),
      readSecret: async (id, item) => {
        const value = await this.readSecret(id, item)
        // It may reach an agent, so this process's log and the threads hide it from now on.
        if (value !== null) {
          addLogSecret(value)
          threadSecrets.add(value)
        }
        return value
      },
      ask: (sessionId, ask) => this.core.sessions.settingsAsked(sessionId, ask, SETTINGS_WAIT_MS),
      recorded: (sessionId, items) => this.core.sessions.settingsRecorded(sessionId, items),
      settle: (sessionId, entryId, outcome) =>
        this.core.sessions.settingsSettled(sessionId, entryId, outcome),
      open: (sessionId, target) => this.openSettings(sessionId, target),
      words: tSettings,
      english: tSettingsEnglish,
    })
  }

  /**
   * Sets or clears a secret the settings tools may change, through the same calls the Settings page
   * makes, which check it again.
   */
  private async setSecret(id: SettingId, item: string, value: string | null): Promise<void> {
    if (value !== null) {
      addLogSecret(value)
      threadSecrets.add(value)
    }
    switch (id) {
      case 'agents.api-key':
        if (value === null) await this.core.agents.clearApiKey(item as AgentId)
        else await this.core.agents.setApiKey(item as AgentId, { key: value })
        return
      case 'plugins.secret': {
        const at = item.indexOf(':')
        await this.parts.plugins.setPluginSecret(item.slice(0, at), item.slice(at + 1), value)
        return
      }
      case 'providers.key':
        if (value === null) await this.parts.providers.providerLibrary.clearKey(item)
        else await this.parts.providers.providerLibrary.setKey(item, value)
        return
      default:
        throw new Error(`${id} is not a secret agents may set.`)
    }
  }

  /** The value of a secret the settings tools may change; null while it is not set. */
  private async readSecret(id: SettingId, item: string): Promise<string | null> {
    switch (id) {
      case 'agents.api-key':
        return this.core.agents.readApiKey(item as AgentId)
      case 'plugins.secret': {
        const at = item.indexOf(':')
        return this.parts.plugins.secretsOf(item.slice(0, at))[item.slice(at + 1)] || null
      }
      case 'providers.key':
        return this.parts.providers.providerLibrary.getSecretKey(item)
      default:
        throw new Error(`${id} is not a secret agents may read.`)
    }
  }

  /** Effective display name of this computer: custom `remote.name` when set, else OS hostname. */
  localHostName(): string {
    return this.core.settings.hostName?.trim() || os.hostname()
  }

  /** `host:settings`: binary overrides, the proxy and background fetch, applied live. */
  async updateSettings(next: HostSettings): Promise<void> {
    const previous = this.core.settings
    const previousHostName = this.localHostName()
    if (JSON.stringify(previous.marketplace.mcp) !== JSON.stringify(next.marketplace.mcp)) {
      // What a server gave can no longer be read once it leaves the library.
      for (const sessionId of this.parts.mcpRouter.sessionMcp.keys())
        this.parts.mcpRouter.toolNamesOf(sessionId)
      this.parts.plugins.pluginWorkspace.note('mcpServers')
    }
    if (previous.defaultAgent !== next.defaultAgent)
      this.parts.plugins.pluginWorkspace.note('agents')
    this.core.settings = next
    if (this.localHostName() !== previousHostName) {
      this.parts.bots.bots.hostNameChanged()
    }
    if ((previous.marketplaceCatalog !== false) !== (next.marketplaceCatalog !== false)) {
      this.parts.market.marketCommunity.clearCache()
      void this.parts.plugins.pluginRecalls.refresh()
    }
    // A skill or server of a recalled plugin that was turned on by itself goes off again.
    if (this.parts.plugins.plugins.anyRecalled()) this.parts.plugins.applyRecalls()
    if (setLocale(next.locale)) {
      this.core.broadcast({ type: 'environment.changed', info: this.core.env.info() })
      this.core.sessions.localeChanged()
      this.parts.plugins.pluginInterface.localeChanged()
      this.parts.plugins.pluginEvents.toAll('app.locale', { locale: next.locale })
      this.parts.plugins.pushPluginState()
    }
    const proxyChanged = JSON.stringify(previous.proxy) !== JSON.stringify(next.proxy)
    const prevOwnUrls =
      previous.ownRelayUrls ?? (previous.ownRelayUrl ? [previous.ownRelayUrl] : [])
    const nextOwnUrls = next.ownRelayUrls ?? (next.ownRelayUrl ? [next.ownRelayUrl] : [])
    const ownRelayChanged = JSON.stringify(prevOwnUrls) !== JSON.stringify(nextOwnUrls)
    if (proxyChanged || ownRelayChanged) {
      if (proxyChanged) this.core.env.setProxy(next.proxy)
      if (ownRelayChanged) this.core.env.setOwnRelayUrls(nextOwnUrls)
      this.parts.git.git?.setEnvironment(this.core.env.agentEnv() as NodeJS.ProcessEnv)
      if (proxyChanged) void this.parts.bots.bots.reconnectChannels()
      void this.parts.providers.protocolBridge.refreshProxy()
    }
    const agentProxiesChanged =
      JSON.stringify(previous.agentProxies ?? {}) !== JSON.stringify(next.agentProxies ?? {})
    const disabledAgentsChanged =
      JSON.stringify(previous.disabledAgents) !== JSON.stringify(next.disabledAgents)
    if (agentProxiesChanged) {
      this.core.env.setAgentProxies(next.agentProxies ?? {})
      void this.parts.providers.protocolBridge.refreshProxy()
    }
    if (proxyChanged || agentProxiesChanged || disabledAgentsChanged) {
      void this.core.proxyHealth.onSettingsChanged().catch(() => {})
    }
    if ((previous.terminalShellPath ?? null) !== (next.terminalShellPath ?? null)) {
      void this.core.env.setTerminalShellPath(next.terminalShellPath ?? null)
    }
    const scratchRootChanged = (previous.scratchRoot ?? null) !== (next.scratchRoot ?? null)
    const scratchSubdirsChanged =
      (previous.scratchSessionSubdirs ?? true) !== (next.scratchSessionSubdirs ?? true)
    if (scratchRootChanged || scratchSubdirsChanged) {
      await this.core.scratch.setCustomRoot(next.scratchRoot ?? null)
      this.core.scratch.setSessionSubdirs(next.scratchSessionSubdirs ?? true)
      await this.core.sessions.dropPreparedScratch()
    }
    if (previous.git.backgroundFetch !== next.git.backgroundFetch) {
      this.parts.git.git?.setBackgroundFetch(next.git.backgroundFetch)
    }
    this.parts.machine.usage.setFromComputer(next.usage.fromComputer)
    void this.parts.machine.usage.setLogOptions(
      next.usage.disabledLogAgents ?? [],
      next.usage.customLogPaths ?? {},
    )
    if (JSON.stringify(previous.computerUse) !== JSON.stringify(next.computerUse)) {
      this.parts.computer.computer?.settingsChanged()
      if (previous.computerUse.enabled !== next.computerUse.enabled) {
        void this.parts.service.artifactService.notifyBuiltinConfigChanged()
        void this.parts.market.ownSkillsChanged()
      }
    }
    if (
      shouldExcludeArchivedBotWorkFromSearch(previous.bots) !==
      shouldExcludeArchivedBotWorkFromSearch(next.bots)
    ) {
      void this.core.sessions.syncSearchIndexExclusions().catch((error: unknown) => {
        this.core.diagnostics.log(
          'warn',
          `Could not update search index exclusions after settings change: ${String(error)}`,
        )
      })
    }
    const prevFolders = configFolders(this.core.catalog, previous)
    const nextFolders = configFolders(this.core.catalog, next)
    this.core.env.setConfigFolders(nextFolders)
    const prevAddedDirs = previous.addedAgents.map((agent) => ({
      id: agent.id,
      configDir: agent.configDir,
    }))
    const nextAddedDirs = next.addedAgents.map((agent) => ({
      id: agent.id,
      configDir: agent.configDir,
    }))
    const agyAddedChanged =
      JSON.stringify(prevAddedDirs.filter((a) => harnessOf(a.id) === 'antigravity')) !==
      JSON.stringify(nextAddedDirs.filter((a) => harnessOf(a.id) === 'antigravity'))
    const foldersChanged = JSON.stringify(prevFolders) !== JSON.stringify(nextFolders)
    const addedChanged = JSON.stringify(prevAddedDirs) !== JSON.stringify(nextAddedDirs)
    if (addedChanged || foldersChanged) {
      const refreshIds = new Set<AgentId>()
      if (agyAddedChanged) refreshIds.add('antigravity')
      for (const id of new Set([
        ...(Object.keys(prevFolders) as AgentId[]),
        ...(Object.keys(nextFolders) as AgentId[]),
      ])) {
        if (JSON.stringify(prevFolders[id]) !== JSON.stringify(nextFolders[id])) {
          refreshIds.add(id)
        }
      }
      void this.parts.machine.usage.syncAddedAgents(
        next.addedAgents.map((agent) => agent.id),
        [...refreshIds],
      )
    }
    this.parts.agents.startModesChanged(previous, next)
    if (piPermissionModesEnabled(previous) !== piPermissionModesEnabled(next)) {
      this.parts.agents.piPermissionModesChanged(piPermissionModesEnabled(next))
    }
    if (JSON.stringify(previous.idleSessions) !== JSON.stringify(next.idleSessions)) {
      this.parts.machine.idleRelease.notify()
    }
    if (
      JSON.stringify(resolveExternalMcpSettings(previous.mcp.kettu.external)) !==
      JSON.stringify(resolveExternalMcpSettings(next.mcp.kettu.external))
    ) {
      await this.parts.externalMcp.syncExternalMcp()
    }
    if (
      resolveCliAgentsSettings(previous.cli?.agents).enabled !==
      resolveCliAgentsSettings(next.cli?.agents).enabled
    ) {
      this.parts.externalMcp.syncCliAgents()
    }
    if (previous.workflow.enabled !== next.workflow.enabled) {
      void this.parts.market.ownSkillsChanged()
    }
    if (previous.workflow.maxWorkingSteps !== next.workflow.maxWorkingSteps) {
      this.parts.workflows.tasks.limitChanged()
    }
    if (
      JSON.stringify(previous.workflow.defaultStepAgent) !==
        JSON.stringify(next.workflow.defaultStepAgent) ||
      JSON.stringify(previous.workflow.customModels) !==
        JSON.stringify(next.workflow.customModels) ||
      JSON.stringify(previous.workflow.customModelTiers) !==
        JSON.stringify(next.workflow.customModelTiers)
    ) {
      this.parts.workflows.tasks.recheck()
    }
    if (atLimitSettingsChanged(previous, next)) {
      this.core.sessions.atLimitSettingChanged()
    }
    if (
      previous.autoResumeAfterUpdate !== next.autoResumeAfterUpdate ||
      previous.autoResumeAfterRestart !== next.autoResumeAfterRestart
    ) {
      this.core.sessions.autoResumeSettingsChanged()
    }
    // A step held for a tool the host lacked may start once it is installed and on.
    if (JSON.stringify(previous.marketplace) !== JSON.stringify(next.marketplace)) {
      this.parts.workflows.tasks.recheck()
    }
    this.parts.mcpRouter.marketKeysChanged(previous.marketplace.mcp)
    if (JSON.stringify(previous.marketplace.mcp) !== JSON.stringify(next.marketplace.mcp)) {
      void this.parts.market.marketBundles.sweep()
      this.parts.mcpLibrary.libraryChanged()
      void this.parts.mcpLibrary.mcpTerminal.sync()
    }
    if (JSON.stringify(previous.marketplace.skills) !== JSON.stringify(next.marketplace.skills)) {
      void this.parts.market.skillsChanged(previous.marketplace.skills)
    }
    if (
      JSON.stringify(previous.marketplace.disabledBuiltinSkills ?? []) !==
      JSON.stringify(next.marketplace.disabledBuiltinSkills ?? [])
    ) {
      void this.parts.service.artifactService.notifyBuiltinConfigChanged()
      void this.parts.market.ownSkillsChanged()
    }
    if (
      JSON.stringify(previous.mcp.kettu.disabledGroups ?? []) !==
        JSON.stringify(next.mcp.kettu.disabledGroups ?? []) ||
      JSON.stringify(previous.mcp.kettu.disabledTools ?? []) !==
        JSON.stringify(next.mcp.kettu.disabledTools ?? [])
    ) {
      void this.parts.service.artifactService.notifyBuiltinConfigChanged()
      void this.parts.market.ownSkillsChanged()
      const prevMemGroup = previous.mcp.kettu.disabledGroups?.includes('memory') === true
      const nextMemGroup = next.mcp.kettu.disabledGroups?.includes('memory') === true
      const prevMemTools = (previous.mcp.kettu.disabledTools ?? []).filter(isMemoryToolName).sort()
      const nextMemTools = (next.mcp.kettu.disabledTools ?? []).filter(isMemoryToolName).sort()
      if (
        prevMemGroup !== nextMemGroup ||
        JSON.stringify(prevMemTools) !== JSON.stringify(nextMemTools)
      ) {
        this.core.sessions.memorySwitched()
        this.parts.bots.bots.markAllBotContextsDirty()
      }
    }
    if (!previous.unread) this.parts.market.countCommunity(previous.marketplace, next.marketplace)
    if (JSON.stringify(previous.webhookRoute) !== JSON.stringify(next.webhookRoute)) {
      this.parts.bots.webhookRouteChanged(next.webhookRoute)
      void this.parts.bots.bots.refreshViews().catch((error: unknown) => {
        writeLog(
          'warn',
          'bots',
          `Could not refresh Bots after webhook route changed: ${String(error)}`,
        )
      })
    }
    const removed = await this.core.agents.settingsChanged(previous, next)
    if (addedChanged || foldersChanged) {
      void this.parts.providers.agentProviders.refreshAddedCodexConfigs().catch(() => {})
    }
    const turnedOff = next.disabledAgents.filter((id) => !previous.disabledAgents.includes(id))
    const gone = [...removed, ...turnedOff]
    if (gone.length > 0) await this.core.sessions.agentsRemoved(gone)
  }

  /** Reads or changes the settings through main or the daemon, which keep the file. */
  settingsCall(call: SettingsCall): Promise<SettingsSnapshot> {
    return this.parts.providers.settingsCallRaw(call).then((answer) => {
      if ('error' in answer) throw new Error(answer.error)
      return answer.result
    })
  }

  readonly saveSkill = (skill: MarketSkill): Promise<SettingsSnapshot> =>
    this.settingsCall({
      kind: 'change',
      patch: { marketplace: { skillsEdit: { put: [skill] } } },
      copies: true,
    })

  /**
   * Registers an isolated CLI config directory on disk as an independent Kettu Agent without
   * reading, decrypting, or copying any credentials. Idempotent if the directory is already owned.
   * Main and the daemon take the folder on this host's word, and a paired device may call this, so
   * only a directory discovery finds by itself passes; any other is added in Settings.
   */
  async registerImportConfigDir(
    params: RegisterImportConfigDirParams,
  ): Promise<RegisterImportConfigDirResult> {
    const { harnessId } = params
    if (!MULTI_AGENT_HARNESSES.includes(harnessId)) {
      throw invalidParams(`Harness "${harnessId}" does not support isolated config directories`)
    }
    const home = this.options.homeDir ?? os.homedir()
    const platform = this.options.platform
    const resolvedDir = await realpath(params.configDir).catch(() => null)
    if (!resolvedDir) {
      throw notFound(`Configuration directory does not exist: ${params.configDir}`)
    }
    const info = await stat(resolvedDir).catch(() => null)
    if (!info?.isDirectory()) {
      throw invalidParams(`Configuration path is not a directory: ${params.configDir}`)
    }

    const wantedKey = await canonicalizeConfigDir(resolvedDir, home, platform)
    await this.core.env.ready()
    const env = this.core.env.agentEnv(harnessId)
    const defaultDir = primaryConfigDirFor(
      harnessId,
      env,
      home,
      platform,
      this.core.settings.agents[harnessId]?.configDir ?? null,
    )
    const defaultKey = await canonicalizeConfigDir(defaultDir, home, platform)
    if (wantedKey === defaultKey) {
      return {
        agentId: harnessId,
        name: this.core.agents.name(harnessId),
        configDir: defaultDir,
        alreadyRegistered: true,
      }
    }
    for (const added of this.core.settings.addedAgents) {
      if (harnessOf(added.id) !== harnessId) continue
      const addedKey = await canonicalizeConfigDir(added.configDir, home, platform)
      if (addedKey === wantedKey) {
        return {
          agentId: added.id,
          name: added.name,
          configDir: added.configDir,
          alreadyRegistered: true,
        }
      }
    }

    if (!(await this.parts.sessions.importDiscovery.findRegistrable(harnessId, resolvedDir))) {
      throw new HostError(
        'restricted',
        `Not an isolated ${harnessId} configuration directory found on this host: ${params.configDir}`,
      )
    }

    const chosenName =
      params.name?.trim() || suggestAgentNameForConfigDir(harnessId, resolvedDir, platform)
    const answer = await this.parts.providers.settingsCallRaw({
      kind: 'addAgent',
      harnessId,
      name: chosenName,
      configDir: resolvedDir,
    })
    if ('error' in answer) {
      throw new HostError('restricted', answer.error)
    }
    const addedId =
      answer.addedAgentId ??
      answer.result.file.addedAgents.find(
        (item) => harnessOf(item.id) === harnessId && item.configDir === resolvedDir,
      )?.id
    if (!addedId) {
      throw new HostError('internal', 'Failed to register isolated configuration directory')
    }
    // Synchronize the new AddedAgent into this host's in-memory settings immediately so follow-up
    // imports in the same flow can address the newly registered agent without waiting on IPC lag.
    if (!this.core.settings.addedAgents.some((item) => item.id === addedId)) {
      const addedRecord = answer.result.file.addedAgents.find((item) => item.id === addedId)
      if (addedRecord) {
        await this.updateSettings({
          ...this.core.settings,
          addedAgents: [...this.core.settings.addedAgents, addedRecord],
        })
      }
    }
    return {
      agentId: addedId,
      name: chosenName,
      configDir: resolvedDir,
      alreadyRegistered: false,
    }
  }

  /** `settings-result`: main's or the daemon's answer to a settings call. */
  settingsResult(callId: number, answer: SettingsCallAnswer): void {
    const resolve = this.settingsCalls.get(callId)
    if (!resolve) return
    this.settingsCalls.delete(callId)
    resolve(answer)
  }

  /** Lists, installs, or undoes themes via main's or the daemon's ThemeStore. */
  themeCall(call: ThemeCall): Promise<ThemeCallResult> {
    const callId = this.nextThemeCall++
    return new Promise<ThemeCallAnswer>((resolve) => {
      this.themeCalls.set(callId, resolve)
      this.options.send({ type: 'host:theme-call', callId, call })
    }).then((answer) => {
      if ('error' in answer) throw new Error(answer.error)
      return answer.result
    })
  }

  /** `theme-result`: main's or the daemon's answer to a theme call. */
  themeResult(callId: number, answer: ThemeCallAnswer): void {
    const resolve = this.themeCalls.get(callId)
    if (!resolve) return
    this.themeCalls.delete(callId)
    resolve(answer)
  }

  /** What the settings tools read of the host itself: its agents and harnesses, and their facts. */
  private async settingsLocal(): Promise<LocalFacts> {
    const statuses = this.core.agents
      .statuses()
      .filter((status) => status.registered !== false && status.uninstalled !== true)
    const facts: SettingFacts = {}
    const modes: Partial<Record<AgentId, { value: string; name: string }[]>> = {}
    for (const status of statuses) {
      const account = status.account
      facts[`agents.account:${status.id}`] =
        account && account.kind !== 'none'
          ? [account.label, account.email].filter(Boolean).join(' · ') || null
          : null
      // Only whether a key is set; its value stays where Kettu keeps it.
      facts[`agents.api-key:${status.id}`] = status.apiKey ? status.apiKey.set : null
      if (
        takesStartMode(status.id) &&
        (!takesOptionalPermissionModes(status.id) || piPermissionModesEnabled(this.core.settings))
      ) {
        const option = this.parts.agents.agentOptions
          .get(status.id)
          ?.config.find((o) => o.category === 'mode' && o.type === 'select' && !!o.choices?.length)
        if (option?.choices) {
          modes[status.id] = option.choices.map((choice) => ({
            value: choice.value,
            name: choice.name,
          }))
        }
      }
    }
    const harnesses = new Map(statuses.map((s) => [s.harnessId, s.harnessName]))
    facts['agents.agents'] = statuses.length
    facts['harnesses.installed'] = harnesses.size
    facts['archived.sessions'] = this.core.sessions.archivedSessionCount()
    facts['memory.enabled'] = this.parts.memory.memory.enabled
    facts['memory.botEnabled'] = this.parts.memory.memory.botEnabled
    const memoryProviders = this.parts.memory.memory.providersConfig()
    facts['memory.defaultBackend'] = memoryProviders.defaultBackend
    facts['memory.layerOverrides.global'] = memoryProviders.layerOverrides?.global ?? null
    facts['memory.layerOverrides.project'] = memoryProviders.layerOverrides?.project ?? null
    facts['memory.layerOverrides.bot'] = memoryProviders.layerOverrides?.bot ?? null
    facts['agents.workflow-suggest'] = this.parts.workflows.workflowLibrary.suggest
    try {
      facts['artifacts.page-permissions'] = (await this.parts.artifacts.consents.list()).length
    } catch {
      // Unread lists go without a count.
    }
    try {
      await this.parts.stores.deviceAccess.ready
      facts['devices.allowed-devices'] = this.parts.stores.deviceAccess.list().length
    } catch {
      // As above.
    }
    const plugins = pluginCatalog(
      await this.parts.plugins.plugins.list(),
      this.core.settings.locale,
      facts,
    )
    const memoryBackends = this.parts.plugins.plugins
      .memoryBackends(this.core.settings.locale)
      .map(({ id, name, layers }) => ({ id, name, layers }))
    // A plugin's provider signs in as its plugin does, so only the others take a key here.
    const providers = this.parts.providers.providerLibrary
      .list()
      .filter((provider) => provider.kind !== 'plugin')
      .map(({ id, name, key }) => {
        // Only whether a key is set; its value stays in the provider library.
        facts[toolId('providers.key', id)] = key.set
        return { id, name }
      })
    return {
      agents: statuses.map((status) => ({
        id: status.id,
        name: status.name,
        harnessId: status.harnessId,
      })),
      harnesses: [...harnesses].map(([id, name]) => ({ id, name })),
      modes,
      plugins,
      memoryBackends,
      providers,
      facts,
    }
  }

  /**
   * open_settings: Settings opens at the row in the desktop windows that show the session, a
   * desktop app connected as a device included; a row of the desktop app's own only in this
   * computer's windows. False when no such window shows it.
   */
  private openSettings(sessionId: string, target: SettingsTarget): boolean {
    const page = this.core.sessions.browserSession(sessionId)
    const candidates = new Set(this.core.sessions.showing(sessionId))
    if (candidates.size === 0 && page && page !== sessionId) {
      for (const portId of this.core.sessions.showing(page)) candidates.add(portId)
    }
    const ports = [...candidates].filter((portId) => {
      if (!this.core.hub.isInteractivePort(portId)) return false
      const device = this.core.hub.deviceOf(portId)
      if (device === null) return true
      return !target.desktop && (device.browser === true || device.pageSettings === true)
    })
    if (ports.length === 0) return false
    this.core.hub.send(ports, {
      type: 'settings.open',
      section: target.section,
      item: target.item,
      row: target.row,
    })
    return true
  }

  /**
   * Asks the web page that shows the session for what its browser keeps of the settings, with
   * `patch` applied first; null when none shows it or, for a read, it does not answer in time.
   */
  private async pageSettings(
    sessionId: string,
    patch: SettingsPatch | null,
  ): Promise<SettingsPatch | null> {
    const portId = this.core.sessions
      .showing(sessionId)
      .findLast((id) => this.core.hub.deviceOf(id)?.pageSettings === true)
    if (portId === undefined) return null
    const callId = mcpId()
    const answer = await new Promise<HostParams<'settings.pageAnswer'> | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), PAGE_SETTINGS_MS)
      this.pageCalls.set(callId, {
        portId,
        settle: (given) => {
          clearTimeout(timer)
          resolve(given)
        },
      })
      this.core.hub.send([portId], { type: 'settings.page', callId, patch })
    })
    this.pageCalls.delete(callId)
    if (answer?.error) throw new Error(answer.error)
    if (patch && !answer) throw new Error(`The ${PRODUCT_NAME} page did not answer.`)
    return answer?.settings ?? null
  }

  /** Undo on a settings line: the rows go back, unless one changed again since. */
  async undoSettings(sessionId: string, entryId: string): Promise<void> {
    const items = this.core.sessions.settingsChange(sessionId, entryId)
    try {
      await this._settingsTools.undo(sessionId, items)
    } catch (error) {
      if (error instanceof StaleUndo) {
        this.core.sessions.settingsSettled(sessionId, entryId, { kind: 'changed', stale: true })
        throw new HostError('conflict', error.message)
      }
      throw new HostError('unavailable', (error as Error).message)
    }
    this.core.sessions.settingsSettled(sessionId, entryId, { kind: 'changed', undone: true })
  }

  handlers(): HandlersOf<`settings.${string}`> {
    return {
      'settings.answerChange': ({ sessionId, entryId, decision }, { device }) =>
        this.core.sessions.answerSettings(sessionId, entryId, decision, fromDevice(device)),
      'settings.undoChange': ({ sessionId, entryId }) => this.undoSettings(sessionId, entryId),
      'settings.pageAnswer': (params, { portId }) => {
        const call = this.pageCalls.get(params.callId)
        if (call?.portId === portId) call.settle(params)
      },
    }
  }
}
