// The live activity snapshot main and paired devices show, the processes and folders sent to main,
// and whether the computer runs on battery.

import type { AgentProcess } from '@shared/host-control'
import { buildHostActivitySnapshot } from '../turns/live-activity'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'
import type { QuitStep } from '../quit'

export class HostActivity {
  /** Whether the computer runs on battery, as main says on Windows; null until it has. */
  private _onBattery: boolean | null = null
  private lastProcesses = '[]'
  private sentFolders: string | null = null
  activityTimer: NodeJS.Timeout | null = null
  private lastActivityJson = ''
  private liveActivityEnabled: boolean

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'agents'
      | 'artifacts'
      | 'cards'
      | 'control'
      | 'files'
      | 'git'
      | 'lifecycle'
      | 'market'
      | 'mcpLibrary'
      | 'plugins'
      | 'providers'
      | 'routines'
      | 'stores'
      | 'workflows'
    >,
  ) {
    this.liveActivityEnabled = options.liveActivityEnabled ?? true
  }

  get onBattery(): boolean | null {
    return this._onBattery
  }

  /**
   * The folders terminals may open in, sent when they change: the projects, discovered repository
   * roots, scratch folders and sessions' worktrees.
   */
  sendFolders(): void {
    const paths = [...this.core.projects.terminalPaths(), ...this.core.sessions.sessionFolders()]
    const key = paths.join('\n')
    if (key === this.sentFolders) return
    this.sentFolders = key
    this.options.send({ type: 'host:projects', paths })
  }

  reportProcesses(processes: AgentProcess[]): void {
    const json = JSON.stringify(processes)
    if (json === this.lastProcesses) return
    this.lastProcesses = json
    this.options.send({ type: 'host:agent-processes', processes })
  }

  /** `host:battery`: whether the computer runs on battery, which main reads on Windows. */
  battery(onBattery: boolean): void {
    this._onBattery = onBattery
  }

  /** Enables or disables periodic `host:live-activity` snapshot builds based on parent demand. */
  setLiveActivityEnabled(enabled: boolean): void {
    if (enabled === this.liveActivityEnabled) return
    this.liveActivityEnabled = enabled
    if (!enabled) {
      if (this.activityTimer) {
        clearTimeout(this.activityTimer)
        this.activityTimer = null
      }
      this.lastActivityJson = ''
      return
    }
    this.reportActivity()
  }

  /** 250ms 防抖合并实时活动快照上报，仅在摘要内容实际变化时发往父进程与 remote-host。 */
  scheduleActivity(): void {
    if (this.parts.lifecycle.stopping || !this.liveActivityEnabled || this.activityTimer) return
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null
      this.reportActivity()
    }, 250)
    this.activityTimer.unref?.()
  }

  private reportActivity(): void {
    if (this.parts.lifecycle.stopping || !this.liveActivityEnabled) return
    const now = Date.now()
    // 保持 `sessions.activitySummaries()` 对 `origin === 'task'` 的过滤边界不变，
    // 在实时活动快照层按整个工作流任务聚合，并按需读取本机活跃步骤会话的实时摘要。
    const activity = buildHostActivitySnapshot({
      now,
      sessions: this.core.sessions.activitySummaries(now),
      tasks: this.parts.workflows.tasks.activityViews(now),
      stepSessionSummary: (sessionId) =>
        this.core.sessions.has(sessionId) ? this.core.sessions.summary(sessionId) : null,
    })
    const json = JSON.stringify(activity)
    if (json === this.lastActivityJson) return
    this.lastActivityJson = json
    this.options.send({ type: 'host:live-activity', activity })
  }

  /** The state files, by what a quit's log calls them; writing one again when idle costs nothing. */
  stateFiles(): QuitStep[] {
    return [
      ['writing the provider library', () => this.parts.providers.providerLibrary.flush()],
      ['writing projects', () => this.core.projects.flush()],
      ['writing sessions', () => this.core.sessions.flush()],
      ['writing remembered choices', () => this.parts.agents.remembered.flush()],
      ['writing agent providers', () => this.parts.providers.agentProvidersStore.flush()],
      ['writing updates', () => this.parts.agents.updates.flush()],
      ['writing the registry listing', () => this.parts.agents.registryListing.flush()],
      ['writing the harness manifest', () => this.parts.agents.harnessManifest.flush()],
      ['writing the star record', () => this.parts.git.star.flush()],
      ['writing the process record', () => this.parts.agents.trees.flush()],
      ['writing agent options', () => this.parts.agents.agentOptions.flush()],
      ['writing prepared sessions', () => this.parts.agents.preparedRecords.flush()],
      ['writing unsent drafts', () => this.parts.stores.sessionDrafts.flush()],
      ['writing discussions', () => this.parts.stores.discussions.flush()],
      ['writing timers', () => this.parts.routines.agentTimers.flush()],
      ['writing the control tree', () => this.parts.control.controlTree.stop()],
      ['writing attachments', () => this.parts.files.attachments.flush()],
      ['writing the market catalog', () => this.parts.market.marketCatalog.flush()],
      ['writing found MCP servers', () => this.parts.mcpLibrary.mcpDiscovery.flush()],
      ['writing skills', () => this.parts.market.marketSkills.flush()],
      ['writing skill usage', () => this.parts.market.skillUsage.flush()],
      ['writing bundles', () => this.parts.market.marketBundles.flush()],
      ['writing plugins', () => this.parts.plugins.plugins.flush()],
      ['writing what plugins did', () => this.parts.plugins.pluginActivity.flush()],
      ['writing plugin recalls', () => this.parts.plugins.pluginRecalls.flush()],
      ['writing publish drafts', () => this.parts.market.publishDrafts.flush()],
      ['writing workflows', () => this.parts.workflows.workflowLibrary.flush()],
      ['writing workflow suggestions', () => this.parts.workflows.workflowSuggestions.flush()],
      ['writing the agent inbox', () => this.parts.cards.agentInbox.flush()],
      ['writing reminders', () => this.parts.cards.reminders.store.flush()],
      ['writing artifact positions', () => this.parts.stores.artifactPositions.flush()],
      ['writing file encodings', () => this.parts.stores.fileEncodings.flush()],
      ['writing artifact files', () => this.parts.artifacts.artifactProjectFiles.flush()],
    ]
  }

  /** Drops the activity report waiting to be sent. */
  cancelReport(): void {
    if (this.activityTimer) {
      clearTimeout(this.activityTimer)
      this.activityTimer = null
    }
  }
}
