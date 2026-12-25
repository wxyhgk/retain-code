// The agents and what runs them on this computer: the agent manager, worktrees, the release of idle
// sessions, the computer's load, and usage.

import { harnessOf } from '@shared/agents'
import os from 'node:os'
import path from 'node:path'
import { AgentManager, processLauncher } from '../agents'
import { flagSettingsFolder } from '../claude/flag-settings'
import { IdleRelease } from '../lifecycle/idle-release'
import { LoadMonitor } from '../load/monitor'
import { SystemReader } from '../load/system'
import { withoutPush } from '../git/no-push'
import { UsageManager } from '../usage/manager'
import { LOG_READERS } from '../usage/readers'
import { AGY_EXTRA_HOMES_ENV } from '../usage/readers/antigravity'
import { UsageStore } from '../usage/store'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'
import type { HostCore } from './core'
import { type HostOptions, harnessesFolder } from './options'
import type { HandlersOf, HostParts } from './parts'
import { t } from '../i18n'
import { recordHidden } from '../usage/record'
import { privateRunsFolder } from '../providers/private-run'

export class HostMachine {
  private _worktrees!: WorktreeManager
  /** When idle Claude Code sessions let their agent go, by the setting and the system's memory. */
  private _idleRelease!: IdleRelease
  /** The computer's load, read only while a client watches it. */
  private _load!: LoadMonitor
  private _system!: SystemReader
  /** Kettu's record and the agents' logs, in a worker of its own. */
  private _usage!: UsageManager

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'activity'
      | 'agents'
      | 'git'
      | 'lightTasks'
      | 'market'
      | 'notices'
      | 'plugins'
      | 'providers'
      | 'routines'
      | 'secrets'
      | 'workflows'
    >,
  ) {}

  get worktrees(): WorktreeManager {
    return this._worktrees
  }

  get idleRelease(): IdleRelease {
    return this._idleRelease
  }

  get load(): LoadMonitor {
    return this._load
  }

  get system(): SystemReader {
    return this._system
  }

  get usage(): UsageManager {
    return this._usage
  }

  /** Builds `usage`, `agents`, `worktrees`, `idleRelease`, `system` and `load`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const { catalog } = this.core
    const usageStore = options.usageWorker
      ? new UsageStore({
          file: path.join(options.userDataPath, 'state', 'usage.db'),
          createWorker: options.usageWorker,
          log,
          onChanged: () => this._usage.rowsChanged(),
          onProgress: (progress) => this._usage.progressed(progress),
          onStatus: (status) => this._usage.storeStatus(status),
        })
      : null
    this._usage = new UsageManager({
      store: usageStore,
      readers: options.usageReaders ?? LOG_READERS,
      addedAgents: options.settings.addedAgents.map((agent) => agent.id),
      fromComputer: options.settings.usage.fromComputer,
      disabledLogAgents: options.settings.usage.disabledLogAgents ?? [],
      customLogPaths: options.settings.usage.customLogPaths ?? {},
      agentOrder: () => this.core.settings.agentOrder,
      platform,
      home: options.homeDir ?? os.homedir(),
      env: async (agentId) => {
        await this.core.env.ready()
        const resolved = this.core.env.agentEnv(agentId)
        if (agentId !== 'antigravity') return resolved
        // 携带每个附加 Antigravity 账号的 agentId 与隔离目录，避免其日志被错归到主账号 antigravity。
        const extraHomes = this.core.settings.addedAgents
          .filter((agent) => harnessOf(agent.id) === 'antigravity')
          .map((agent) => ({ agentId: agent.id, home: agent.configDir }))
        if (extraHomes.length === 0) return resolved
        return { ...resolved, [AGY_EXTRA_HOMES_ENV]: JSON.stringify(extraHomes) }
      },
      isScratch: (folder) => this.core.scratch.contains(folder),
      worktreeProject: (folder) => this.core.sessions.worktreeProject(folder),
      pluginName: (pluginId) =>
        this.parts.plugins.plugins.titleOf(pluginId, this.core.settings.locale) ??
        t('plugins.removed'),
      log,
      changed: () => this.core.hub.broadcast({ type: 'usage.changed' }),
      status: (status) => this.core.hub.broadcast({ type: 'usage.status', status }),
      ...(options.usageTimings ? { timings: options.usageTimings } : {}),
    })
    const adaptersDir = harnessesFolder(options)
    this.core.agents = new AgentManager({
      catalog,
      platform,
      nodeRuntime: options.nodeRuntime,
      appVersion: options.appVersion,
      env: this.core.env,
      network: this.core.network,
      diagnostics: this.core.diagnostics,
      acpMessages: this.parts.agents.acpMessages,
      hiddenUsage: (agentId, turn, sessionId) =>
        this.usage.record(recordHidden(agentId, turn, sessionId, Date.now())),
      launcher: options.launcher ?? processLauncher(platform),
      settings: () => this.core.settings,
      toolPlugins: () => this.parts.plugins.pluginHooks.wants('session.beforeTool'),
      reportsDir: path.join(options.userDataPath, 'agent-reports'),
      adaptersDir,
      sessionRouterPath: options.sessionRouterPath ?? null,
      clineHostPath: options.clineHostPath ?? null,
      keeper: options.keeper ?? null,
      claudeSettingsDir: flagSettingsFolder(options.userDataPath),
      providerRunsDir: privateRunsFolder(options.userDataPath),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.detect ? { detect: options.detect } : {}),
      ...(options.protocols ? { protocols: options.protocols } : {}),
      ...(options.drivers ? { drivers: options.drivers } : {}),
      ...(options.agentTimings ? { timings: options.agentTimings } : {}),
      status: (status) => {
        this.core.hub.broadcast({ type: 'agent.status', status })
        this.parts.notices.limitsNoticed(status)
        this.parts.routines.routines.limitsChanged(status.id)
        this.parts.workflows.tasks?.recheck()
        this.parts.activity.scheduleActivity()
      },
      removed: (agentId) => this.core.hub.broadcast({ type: 'agent.removed', agentId }),
      processes: (processes) => this.parts.activity.reportProcesses(processes),
      trees: this.parts.agents.trees,
      authCommands: (commands) => options.send({ type: 'host:auth-commands', commands }),
      remember: (file) => this.parts.agents.remembered.save(file),
      rememberUpdates: (file) => this.parts.agents.updates.save(file),
      rememberRegistry: (file) => this.parts.agents.registryListing.save(file),
      rememberManifest: (file) => this.parts.agents.harnessManifest.save(file),
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
      launchEnv: (agentId, env) => {
        const withSkills = this.parts.market.marketSkills.launchEnv(agentId, env)
        const withEnvKeys = { ...withSkills, ...this.parts.secrets.agentEnvOf(agentId) }
        const launchEnv = this.parts.providers.agentProviders
          ? this.parts.providers.agentProviders.launchEnv(agentId, withEnvKeys)
          : withEnvKeys
        return this.core.settings.blockAgentPush === true ? withoutPush(launchEnv) : launchEnv
      },
      envKeyIsSet: (agentId, variable) => this.parts.secrets.hasAgentEnvKey(agentId, variable),
      isOfficialDisabled: (agentId) =>
        this.parts.providers.agentProviders?.isOfficialDisabled(agentId) ?? false,
      hasUsableBoundProvider: (agentId) => this.parts.lightTasks.hasUsableBoundProviderFor(agentId),
      proxyHealth: this.core.proxyHealth,
    })
    this._worktrees = new WorktreeManager({
      git: createWorktreeGit({
        exec: this.core.execRunner.exec,
        platform,
        homeDir: options.homeDir ?? os.homedir(),
        log,
      }),
      platform,
      settings: (projectPath) => this.core.projects.worktreeSettings(projectPath),
      root: () => this.core.settings.git.worktreeRoot,
      projectRepositories: async (projectPath) => {
        const record =
          this.core.projects.find(projectPath) ??
          (await this.core.projects.matchRepository(projectPath))
        if (!record) return null
        const repositories = await this.core.projects.repositoriesOf(record)
        return {
          projectRoot: record.path,
          repositories: repositories
            .filter((repository) => repository.git && repository.missing !== true)
            .map((repository) => repository.path),
          ...(record.ignoreRepositories && record.ignoreRepositories.length > 0
            ? { ignoreRepositories: [...record.ignoreRepositories] }
            : {}),
        }
      },
      env: async () => {
        await this.core.env.ready()
        return this.core.env.agentEnv() as NodeJS.ProcessEnv
      },
      takenByPullRequest: (projectPath, branch) =>
        this.parts.git.git?.branchPullRequests(projectPath).has(branch) ?? false,
      log,
    })
    this._idleRelease = new IdleRelease({
      platform,
      settings: () => this.core.settings.idleSessions,
      log: (level, message) => this.core.diagnostics.log(level, message),
      changed: () => {
        this.core.sessions.idleRulesChanged()
        this.core.hub.broadcast({ type: 'idleRelease.changed', state: this._idleRelease.state() })
      },
    })
    this._system = new SystemReader({
      platform,
      // The volumes that hold a project, the worktrees or Kettu's data.
      folders: () => [
        options.userDataPath,
        ...this.core.projects.paths(),
        ...(this.core.settings.git.worktreeRoot ? [this.core.settings.git.worktreeRoot] : []),
      ],
      onBattery: () => this.parts.activity.onBattery,
      log: (level, message) => this.core.diagnostics.log(level, message),
    })
    this._load = new LoadMonitor({
      source: {
        sample: () => this._system.sample(),
        read: (from, to) => this._system.read(from, to),
        forget: () => this._system.forget(),
      },
      send: (portIds, event) => this.core.hub.send(portIds, event),
      log: (level, message) => this.core.diagnostics.log(level, message),
    })
  }

  handlers(): HandlersOf<`host.${string}` | `usage.${string}`> {
    return {
      'host.load.watch': (_, { portId }) => this._load.watch(portId),
      'host.load.unwatch': (_, { portId }) => this._load.unwatch(portId),
      'usage.summary': ({ dayStarts, from, to, scope, clock, model, project }) =>
        this._usage.summary(
          dayStarts,
          from,
          to,
          scope,
          clock,
          model === undefined && project === undefined ? undefined : { model, project },
        ),
      'usage.total': ({ from, to }) => this._usage.total(from, to),
      'usage.status': () => this._usage.status(),
      'usage.sync': () => this._usage.sync(),
      'usage.reimport': ({ agentId }) => this._usage.reimport(agentId),
      'usage.clearRecord': () => this._usage.clearRecord(),
      'usage.externalQuotas': () => this.parts.plugins.externalQuotas.snapshot(),
      'usage.refreshExternalQuotas': (params) =>
        this.parts.plugins.externalQuotas.refresh(params ?? undefined),
    }
  }
}
