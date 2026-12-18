// The configuration OpenCode, Codex and Claude Code keep in their own files: what changed since a
// process started, the restart that waits for idle sessions, and the watch on OpenCode's files.

import os from 'node:os'
import path from 'node:path'
import type { AgentId } from '@shared/thread'
import { type Env, getEnv } from '../../../common/node/find-command'
import { pathKey, samePath } from '../../../common/node/paths'
import {
  type ClaudeConfigSnapshot,
  fingerprintClaudeProjectConfig,
  fingerprintClaudeUserConfig,
} from '../claude/config-fingerprint'
import { type CodexCatalogSnapshot, fingerprintCodexCatalog } from '../codex/originator'
import type { AgentConnection } from '../connection'
import {
  fingerprintOpenCodeProjectConfig,
  fingerprintOpenCodeUserConfig,
  type OpenCodeConfigSnapshot,
  openCodeUserWatchTargets,
} from '../opencode/config-fingerprint'
import { OpenCodeFolders } from '../opencode/folders'
import { watchSettings } from '../lifecycle/prepared'
import { zcodeProviderConfigFile } from '../zcode/credentials'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

const OPENCODE_WATCH_DEBOUNCE_MS = 400

export interface OpenCodeConfigCheck {
  user: OpenCodeConfigSnapshot
  project: OpenCodeConfigSnapshot | null
  folderKey: string | null
  projectFp: string | null
  userOptionsChanged: boolean
  projectOptionsChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
}

export interface CodexConfigCheck {
  snapshot: CodexCatalogSnapshot
  optionsChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
}

/** Claude Code 外部配置文件变更检查结果，覆盖用户级与可选项目级 settings*.json。 */
export interface ClaudeConfigCheck {
  user: ClaudeConfigSnapshot
  project: ClaudeConfigSnapshot | null
  folderKey: string | null
  projectFp: string | null
  userOptionsChanged: boolean
  projectOptionsChanged: boolean
  runtimeConfigDirChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
}

export class ExternalConfig {
  private openCodeWatchEnabled = false
  private readonly openCodeWatchers = new Map<AgentId, () => void>()

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'diagnostics' | 'homeDir' | 'platform' | 'reportsDir'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'apiKeys' | 'detection' | 'idle' | 'launch' | 'options' | 'processes' | 'providers'
    >,
  ) {}

  /**
   * 在创建或复用会话前将 `agentId` 的运行态与外部配置变更对齐：
   * 空闲时清理预备草稿并按需重启连接，忙碌时延后刷新/重启并避免打断进行中的会话。
   */
  async syncExternalConfig(agentId: AgentId, folder?: string): Promise<boolean> {
    const slot = this.core.slots.get(agentId)
    if (
      !slot ||
      (slot.def.id !== 'opencode' && slot.def.id !== 'codex' && slot.def.id !== 'claude-code')
    ) {
      return false
    }
    if (
      !this.core.has(agentId) ||
      this.core.stopped ||
      this.core.isDisabled(agentId) ||
      slot.signIn === 'required'
    ) {
      return false
    }
    if (slot.def.id === 'claude-code') {
      const check = await this.inspectClaudeConfig(slot, folder)
      if (!check.stale) return false
      await this.reconcileClaudeRuntime(slot, check)
      return true
    }
    if (slot.def.id === 'codex') {
      const check = await this.inspectCodexConfig(slot)
      if (!check.stale) return false
      await this.reconcileCodexRuntime(slot, check)
      return true
    }
    const check = await this.inspectOpenCodeConfig(slot, folder)
    if (!check.stale) return false
    await this.reconcileOpenCodeRuntime(slot, folder, check)
    return true
  }

  /**
   * Watches OpenCode's user config directories for installed OpenCode agents so editing
   * `opencode.json(c)` refreshes cached models automatically even without a prepared session.
   */
  startOpenCodeConfigWatch(): void {
    if (this.core.stopped) return
    this.openCodeWatchEnabled = true
    this.syncOpenCodeWatchers()
  }

  /** Watches the folders again, while the watch is on, for agents or settings that changed. */
  resyncOpenCodeWatchers(): void {
    if (this.openCodeWatchEnabled && !this.core.stopped) this.syncOpenCodeWatchers()
  }

  /** Ends the watch and forgets the restarts that waited for idle sessions, at quit. */
  shutdown(): void {
    this.openCodeWatchEnabled = false
    for (const unwatch of this.openCodeWatchers.values()) unwatch()
    this.openCodeWatchers.clear()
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

  private syncOpenCodeWatchers(): void {
    for (const unwatch of this.openCodeWatchers.values()) unwatch()
    this.openCodeWatchers.clear()
    if (this.core.stopped || !this.openCodeWatchEnabled) return
    for (const slot of this.core.slots.values()) {
      if (this.core.isDisabled(slot.id)) continue
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) continue
      if (slot.def.id === 'zcode') {
        const ctx = this.parts.options.zcodeConfigContext(slot)
        const file = zcodeProviderConfigFile(ctx.env, ctx.home, ctx.platform)
        const p = ctx.platform === 'win32' ? path.win32 : path.posix
        const unwatch = watchSettings(
          [{ dir: p.dirname(file), names: [p.basename(file)] }],
          () => {
            if (this.core.stopped || this.core.isDisabled(slot.id)) return
            void this.onZCodeProviderConfigChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id !== 'opencode') continue
      const env = this.openCodeEnv(slot)
      const targets = openCodeUserWatchTargets(
        (name) => getEnv(env, name, this.deps.platform),
        this.openCodeHome(env),
        this.deps.platform,
      )
      if (targets.length === 0) continue
      const unwatch = watchSettings(
        targets,
        () => {
          if (this.core.stopped || this.core.isDisabled(slot.id)) return
          if (this.core.has(slot.id)) {
            void this.parts.providers.refreshProviders(slot, true).catch(() => {})
          }
          if (slot.signIn === 'required') return
          if (!slot.runtime && !this.core.hooks.optionsKnown(slot.id)) return
          void this.parts.options.readOptions(slot.id)
        },
        OPENCODE_WATCH_DEBOUNCE_MS,
        (message) => this.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
      )
      this.openCodeWatchers.set(slot.id, unwatch)
    }
  }

  private async onZCodeProviderConfigChanged(slot: Slot): Promise<void> {
    if (this.core.stopped || !this.core.has(slot.id) || this.core.isDisabled(slot.id)) return
    if (slot.signIn === 'required') {
      await this.parts.apiKeys.readZCodeSignIn(slot).catch(() => {})
    }
    if ((slot.signIn as string) === 'required') return
    if (!slot.runtime && !this.core.hooks.optionsKnown(slot.id)) return
    await this.parts.options.readOptions(slot.id)
  }

  clearOpenCodeRuntimeState(slot: Slot): void {
    slot.openCodeRuntimeFingerprint = null
    slot.openCodeRuntimeProjectFingerprints.clear()
    slot.openCodeRestartPending = false
    slot.openCodeProbedFingerprint = null
  }

  clearCodexRuntimeState(slot: Slot): void {
    slot.codexRuntimeFingerprint = null
    slot.codexRestartPending = false
    slot.codexProbedFingerprint = null
  }

  clearClaudeRuntimeState(slot: Slot): void {
    slot.claudeRuntimeFingerprint = null
    slot.claudeRuntimeConfigDir = null
    slot.claudeRuntimeProjectFingerprints.clear()
    slot.claudeRefreshPending = false
    slot.claudeRestartPending = false
    slot.claudeProbedFingerprint = null
  }

  openCodeHome(env: Env): string {
    if (this.deps.homeDir) return this.deps.homeDir
    const homeVar = this.deps.platform === 'win32' ? 'USERPROFILE' : 'HOME'
    return getEnv(env, homeVar, this.deps.platform)?.trim() || os.homedir()
  }

  openCodeEnv(slot: Slot): Env {
    const base = this.parts.launch.startEnv(slot)
    const detection = slot.h.detection
    const specEnv =
      slot.launchSpec?.env ?? (detection?.state === 'available' ? detection.spec?.env : undefined)
    return specEnv ? { ...base, ...specEnv } : base
  }

  async canStartOpenCodeForRefresh(slot: Slot): Promise<boolean> {
    if (this.core.stopped || this.core.isDisabled(slot.id) || slot.signIn === 'required')
      return false
    if (slot.state === 'failed') return false
    if (slot.h.detection === null) await this.parts.detection.detectAll()
    return slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
  }

  private invalidateOpenCodeOffers(connection: AgentConnection, folder?: string): void {
    if (connection instanceof OpenCodeFolders) {
      connection.invalidateOffers(folder)
    }
  }

  async inspectOpenCodeConfig(slot: Slot, folder?: string): Promise<OpenCodeConfigCheck> {
    const env = this.openCodeEnv(slot)
    const platform = this.deps.platform
    const user = await fingerprintOpenCodeUserConfig({
      getEnv: (name) => getEnv(env, name, platform),
      home: this.openCodeHome(env),
      platform,
    })
    const projectFolder =
      folder && !samePath(folder, this.deps.reportsDir, platform) ? folder : null
    const folderKey = projectFolder ? pathKey(projectFolder, platform) : null
    const project = projectFolder
      ? await fingerprintOpenCodeProjectConfig(projectFolder, platform)
      : null
    const projectFp = project?.exists ? project.fingerprint : null
    const meta = this.core.hooks.optionsMeta?.(slot.id) ?? null

    let userOptionsChanged = false
    if (slot.openCodeOptionsFingerprint !== null) {
      userOptionsChanged = user.fingerprint !== slot.openCodeOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        userOptionsChanged = user.fingerprint !== meta.configFingerprint
        if (!userOptionsChanged) slot.openCodeOptionsFingerprint = user.fingerprint
      } else if (meta.observedAt > 0) {
        userOptionsChanged = user.exists && user.latestMtimeMs > meta.observedAt
        if (!userOptionsChanged) {
          slot.openCodeOptionsFingerprint = user.fingerprint
          this.core.hooks.optionsFingerprintSeen?.(slot.id, user.fingerprint)
        }
      } else {
        slot.openCodeOptionsFingerprint = user.fingerprint
      }
    } else if (this.core.hooks.optionsKnown(slot.id)) {
      slot.openCodeOptionsFingerprint = user.fingerprint
    }

    let projectOptionsChanged = false
    if (folderKey !== null) {
      if (slot.openCodeProjectFingerprints.has(folderKey)) {
        projectOptionsChanged = slot.openCodeProjectFingerprints.get(folderKey) !== projectFp
      } else if (
        project?.exists &&
        meta &&
        meta.observedAt > 0 &&
        project.latestMtimeMs > meta.observedAt
      ) {
        projectOptionsChanged = true
      } else {
        slot.openCodeProjectFingerprints.set(folderKey, projectFp)
      }
    }

    let runtimeStale = false
    if (slot.runtime) {
      const userRuntimeChanged =
        slot.openCodeRuntimeFingerprint !== null &&
        user.fingerprint !== slot.openCodeRuntimeFingerprint
      const projectRuntimeChanged =
        folderKey !== null &&
        slot.openCodeRuntimeProjectFingerprints.has(folderKey) &&
        slot.openCodeRuntimeProjectFingerprints.get(folderKey) !== projectFp
      runtimeStale =
        slot.openCodeRestartPending ||
        slot.openCodeOptionsDirty ||
        userRuntimeChanged ||
        projectRuntimeChanged
    }

    const stale =
      userOptionsChanged || projectOptionsChanged || runtimeStale || slot.openCodeOptionsDirty
    const probeKey = `${user.fingerprint}:${folderKey ?? ''}:${projectFp ?? ''}`
    return {
      user,
      project,
      folderKey,
      projectFp,
      userOptionsChanged,
      projectOptionsChanged,
      runtimeStale,
      stale,
      probeKey,
    }
  }

  async reconcileOpenCodeRuntime(
    slot: Slot,
    folder: string | undefined,
    check: OpenCodeConfigCheck,
  ): Promise<void> {
    if (!slot.runtime || !check.runtimeStale) return
    const activeCount = (this.core.hooks.activeSessions ?? this.core.hooks.liveSessions)(slot.id)
    if (activeCount === 0) {
      if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
        await this.core.hooks.dropPrepared(slot.id)
      }
      if (this.core.hooks.liveSessions(slot.id) === 0) {
        await this.parts.processes.stopProcess(slot)
        return
      }
    }
    // Active user sessions are running: never disrupt them; invalidate offer caches and defer
    // the runtime restart until all live sessions finish.
    slot.openCodeRestartPending = true
    if (slot.runtime) this.invalidateOpenCodeOffers(slot.runtime.connection, folder)
  }

  recordOpenCodeOptionsObserved(
    slot: Slot,
    folder: string | undefined,
    check: OpenCodeConfigCheck | null,
  ): void {
    if (slot.def.id !== 'opencode') return
    if (check && slot.openCodeRestartPending) {
      slot.openCodeProbedFingerprint = check.probeKey
      return
    }
    const observedUserFp = slot.openCodeRuntimeFingerprint ?? check?.user.fingerprint ?? null
    if (observedUserFp !== null) {
      slot.openCodeOptionsFingerprint = observedUserFp
      this.core.hooks.optionsFingerprintSeen?.(slot.id, observedUserFp)
    }
    if (check && check.folderKey !== null) {
      slot.openCodeProjectFingerprints.set(check.folderKey, check.projectFp)
      if (slot.runtime) {
        slot.openCodeRuntimeProjectFingerprints.set(check.folderKey, check.projectFp)
      }
    } else if (folder && !samePath(folder, this.deps.reportsDir, this.deps.platform)) {
      const folderKey = pathKey(folder, this.deps.platform)
      void fingerprintOpenCodeProjectConfig(folder, this.deps.platform).then((snap) => {
        const projectFp = snap.exists ? snap.fingerprint : null
        slot.openCodeProjectFingerprints.set(folderKey, projectFp)
        if (slot.runtime) slot.openCodeRuntimeProjectFingerprints.set(folderKey, projectFp)
      })
    }
    slot.openCodeOptionsDirty = false
    slot.openCodeProbedFingerprint = null
  }

  scheduleOpenCodePendingFlush(slot: Slot): void {
    if (slot.openCodeIdleFlush || this.core.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.openCodeIdleFlush = (async () => {
      try {
        if (this.core.stopped || !slot.openCodeRestartPending) return
        if (this.core.hooks.liveSessions(slot.id) > 0) return
        slot.openCodeOptionsDirty = true
        if (slot.runtime) await this.parts.processes.stopProcess(slot)
        if (this.core.stopped || this.core.isDisabled(slot.id) || slot.signIn === 'required') return
        if (this.core.hooks.liveSessions(slot.id) > 0) return
        if (this.core.hooks.optionsKnown(slot.id) || slot.openCodeOptionsDirty) {
          await this.parts.options.readOptions(slot.id)
        }
      } finally {
        slot.openCodeIdleFlush = null
      }
    })()
  }

  async inspectCodexConfig(slot: Slot): Promise<CodexConfigCheck> {
    const env = this.openCodeEnv(slot)
    const snapshot = await fingerprintCodexCatalog(env, {
      platform: this.deps.platform,
      home: this.openCodeHome(env),
    })
    const meta = this.core.hooks.optionsMeta?.(slot.id) ?? null

    let optionsChanged = false
    if (slot.codexOptionsFingerprint !== null) {
      optionsChanged = snapshot.fingerprint !== slot.codexOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        optionsChanged = snapshot.fingerprint !== meta.configFingerprint
        if (!optionsChanged) slot.codexOptionsFingerprint = snapshot.fingerprint
      } else if (meta.observedAt > 0) {
        optionsChanged = snapshot.exists && snapshot.latestMtimeMs > meta.observedAt
        if (!optionsChanged) {
          slot.codexOptionsFingerprint = snapshot.fingerprint
          this.core.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
        }
      } else {
        slot.codexOptionsFingerprint = snapshot.fingerprint
      }
    } else if (this.core.hooks.optionsKnown(slot.id)) {
      slot.codexOptionsFingerprint = snapshot.fingerprint
    }

    let runtimeStale = false
    if (slot.runtime) {
      const runtimeChanged =
        slot.codexRuntimeFingerprint !== null &&
        snapshot.fingerprint !== slot.codexRuntimeFingerprint
      runtimeStale = slot.codexRestartPending || slot.codexOptionsDirty || runtimeChanged
    }

    const stale = optionsChanged || runtimeStale || slot.codexOptionsDirty
    return {
      snapshot,
      optionsChanged,
      runtimeStale,
      stale,
      probeKey: snapshot.fingerprint,
    }
  }

  async reconcileCodexRuntime(slot: Slot, check: CodexConfigCheck): Promise<void> {
    if (!slot.runtime || !check.runtimeStale) return
    const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id)
    if (busyCount === 0) {
      // 无正在执行的回合/审批/后台任务：优雅释放空闲会话与 prepared 草稿后停止旧 app-server，
      // 以便拉起新进程加载最新的 model_catalog_json。
      if (this.core.hooks.liveSessions(slot.id) > 0) {
        await this.core.hooks.accountChanged(slot.id)
      }
      if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
        await this.core.hooks.dropPrepared(slot.id)
      }
      if (this.core.hooks.liveSessions(slot.id) === 0) {
        await this.parts.processes.stopProcess(slot)
        return
      }
    }
    // 仍有忙碌会话：绝不打断正在进行的对话，待其全部空闲后再自动重启并刷新模型列表。
    slot.codexRestartPending = true
  }

  recordCodexOptionsObserved(slot: Slot, check: CodexConfigCheck | null): void {
    if (slot.def.id !== 'codex') return
    if (check && slot.codexRestartPending) {
      slot.codexProbedFingerprint = check.probeKey
      return
    }
    const observedFp = slot.codexRuntimeFingerprint ?? check?.snapshot.fingerprint ?? null
    if (observedFp !== null) {
      slot.codexOptionsFingerprint = observedFp
      this.core.hooks.optionsFingerprintSeen?.(slot.id, observedFp)
    }
    slot.codexOptionsDirty = false
    slot.codexProbedFingerprint = null
  }

  scheduleCodexPendingFlush(slot: Slot): void {
    if (slot.codexIdleFlush || this.core.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.codexIdleFlush = (async () => {
      try {
        if (this.core.stopped || !slot.codexRestartPending) return
        if ((this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id) > 0) return
        if (this.core.hooks.liveSessions(slot.id) > 0) {
          await this.core.hooks.accountChanged(slot.id)
        }
        if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
          await this.core.hooks.dropPrepared(slot.id)
        }
        if (this.core.hooks.liveSessions(slot.id) > 0) return
        slot.codexOptionsDirty = true
        if (slot.runtime) await this.parts.processes.stopProcess(slot)
        if (this.core.stopped || this.core.isDisabled(slot.id) || slot.signIn === 'required') return
        if (this.core.hooks.liveSessions(slot.id) > 0) return
        if (this.core.hooks.optionsKnown(slot.id) || slot.codexOptionsDirty) {
          await this.parts.options.readOptions(slot.id)
        }
      } finally {
        slot.codexIdleFlush = null
      }
    })()
  }

  /** 检查 Claude Code（含附加配置账号）的用户级与可选项目级 settings*.json 指纹是否失效。 */
  async inspectClaudeConfig(slot: Slot, folder?: string): Promise<ClaudeConfigCheck> {
    const env = this.openCodeEnv(slot)
    const platform = this.deps.platform
    const user = await fingerprintClaudeUserConfig({
      getEnv: (name) => getEnv(env, name, platform),
      home: this.openCodeHome(env),
      platform,
      chosen: this.core.chosenFolder(slot),
    })
    const projectFolder =
      folder && !samePath(folder, this.deps.reportsDir, platform) ? folder : null
    const folderKey = projectFolder ? pathKey(projectFolder, platform) : null
    const project = projectFolder
      ? await fingerprintClaudeProjectConfig(projectFolder, platform)
      : null
    const projectFp = project?.exists ? project.fingerprint : null
    const meta = this.core.hooks.optionsMeta?.(slot.id) ?? null

    let userOptionsChanged = false
    if (slot.claudeOptionsFingerprint !== null) {
      userOptionsChanged = user.fingerprint !== slot.claudeOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        userOptionsChanged = user.fingerprint !== meta.configFingerprint
        if (!userOptionsChanged) slot.claudeOptionsFingerprint = user.fingerprint
      } else if (meta.observedAt > 0) {
        // 首次升级尚无持久化指纹：以 mtime > observedAt 兼容判断是否已变更，未变更则补写指纹基线避免无谓冷启。
        userOptionsChanged = user.exists && user.latestMtimeMs > meta.observedAt
        if (!userOptionsChanged) {
          slot.claudeOptionsFingerprint = user.fingerprint
          this.core.hooks.optionsFingerprintSeen?.(slot.id, user.fingerprint)
        }
      } else {
        slot.claudeOptionsFingerprint = user.fingerprint
      }
    } else if (this.core.hooks.optionsKnown(slot.id)) {
      slot.claudeOptionsFingerprint = user.fingerprint
    }

    let projectOptionsChanged = false
    if (folderKey !== null) {
      if (slot.claudeProjectFingerprints.has(folderKey)) {
        projectOptionsChanged = slot.claudeProjectFingerprints.get(folderKey) !== projectFp
      } else if (
        project?.exists &&
        meta &&
        meta.observedAt > 0 &&
        project.latestMtimeMs > meta.observedAt
      ) {
        projectOptionsChanged = true
      } else {
        slot.claudeProjectFingerprints.set(folderKey, projectFp)
      }
    }

    let runtimeConfigDirChanged = false
    let runtimeStale = false
    if (slot.runtime) {
      runtimeConfigDirChanged =
        slot.claudeRuntimeConfigDir !== null &&
        !samePath(user.configDir, slot.claudeRuntimeConfigDir, platform)
      const userRuntimeChanged =
        slot.claudeRuntimeFingerprint !== null && user.fingerprint !== slot.claudeRuntimeFingerprint
      const projectRuntimeChanged =
        folderKey !== null &&
        slot.claudeRuntimeProjectFingerprints.has(folderKey) &&
        slot.claudeRuntimeProjectFingerprints.get(folderKey) !== projectFp
      runtimeStale =
        slot.claudeRefreshPending ||
        slot.claudeRestartPending ||
        slot.claudeOptionsDirty ||
        runtimeConfigDirChanged ||
        userRuntimeChanged ||
        projectRuntimeChanged
    }

    const stale =
      userOptionsChanged || projectOptionsChanged || runtimeStale || slot.claudeOptionsDirty
    const probeKey = `${user.fingerprint}:${folderKey ?? ''}:${projectFp ?? ''}`
    return {
      user,
      project,
      folderKey,
      projectFp,
      userOptionsChanged,
      projectOptionsChanged,
      runtimeConfigDirChanged,
      runtimeStale,
      stale,
      probeKey,
    }
  }

  /**
   * 对齐运行中的 Claude Code 连接：
   * - 无活跃会话时先清理预备草稿并停止旧连接，以便拉起干净实例；
   * - 有空闲会话时保留会话不打断，仅清理多余预备草稿（配置目录本身变更时延后重启）；
   * - 有忙碌会话时绝不打断进行中的回合，延后至空闲后刷新。
   */
  async reconcileClaudeRuntime(slot: Slot, check: ClaudeConfigCheck): Promise<void> {
    if (!slot.runtime || !check.runtimeStale) return
    const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id)
    const activeCount = (this.core.hooks.activeSessions ?? this.core.hooks.liveSessions)(slot.id)
    if (busyCount > 0) {
      slot.claudeRefreshPending = true
      if (check.runtimeConfigDirChanged) slot.claudeRestartPending = true
      return
    }
    if (activeCount === 0) {
      if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
        await this.core.hooks.dropPrepared(slot.id)
      }
      if (this.core.hooks.liveSessions(slot.id) === 0) {
        await this.parts.processes.stopProcess(slot)
        return
      }
    } else if (
      this.core.hooks.liveSessions(slot.id) > activeCount &&
      this.core.hooks.dropPrepared
    ) {
      // 保留已打开的用户空闲会话，仅丢弃基于旧配置创建的未采用预备草稿。
      await this.core.hooks.dropPrepared(slot.id)
    }
    if (check.runtimeConfigDirChanged) {
      slot.claudeRestartPending = true
    }
  }

  /** 将已成功观测到的 Claude Code 选项对应的配置指纹同步到内存与 agent-options.json。 */
  recordClaudeOptionsObserved(
    slot: Slot,
    folder: string | undefined,
    check: ClaudeConfigCheck | null,
  ): void {
    if (slot.def.id !== 'claude-code') return
    if (check && slot.claudeRestartPending) {
      slot.claudeProbedFingerprint = check.probeKey
      return
    }
    const observedUserFp = check?.user.fingerprint ?? slot.claudeRuntimeFingerprint ?? null
    if (observedUserFp !== null) {
      slot.claudeOptionsFingerprint = observedUserFp
      if (slot.runtime) slot.claudeRuntimeFingerprint = observedUserFp
      this.core.hooks.optionsFingerprintSeen?.(slot.id, observedUserFp)
    }
    if (check && check.folderKey !== null) {
      slot.claudeProjectFingerprints.set(check.folderKey, check.projectFp)
      if (slot.runtime) {
        slot.claudeRuntimeProjectFingerprints.set(check.folderKey, check.projectFp)
      }
    } else if (folder && !samePath(folder, this.deps.reportsDir, this.deps.platform)) {
      const folderKey = pathKey(folder, this.deps.platform)
      void fingerprintClaudeProjectConfig(folder, this.deps.platform).then((snap) => {
        const projectFp = snap.exists ? snap.fingerprint : null
        slot.claudeProjectFingerprints.set(folderKey, projectFp)
        if (slot.runtime) slot.claudeRuntimeProjectFingerprints.set(folderKey, projectFp)
      })
    }
    slot.claudeRefreshPending = false
    slot.claudeOptionsDirty = false
    slot.claudeProbedFingerprint = null
  }

  /** 忙碌会话归零（或需要重启时活跃会话归零）后自动补刷 Claude Code 模型列表。 */
  scheduleClaudePendingFlush(slot: Slot): void {
    if (slot.claudeIdleFlush || this.core.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.claudeIdleFlush = (async () => {
      try {
        if (this.core.stopped || (!slot.claudeRefreshPending && !slot.claudeRestartPending)) return
        const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id)
        if (busyCount > 0) return
        const activeCount = (this.core.hooks.activeSessions ?? this.core.hooks.liveSessions)(
          slot.id,
        )
        if (slot.claudeRestartPending) {
          if (activeCount > 0) return
          if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
            await this.core.hooks.dropPrepared(slot.id)
          }
          if (this.core.hooks.liveSessions(slot.id) > 0) return
          slot.claudeRestartPending = false
          slot.claudeRefreshPending = false
          slot.claudeProbedFingerprint = null
          slot.claudeOptionsDirty = true
          if (slot.runtime) await this.parts.processes.stopProcess(slot)
        } else {
          if (activeCount === 0) {
            if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
              await this.core.hooks.dropPrepared(slot.id)
            }
            if (this.core.hooks.liveSessions(slot.id) === 0 && slot.runtime) {
              await this.parts.processes.stopProcess(slot)
            }
          }
          slot.claudeRefreshPending = false
          slot.claudeProbedFingerprint = null
          slot.claudeOptionsDirty = true
        }
        if (
          this.core.stopped ||
          !this.core.has(slot.id) ||
          this.core.isDisabled(slot.id) ||
          slot.signIn === 'required'
        ) {
          return
        }
        if ((this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id) > 0) {
          slot.claudeRefreshPending = true
          return
        }
        if (this.core.hooks.optionsKnown(slot.id) || slot.claudeOptionsDirty) {
          await this.parts.options.readOptions(slot.id)
        }
      } finally {
        slot.claudeIdleFlush = null
        if (
          !this.core.stopped &&
          slot.runtime &&
          this.core.hooks.liveSessions(slot.id) === 0 &&
          !slot.idleTimer
        ) {
          this.parts.idle.sessionsChanged(slot.id)
        }
      }
    })()
  }
}
