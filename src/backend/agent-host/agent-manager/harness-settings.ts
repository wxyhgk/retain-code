// The harnesses' own settings Kettu shows: full access, Claude Code's common settings, automatic
// compaction and Codebuddy Code's site.

import { stat } from 'node:fs/promises'
import os from 'node:os'
import type {
  AutoCompactChange,
  AutoCompactSettings,
  ClaudeSettingChange,
  ClaudeSettings,
  CodebuddySettings,
  CodebuddySiteChange,
} from '@shared/agent-host'
import { takesAutoCompact } from '@shared/auto-compact'
import { piPermissionModesEnabled } from '@shared/settings'
import { type AgentId, type ConfigOption, harnessOf } from '@shared/thread'
import { getEnv } from '../../../common/node/find-command'
import { configLocations } from '../agent-config/agent-details'
import { type CompactPlace, readAutoCompact, writeAutoCompact } from '../auto-compact/settings'
import { allowsBypassPermissions } from '../claude/config'
import {
  type ListedModel,
  readClaudeDefaultMode,
  readClaudeSettings,
  writeClaudeSetting,
} from '../claude/user-settings'
import { readCodebuddySite, shellOverrides, writeCodebuddySite } from '../codebuddy/user-settings'
import type { CodexRequest } from '../codex/rpc'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { defaultMode as harnessDefaultMode, isRanked } from '../turns/started-mode'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { readCodexDefaultMode } from '../codex/originator'

export class HarnessSettings {
  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'diagnostics' | 'env' | 'platform' | 'settings'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'apiKeys' | 'configWatch' | 'detection' | 'launch' | 'roster' | 'status'
    >,
  ) {}

  /**
   * Whether `agentId` can offer Full access on this host right now. Claude Code disables
   * `bypassPermissions` when running as root unless `IS_SANDBOX=1` is set in its environment;
   * Antigravity depends on the initialized session router flag.
   */
  offersFullAccess(agentId: AgentId): boolean {
    const harness = harnessOf(agentId)
    if (!isRanked(harness)) return false
    if (harness === 'claude-code') {
      const slot = this.core.slots.get(agentId)
      const live = slot?.runtime?.connection
      if (live?.offersFullAccess) return live.offersFullAccess()
      return allowsBypassPermissions(
        slot ? this.parts.launch.startEnv(slot) : this.deps.env.agentEnv(agentId),
      )
    }
    if (harness === 'antigravity') {
      const live = this.core.slots.get(agentId)?.runtime?.connection
      if (live?.offersFullAccess) return live.offersFullAccess()
    }
    return true
  }

  /**
   * The permission mode a new session of `agentId` opens with in `cwd` when Settings > Agents sets
   * none, or null for an unranked harness. For Claude Code and Codex this prefers the live
   * connection's config resolution and falls back to reading their settings files from disk.
   */
  async defaultMode(agentId: AgentId, cwd: string | null): Promise<string | null> {
    const harness = harnessOf(agentId)
    if (!isRanked(harness)) return null
    if (harness === 'pi' && !piPermissionModesEnabled(this.deps.settings())) return null
    if (harness === 'codex') {
      const slot = this.core.slots.get(agentId)
      if (!slot) return harnessDefaultMode(harness)
      const live = slot.runtime?.connection
      if (live?.defaultMode && cwd !== null) {
        try {
          return await live.defaultMode(cwd)
        } catch {
          // Fall through to reading config.toml from disk.
        }
      }
      try {
        const env = this.parts.configWatch.openCodeEnv(slot)
        return await readCodexDefaultMode(env, {
          platform: this.deps.platform,
          home: this.parts.configWatch.openCodeHome(env),
        })
      } catch {
        return harnessDefaultMode(harness)
      }
    }
    if (harness !== 'claude-code') return harnessDefaultMode(harness)
    const slot = this.core.slots.get(agentId)
    if (!slot) return harnessDefaultMode(harness)
    const live = slot.runtime?.connection
    if (live?.defaultMode && cwd !== null) {
      try {
        return await live.defaultMode(cwd)
      } catch {
        // Fall through to reading settings from disk.
      }
    }
    try {
      return await readClaudeDefaultMode(
        this.settingsFile(slot),
        cwd,
        this.offersFullAccess(agentId),
      )
    } catch {
      return harnessDefaultMode(harness)
    }
  }

  /** A Claude Code agent's auto-compact windows and prompt cache duration, from its settings file. */
  async claudeSettings(agentId: AgentId, listed: readonly ListedModel[]): Promise<ClaudeSettings> {
    const slot = this.claudeSlot(agentId)
    await this.parts.detection.detectAll()
    return readClaudeSettings(this.settingsFile(slot), listed)
  }

  /** Writes one of them into the settings file; a session opened later reads it. */
  async setClaudeSetting(agentId: AgentId, change: ClaudeSettingChange): Promise<void> {
    const slot = this.claudeSlot(agentId)
    await this.parts.detection.detectAll()
    await writeClaudeSetting(this.settingsFile(slot), change)
    this.deps.diagnostics.event(agentId, 'claude setting', change.setting)
  }

  private claudeSlot(agentId: AgentId): Slot {
    const slot = this.core.registeredSlot(agentId)
    if (slot.def.id !== 'claude-code') {
      throw invalidParams(t('agent.noSettings', { agent: slot.def.name }))
    }
    return slot
  }

  /** The agent's auto-compact setting, from its harness's own configuration. */
  async autoCompact(
    agentId: AgentId,
    config: readonly ConfigOption[] | undefined,
    codex: () => Promise<CodexRequest>,
  ): Promise<AutoCompactSettings> {
    return readAutoCompact(await this.compactPlace(agentId, config, codex))
  }

  /** Writes one value there; a session opened later reads it. */
  async setAutoCompact(
    agentId: AgentId,
    change: AutoCompactChange,
    codex: () => Promise<CodexRequest>,
  ): Promise<void> {
    await writeAutoCompact(await this.compactPlace(agentId, undefined, codex), change)
    this.deps.diagnostics.event(agentId, 'auto-compact', change.model === null ? 'all' : 'model')
  }

  private async compactPlace(
    agentId: AgentId,
    config: readonly ConfigOption[] | undefined,
    codex: () => Promise<CodexRequest>,
  ): Promise<CompactPlace> {
    const slot = this.core.registeredSlot(agentId)
    if (!takesAutoCompact(agentId)) {
      throw invalidParams(t('agent.noAutoCompact', { agent: slot.def.name }))
    }
    await this.parts.detection.detectAll()
    return {
      harness: slot.def.id,
      file: slot.def.id === 'codex' ? '' : await this.existingSettingsFile(slot),
      version: this.parts.status.status(agentId).version,
      config,
      codex,
    }
  }

  /** A Codebuddy Code agent's site, from its settings file, and the shell variables over it. */
  async codebuddySettings(agentId: AgentId): Promise<CodebuddySettings> {
    const slot = this.codebuddySlot(agentId)
    await this.parts.detection.detectAll()
    const env = this.deps.env.agentEnv(slot.id)
    return {
      ...(await readCodebuddySite(this.settingsFile(slot))),
      shellOverrides: shellOverrides((name) => getEnv(env, name, this.deps.platform)),
    }
  }

  /** Writes the site into the settings file; the next start of the agent talks to it. */
  async setCodebuddySite(agentId: AgentId, change: CodebuddySiteChange): Promise<void> {
    const slot = this.codebuddySlot(agentId)
    await this.parts.detection.detectAll()
    await writeCodebuddySite(this.settingsFile(slot), change)
    this.deps.diagnostics.event(agentId, 'codebuddy site', change.site)
    await this.parts.apiKeys.credentialsChanged(slot)
  }

  private codebuddySlot(agentId: AgentId): Slot {
    const slot = this.core.registeredSlot(agentId)
    if (slot.def.id !== 'codebuddy') {
      throw invalidParams(t('agent.noSite', { agent: slot.def.name }))
    }
    return slot
  }

  /** The agent's dsh home, where its `.credentials.yaml` lives. */
  dshFolder(slot: Slot): string {
    const folder = this.parts.roster.configFolder(slot.id)
    if (!folder) throw new Error(t('agent.noConfigFolder', { agent: slot.name }))
    return folder
  }

  /** The first of the agent's settings files that exists, else the one it reads first. */
  private async existingSettingsFile(slot: Slot): Promise<string> {
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(slot.id)
    const candidates =
      configLocations(
        slot.def.id,
        (name) => getEnv(env, name, platform),
        os.homedir(),
        platform,
        this.core.chosenFolder(slot),
      ).find((location) => location.id === 'settings')?.candidates ?? []
    for (const file of candidates) {
      if (
        await stat(file).then(
          (info) => info.isFile(),
          () => false,
        )
      )
        return file
    }
    if (!candidates[0]) throw new Error(t('agent.noSettingsFile', { agent: slot.name }))
    return candidates[0]
  }

  /** The agent's settings file, where Claude Code reads the variables of its `env`. */
  settingsFile(slot: Slot): string {
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(slot.id)
    const file = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
      this.core.chosenFolder(slot),
    ).find((location) => location.id === 'settings')?.candidates[0]
    if (!file) throw new Error(t('agent.noSettingsFile', { agent: slot.name }))
    return file
  }
}
