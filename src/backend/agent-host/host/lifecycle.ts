// The host's own life after its start: the post-update resume, problem reports and diagnostics, the
// cloud sync bridge, and the shutdown that stops every part.

import type { DiagnosticsBundle } from '@shared/agent-host'
import type { HostSyncApplyRequest } from '@shared/config-sync-bridge'
import type { MainToHost, ReportBuildResult } from '@shared/host-control'
import { flushLog, logFolder, redactLogText, writeLog } from '@shared/log/process-log'
import { writeReport } from '@shared/log/report-bundle'
import { parseReportRequest } from '@shared/report'
import path from 'node:path'
import { stopAgyWorker } from '../acp/agy-worker-client'
import { isDiskFullError } from '../system/disk-full'
import { saveFileAccessReopen } from '../file-access/reopen'
import { observeStorageWrites, type LogFn } from '../storage'
import { AgentHostSyncBridge } from '../sync-bridge'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'
import { HostFolderChange } from './folder-change'
import type { ProjectFolderChangeResult } from '@shared/project-move'
import type { AgentId } from '@shared/thread'
import { runQuitStage, QUIT_LIMITS } from '../quit'
import { LAST_EDITS_MS } from './timings'

export class HostLifecycle {
  /** Post-update session recovery run for this launch; resolves immediately when none was pending. */
  private updateResumePromise: Promise<void> = Promise.resolve()
  /** E2EE 云同步在 agent-host 侧的 5 域读写桥接协调器。 */
  private syncBridge!: AgentHostSyncBridge

  private _stopping: Promise<void> | null = null
  private stopStorageWatch!: () => void
  /** The change of a project's folder under way, which holds every new run. */
  readonly folderChange: HostFolderChange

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
      | 'surfaces'
      | 'web'
      | 'workflows'
    >,
    lastFolderChange: ProjectFolderChangeResult | null,
  ) {
    this.folderChange = new HostFolderChange(
      {
        options,
        projects: () => core.projects,
        sessions: () => core.sessions,
        routines: () => parts.routines.routines,
        tasks: () => parts.workflows.tasks,
        bots: () => parts.bots.bots,
        agents: () => core.agents,
        terminalCall: (call) => parts.surfaces.terminalCall(call),
        changed: (change) => core.broadcast({ type: 'projects.folderChangeChanged', change }),
        shutdown: () => this.shutdown(),
      },
      lastFolderChange,
    )
  }

  get stopping(): Promise<void> | null {
    return this._stopping
  }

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
      agentProviders: this.parts.providers.agentProviders,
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
      moveProvider: (fromId, toId) =>
        this.parts.providers.providerReferences.moved(
          fromId,
          toId,
          () => this.parts.providers.providerLibrary.move(fromId, toId),
          [
            () => this.parts.providers.agentProviders.handleProviderMoved(fromId, toId),
            () => this.core.sessions.moveProvider(fromId, toId),
            () => this.parts.agents.agentOptions.moveProvider(fromId, toId),
            () => this.parts.bots.bots.moveProvider(fromId, toId),
            () => this.parts.routines.routines.moveProvider(fromId, toId),
            () => this.parts.workflows.tasks.moveProvider(fromId, toId),
            // Clients keep a list of recent models themselves.
            () => this.core.hub.broadcast({ type: 'providers.changed', moved: { fromId, toId } }),
          ],
        ),
      onProviderRemoved: (providerId) =>
        this.parts.providers.providerReferences.removed(providerId),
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

  /** The user started a session with this agent, or switched one to it. */
  noteAgentUsed(agentId: AgentId): void {
    if (!this.core.agents.has(agentId) || this.core.agents.isDisabled(agentId)) return
    this.options.send({ type: 'host:agent-used', agentId })
  }

  busy(requestId: number): void {
    try {
      this.options.send({ type: 'host:busy', requestId, sessions: this.core.sessions.busy() })
    } catch (error) {
      writeLog('warn', 'host', `Could not read busy sessions: ${String(error)}`)
    }
  }

  updateResumeSnapshot(requestId: number): void {
    try {
      this.options.send({
        type: 'host:update-resume',
        requestId,
        sessions: this.core.sessions.interruptedByUpdate(),
      })
    } catch (error) {
      writeLog('warn', 'host', `Could not capture update-resume sessions: ${String(error)}`)
      this.options.send({
        type: 'host:update-resume',
        requestId,
        sessions: [],
      })
    }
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
      await this.parts.artifacts.threads.rebuildSearchIndex(
        this.core.sessions.searchExcludedSessionIds(),
      )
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
        if (this._stopping) return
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
    this.parts.browser.failCalls()
    this.parts.surfaces.failCalls()
    this.parts.remote.failCalls()
    this.parts.plugins.failRemoteCalls()
    this.parts.market.failCalls()
    this.parts.mcpLibrary.failCalls()
    this.parts.files.failCalls()
    this.parts.mcpRouter.failCalls()
    this.parts.cards.failCalls()
    this.parts.fileAccess.failCalls()
    this.core.failProxyCalls()
    this.parts.providers.failCalls()
    this.parts.plugins.failSecretCalls()
    this.parts.secrets.failCalls()
  }

  /**
   * Saves first, then stops: every source of writes ends and its last ones land, the state files
   * are written and the databases closed, and only then the agents, servers and commands stop, so
   * one that hangs costs no data. The files are written once more for what the stops changed, last
   * the process record, from which the next host stops what is left. `QUIT_LIMITS` bounds each
   * stage.
   */
  shutdown(keep = false): Promise<void> {
    this.parts.activity.cancelReport()
    this.folderChange.dispose()
    this._stopping ??= (async () => {
      this.parts.workflows.stopPlans()
      this.parts.workflows.tasks.close()
      this.parts.bots.migration.dispose()
      this.core.releaseNetwork()
      this.parts.workflows.autofix.beginShutdown()
      this.parts.routines.agentTimers.stop()
      const log: LogFn = (level, message) => this.core.diagnostics.log(level, message)
      const routinesSaved = this.parts.routines.routines.shutdown()
      this.parts.bots.webhookConnector.dispose()
      const botsSaved = this.parts.bots.bots.dispose()
      this.parts.web.pluginWebSockets.dispose()
      this.parts.plugins.pluginFiles.dispose()
      this.parts.web.pluginProjectAdds.dispose()
      const reopenItems = this.parts.fileAccess.fileAccessTools.pendingReopenItems()
      this.parts.fileAccess.fileAccessTools.shutdown()
      this.parts.files.idleArchiver.stop()
      this.parts.files.attachments.sent.stop()
      // Stores every thread as it stands; from here on what the agents send changes none.
      const { keeper } = this.options
      const working = keep ? this.core.sessions.keptAtWork() : null
      this.core.sessions.shutdown()
      // At once, so that nothing an agent asks or writes goes to a host that no longer listens.
      if (working) keeper?.leave(working)
      else for (const agent of keeper?.waiting ?? []) keeper?.drop(agent.id)
      this.parts.ssh.sshTools.disconnectAll()
      this.parts.plugins.externalQuotas.dispose()
      this.parts.providers.providerLibrary.stop()
      this.parts.providers.providerModelWatch.stop()
      this.parts.providers.agentProviders.dispose()
      this.parts.machine.idleRelease.stop()
      this.parts.plugins.plugins.stop()
      this.parts.plugins.pluginRecalls.stop()
      this.parts.plugins.pluginHost.stop()
      const pluginPartsStopped = this.parts.plugins.pluginDomains.dispose()
      this.parts.plugins.pluginWorkspace.dispose()
      this.parts.machine.load.stop()
      this.parts.machine.usage.stop()
      this.parts.artifacts.artifacts.stop()
      this.parts.mcpLibrary.mcpDiscovery.stop()
      this.parts.files.fileWatches.stop()
      this.parts.git.unsubscribe()
      // Nothing of these waits for the databases, and auto-fix waits for the git it runs.
      const execStopped = this.core.execRunner.killAll()
      const gitStopped = this.parts.git.git?.dispose()
      // Their stages wait for them later; until then a failure must not count as unhandled.
      for (const early of [execStopped, pluginPartsStopped, gitStopped]) early?.catch(() => {})
      await runQuitStage(
        [
          ['saving routines', () => routinesSaved],
          ['saving Bots', () => botsSaved],
          ['saving dispatches', () => this.parts.remote.dispatcher.flush()],
          [
            'saving file access requests',
            () =>
              reopenItems.length > 0 &&
              saveFileAccessReopen(this.options.userDataPath, reopenItems),
          ],
          ['stopping auto-fix', () => this.parts.workflows.autofix.dispose()],
          ['waiting for new sessions', () => this.core.sessions.startsSettled()],
          ['stopping the artifact service', () => this.parts.service.artifactService.stop()],
          ['saving artifacts', () => this.parts.artifacts.artifacts.flush()],
        ],
        QUIT_LIMITS.settleMs,
        log,
      )
      this.core.sessions.endStarts()
      await runQuitStage(
        [
          [
            'closing the thread database',
            async () => {
              // Again, for an edit that came in while the artifact service stopped.
              await runQuitStage(
                [['saving the last artifact edits', () => this.parts.artifacts.artifacts.flush()]],
                LAST_EDITS_MS,
                log,
              )
              this.parts.artifacts.artifacts.canvases.dropAll()
              await this.parts.artifacts.threads?.close()
            },
          ],
          ['closing the usage database', () => this.parts.machine.usage.close()],
          ...this.parts.activity.stateFiles(),
        ],
        QUIT_LIMITS.saveMs,
        log,
      )
      await runQuitStage(
        [
          ['stopping commands', () => Promise.all([execStopped, pluginPartsStopped])],
          ['stopping git', () => gitStopped],
          ['stopping agents', () => this.core.agents.stopAll().finally(() => keeper?.close())],
          ['stopping the protocol bridge', () => this.parts.providers.protocolBridge.stop()],
          // Before the trees close, so the reaps of what its servers left are waited for.
          ['stopping MCP servers', () => this.parts.mcpRouter.mcpRouter.close()],
          ['stopping computer use', () => this.parts.computer.computer?.shutdown()],
          ['releasing remote computers', () => this.parts.computer.computerRouter.shutdown()],
          ['stopping the Antigravity worker', () => stopAgyWorker()],
          ['stopping page previews', () => this.parts.files.htmlPreviews.stop()],
          ['stopping project watches', () => this.core.projects.dispose()],
          ['stopping mini apps', () => this.parts.control.miniApps.stop()],
          ['stopping notes', () => this.parts.control.notes.stop()],
          ['stopping app pages', () => this.parts.control.appPages.dispose()],
          ['clearing staged publishes', () => this.parts.market.publishStaging.disposeAll()],
        ],
        QUIT_LIMITS.stopMs,
        log,
      )
      await runQuitStage(
        [
          ...this.parts.activity.stateFiles(),
          ['closing the process record', () => this.parts.agents.trees.close()],
        ],
        QUIT_LIMITS.finishMs,
        log,
      )
      this.stopStorageWatch()
      this.core.proxyHealth.stop()
      this.core.hub.closeAll()
      this.parts.browser.browserRoutes.clear()
      this.failBrowserCalls()
      this.options.send({ type: 'host:stopped' })
    })()
    return this._stopping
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
