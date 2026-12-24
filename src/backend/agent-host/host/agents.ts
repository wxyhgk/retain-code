// What the host keeps of its agents: the records of their accounts, updates, registry and manifest,
// their config options, prepared sessions and processes, and their start modes.

import type { AgentOptions } from '@shared/agent-host'
import { harnessOf, type HarnessId } from '@shared/agents'
import type { HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore, startModeIn } from '../agent-config/agent-options'
import { STOP_TIMINGS } from '../system/agent-process'
import { AgentTrees } from '../system/agent-trees'
import { listedModels } from '../claude/user-settings'
import type { CodexRequest } from '../codex/rpc'
import { HostError } from '../errors'
import { t } from '../i18n'
import { AcpMessages } from '../model-requests/acp-messages'
import { preparedFile, PreparedRecords } from '../lifecycle/prepared'
import { processControl } from '../system/process-tree'
import {
  agentProcessesFile,
  agentsFile,
  agentUpdatesFile,
  harnessManifestFile,
  registryListingFile,
  type AgentsFile,
  type AgentUpdatesFile,
  type HarnessManifestFile,
  type JsonFile,
  type RegistryListingFile,
} from '../storage'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { OPTIONS_FRESH_MS } from './timings'

export class HostAgents {
  /** What each ACP session sent and received since the host started, for the Requests pane. */
  private readonly _acpMessages = new AcpMessages()
  /** What the agents last reported about their accounts and plans, kept across runs. */
  private _remembered!: JsonFile<AgentsFile>
  /** What the last update check found, so a found update shows after a restart. */
  private _updates!: JsonFile<AgentUpdatesFile>
  private _registryListing!: JsonFile<RegistryListingFile>
  private _harnessManifest!: JsonFile<HarnessManifestFile>
  /** Each agent's config options from its last new session, for New session. */
  private _agentOptions!: AgentOptionsStore
  /** New session's prepared sessions not yet adopted or removed, for the host after a crash. */
  private _preparedRecords!: PreparedRecords
  /** The agent processes and what they leave behind, until seen gone. */
  private _trees!: AgentTrees

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'git' | 'lightTasks'>,
  ) {}

  get acpMessages(): AcpMessages {
    return this._acpMessages
  }

  get remembered(): JsonFile<AgentsFile> {
    return this._remembered
  }

  get updates(): JsonFile<AgentUpdatesFile> {
    return this._updates
  }

  get registryListing(): JsonFile<RegistryListingFile> {
    return this._registryListing
  }

  get harnessManifest(): JsonFile<HarnessManifestFile> {
    return this._harnessManifest
  }

  get agentOptions(): AgentOptionsStore {
    return this._agentOptions
  }

  get preparedRecords(): PreparedRecords {
    return this._preparedRecords
  }

  get trees(): AgentTrees {
    return this._trees
  }

  /** Builds `remembered`, `updates`, `registryListing` and `harnessManifest`. */
  buildRecords(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._remembered = agentsFile(options.userDataPath, log)
    this._updates = agentUpdatesFile(options.userDataPath, log)
    this._registryListing = registryListingFile(options.userDataPath, log)
    this._harnessManifest = harnessManifestFile(options.userDataPath, log)
  }

  /** Builds `agentOptions`, `preparedRecords` and `trees`. */
  buildOptions(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._agentOptions = new AgentOptionsStore({
      file: agentOptionsFile(options.userDataPath, log),
      changed: (changed) =>
        this.core.hub.broadcast({ type: 'agent.options', options: this.withStartMode(changed) }),
    })
    this._preparedRecords = new PreparedRecords(preparedFile(options.userDataPath, log))
    this._trees = new AgentTrees({
      file: agentProcessesFile(options.userDataPath, log),
      control: options.processControl ?? processControl(platform),
      graceMs: STOP_TIMINGS.termMs,
      ...(options.treeNoteMs !== undefined ? { noteMs: options.treeNoteMs } : {}),
      log,
    })
  }

  /** The Claude Code agents of this host and their configuration folders, for memory's import. */
  claudeAgents(): { agentId: AgentId; name: string; configDir: string }[] {
    return this.core.agents.ids().flatMap((agentId) => {
      if (harnessOf(agentId) !== 'claude-code') return []
      const configDir = this.core.agents.configFolder(agentId)
      return configDir ? [{ agentId, name: this.core.agents.name(agentId), configDir }] : []
    })
  }

  /** The agents of these harnesses that are turned on and whose program is installed. */
  async installedAgents(
    harnesses: readonly HarnessId[],
    among: readonly AgentId[] = this.core.agents.ids(),
  ): Promise<AgentId[]> {
    const wanted = among.filter(
      (id) => harnesses.includes(harnessOf(id)) && !this.core.settings.disabledAgents.includes(id),
    )
    const found = await Promise.all(wanted.map((id) => this.core.agents.harnessProgram(id)))
    return wanted.filter((_, index) => found[index] !== null)
  }

  /** The agent's app-server for requests outside a session, started if it is not running. */
  async appServer(agentId: AgentId): Promise<CodexRequest> {
    const { connection } = await this.core.agents.ensureReady(agentId)
    const request = connection.request?.bind(connection)
    if (!request) throw new HostError('agent_unavailable', t('hostError.agentNoRequest'))
    return request
  }

  /** The options as New session takes them, with the start mode the settings name for the agent. */
  withStartMode(options: AgentOptions): AgentOptions {
    const startMode = startModeIn(this.core.settings, options.agentId)
    return startMode === undefined ? options : { ...options, startMode }
  }

  /**
   * An agent's start mode changed: its prepared sessions started in the old one, and the windows
   * learn the new one with its options, after the prepared sessions' removal.
   */
  startModesChanged(previous: HostSettings, next: HostSettings): void {
    const agentIds = new Set([...Object.keys(previous.startModes), ...Object.keys(next.startModes)])
    for (const agentId of agentIds as Set<AgentId>) {
      if (startModeIn(previous, agentId) === startModeIn(next, agentId)) continue
      this.core.sessions.startModeChanged(agentId)
      const forgot = this._agentOptions.forgetMode(agentId)
      const entry = this._agentOptions.get(agentId)
      if (entry && !forgot) {
        this.core.hub.broadcast({ type: 'agent.options', options: this.withStartMode(entry) })
      }
    }
  }

  /**
   * Pi's optional Kettu-managed permission modes toggled on or off: recycle prepared and idle
   * interactive Pi sessions and keep cached options aligned with the new setting.
   */
  piPermissionModesChanged(enabled: boolean): void {
    this.core.sessions.piPermissionModesChanged(enabled)
    if (!enabled) {
      const dropped = this._agentOptions.dropModeOption('pi')
      const entry = this._agentOptions.get('pi')
      if (entry && !dropped) {
        this.core.hub.broadcast({ type: 'agent.options', options: this.withStartMode(entry) })
      }
      return
    }
    const forgot = this._agentOptions.forgetMode('pi')
    const entry = this._agentOptions.get('pi')
    if (entry && !forgot) {
      this.core.hub.broadcast({ type: 'agent.options', options: this.withStartMode(entry) })
    }
    if (this.core.agents.has('pi') && !this.core.agents.isDisabled('pi')) {
      const status = this.core.agents.status('pi')
      if (
        status.registered !== false &&
        status.uninstalled !== true &&
        status.signIn !== 'required' &&
        (status.state === 'available' || status.state === 'ready')
      ) {
        void this.core.agents.readFirstOptions('pi').catch(() => {})
      }
    }
  }

  handlers(): HandlersOf<`agents.${string}`> {
    const { agents, sessions, projects } = this.core
    return {
      'agents.list': () => agents.list(),
      'agents.check': ({ agentId }) => agents.check(agentId),
      'agents.reloadEnvironment': async () => {
        const result = await this.core.agents.reloadEnvironment()
        // A tool installed since the last probe shows up without a restart.
        if (this.parts.git.git) await this.parts.git.gitCall((g) => g.reloadTools())
        void this.core.proxyHealth.onSettingsChanged().catch(() => {})
        return result
      },
      'agents.detectedPrograms': async () => {
        await agents.check()
        return agents.userPrograms()
      },
      'agents.environment': () => this.core.env.info(),
      'agents.authenticate': ({ agentId, methodId }, ctx) =>
        agents.authenticate(agentId, methodId, {
          device: ctx.device !== null,
          openLink: (url) =>
            this.core.hub.send([ctx.portId], { type: 'agents.signInLink', agentId, url }),
        }),
      'agents.cancelSignIn': ({ agentId }) => agents.cancelSignIn(agentId),
      'agents.startAgyLogin': ({ agentId }) => agents.startAntigravityLogin(agentId),
      'agents.finishAgyLogin': ({ agentId, code }) => agents.finishAntigravityLogin(agentId, code),
      'agents.cancelAgyLogin': ({ agentId }) => agents.cancelAntigravityLogin(agentId),
      'agents.probeAgyFolder': ({ folder }) => agents.probeAntigravityFolder(folder),
      'agents.logout': ({ agentId }) => agents.logout(agentId),
      'agents.clearCredentials': ({ agentId }) => agents.clearCredentials(agentId),
      'agents.providerAction': (input) => agents.providerAction(input),
      'agents.retry': ({ agentId }) => agents.retry(agentId),
      'agents.reinstall': ({ agentId }) => agents.reinstall(agentId),
      'agents.checkUpdates': () => agents.checkUpdates(),
      'agents.skipUpdate': ({ agentId }) => agents.skipUpdate(agentId),
      'agents.unskipUpdate': ({ agentId }) => agents.unskipUpdate(agentId),
      'agents.update': async ({ agentId }) => {
        await this.core.agents.update(agentId)
        void this.core.agents.refreshStaleConfigOptions()
      },
      'agents.updateCli': async ({ agentId }) => {
        await this.core.agents.updateCli(agentId)
        void this.core.agents.refreshStaleConfigOptions()
      },
      'agents.setApiKey': ({ agentId, ...input }) => agents.setApiKey(agentId, input),
      'agents.clearApiKey': ({ agentId }) => agents.clearApiKey(agentId),
      'agents.install': ({ agentId, method }) => agents.install(agentId, method),
      'agents.uninstall': ({ agentId, removeProgram }) =>
        agents.uninstall(agentId, removeProgram === true),
      'agents.installOffer': ({ agentId }) => agents.installOffer(agentId),
      'agents.cancelTask': ({ agentId }) => agents.cancelTask(agentId),
      'agents.readOptions': async ({ agentId, projectPath }) => {
        const entry = this._agentOptions.get(agentId)
        const folder =
          projectPath === null
            ? null
            : await projects.resolveDirectory(projectPath).catch(() => null)
        // A provisional entry lacks the agent's defaults and its mode, which a switch to it shows.
        if (
          entry &&
          !entry.provisional &&
          Date.now() - entry.observedAt < OPTIONS_FRESH_MS &&
          !(await agents.hasStaleConfigOptions(agentId, folder ?? undefined))
        ) {
          return
        }
        await agents.readOptions(agentId, folder ?? undefined)
      },
      'agents.readFirstOptions': async ({ agentId }) => {
        if (this._agentOptions.known(agentId) && !(await agents.hasStaleConfigOptions(agentId))) {
          return
        }
        await agents.readFirstOptions(agentId)
      },
      'agents.refreshLimits': ({ agentId, force }) => agents.refreshLimits(agentId, { force }),
      'agents.spendReset': ({ agentId, creditId, requestId }) =>
        agents.spendReset(agentId, creditId, requestId),
      'agents.details': ({ agentId }) => agents.details(agentId),
      'agents.claudeSettings': ({ agentId }) =>
        agents.claudeSettings(agentId, listedModels(this._agentOptions.get(agentId)?.config)),
      'agents.setClaudeSetting': ({ agentId, change }) => agents.setClaudeSetting(agentId, change),
      'agents.autoCompact': ({ agentId }) =>
        agents.autoCompact(agentId, this._agentOptions.get(agentId)?.config, () =>
          this.appServer(agentId),
        ),
      'agents.setAutoCompact': ({ agentId, change }) =>
        agents.setAutoCompact(agentId, change, () => this.appServer(agentId)),
      'agents.codebuddySettings': ({ agentId }) => agents.codebuddySettings(agentId),
      'agents.setCodebuddySite': ({ agentId, change }) => agents.setCodebuddySite(agentId, change),
      'agents.refreshAccount': ({ agentId, force, afterSignIn }) =>
        agents.refreshAccount(agentId, { force, afterSignIn }),
      'agents.options': () => {
        void agents.refreshStaleConfigOptions()
        return this._agentOptions.list().map((o) => this.withStartMode(o))
      },
      'agents.pinModel': ({ agentId, model, pinned }) =>
        this._agentOptions.pin(agentId, model, pinned),
      'agents.setPinnedModels': ({ agentId, models, reorder }) =>
        reorder
          ? this.agentOptions.reorderPinned(agentId, models)
          : this.agentOptions.setPinned(agentId, models),
      'agents.lightAgents': () => ({ agents: this.core.sessions.lightAgents() }),
      'agents.draftReport': (params) => this.parts.lightTasks.draftReport(params),
      'agents.listSessions': ({ agentId, projectPath, cursor, allFolders }) =>
        sessions.listImportable(agentId, projectPath, cursor ?? null, allFolders === true),
      'agents.checkSharedAccount': async ({ agentId, accept }) => ({
        account: await this.core.agents.checkSharedAccount(agentId, accept),
      }),
      'agents.refreshOptions': async ({ agentId }) => {
        const result = await this.core.agents.refreshOptions(agentId)
        if (result === 'read') await this.core.sessions.refreshAgentModels(agentId)
        return result
      },
    }
  }
}
