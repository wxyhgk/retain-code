// The model providers: the static library, each agent's provider bindings, and the protocol
// converter that bridges them.

import type { AgentProvidersConfig } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { writeLog } from '@shared/log/process-log'
import { PRODUCT_NAME } from '@shared/product'
import type { ProtocolBridgeStatus } from '@shared/protocol-bridge'
import type { AgentId } from '@shared/thread'
import os from 'node:os'
import path from 'node:path'
import type { Env } from '../../../common/node/find-command'
import {
  ProtocolBridgeInstallError,
  protocolBridgeReason,
  ProtocolBridgeSupervisor,
  type ProtocolBridgeAnswer,
} from '../bridge'
import { providerTerminalBackupsFile, SealedConfigBackups } from '../agent-config/config-backup'
import { ProviderLibrary, type ProviderLibraryService } from '../providers'
import { AgentProviderManager } from '../providers/manager'
import { migrateLegacyAgentApiKeys, type LegacyApiKeyAgent } from '../providers/migration'
import { createHostProviderLibraryPort } from '../providers/port'
import { threadSecrets } from '../sessions/secret-scrub'
import {
  agentProvidersFile,
  type AgentProvidersFile,
  type AgentsFile,
  type JsonFile,
} from '../storage'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { ProviderReferences } from '../providers/references'
import { ProviderModelWatch } from '../providers/model-watch'
import { CodexTerminalCatalogs } from '../providers/codex-terminal-catalog'
import type { SettingsCall, SettingsCallAnswer } from '@shared/host-control'
import { type ProviderPatch, refuseOfPlugin } from '../plugin-runtime/provider-additions'

export class HostProviders {
  /** Protocol converter installs awaiting main's or the daemon's answer. */
  private readonly protocolBridgeCalls = new Map<
    number,
    { progress: (percent: number) => void; settle: (answer: ProtocolBridgeAnswer) => void }
  >()
  private nextProtocolBridgeCall = 1
  private protocolBridgeInstall: Promise<string> | null = null
  protocolBridgeStatus: ProtocolBridgeStatus = { state: 'idle' }
  /** 本机静态模型服务商库（不含自建运行时网关）。 */
  private _providers!: ProviderLibraryService
  private _providerLibrary!: ProviderLibrary
  /** 持久化的各智能体模型服务商绑定与历史迁移标志。 */
  private _agentProvidersStore!: JsonFile<AgentProvidersFile>
  agentProvidersData: AgentProvidersFile = { version: 1, legacyMigrated: false, agents: {} }

  providerReferences!: ProviderReferences

  providerModelWatch!: ProviderModelWatch
  /** 协调智能体服务商绑定、加密终端直写、只读发现与 OpenCode 进程级配置注入。 */
  private _agentProviders!: AgentProviderManager
  private _protocolBridge!: ProtocolBridgeSupervisor

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'mcpLibrary' | 'plugins' | 'routines' | 'secrets' | 'settings'
    >,
  ) {}

  get providers(): ProviderLibraryService {
    return this._providers
  }

  get providerLibrary(): ProviderLibrary {
    return this._providerLibrary
  }

  get agentProvidersStore(): JsonFile<AgentProvidersFile> {
    return this._agentProvidersStore
  }

  get agentProviders(): AgentProviderManager {
    return this._agentProviders
  }

  get protocolBridge(): ProtocolBridgeSupervisor {
    return this._protocolBridge
  }

  /** Builds `providerLibrary`, `providers` and `agentProvidersStore`. */
  buildLibrary(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const { net } = this.core
    this._providerLibrary = new ProviderLibrary({
      userDataPath: options.userDataPath,
      saveSecretKey: (providerId, apiKey, addresses) =>
        this.parts.secrets.askProviderKey(providerId, apiKey, addresses),
      fetch: net,
      userAgent: options.userAgent,
      canUseDownloadService: () => this.core.settings.downloadService,
      log: (level, message) => writeLog(level, 'providers', message),
    })
    this._providers = this._providerLibrary
    this._agentProvidersStore = agentProvidersFile(options.userDataPath, log)
    this._providerLibrary.onChange(() => {
      this.core.agents?.refreshProviderStates()
      this.parts.plugins.externalQuotas?.reconcileSources()
      // The keys the threads hide follow the library, set, cleared or pushed from main.
      const library = this._providerLibrary
      threadSecrets.setSource(
        'providers',
        library.list().flatMap(({ id }) => library.getSecretKey(id) ?? []),
      )
      this.core.hub.broadcast({ type: 'providers.changed' })
    })
    this.providerLibrary.onModelsChecked(() =>
      this.core.hub.broadcast({ type: 'providers.changed' }),
    )
    this.providerModelWatch = new ProviderModelWatch(this.providerLibrary)
  }

  /** Builds `protocolBridge` and `agentProviders`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const home = os.homedir()
    this._protocolBridge = new ProtocolBridgeSupervisor({
      resolveHelper: () =>
        this.installProtocolBridge().catch((error: unknown) => {
          throw new Error(protocolBridgeReason(error))
        }),
      spawnHelper: options.spawnProtocolBridge,
      resolveProxy: async (url, agentId) => {
        try {
          return (await this.core.network.proxyFor(new URL(url), agentId as AgentId | undefined))
            .url
        } catch {
          return null
        }
      },
      log: (level, message) => this.core.diagnostics.log(level, message),
    })
    this._agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (agentId) => (this.core.agents.has(agentId) ? harnessOf(agentId) : null),
        nameOf: (agentId) => this.core.agents.name(agentId),
        envOf: (agentId) => this.core.env.agentEnv(agentId) as Env,
        configDirOf: (agentId) => this.core.agents.configFolder(agentId),
        listAgentIds: () => this.core.agents.ids(),
      },
      persistence: {
        read: (agentId) => this.agentProvidersData.agents[agentId] ?? { bindings: [] },
        write: async (agentId, config) => {
          this.agentProvidersData = {
            ...this.agentProvidersData,
            agents: {
              ...this.agentProvidersData.agents,
              [agentId]: config,
            },
          }
          this._agentProvidersStore.save(this.agentProvidersData)
        },
        readAll: () => ({ ...this.agentProvidersData.agents }),
      },
      platform,
      home,
      port: createHostProviderLibraryPort(this._providers, (listener) =>
        this._providerLibrary.onChange(listener),
      ),
      harnessHomes: path.join(options.userDataPath, 'harness-homes'),
      backups: new SealedConfigBackups({
        folder: path.join(options.userDataPath, 'provider-terminal-backups'),
        ledger: providerTerminalBackupsFile(options.userDataPath, log),
        log,
        key: () => this.parts.mcpLibrary.heldBackupKey(),
        ensureKey: () => this.parts.mcpLibrary.ensureBackupKey(),
      }),
      codexCatalogs: new CodexTerminalCatalogs({
        userDataPath: options.userDataPath,
        platform,
        programOf: (agentId) => this.core.agents.harnessProgram(agentId),
      }),
      bridge: this._protocolBridge,
      log: (level, message) => this.core.diagnostics.log(level, message),
      onChange: (agentId, config) => {
        this.core.agents.officialDisabledChanged(agentId, config.officialDisabled === true)
        this.core.hub.broadcast({ type: 'agentProviders.changed', agentId })
        this.parts.routines.routines?.limitsChanged(agentId)
      },
      onOpenCodeEnvChanged: (agentId) => this.core.agents.agentEnvChanged(agentId).catch(() => {}),
      onTerminalConfigChanged: (agentId, cleared) =>
        this.core.agents.terminalConfigChanged(agentId, cleared).catch(() => {}),
    })
    this.providerReferences = new ProviderReferences({
      providers: () => this.providerLibrary.list(),
      listComplete: () => this.providerLibrary.listComplete,
      trustList: () => this.providerLibrary.trustList(),
      allBound: () =>
        Object.values(this.agentProvidersData.agents).flatMap((config) =>
          (config?.bindings ?? []).map((binding) => binding.providerId),
        ),
      unbind: (providerId) => this.agentProviders.handleProviderRemoved(providerId),
      log: (message) => this.core.diagnostics.log('warn', message),
    })
  }

  /** 将曾使用旧版 API Key 表单的 Claude Code / Codex 平滑迁移至统一静态模型服务商库。 */
  async migrateLegacyApiKeys(remembered: AgentsFile): Promise<void> {
    if (this.agentProvidersData.legacyMigrated) return
    const candidates: LegacyApiKeyAgent[] = []
    for (const agentId of this.core.agents.ids()) {
      const harnessId = harnessOf(agentId)
      if (harnessId !== 'claude-code' && harnessId !== 'codex') continue
      if (remembered.agents[agentId]?.apiKey !== true) continue
      candidates.push({
        agentId,
        harnessId,
        hasLegacyApiKey: true,
        configDir: this.core.agents.configFolder(agentId),
        env: this.core.env.agentEnv(agentId) as Env,
      })
    }
    if (candidates.length === 0) {
      this.agentProvidersData = { ...this.agentProvidersData, legacyMigrated: true }
      this._agentProvidersStore.save(this.agentProvidersData)
      return
    }
    const result = await migrateLegacyAgentApiKeys({
      agents: candidates,
      existingConfigs: this.agentProvidersData.agents,
      port: createHostProviderLibraryPort(this._providers),
      platform: this.options.platform,
      home: this.options.homeDir ?? os.homedir(),
    })
    const nextAgents: Partial<Record<AgentId, AgentProvidersConfig>> = {
      ...this.agentProvidersData.agents,
    }
    for (const item of result.migrated) {
      const prev = nextAgents[item.agentId] ?? { bindings: [] }
      if (!prev.bindings.some((b) => b.providerId === item.providerId)) {
        nextAgents[item.agentId] = {
          bindings: [...prev.bindings, item.binding],
          defaultSelection: prev.defaultSelection ?? {
            kind: 'provider',
            providerId: item.providerId,
            model: item.defaultModel,
          },
          ...(prev.officialDisabled === true ? { officialDisabled: true } : {}),
        }
      }
      this.core.agents.clearLegacyApiKeyFlag(item.agentId)
      this.core.hub.broadcast({ type: 'agentProviders.changed', agentId: item.agentId })
    }
    if (result.errors.length === 0) {
      this.agentProvidersData = {
        ...this.agentProvidersData,
        legacyMigrated: true,
        agents: nextAgents,
      }
    } else {
      this.agentProvidersData = { ...this.agentProvidersData, agents: nextAgents }
      for (const err of result.errors) {
        this.core.diagnostics.log(
          'warn',
          `Legacy API key migration skipped for ${err.agentId}: ${err.message}`,
        )
      }
    }
    this._agentProvidersStore.save(this.agentProvidersData)
  }

  /**
   * The installed protocol converter, downloaded first when missing. One install runs at a time;
   * its progress and outcome reach every window as `protocolBridge.changed`.
   */
  installProtocolBridge(): Promise<string> {
    if (this.protocolBridgeInstall) return this.protocolBridgeInstall
    const progress = (percent: number): void => {
      const next = Math.max(0, Math.min(100, Math.round(percent)))
      const current = this.protocolBridgeStatus
      if (current.state === 'downloading' && current.percent === next) return
      this.setProtocolBridgeStatus({ state: 'downloading', percent: next })
    }
    const run = this.options.ensureProtocolBridge
      ? this.options.ensureProtocolBridge(progress)
      : new Promise<string>((resolve, reject) => {
          const callId = this.nextProtocolBridgeCall++
          this.protocolBridgeCalls.set(callId, {
            progress,
            settle: (answer) => {
              if (answer.path) resolve(answer.path)
              else
                reject(
                  new ProtocolBridgeInstallError(
                    answer.error ?? { code: 'unknown', message: 'No answer from the installer' },
                  ),
                )
            },
          })
          this.options.send({ type: 'host:protocol-bridge', callId })
        })
    const task = run.then(
      (binary) => {
        this.setProtocolBridgeStatus({ state: 'ready' })
        return binary
      },
      (error: unknown) => {
        const failure =
          error instanceof ProtocolBridgeInstallError
            ? error.failure
            : { code: 'unknown' as const, message: (error as Error)?.message ?? String(error) }
        this.core.diagnostics.log(
          'warn',
          `Could not install the protocol converter: ${failure.message}`,
        )
        this.setProtocolBridgeStatus({ state: 'failed', ...failure })
        throw error instanceof ProtocolBridgeInstallError
          ? error
          : new ProtocolBridgeInstallError(failure)
      },
    )
    this.protocolBridgeInstall = task.finally(() => {
      this.protocolBridgeInstall = null
    })
    return this.protocolBridgeInstall
  }

  private setProtocolBridgeStatus(status: ProtocolBridgeStatus): void {
    this.protocolBridgeStatus = status
    this.core.hub.broadcast({ type: 'protocolBridge.changed', status })
  }

  /** `protocol-bridge-progress`: how far main's or the daemon's download has come. */
  protocolBridgeProgress(callId: number, percent: number): void {
    this.protocolBridgeCalls.get(callId)?.progress(percent)
  }

  /** `protocol-bridge-result`: main's or the daemon's installed converter, or why it is not. */
  protocolBridgeResult(callId: number, answer: ProtocolBridgeAnswer): void {
    const call = this.protocolBridgeCalls.get(callId)
    if (!call) return
    this.protocolBridgeCalls.delete(callId)
    call.settle(answer)
  }

  /** Low-level settings call returning the full `SettingsCallAnswer` (including `addedAgentId`). */
  settingsCallRaw(call: SettingsCall): Promise<SettingsCallAnswer> {
    const callId = this.parts.settings.nextSettingsCall++
    return new Promise<SettingsCallAnswer>((resolve) => {
      this.parts.settings.settingsCalls.set(callId, resolve)
      this.options.send({ type: 'host:settings-call', callId, call })
    })
  }

  /** The library, for a change of the user's to this provider. */
  changeable(id: string, patch?: ProviderPatch): ProviderLibraryService {
    refuseOfPlugin(
      id,
      (plugin) => this.parts.plugins.plugins.titleOf(plugin, this.core.settings.locale),
      patch,
    )
    return this.providers
  }

  handlers(): HandlersOf<
    | `providers.${string}`
    | `agentProviders.${string}`
    | `protocolBridge.${string}`
    | `proxy.${string}`
  > {
    return {
      'providers.list': () => this._providers.list(),
      'providers.get': ({ providerId }) => this._providers.get(providerId),
      'providers.presets': (params) => this._providers.presets(params ?? undefined),
      'providers.create': (input) => this._providers.create(input),
      'providers.update': ({ providerId, patch }) =>
        this.changeable(providerId, patch).update(providerId, patch),
      'providers.setKey': ({ providerId, apiKey }) =>
        this.changeable(providerId).setKey(providerId, apiKey),
      'providers.clearKey': ({ providerId }) => this.changeable(providerId).clearKey(providerId),
      'providers.remove': async ({ providerId }) => {
        await this.changeable(providerId).remove(providerId)
        await this.providerReferences.removed(providerId)
      },
      'providers.test': (input) => this._providers.test(input),
      'providers.refreshBalance': ({ providerId }) => this._providers.refreshBalance(providerId),
      'providers.syncModels': ({ providerId }) => this._providers.syncModels(providerId),
      'providers.applyModelSync': (input) => this._providers.applyModelSync(input),
      'providers.refreshModels': (input) => this._providers.refreshModels(input ?? undefined),
      'providers.discover': (input) =>
        input?.agentId
          ? this._agentProviders.discoverForAgent(input.agentId)
          : this._agentProviders.discoverAll(),
      'providers.import': async (input) => {
        const result = await this._agentProviders.importDiscoveredProvider(input)
        this.core.hub.broadcast({ type: 'providers.changed' })
        void this._providers
          .refreshModels({ providerIds: [result.provider.id], force: true })
          .catch(() => {})
        return { provider: result.provider, agentId: input.agentId }
      },
      'agentProviders.listAll': () => ({ ...this.agentProvidersData.agents }),
      'agentProviders.get': ({ agentId }) => this._agentProviders.getConfig(agentId),
      'agentProviders.setSelected': ({ agentId, selections }) =>
        this._agentProviders.setSelectedProviders(agentId, selections),
      'agentProviders.updateBinding': ({ agentId, binding }) =>
        this._agentProviders.updateBinding(agentId, binding),
      'protocolBridge.ensure': () =>
        this.installProtocolBridge().then(
          () => this.protocolBridgeStatus,
          () => this.protocolBridgeStatus,
        ),
      'agentProviders.disconnect': ({ agentId, providerId }) =>
        this._agentProviders.disconnectProvider(agentId, providerId),
      'agentProviders.setDefault': ({ agentId, choice }) =>
        this._agentProviders.setDefaultSelection(agentId, choice),
      'agentProviders.setOfficialDisabled': ({ agentId, disabled }) =>
        this._agentProviders.setOfficialDisabled(agentId, disabled),
      'agentProviders.discover': ({ agentId }) => this._agentProviders.discoverForAgent(agentId),
      'agentProviders.import': async (params) => {
        const result = await this._agentProviders.importDiscoveredProvider(params)
        void this._providers
          .refreshModels({ providerIds: [result.provider.id], force: true })
          .catch(() => {})
        return result
      },
      'proxy.status': () => this.core.proxyHealth.status(),
      'proxy.test': (params) => this.core.proxyHealth.testProxy(params),
      'providers.confirmKey': ({ providerId, endpoints }) =>
        this.providers.confirmKey(providerId, endpoints),
      'providers.refreshBalances': (input) => this.providers.refreshBalances(input ?? undefined),
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const call of this.protocolBridgeCalls.values()) {
      call.settle({ path: null, error: { code: 'unknown', message: `${PRODUCT_NAME} stopped` } })
    }
    this.protocolBridgeCalls.clear()
  }

  /** The agents' provider bindings, as the host read them at its start. */
  agentProvidersLoaded(data: AgentProvidersFile): void {
    this.agentProvidersData = data
  }
}
