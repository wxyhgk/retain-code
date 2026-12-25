// The agent host, assembled: state, agents, sessions, git and the ports. start.ts runs it in
// the utility process or under Node.js; tests run it in-process with fakes for the launcher,
// shell and git.
//
// The work is done by the parts in `host/`, one for each topic; this is what the rest of the
// app sees of them.

import type { MigrationService } from './migration/service'
import type { PluginSystemBridge } from './plugin-runtime/system-bridge'
import type { SyncedChanges } from './sync-changes'
import { reconcileOpenAgentInbox, type AgentInboxStore } from './inbox/store'
import type { DiagnosticsBundle, HostEvent } from '@shared/agent-host'
import type { ArtifactExportFormat } from '@shared/artifact-types'
import type { AttachmentGrant } from '@shared/attachments'
import type { BotRemoteAnswer, BotRemoteCall, BotRemoteEvent } from '@shared/bots'
import type {
  BrowserCallAnswer,
  BrowserCallRequest,
  BrowserOriginAnswer,
  SessionBrowserTab,
} from '@shared/browser'
import type { HostSyncApplyRequest } from '@shared/config-sync-bridge'
import type { ControlOutcome } from '@shared/control'
import type { DeviceCall, DeviceCallAnswer, DeviceLeaseHolder } from '@shared/device-agent'
import type { FileAccessCopiedFile, FileAccessStatus } from '@shared/file-access'
import type {
  ComputerControlAction,
  MainToHost,
  SettingsCallAnswer,
  ThemeCallAnswer,
} from '@shared/host-control'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeEvent } from '@shared/host-dispatch'
import { writeLog } from '@shared/log/process-log'
import type { MarketCallAnswer } from '@shared/market-publish'
import type { AgentToPluginHost } from '@shared/plugin-host'
import type { PluginRemoteAnswer, PluginRemoteCall } from '@shared/plugin-remote'
import type { PluginSyncBackendCall } from '@shared/plugin-sync'
import type { InstalledKettuPlugin } from '@shared/plugins'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { PortGuest } from '@shared/remote/share'
import { piPermissionModesEnabled, type HostSettings } from '@shared/settings'
import type { SshSecretsPush, SshVaultSnapshot } from '@shared/ssh-vault'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AgentTimers } from './agent-timers/manager'
import type { AgentManager } from './agents'
import { readLegacyKettuOwners } from './artifacts/legacy-owners'
import type { ArtifactService } from './artifacts/service'
import type { ArtifactStore } from './artifacts/store'
import type { ArtifactTypes } from './artifacts/types/registry'
import type { Attachments } from './files/attachments'
import type { AutoFixService } from './autofix/service'
import type { BotManager } from './bots/manager'
import type { ProtocolBridgeAnswer, ProtocolBridgeSupervisor } from './bridge'
import { findKept } from './host/kept'
import { clearFlagSettings, flagSettingsFolder } from './claude/flag-settings'
import type { ControlTreeService } from './control-tree/service'
import type { Diagnostics } from './agent-config/diagnostics'
import { consumeFileAccessReopen } from './file-access/reopen'
import type { HostCore } from './host/core'
import { type HostOptions, harnessesFolder } from './host/options'
import { createHostParts, type HostParts } from './host/parts'
import type { MemoryService } from './memory/service'
import type { ColorMode } from './plugin-runtime/functions'
import type { Projects } from './projects/projects'
import type { ProviderLibraryService } from './providers'
import type { AgentProviderManager } from './providers/manager'
import type { RoutinesManager } from './routines/manager'
import type { PortHub } from './rpc'
import type { ScratchFolders } from './projects/scratch'
import type { SessionDispatcher } from './lifecycle/session-dispatcher'
import type { SessionManager } from './sessions'
import type { EnvironmentService } from './system/shell-env'
import type { ThreadStore } from './threads/store'
import { consumeUpdateResume } from './lifecycle/update-resume'
import type { UsageManager } from './usage/manager'
import type { TaskEngine } from './workflow/engine'
import type { WorkflowLibrary } from './workflow/library'
import type { WorkflowSuggestions } from './workflow/suggestions'
import type { ProjectFolderMove, ProjectFolderChangeResult } from '@shared/project-move'
import { beginFolderChange } from './host/folder-change'
import { privateRunsFolder, sweepPrivateRuns } from './providers/private-run'
import { stopLeftoverGateways } from './providers/hermes-gateway'
import { dropAddedWorkspaces } from './bots/own-workspace'

export type { ComputerHostOptions, HostOptions } from './host/options'

/** Whether a path is a directory, without raising when it is not there. */
async function isDirectory(folder: string): Promise<boolean> {
  return (await stat(folder).catch(() => null))?.isDirectory() ?? false
}

/**
 * Kettu used to install harness packages beside its own data, where uninstalling the app could
 * take them along. Moves that folder to the user's home once; a folder on another volume is
 * copied instead.
 */
async function moveHarnessInstalls(
  legacy: string,
  target: string,
  log: (message: string) => void,
): Promise<void> {
  if (!(await isDirectory(legacy)) || (await isDirectory(target))) return
  await mkdir(path.dirname(target), { recursive: true })
  try {
    await rename(legacy, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      log(`Could not move ${legacy} to ${target}: ${(error as Error).message}`)
      return
    }
    try {
      await cp(legacy, target, { recursive: true })
      await rm(legacy, { recursive: true, force: true })
    } catch (copyError) {
      log(`Could not move ${legacy} to ${target}: ${(copyError as Error).message}`)
    }
  }
}

/** Each method is explained where a part implements it. */
export class AgentHost {
  private readonly core: HostCore
  private readonly parts: HostParts

  private constructor(
    options: HostOptions,
    moves: readonly ProjectFolderMove[] = [],
    lastFolderChange: ProjectFolderChangeResult | null = null,
  ) {
    const { core, parts } = createHostParts(options, moves, lastFolderChange)
    this.core = core
    this.parts = parts
  }

  get migration(): MigrationService {
    return this.parts.bots.migration
  }

  get reminders(): HostParts['cards']['reminders'] {
    return this.parts.cards.reminders
  }

  get syncedChanges(): SyncedChanges {
    return this.parts.remote.syncedChanges
  }

  get pluginSystem(): PluginSystemBridge {
    return this.parts.plugins.pluginSystem
  }

  get diagnostics(): Diagnostics {
    return this.core.diagnostics
  }

  get env(): EnvironmentService {
    return this.core.env
  }

  get projects(): Projects {
    return this.core.projects
  }

  get scratch(): ScratchFolders {
    return this.core.scratch
  }

  get agents(): AgentManager {
    return this.core.agents
  }

  get sessions(): SessionManager {
    return this.core.sessions
  }

  get routines(): RoutinesManager {
    return this.parts.routines.routines
  }

  get workflowLibrary(): WorkflowLibrary {
    return this.parts.workflows.workflowLibrary
  }

  get tasks(): TaskEngine {
    return this.parts.workflows.tasks
  }

  get autofix(): AutoFixService {
    return this.parts.workflows.autofix
  }

  get workflowSuggestions(): WorkflowSuggestions {
    return this.parts.workflows.workflowSuggestions
  }

  get attachments(): Attachments {
    return this.parts.files.attachments
  }

  get threads(): ThreadStore | null {
    return this.parts.artifacts.threads
  }

  get usage(): UsageManager {
    return this.parts.machine.usage
  }

  get artifacts(): ArtifactStore {
    return this.parts.artifacts.artifacts
  }

  get artifactService(): ArtifactService {
    return this.parts.service.artifactService
  }

  get memory(): MemoryService {
    return this.parts.memory.memory
  }

  get artifactTypes(): ArtifactTypes {
    return this.parts.artifacts.artifactTypes
  }

  get hub(): PortHub {
    return this.core.hub
  }

  get controlTree(): ControlTreeService {
    return this.parts.control.controlTree
  }

  get bots(): BotManager {
    return this.parts.bots.bots
  }

  get dispatcher(): SessionDispatcher {
    return this.parts.remote.dispatcher
  }

  get agentInbox(): AgentInboxStore {
    return this.parts.cards.agentInbox
  }

  get agentTimers(): AgentTimers {
    return this.parts.routines.agentTimers
  }

  get providers(): ProviderLibraryService {
    return this.parts.providers.providers
  }

  get agentProviders(): AgentProviderManager {
    return this.parts.providers.agentProviders
  }

  get protocolBridge(): ProtocolBridgeSupervisor {
    return this.parts.providers.protocolBridge
  }

  /** Loads the state, answers `host:ready`, and resolves the environment in the background. */
  static async start(given: HostOptions): Promise<AgentHost> {
    const { options: changed, moves, last } = await beginFolderChange(given)
    const { keeper, left } = await findKept(changed)
    const options = { ...changed, keeper }
    await moveHarnessInstalls(
      path.join(options.userDataPath, 'agents'),
      harnessesFolder(options),
      (message) => writeLog('warn', 'host', message),
    )
    // Before any agent starts: what a run before this one left is no process's any more.
    await clearFlagSettings(
      flagSettingsFolder(options.userDataPath),
      new Set(left.flatMap((agent) => agent.files)),
    ).catch((error: unknown) =>
      writeLog('warn', 'host', `Could not clear Claude Code's settings files: ${String(error)}`),
    )
    // Likewise the files of a session on a model provider, which hold its endpoint and headers.
    // A daemon such a session left running reads its folder, so it is stopped first.
    const runsFolder = privateRunsFolder(options.userDataPath)
    await stopLeftoverGateways(runsFolder, {
      platform: options.platform,
      log: (level, message) => writeLog(level, 'host', message),
    }).catch((error: unknown) =>
      writeLog(
        'warn',
        'host',
        `Could not stop the daemons of sessions on model providers: ${String(error)}`,
      ),
    )
    await sweepPrivateRuns(runsFolder).catch((error: unknown) =>
      writeLog(
        'warn',
        'host',
        `Could not clear the files of sessions on model providers: ${String(error)}`,
      ),
    )
    const host = new AgentHost(options, moves, last)
    options.onCreated?.(host)
    const [
      ,
      ,
      ,
      remembered,
      updates,
      listing,
      manifest,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      pendingUpdateResume,
      ,
      loadedAgentProviders,
    ] = await Promise.all([
      host.core.scratch.ready(),
      host.core.projects.load(),
      host.core.sessions.load(),
      host.parts.agents.remembered.load(),
      host.parts.agents.updates.load(),
      host.parts.agents.registryListing.load(),
      host.parts.agents.harnessManifest.load(),
      host.parts.agents.trees.load(),
      host.parts.agents.agentOptions.load(),
      host.parts.agents.preparedRecords.load(),
      host.parts.mcpRouter.mcpAnswers.load(),
      host.parts.mcpRouter.mcpToolChanges.load(),
      host.parts.externalMcp.findBridge(options.mcpBridgePath ?? null),
      host.parts.files.attachments.load(),
      host.parts.service.artifactService.start(),
      host.parts.routines.routines.load(),
      host.parts.memory.memory.load(),
      host.parts.workflows.workflowLibrary.load(),
      host.parts.plugins.plugins.load(),
      host.parts.workflows.workflowSuggestions.load(),
      // Atomically consume update-resume.json before host:ready so a crash or restart can never
      // trigger post-update recovery more than once.
      consumeUpdateResume(options.userDataPath, {
        log: (level, message) => writeLog(level, 'host', message),
      }),
      host.parts.providers.providerLibrary.load(),
      host.parts.providers.agentProvidersStore.load(),
      host.parts.cards.agentInbox.load(),
      host.parts.control.miniApps.load(),
    ])
    host.parts.surfaces.sessionsLoaded = true
    const { userDataPath, platform } = options
    await dropAddedWorkspaces(host.core.projects, host.core.sessions, userDataPath, platform)
    host.parts.providers.agentProvidersLoaded(loadedAgentProviders)
    await host.parts.routines.agentTimers.load()
    // Before anything starts a session, so the agents plugins added are there.
    const startedUp = Promise.withResolvers<void>()
    await host.parts.plugins.pluginDomains.start(startedUp.promise)
    // Push initial archived bot_work exclusions before the deferred search indexer starts.
    void host.core.sessions.syncSearchIndexExclusions().catch((error: unknown) => {
      writeLog('warn', 'host', `Could not sync initial search index exclusions: ${String(error)}`)
    })
    // Strip any stale cached Pi permission mode from agent-options.json when the opt-in toggle is off.
    if (!piPermissionModesEnabled(host.core.settings)) {
      host.parts.agents.agentOptions.dropModeOption('pi')
    }
    // Mark sessions interrupted by the preceding update, restart, or crash before `host:ready`
    // so every client sees them immediately; update-interrupted sessions auto-resume below when
    // enabled once worktree and agent detection finish.
    const interruptedIds = await host.core.sessions
      .reconcileInterruptedOnStartup(pendingUpdateResume)
      .catch((error: unknown) => {
        writeLog('warn', 'host', `Could not reconcile interrupted sessions: ${String(error)}`)
        return [] as string[]
      })
    if (interruptedIds.length > 0) {
      writeLog('info', 'host', `Flagged ${interruptedIds.length} interrupted session(s) on startup`)
    }
    const pendingFileAccessReopen = await consumeFileAccessReopen(options.userDataPath, {
      log: (level, message) => writeLog(level, 'host', message),
    }).catch(() => null)
    const fileAccessReopenGranted =
      pendingFileAccessReopen && options.platform === 'darwin'
        ? (await host.parts.fileAccess.probeFileAccess().catch(() => 'unknown' as const)) ===
          'granted'
        : false
    // After sessions and plugins have loaded, so persisted handoff recovery can write back to
    // source threads and Bot channel plugins are already registered.
    await host.parts.bots.bots.load()
    // After sessions have loaded, so persisted cross-host dispatch tracking can reconcile and report back.
    await host.parts.remote.dispatcher.load()
    // After the sessions, whose step sessions it messages when it resumes. Defer remote IPC until
    // after `host:ready` so slow or unreachable paired hosts can never block host startup.
    await host.parts.workflows.tasks.load({ deferRemote: true })
    // Before `host:ready`, so no item whose session, task or failure is settled stays stuck open.
    reconcileOpenAgentInbox(host.parts.cards.agentInbox, {
      hasSession: (sessionId) => host.core.sessions.has(sessionId),
      isUnreadable: (sessionId) => host.core.sessions.isUnreadable(sessionId),
      sessionSummary: (sessionId) => host.core.sessions.summary(sessionId),
      tasksById: host.parts.artifacts.threads
        ? new Map(host.parts.workflows.tasks.list().map((task) => [task.id, task]))
        : null,
    })
    await host.parts.cards.reminders.store.load()
    await host.parts.workflows.autofix.load()
    // After the tasks, whose drafts keep their texts.
    await host.parts.workflows.workflowSuggestions.sweep()
    host.core.agents.restore(remembered)
    host.core.agents.restoreRegistry(listing)
    host.core.agents.restoreManifest(manifest)
    host.core.agents.restoreUpdates(updates)
    // 在发送 host:ready 前完成一次性旧版 API Key 迁移与 OpenCode 注入缓存预热，杜绝与首个 sessions.prepare 竞态。
    await host.parts.providers.migrateLegacyApiKeys(remembered).catch((error: unknown) => {
      writeLog('warn', 'providers', `旧版 API Key 迁移失败: ${(error as Error).message}`)
    })
    await host.parts.providers.providerReferences.start()
    host.core.agents.refreshProviderStates()
    const notReady = (what: string) => (error: unknown) =>
      writeLog('warn', 'providers', `${what}: ${(error as Error).message}`)
    await host.parts.providers.agentProviders
      .refreshOpenCodeCache(false)
      .catch(notReady('初始化 OpenCode 服务商注入缓存失败'))
    // Not waited for, as it looks for Codex; a session on such an agent waits for its own.
    void host.parts.providers.agentProviders
      .refreshAddedCodexConfigs()
      .catch(notReady('Codex configurations'))
    host.parts.routines.routines.start()
    void host.parts.market.marketSkills.sync()
    void host.parts.market.skillUsage.syncInstalled(host.core.settings.marketplace.skills)
    // Read before the first script or program of a plugin starts, so that what it names stays off.
    await host.parts.plugins.pluginRecalls.read()
    await host.parts.plugins.plugins.holdRecalled().catch((error: unknown) => {
      writeLog('error', 'plugins', `Could not hold back plugins: ${(error as Error).message}`)
    })
    host.parts.plugins.plugins.start()
    host.parts.plugins.applyRecalls()
    host.parts.plugins.pluginRecalls.start()
    host.parts.plugins.recordTools()
    await host.parts.plugins.pluginScripts.sync(host.parts.plugins.plugins.scripts())
    host.parts.plugins.recordEnabled()
    host.parts.plugins.pushPluginState()
    void host.parts.plugins.pluginThemes.sync()
    host.parts.activity.sendFolders()
    const worktreesChecked = host.core.sessions.checkWorktrees()
    host.parts.machine.usage.start()
    host.parts.plugins.externalQuotas.start()
    if (pendingFileAccessReopen && fileAccessReopenGranted) {
      setTimeout(() => {
        void host.core.sessions
          .reconcileFileAccessReopenOnStartup(pendingFileAccessReopen, true)
          .catch((error: unknown) => {
            writeLog(
              'warn',
              'host',
              `Could not resume reopened file access session: ${String(error)}`,
            )
          })
      }, 150).unref?.()
    }
    const legacyOwners = await readLegacyKettuOwners(options.userDataPath)
    if (legacyOwners.length > 0) {
      await host.parts.artifacts.artifacts.claimOwners(legacyOwners).catch((error: unknown) => {
        writeLog(
          'warn',
          'host',
          `Could not backfill legacy artifact ownership: ${(error as Error).message}`,
        )
      })
    }
    host.parts.artifacts.artifacts.start()
    host.parts.machine.idleRelease.start()
    host.parts.externalMcp.syncCliAgents()
    await host.parts.externalMcp.syncExternalMcp()
    host.parts.externalMcp.sendServicePorts()
    await host.parts.externalMcp.writeConnect()
    options.send({ type: 'host:ready' })
    host.parts.cards.reminders.start()
    // Re-sync Bot channel plugins now that pluginScripts.sync() has registered every script.
    void host.parts.bots.bots.syncChannels()
    host.parts.workflows.tasks.startRemote()
    // 启动加载恢复历史活跃会话与工作流后立即调度一次快照上报，确保重启恢复的工作流及时保活。
    host.parts.activity.scheduleActivity()
    // Rewrites the bridge's path in agents' files when the app moved, and catches up on changes.
    void host.parts.mcpLibrary.mcpTerminal.sync()
    void host.parts.market.skillTerminal.sync()
    host.parts.agents.trees.spareLeftovers(new Set(left.map((agent) => agent.pid)))
    void host.parts.agents.trees.stopLeftovers()
    host.parts.files.attachments.sent.start()
    host.core.agents.startLimitReads()
    void host.core.agents.removeAntigravityUsageServer()
    const agentsDetected = host.core.agents.detectAll()
    void host.core.env
      .ready()
      .then(() => host.core.proxyHealth.checkActiveProxies())
      .catch(() => {})
    void agentsDetected.then(() => {
      host.core.agents.scheduleUpdateChecks()
      host.core.agents.scheduleRegistryReads()
      host.parts.providers.providerLibrary.scheduleManifestRefresh()
      host.parts.providers.providerModelWatch.start()
      host.core.agents.startOpenCodeConfigWatch()
      host.parts.lifecycle.firstStart()
      // An agent not yet detected could not be started for a timer that is due.
      host.parts.routines.agentTimers.start()
      startedUp.resolve()
    })
    void Promise.allSettled([worktreesChecked, agentsDetected])
      .then(() => host.core.sessions.attachKept())
      .catch((error: unknown) => writeLog('warn', 'host', `Kept sessions: ${String(error)}`))
    if (interruptedIds.length > 0) {
      host.parts.lifecycle.scheduleUpdateAutoResume(
        interruptedIds,
        worktreesChecked,
        agentsDetected,
      )
    }
    void worktreesChecked.catch(() => {}).then(() => host.parts.files.idleArchiver.start())
    return host
  }

  connect(
    channel: PortChannel<FromPort<HostEvent>>,
    device: PortDevice | null = null,
    events: readonly string[] | null = null,
    windowId: number | null = null,
  ): string {
    return this.parts.clients.connect(channel, device, events, windowId)
  }

  connectGuest(port: PortChannel, guest: PortGuest): void {
    this.parts.guests.connect(port, guest)
  }

  setWindowPace(windowId: number, paceMs: number): void {
    this.parts.clients.setWindowPace(windowId, paceMs)
  }

  battery(onBattery: boolean): void {
    this.parts.activity.battery(onBattery)
  }

  updateSettings(next: HostSettings): Promise<void> {
    return this.parts.settings.updateSettings(next)
  }

  setMarketAccount(account: unknown): void {
    this.parts.market.setMarketAccount(account)
  }

  setAccount(accountId: string | null): void {
    this.parts.bots.setAccount(accountId)
  }

  claimArtifactOwner(id: string, accountId: string): void {
    this.parts.artifacts.claimArtifactOwner(id, accountId)
  }

  trashResult(callId: number, error: string | null): void {
    this.parts.files.trashResult(callId, error)
  }

  revealPathResult(callId: number, ok: boolean): void {
    this.parts.files.revealPathResult(callId, ok)
  }

  openBrowserResult(callId: number, ok: boolean): void {
    this.parts.mcpRouter.openBrowserResult(callId, ok)
  }

  decisionRenderResult(
    callId: number,
    pngBase64: string | null,
    width?: number,
    height?: number,
  ): void {
    this.parts.cards.decisionRenderResult(callId, pngBase64, width, height)
  }

  fileAccessProbeResult(callId: number, status: FileAccessStatus): void {
    this.parts.fileAccess.fileAccessProbeResult(callId, status)
  }

  fileAccessPickCopyResult(
    callId: number,
    res: { copied?: FileAccessCopiedFile; cancelled?: boolean; error?: string },
  ): void {
    this.parts.fileAccess.fileAccessPickCopyResult(callId, res)
  }

  fileAccessCopyProtectedResult(callId: number, copiedPath: string | null, error?: string): void {
    this.parts.fileAccess.fileAccessCopyProtectedResult(callId, copiedPath, error)
  }

  fileAccessReopenResult(callId: number, ok: boolean, error?: string): void {
    this.parts.fileAccess.fileAccessReopenResult(callId, ok, error)
  }

  proxyResult(callId: number, proxy: string | null): void {
    this.core.proxyResult(callId, proxy)
  }

  protocolBridgeProgress(callId: number, percent: number): void {
    this.parts.providers.protocolBridgeProgress(callId, percent)
  }

  protocolBridgeResult(callId: number, answer: ProtocolBridgeAnswer): void {
    this.parts.providers.protocolBridgeResult(callId, answer)
  }

  settingsResult(callId: number, answer: SettingsCallAnswer): void {
    this.parts.settings.settingsResult(callId, answer)
  }

  themeResult(callId: number, answer: ThemeCallAnswer): void {
    this.parts.settings.themeResult(callId, answer)
  }

  mcpBackupKeyResult(callId: number, error: string | null): void {
    this.parts.mcpLibrary.mcpBackupKeyResult(callId, error)
  }

  externalMcpStatusForHost(requestId: number, rotateToken = false): Promise<void> {
    return this.parts.externalMcp.externalMcpStatusForHost(requestId, rotateToken)
  }

  mcpInstallResult(callId: number, error: string | null): void {
    this.parts.mcpLibrary.mcpInstallResult(callId, error)
  }

  marketResult(callId: number, answer: MarketCallAnswer): void {
    this.parts.market.marketResult(callId, answer)
  }

  setSshVault(vault: SshVaultSnapshot): void {
    this.parts.ssh.setSshVault(vault)
  }

  setSshSecrets(secrets: SshSecretsPush): void {
    this.parts.ssh.setSshSecrets(secrets)
  }

  setMarketKeys(
    values: unknown,
    oauth?: unknown,
    agentEnv?: unknown,
    pluginSecrets?: unknown,
    sealKey?: unknown,
    webhookSecrets?: unknown,
    channelSecrets?: unknown,
    providerKeys?: unknown,
    providerKeysPlainText?: unknown,
    providerKeyAddresses?: unknown,
  ): void {
    this.parts.secrets.setMarketKeys(
      values,
      oauth,
      agentEnv,
      pluginSecrets,
      sealKey,
      webhookSecrets,
      channelSecrets,
      providerKeys,
      providerKeysPlainText,
      providerKeyAddresses,
    )
  }

  setColorMode(mode: ColorMode): void {
    this.parts.plugins.setColorMode(mode)
  }

  setPluginSecret(
    pluginId: string,
    key: string,
    value: string | null,
  ): Promise<InstalledKettuPlugin> {
    return this.parts.plugins.setPluginSecret(pluginId, key, value)
  }

  botChannelSecretResult(callId: number, error: string | null): void {
    this.parts.secrets.botChannelSecretResult(callId, error)
  }

  providerKeyResult(callId: number, error: string | null): void {
    this.parts.secrets.providerKeyResult(callId, error)
  }

  botWebhookSecretResult(callId: number, error: string | null): void {
    this.parts.secrets.botWebhookSecretResult(callId, error)
  }

  pluginSecretResult(callId: number, error: string | null): void {
    this.parts.plugins.pluginSecretResult(callId, error)
  }

  power(state: 'suspend' | 'resume'): void {
    this.parts.routines.power(state)
  }

  busy(requestId: number): void {
    this.parts.lifecycle.busy(requestId)
  }

  updateResumeSnapshot(requestId: number): void {
    this.parts.lifecycle.updateResumeSnapshot(requestId)
  }

  readConfigSyncSnapshot(requestId: number): Promise<void> {
    return this.parts.lifecycle.readConfigSyncSnapshot(requestId)
  }

  applyConfigSyncChanges(requestId: number, request: HostSyncApplyRequest): Promise<void> {
    return this.parts.lifecycle.applyConfigSyncChanges(requestId, request)
  }

  rebuildSearchIndex(requestId: number): Promise<void> {
    return this.parts.lifecycle.rebuildSearchIndex(requestId)
  }

  updateResumeReady(): Promise<void> {
    return this.parts.lifecycle.updateResumeReady()
  }

  computerControl(sessionId: string, action: ComputerControlAction): void {
    this.parts.computer.computerControl(sessionId, action)
  }

  computerFrame(requestId: number): void {
    this.parts.computer.computerFrame(requestId)
  }

  report(message: Extract<MainToHost, { type: 'host:report-request' }>): Promise<void> {
    return this.parts.lifecycle.report(message)
  }

  answerPermission(sessionId: string, requestId: string, optionId: string): void {
    this.parts.bots.answerPermission(sessionId, requestId, optionId)
  }

  grant(requestId: number, grants: AttachmentGrant[]): void {
    this.parts.files.grant(requestId, grants)
  }

  artifactContent(requestId: number, id: string, version: number | null): Promise<void> {
    return this.parts.artifacts.artifactContent(requestId, id, version)
  }

  artifactRuntime(requestId: number, artifactId: string, message: unknown): void {
    this.parts.artifacts.artifactRuntime(requestId, artifactId, message)
  }

  artifactRuntimeCancel(requestId: number): void {
    this.parts.artifacts.artifactRuntimeCancel(requestId)
  }

  artifactList(requestId: number): Promise<void> {
    return this.parts.artifacts.artifactList(requestId)
  }

  artifactExport(
    requestId: number,
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
  ): Promise<void> {
    return this.parts.artifacts.artifactExport(requestId, id, version, format, sheet, results)
  }

  notesOpen(requestId: number, folder: string): Promise<void> {
    return this.parts.control.notesOpen(requestId, folder)
  }

  artifactImport(requestId: number, file: string, project: string | null): Promise<void> {
    return this.parts.artifacts.artifactImport(requestId, file, project)
  }

  browserCall(request: BrowserCallRequest, caller = request.sessionId): Promise<BrowserCallAnswer> {
    return this.parts.browser.browserCall(request, caller)
  }

  browserHandedBack(sessionId: string, durationMs: number): void {
    this.parts.browser.browserHandedBack(sessionId, durationMs)
  }

  browserAskAnswered(sessionId: string, outcome: ControlOutcome): void {
    this.parts.browser.browserAskAnswered(sessionId, outcome)
  }

  browserTabsChanged(sessionId: string, tabs: SessionBrowserTab[]): void {
    this.parts.browser.browserTabsChanged(sessionId, tabs)
  }

  browserTabsSynced(sessions: Record<string, SessionBrowserTab[]>): void {
    this.parts.browser.browserTabsSynced(sessions)
  }

  browserWaiting(callId: number, waiting: boolean): void {
    this.parts.browser.browserWaiting(callId, waiting)
  }

  browserOriginAsked(requestId: number, sessionId: string, origin: string): void {
    this.parts.browser.browserOriginAsked(requestId, sessionId, origin)
  }

  browserOriginSettled(requestId: number, decision: BrowserOriginAnswer): void {
    this.parts.browser.browserOriginSettled(requestId, decision)
  }

  deviceCall(call: DeviceCall): Promise<DeviceCallAnswer> {
    return this.parts.surfaces.deviceCall(call)
  }

  deviceHandedBack(sessionId: string, durationMs: number): void {
    this.parts.surfaces.deviceHandedBack(sessionId, durationMs)
  }

  terminalCall(call: TerminalCall): Promise<TerminalCallAnswer> {
    return this.parts.surfaces.terminalCall(call)
  }

  terminalResult(callId: number, answer: TerminalCallAnswer): void {
    this.parts.surfaces.terminalResult(callId, answer)
  }

  botRemoteCall(call: BotRemoteCall): Promise<BotRemoteAnswer> {
    return this.parts.remote.botRemoteCall(call)
  }

  botRemoteResult(callId: number, answer: BotRemoteAnswer): void {
    this.parts.remote.botRemoteResult(callId, answer)
  }

  botRemoteEvent(event: BotRemoteEvent): void {
    this.parts.bots.botRemoteEvent(event)
  }

  hostBridgeCall(call: HostBridgeCall): Promise<HostBridgeAnswer> {
    return this.parts.remote.hostBridgeCall(call)
  }

  hostBridgeResult(callId: number, answer: HostBridgeAnswer): void {
    this.parts.remote.hostBridgeResult(callId, answer)
  }

  hostBridgeEvent(event: HostBridgeEvent): void {
    this.parts.remote.hostBridgeEvent(event)
  }

  handleSyncBackendCall(requestId: number, call: PluginSyncBackendCall): Promise<void> {
    return this.parts.plugins.handleSyncBackendCall(requestId, call)
  }

  pluginRemoteCall(pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer> {
    return this.parts.plugins.pluginRemoteCall(pluginId, call)
  }

  pluginRemoteResult(callId: number, answer: PluginRemoteAnswer): void {
    this.parts.plugins.pluginRemoteResult(callId, answer)
  }

  deliverPluginRemoteMessage(
    pluginId: string,
    fromHostId: string,
    channel: string,
    payload: unknown,
  ): void {
    this.parts.plugins.deliverPluginRemoteMessage(pluginId, fromHostId, channel, payload)
  }

  terminalHandedBack(sessionId: string, durationMs: number): void {
    this.parts.surfaces.terminalHandedBack(sessionId, durationMs)
  }

  connectPluginHost(port: PortChannel<AgentToPluginHost>): void {
    this.parts.plugins.connectPluginHost(port)
  }

  deviceResult(callId: number, answer: DeviceCallAnswer): void {
    this.parts.surfaces.deviceResult(callId, answer)
  }

  browserResult(callId: number, result: unknown, problem: unknown): void {
    this.parts.browser.browserResult(callId, result, problem)
  }

  setLiveActivityEnabled(enabled: boolean): void {
    this.parts.activity.setLiveActivityEnabled(enabled)
  }

  shutdown(keep = false): Promise<void> {
    return this.parts.lifecycle.shutdown(keep)
  }

  collectDiagnostics(): Promise<DiagnosticsBundle> {
    return this.parts.lifecycle.collectDiagnostics()
  }

  browserBound(sessionIds: readonly string[]): void {
    this.parts.browser.browserBound(sessionIds)
  }

  reconcileDeviceLeases(requestId: number, sessionIds: readonly string[]): void {
    this.parts.surfaces.reconcileDeviceLeases(requestId, sessionIds)
  }

  inspectDeviceLeaseHolder(sessionId: string): DeviceLeaseHolder {
    return this.parts.surfaces.inspectDeviceLeaseHolder(sessionId)
  }
}
