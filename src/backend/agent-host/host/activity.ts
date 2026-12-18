// The live activity snapshot main and paired devices show, the processes and folders sent to main,
// and whether the computer runs on battery.

import type { AgentProcess } from '@shared/host-control'
import { buildHostActivitySnapshot } from '../turns/live-activity'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'

export class HostActivity {
  /** Whether the computer runs on battery, as main says on Windows; null until it has. */
  private _onBattery: boolean | null = null
  private lastProcesses = '[]'
  private sentFolders: string | null = null
  private activityTimer: NodeJS.Timeout | null = null
  private lastActivityJson = ''
  private liveActivityEnabled: boolean

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'lifecycle' | 'workflows'>,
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

  /** Drops the activity report waiting to be sent. */
  cancelReport(): void {
    if (this.activityTimer) {
      clearTimeout(this.activityTimer)
      this.activityTimer = null
    }
  }
}
