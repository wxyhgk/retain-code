// The configuration OpenCode, Codex and Claude Code keep in their own files: what changed since a
// process started, the restart that waits for idle sessions, and the watch on OpenCode's files.

import type { AgentId } from '@shared/thread'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

export class ExternalConfig {
  constructor(
    private readonly core: AgentCore,
    private readonly parts: Pick<AgentParts, 'configWatch'>,
  ) {}

  /**
   * 在创建或复用会话前将 `agentId` 的运行态与外部配置变更对齐：
   * 空闲时清理预备草稿并按需重启连接，忙碌时延后刷新/重启并避免打断进行中的会话。
   */
  syncExternalConfig(agentId: AgentId, folder?: string): Promise<boolean> {
    return this.parts.configWatch.syncExternalConfig(agentId, folder)
  }

  /**
   * Watches OpenCode's user config directories for installed OpenCode agents so editing
   * `opencode.json(c)` refreshes cached models automatically even without a prepared session.
   */
  startOpenCodeConfigWatch(): void {
    this.parts.configWatch.startOpenCodeConfigWatch()
    this.parts.configWatch.startListWatch()
  }

  /** Watches the folders again, while the watch is on, for agents or settings that changed. */
  resyncOpenCodeWatchers(): void {
    const { configWatch } = this.parts
    if (configWatch.openCodeWatchEnabled && !this.core.stopped) configWatch.syncOpenCodeWatchers()
  }

  /** Ends the watch and forgets the restarts that waited for idle sessions, at quit. */
  shutdown(): void {
    const { configWatch } = this.parts
    configWatch.stopListWatch()
    configWatch.openCodeWatchEnabled = false
    for (const unwatch of configWatch.openCodeWatchers.values()) unwatch()
    configWatch.openCodeWatchers.clear()
    for (const slot of this.core.slots.values()) {
      slot.openCodeRestartPending = false
      slot.openCodeOptionsDirty = false
      slot.openCodeProbedFingerprint = null
      slot.codexRestartPending = false
      slot.codexOptionsDirty = false
      slot.codexProbedFingerprint = null
      slot.claudeRefreshPending = false
      slot.claudeRestartPending = false
      slot.claudeOptionsDirty = false
      slot.claudeProbedFingerprint = null
    }
  }
}
