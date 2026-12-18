// The host's own life after its start: the post-update resume, problem reports and diagnostics, the
// cloud sync bridge, and the shutdown that stops every part.

import type { DiagnosticsBundle } from '@shared/agent-host'
import type { HostSyncApplyRequest } from '@shared/config-sync-bridge'
import type { MainToHost, ReportBuildResult } from '@shared/host-control'
import { flushLog, logFolder, redactLogText } from '@shared/log/process-log'
import { writeReport } from '@shared/log/report-bundle'
import { parseReportRequest } from '@shared/report'
import path from 'node:path'
import { stopAgyWorker } from '../acp/agy-worker-client'
import { isDiskFullError } from '../disk-full'
import { saveFileAccessReopen } from '../file-access/reopen'
import { observeStorageWrites } from '../storage'
import { AgentHostSyncBridge } from '../sync-bridge'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'

export class HostLifecycle {
  /** Post-update session recovery run for this launch; resolves immediately when none was pending. */
  private updateResumePromise: Promise<void> = Promise.resolve()
  /** E2EE 云同步在 agent-host 侧的 5 域读写桥接协调器。 */
  private syncBridge!: AgentHostSyncBridge
  stopping: Promise<void> | null = null
  private stopStorageWatch!: () => void

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'activity'
      | 'agents'
      | 'artifacts'
      | 'bots'
      | 'browser'
      | 'cards'
      | 'computer'
      | 'control'
      | 'fileAccess'
      | 'files'
      | 'git'
      | 'machine'
      | 'market'
      | 'mcpLibrary'
      | 'mcpRouter'
      | 'memory'
      | 'plugins'
      | 'providers'
      | 'remote'
      | 'routines'
      | 'secrets'
      | 'service'
      | 'ssh'
      | 'stores'
      | 'surfaces'
      | 'web'
      | 'workflows'
    >,
  ) {}

  /** Builds `stopStorageWatch`. */
  watchStorage(): void {
    const { options } = this
    // Watch every state file under userDataPath so ENOSPC on sessions.json, agent-processes.json,
    // and other host files surfaces the same disk-full warning as threads.db.
    this.stopStorageWatch = observeStorageWrites(options.userDataPath, (outcome) => {
      if (outcome.ok) this.core.sessions.noteDiskWriteSucceeded(outcome.file)
      else if (isDiskFullError(outcome.error)) this.core.sessions.reportDiskFull(outcome.file)
    })
  }

  /** Builds `syncBridge`. */
  buildSync(): void {
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    // 聚合 plugins、skills.custom、bots、routines、providers 五个真实 Store 供主进程云同步调用。
    this.syncBridge = new AgentHostSyncBridge({
      plugins: this.parts.plugins.plugins,
      marketSkills: this.parts.market.marketSkills,
      bots: this.parts.bots.bots,
      routines: this.parts.routines.routines,
      providers: this.parts.providers.providerLibrary,
      workflows: this.parts.workflows.workflowLibrary,
      memory: this.parts.memory.memory,
      listProjects: () => this.core.projects.list(),
      listProjectGroups: () => this.core.projects.listGroups(),
      applyProjectMeta: async (projectPath, patch) => {
        const record = this.core.projects.match(projectPath)
        let groupId: string | null | undefined
        if (patch.groupName !== undefined) {
          if (patch.groupName === null || patch.groupName.trim() === '') {
            groupId = null
          } else {
            groupId = this.core.projects.ensureGroupByName(patch.groupName).id
          }
        }
        await this.core.projects.update(record, {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
          ...(patch.scripts !== undefined ? { scripts: patch.scripts } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
        })
        if (patch.pinnedAt !== undefined) {
          this.core.projects.pin(record, patch.pinnedAt !== null)
        }
      },
      onProviderRemoved: (providerId) =>
        this.parts.providers.agentProviders.handleProviderRemoved(providerId),
      onCustomSkillsChanged: async () => {
        await this.parts.market.skillTerminal.sync()
        this.core.hub.broadcast({ type: 'market.skillTerminalChanged' })
        this.core.sessions.libraryChanged(() => true)
      },
      onPluginsChanged: () => this.parts.plugins.pluginScripts.whenReady(),
      log,
    })
  }

  /**
   * The first start of this host: names the programs it found for the settings' owner to add
   * their agents. A host whose login shell could not be read waits for the next start, since
   * the programs on its `PATH` may be missing.
   */
  firstStart(): void {
    if (this.core.settings.initialSetupDone || this.core.env.info().source === 'fallback') return
    this.options.send({ type: 'host:first-start', harnesses: this.core.agents.userPrograms() })
  }

  busy(requestId: number): void {
    this.options.send({ type: 'host:busy', requestId, sessions: this.core.sessions.busy() })
  }

  updateResumeSnapshot(requestId: number): void {
    this.options.send({
      type: 'host:update-resume',
      requestId,
      sessions: this.core.sessions.interruptedByUpdate(),
    })
  }

  /** `host:sync-snapshot-request`：读取 agent-host 托管的 5 个云同步域快照并回复主进程。 */
  async readConfigSyncSnapshot(requestId: number): Promise<void> {
    try {
      const snapshot = await this.syncBridge.readSnapshot()
      this.options.send({ type: 'host:sync-snapshot', requestId, snapshot })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.core.diagnostics.log('warn', `Failed to read config sync snapshot: ${message}`)
      this.options.send({ type: 'host:sync-snapshot', requestId, snapshot: null, error: message })
    }
  }

  /** `host:sync-apply-request`：将云同步增量或回滚变更应用到 agent-host 托管的 5 个真实 Store。 */
  async applyConfigSyncChanges(requestId: number, request: HostSyncApplyRequest): Promise<void> {
    try {
      const result = await this.syncBridge.applyChanges(request)
      this.options.send({ type: 'host:sync-apply', requestId, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.core.diagnostics.log('warn', `Failed to apply config sync changes: ${message}`)
      this.options.send({ type: 'host:sync-apply', requestId, result: null, error: message })
    }
  }

  /** `host:storage-rebuild-search-request`: online lossless rebuild of search.db (threads.db stays untouched). */
  async rebuildSearchIndex(requestId: number): Promise<void> {
    try {
      if (!this.parts.artifacts.threads) throw new Error('The thread store is not available')
      await this.parts.artifacts.threads.rebuildSearchIndex()
      this.options.send({ type: 'host:storage-rebuild-search', requestId, ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.core.diagnostics.log('warn', `Failed to rebuild search index: ${message}`)
      this.options.send({
        type: 'host:storage-rebuild-search',
        requestId,
        ok: false,
        error: message,
      })
    }
  }

  /** Resolves once startup post-update auto-resume dispatch has settled. */
  updateResumeReady(): Promise<void> {
    return this.updateResumePromise
  }

  /**
   * Schedules throttled auto-resume for the sessions this launch found interrupted, waiting until
   * worktree and agent detection finish first.
   */
  scheduleUpdateAutoResume(
    interruptedIds: readonly string[],
    worktreesChecked: Promise<void>,
    agentsDetected: Promise<void>,
  ): void {
    this.updateResumePromise = Promise.all([
      worktreesChecked.catch(() => {}),
      agentsDetected.catch(() => {}),
    ])
      .then(() => {
        if (this.stopping) return
        return this.core.sessions.autoResumeInterrupted(interruptedIds)
      })
      .catch((error: unknown) => {
        this.core.diagnostics.log('warn', `Auto-resume failed: ${String(error)}`)
      })
  }

  /**
   * `host:report-request`: a problem report's bundle, written into the data folder's `reports`,
   * which the parent removes once the user saved or dropped it.
   */
  async report(message: Extract<MainToHost, { type: 'host:report-request' }>): Promise<void> {
    let result: ReportBuildResult
    try {
      const request = parseReportRequest(message.request)
      await flushLog()
      result = await writeReport(
        {
          request,
          now: Date.now(),
          parent:
            typeof message.parent === 'object' && message.parent !== null ? message.parent : {},
          settings: message.settings ?? null,
          host: await this.collectDiagnostics(),
          logDir: logFolder(),
          crashDir: typeof message.crashDir === 'string' ? message.crashDir : null,
          screenshot:
            typeof message.screenshot === 'string'
              ? new Uint8Array(Buffer.from(message.screenshot, 'base64'))
              : null,
          redact: redactLogText,
        },
        path.join(this.options.userDataPath, 'reports'),
      )
    } catch (error) {
      result = { ok: false, reason: 'failed', message: (error as Error).message }
    }
    if (!result.ok) this.core.diagnostics.log('warn', `No problem report: ${result.message}`)
    this.options.send({ type: 'host:report', requestId: message.requestId, result })
  }

  /** Main is gone: every call awaiting it fails with `timeout`, as its own limit would. */
  private failBrowserCalls(): void {
    for (const resolve of this.parts.browser.browserCalls.values()) {
      resolve({
        error: { code: 'timeout', message: 'Main stopped before the browser answered.' },
      })
    }
    this.parts.browser.browserCalls.clear()
    for (const resolve of this.parts.surfaces.deviceCalls.values()) {
      resolve({
        error: { code: 'unavailable', message: 'Kettu stopped before the device answered.' },
      })
    }
    this.parts.surfaces.deviceCalls.clear()
    for (const resolve of this.parts.surfaces.terminalCalls.values()) {
      resolve({
        error: { code: 'unavailable', message: 'Kettu stopped before the terminal answered.' },
      })
    }
    this.parts.surfaces.terminalCalls.clear()
    for (const resolve of this.parts.remote.botRemoteCalls.values()) {
      resolve({
        ok: false,
        code: 'offline',
        message: 'Kettu stopped before the remote host answered.',
      })
    }
    this.parts.remote.botRemoteCalls.clear()
    for (const resolve of this.parts.remote.hostBridgeCalls.values()) {
      resolve({
        ok: false,
        code: 'offline',
        message: 'Kettu stopped before the remote host answered.',
      })
    }
    this.parts.remote.hostBridgeCalls.clear()
    for (const resolve of this.parts.plugins.pluginRemoteCalls.values()) {
      resolve({
        ok: false,
        code: 'unavailable',
        message: 'Kettu stopped before the remote host answered.',
      })
    }
    this.parts.plugins.pluginRemoteCalls.clear()
    for (const resolve of this.parts.market.marketCalls.values()) {
      resolve({
        error: { code: 'network', status: null, message: 'Kettu stopped before it answered.' },
      })
    }
    this.parts.market.marketCalls.clear()
    for (const resolve of this.parts.mcpLibrary.mcpInstallCalls.values())
      resolve('The host stopped.')
    this.parts.mcpLibrary.mcpInstallCalls.clear()
    for (const resolve of this.parts.files.trashCalls.values())
      resolve('Kettu stopped before it answered.')
    this.parts.files.trashCalls.clear()
    for (const resolve of this.parts.files.revealCalls.values()) resolve(false)
    this.parts.files.revealCalls.clear()
    for (const resolve of this.parts.mcpRouter.openBrowserCalls.values()) resolve(false)
    this.parts.mcpRouter.openBrowserCalls.clear()
    for (const resolve of this.parts.cards.decisionRenderCalls.values()) resolve(null)
    this.parts.cards.decisionRenderCalls.clear()
    for (const resolve of this.parts.fileAccess.fileAccessProbeCalls.values()) resolve('unknown')
    this.parts.fileAccess.fileAccessProbeCalls.clear()
    for (const resolve of this.parts.fileAccess.fileAccessPickCalls.values())
      resolve({ cancelled: true })
    this.parts.fileAccess.fileAccessPickCalls.clear()
    for (const resolve of this.parts.fileAccess.fileAccessCopyProtectedCalls.values())
      resolve({ copiedPath: null })
    this.parts.fileAccess.fileAccessCopyProtectedCalls.clear()
    for (const resolve of this.parts.fileAccess.fileAccessReopenCalls.values())
      resolve({ ok: false })
    this.parts.fileAccess.fileAccessReopenCalls.clear()
    for (const resolve of this.core.proxyCalls.values()) resolve(null)
    this.core.proxyCalls.clear()
    for (const call of this.parts.providers.protocolBridgeCalls.values()) {
      call.settle({ path: null, error: { code: 'unknown', message: 'Kettu stopped' } })
    }
    this.parts.providers.protocolBridgeCalls.clear()
    for (const resolve of this.parts.plugins.pluginSecretCalls.values())
      resolve('Kettu stopped before it answered.')
    this.parts.plugins.pluginSecretCalls.clear()
    for (const resolve of this.parts.secrets.botChannelSecretCalls.values())
      resolve('Kettu stopped before it answered.')
    this.parts.secrets.botChannelSecretCalls.clear()
    for (const resolve of this.parts.secrets.botWebhookSecretCalls.values())
      resolve('Kettu stopped before it answered.')
    this.parts.secrets.botWebhookSecretCalls.clear()
    for (const resolve of this.parts.secrets.providerKeyCalls.values())
      resolve('Kettu stopped before it answered.')
    this.parts.secrets.providerKeyCalls.clear()
  }

  /** Stops every agent with the documented sequence, flushes the state files, then reports. */
  shutdown(): Promise<void> {
    if (this.parts.activity.activityTimer) {
      clearTimeout(this.parts.activity.activityTimer)
      this.parts.activity.activityTimer = null
    }
    this.stopping ??= (async () => {
      this.parts.workflows.tasks.close()
      this.parts.workflows.autofix.beginShutdown()
      this.parts.routines.agentTimers.stop()
      await this.parts.routines.routines.shutdown()
      this.parts.bots.webhookConnector.dispose()
      await this.parts.bots.bots.dispose()
      await this.parts.remote.dispatcher.flush()
      this.parts.web.pluginWebSockets.dispose()
      this.parts.plugins.pluginFiles.dispose()
      const reopenItems = this.parts.fileAccess.fileAccessTools.pendingReopenItems()
      if (reopenItems.length > 0) {
        await saveFileAccessReopen(this.options.userDataPath, reopenItems).catch(() => {})
      }
      this.parts.fileAccess.fileAccessTools.shutdown()
      this.core.sessions.shutdown()
      this.parts.ssh.sshTools.disconnectAll()
      this.parts.providers.providerLibrary.stop()
      this.parts.providers.agentProviders.dispose()
      this.parts.machine.idleRelease.stop()
      this.parts.plugins.plugins.stop()
      this.parts.plugins.pluginHost.stop()
      this.parts.machine.load.stop()
      this.parts.machine.usage.stop()
      this.parts.artifacts.artifacts.stop()
      this.core.execRunner.killAll()
      this.parts.mcpLibrary.mcpDiscovery.stop()
      this.parts.files.fileWatches.stop()
      for (const unsubscribe of this.parts.git.gitUnsubscribe) unsubscribe()
      await Promise.all([
        this.core.agents.stopAll(),
        this.parts.providers.protocolBridge.stop(),
        // Before the trees close, so the reaps of what its servers left are waited for.
        this.parts.mcpRouter.mcpRouter.close(),
        this.parts.git.git?.dispose().catch((error: unknown) => {
          this.core.diagnostics.log(
            'warn',
            `Git service did not stop cleanly: ${(error as Error).message}`,
          )
        }),
        this.parts.control.miniApps.stop(),
        this.parts.control.appPages.dispose(),
        this.parts.workflows.autofix.dispose(),
        this.parts.computer.computer?.shutdown(),
        this.parts.computer.computerRouter.shutdown(),
        stopAgyWorker(),
      ])
      await Promise.all([
        this.parts.service.artifactService.stop(),
        this.parts.files.htmlPreviews.stop(),
        this.parts.providers.providerLibrary.flush(),
        this.core.projects.flush(),
        this.core.projects.dispose(),
        this.core.sessions.flush(),
        this.parts.agents.remembered.flush(),
        this.parts.providers.agentProvidersStore.flush(),
        this.parts.agents.updates.flush(),
        this.parts.agents.registryListing.flush(),
        this.parts.agents.harnessManifest.flush(),
        this.parts.git.star.flush(),
        this.parts.agents.trees.close(),
        this.parts.agents.agentOptions.flush(),
        this.parts.agents.preparedRecords.flush(),
        this.parts.stores.sessionDrafts.flush(),
        this.parts.files.attachments.flush(),
        this.parts.market.marketCatalog.flush(),
        this.parts.mcpLibrary.mcpDiscovery.flush(),
        this.parts.market.marketSkills.flush(),
        this.parts.market.marketBundles.flush(),
        this.parts.plugins.plugins.flush(),
        this.parts.market.publishDrafts.flush(),
        this.parts.workflows.workflowLibrary.flush(),
        this.parts.workflows.workflowSuggestions.flush(),
        this.parts.cards.agentInbox.flush(),
        this.parts.routines.agentTimers.flush(),
        this.parts.control.controlTree.stop(),
        this.parts.stores.artifactPositions.flush(),
        this.parts.artifacts.artifactProjectFiles.flush(),
        this.parts.artifacts.threads?.close(),
        this.parts.machine.usage.close(),
      ])
      this.stopStorageWatch()
      this.core.hub.closeAll()
      this.failBrowserCalls()
      this.options.send({ type: 'host:stopped' })
    })()
    return this.stopping
  }

  async collectDiagnostics(): Promise<DiagnosticsBundle> {
    const node = this.core.env.nodeProbe()
    const adapters = await Promise.all(
      this.core.agents
        .ids()
        .map((agentId) => this.core.agents.adapterFiles(agentId).catch(() => null)),
    )
    return {
      createdAt: Date.now(),
      appVersion: this.options.appVersion,
      platform: this.options.platform,
      environment: {
        PATH: this.core.env.get('PATH') ?? null,
        SHELL: this.core.env.get('SHELL') ?? null,
        node: node.nodeVersion,
      },
      environmentInfo: this.core.env.info(),
      agents: this.core.agents.ids().map((agentId, i) => ({
        status: this.core.agents.status(agentId),
        capabilities: this.core.agents.rawCapabilities(agentId),
        ...this.core.diagnostics.agentRecords(agentId),
        adapter: adapters[i] ?? null,
      })),
      sessions: this.core.sessions.list(),
      log: this.core.diagnostics.logEntries(),
      mcpLogs: this.parts.mcpRouter.mcpLogs(),
    }
  }
}
