// An agent's options (models, modes and the rest), read in a hidden session or from its
// configuration, and when the cached ones are stale.

import { mkdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import { type Env, getEnv } from '../../../common/node/find-command'
import { pathKey } from '../../../common/node/paths'
import { fingerprintHermesConfig, readHermesConfigOption } from '../acp/hermes-config'
import { hasModelOption } from '../agent-config/agent-options'
import { type AgentDefinition, binaryProgramOf } from '../catalog'
import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { buildZCodeConfigOptions } from '../zcode/connection'
import { fingerprintZCodeProviderConfig, resolveZCodeConfigEnv } from '../zcode/credentials'
import { agentError } from './agent-error'
import type { AgentManagerDeps, AgentRuntime } from './deps'
import type { ClaudeConfigCheck, CodexConfigCheck, OpenCodeConfigCheck } from './external-config'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { hasEmptyAgyModelTable } from '../acp/agy-model'
import { antigravityLimitsExpectMultipleModels } from '../vendor-usage/antigravity'
import { validAgyModelChoices, isSuspiciousAgyModelShrink } from '../acp/agy-model'
import { throughGateway } from './limits'
import type { PlanLimit } from '@shared/agent-host'

const MAX_CONCURRENT_GENERIC_OPTIONS_REFRESH = 2

interface GenericOptionsCheck {
  fingerprint: string | null
  stale: boolean
}

interface ZCodeConfigCheck {
  file: string
  exists: boolean
  mtimeMs: number
  fingerprint: string
  stale: boolean
}

/** Whether the agent runs each session in a process of its own, through the session router. */
function runsPerSession(def: AgentDefinition): boolean {
  return (def.launch.kind === 'binary' || def.launch.kind === 'package') && !!def.launch.perSession
}

export class AgentOptions {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'diagnostics' | 'homeDir' | 'platform' | 'reportsDir'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'antigravity'
      | 'cursor'
      | 'detection'
      | 'externalConfig'
      | 'idle'
      | 'launch'
      | 'limits'
      | 'roster'
      | 'signIn'
      | 'status'
    >,
  ) {}

  /**
   * Notes a session of the agent opening until `start` settles. Meanwhile the agent's own reads
   * wait when each session runs in a process of its own, so they do not compete with the
   * session's start.
   */
  whileOpening<T>(agentId: AgentId, start: Promise<T>): Promise<T> {
    const slot = this.core.slots.get(agentId)
    if (!slot) return start
    const settled = start.then(
      () => {},
      () => {},
    )
    slot.openings.add(settled)
    void settled.then(() => slot.openings.delete(settled))
    return start
  }

  /** Waits for the agent's sessions that are opening now, at most `openingWaitMs`. */
  async afterOpenings(slot: Slot): Promise<void> {
    if (!runsPerSession(slot.def) || slot.openings.size === 0) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      Promise.all(slot.openings),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.core.timings.openingWaitMs)
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  private hermesConfigOptions(slot: Slot) {
    const env = this.parts.externalConfig.openCodeEnv(slot)
    return {
      env,
      home: this.parts.externalConfig.openCodeHome(env),
      platform: this.deps.platform,
      chosen: this.core.chosenFolder(slot),
    }
  }

  private async hasStaleHermesConfig(slot: Slot): Promise<boolean> {
    if (!this.core.hooks.optionsKnown(slot.id)) return false
    const last =
      slot.hermesConfigFingerprint ??
      this.core.hooks.optionsMeta?.(slot.id)?.configFingerprint ??
      null
    if (last === null) return false
    const current = await fingerprintHermesConfig(this.hermesConfigOptions(slot))
    return current !== last
  }

  /**
   * Populates Hermes Agent's cached `model` option directly from `config.yaml` without spawning
   * an unprompted ACP session. Degrades cleanly when `config.yaml` is missing, unreadable, or
   * malformed.
   */
  private async readHermesConfigModels(
    slot: Slot,
    log: (message: string) => void,
  ): Promise<ConfigOption[] | null> {
    const read = await readHermesConfigOption(this.hermesConfigOptions(slot))
    if (!read.option) {
      if (read.path) {
        log(`no recognizable models found in ${read.path}`)
      }
      return null
    }
    const config = [read.option]
    this.core.hooks.optionsSeen(slot.id, config, this.deps.reportsDir)
    slot.hermesConfigFingerprint = read.fingerprint
    this.core.hooks.optionsFingerprintSeen?.(slot.id, read.fingerprint)
    return config
  }

  zcodeConfigContext(slot: Slot): { env: Env; home: string; platform: Platform } {
    const rawEnv = this.parts.launch.startEnv(slot)
    const chosen = this.core.chosenFolder(slot)
    const base: Env =
      chosen && slot.def.configVariable ? { ...rawEnv, [slot.def.configVariable]: chosen } : rawEnv
    const home =
      (this.deps.platform === 'win32'
        ? getEnv(base, 'USERPROFILE', this.deps.platform)
        : getEnv(base, 'HOME', this.deps.platform)
      )?.trim() ||
      this.deps.homeDir ||
      os.homedir()
    const detection = slot.h.detection
    const specEnv =
      slot.launchSpec?.env ?? (detection?.state === 'available' ? detection.spec?.env : undefined)
    const env = resolveZCodeConfigEnv({
      env: base,
      specEnv,
      home,
      platform: this.deps.platform,
    })
    return { env, home, platform: this.deps.platform }
  }

  /**
   * Checks whether ZCode's cached options lag behind `provider_config.json`, including legacy
   * non-provisional caches that stored only `mode` before `defaultModelSelection` was configured.
   */
  private async inspectZCodeConfig(slot: Slot): Promise<ZCodeConfigCheck> {
    const snapshot = await fingerprintZCodeProviderConfig(this.zcodeConfigContext(slot))
    if (!this.core.hooks.optionsKnown(slot.id)) {
      return { ...snapshot, stale: false }
    }
    const meta = this.core.hooks.optionsMeta?.(slot.id) ?? null
    const last = slot.zcodeConfigFingerprint ?? meta?.configFingerprint ?? null
    if (last !== null && last.startsWith('zcode:')) {
      const stale = snapshot.fingerprint !== last
      if (!stale && slot.zcodeConfigFingerprint === null) {
        slot.zcodeConfigFingerprint = snapshot.fingerprint
      }
      return { ...snapshot, stale }
    }
    if (!meta) {
      return { ...snapshot, stale: false }
    }
    const missingModel = meta.hasModelOption === false
    const modifiedAfterObserved =
      snapshot.exists && meta.observedAt > 0 && snapshot.mtimeMs > meta.observedAt
    if (missingModel || modifiedAfterObserved) {
      return { ...snapshot, stale: true }
    }
    slot.zcodeConfigFingerprint = snapshot.fingerprint
    this.core.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
    return { ...snapshot, stale: false }
  }

  /**
   * Populates ZCode's mode and active default model directly from `provider_config.json` without
   * spawning a CLI process, then persists the file fingerprint so unchanged model-less configs
   * are not re-probed in a tight loop.
   */
  private async readZCodeConfigOptions(slot: Slot): Promise<ConfigOption[]> {
    const ctx = this.zcodeConfigContext(slot)
    const snapshot = await fingerprintZCodeProviderConfig(ctx)
    const config = await buildZCodeConfigOptions(ctx)
    this.core.hooks.optionsSeen(slot.id, config, this.deps.reportsDir)
    slot.zcodeConfigFingerprint = snapshot.fingerprint
    this.core.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
    return config
  }

  /**
   * Schedules a background options re-read after a meaningful account or subscription-plan change
   * on a signed-in running agent. Coalesces concurrent requests so an in-flight read runs one
   * fresh follow-up instead of looping or dropping the newer plan's model list.
   */
  scheduleOptionsRefresh(slot: Slot): void {
    if (this.core.stopped || !this.core.has(slot.id) || this.core.isDisabled(slot.id)) return
    if (slot.signIn === 'required') return
    if (slot.def.id === 'antigravity' && this.parts.antigravity.antigravityBusy(slot)) {
      slot.agyOptionsRefreshPending = true
      return
    }
    if (!slot.runtime) {
      if (slot.starting) slot.optionsRefreshPending = true
      return
    }
    if (!slot.runtime.connection.unpromptedSessions) return
    if (slot.optionsRun) {
      slot.optionsRefreshPending = true
      return
    }
    void this.readOptions(slot.id)
  }

  /**
   * Reads a running agent's config options for the agent menu again, from `session/new` in a
   * hidden session in `folder`, or in the hidden folder, that is removed at once. An agent that is
   * not running is not started for it, and only one whose hidden sessions can be removed without
   * a trace is read. Never rejects: a failure, or no answer within `optionsMs`, is logged.
   */
  readOptions(agentId: AgentId, folder?: string): Promise<void> {
    const slot = this.core.slot(agentId)
    slot.optionsRun ??= this.openForOptions(slot, folder)
      .then(() => {})
      .finally(() => {
        slot.optionsRun = null
        if (slot.optionsRefreshPending) {
          slot.optionsRefreshPending = false
          this.scheduleOptionsRefresh(slot)
        }
      })
    return slot.optionsRun
  }

  /**
   * The config options a hidden session in `folder` reports now, starting the agent when it is
   * not running. Null when it reads none unprompted, must sign in, answered nothing in time or
   * failed; a failure is logged.
   */
  async readConfig(agentId: AgentId, folder: string): Promise<ConfigOption[] | null> {
    if (!this.core.has(agentId) || this.core.isDisabled(agentId)) return null
    const slot = this.core.slots.get(agentId)
    if (!slot) return null
    await slot.optionsRun?.catch(() => {})
    await slot.firstOptionsRun?.catch(() => {})
    return this.openForOptions(slot, folder, true)
  }

  private async openForOptions(
    slot: Slot,
    folder: string | undefined,
    start = false,
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    await this.afterOpenings(slot)
    // A limits report running meanwhile reads them too.
    await slot.limitsRun?.catch(() => {})
    if (slot.signIn === 'required') return null
    if (slot.def.id === 'antigravity' && this.parts.antigravity.antigravityBusy(slot)) {
      // Spawning a temporary hidden `agy acp` process in the shared `appDataDir` while active
      // turns or subagents are running triggers startup SQLite recovery on
      // `conversation_summaries.db`. Defer until the Antigravity home becomes idle.
      slot.agyOptionsRefreshPending = true
      return null
    }
    const prevState = slot.state
    const prevDetail = slot.detail
    const prevFailures = [...slot.failures]
    const wasRunning = Boolean(slot.runtime)
    let openCodeCheck: OpenCodeConfigCheck | null = null
    let codexCheck: CodexConfigCheck | null = null
    let claudeCheck: ClaudeConfigCheck | null = null
    let genericCheck: GenericOptionsCheck | null = null
    let shouldStart = start
    let autoStartedForConfig = false
    try {
      if (slot.def.id === 'opencode') {
        openCodeCheck = await this.parts.externalConfig.inspectOpenCodeConfig(slot, folder)
        if (openCodeCheck.stale) {
          await this.parts.externalConfig.reconcileOpenCodeRuntime(slot, folder, openCodeCheck)
          if (!slot.runtime && (await this.parts.externalConfig.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (slot.def.id === 'codex') {
        codexCheck = await this.parts.externalConfig.inspectCodexConfig(slot)
        if (codexCheck.stale) {
          await this.parts.externalConfig.reconcileCodexRuntime(slot, codexCheck)
          if (!slot.runtime && (await this.parts.externalConfig.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (slot.def.id === 'claude-code') {
        claudeCheck = await this.parts.externalConfig.inspectClaudeConfig(slot, folder)
        if (claudeCheck.stale) {
          await this.parts.externalConfig.reconcileClaudeRuntime(slot, claudeCheck)
          const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
          if (slot.runtime && busyCount > 0 && !start) {
            // 存在忙碌会话时延迟后台刷新，避免在回合执行中抢占资源或干扰正在运行的会话。
            slot.claudeRefreshPending = true
            slot.claudeProbedFingerprint = claudeCheck.probeKey
            return null
          }
          if (!slot.runtime && (await this.parts.externalConfig.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (this.usesGenericOptionsFreshness(slot)) {
        genericCheck = await this.inspectGenericOptions(slot)
        if (
          genericCheck.stale &&
          !slot.runtime &&
          (await this.parts.externalConfig.canStartOpenCodeForRefresh(slot))
        ) {
          shouldStart = true
          autoStartedForConfig = !start
        }
      }
      if (slot.def.id === 'cursor') {
        if (this.core.hooks.optionsKnown(agentId)) return null
        if (slot.h.detection === null) await this.parts.detection.detectAll()
        const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
        if (!hasSpec && !slot.runtime) {
          if (!shouldStart) return null
          await this.parts.launch.ensureReady(agentId)
          if (this.core.hooks.optionsKnown(agentId) || (slot.signIn as string) === 'required')
            return null
        }
        return await this.parts.cursor.readCursorCliModels(slot, log, { strict: false })
      }
      if (slot.def.id === 'hermes') {
        const stale = await this.hasStaleHermesConfig(slot)
        if (!start && this.core.hooks.optionsKnown(agentId) && !stale) return null
        return await this.readHermesConfigModels(slot, log)
      }
      if (slot.def.id === 'zcode') {
        if (slot.h.detection === null) await this.parts.detection.detectAll()
        if ((slot.signIn as string) === 'required') return null
        const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
        if (!hasSpec && !slot.runtime) return null
        const check = await this.inspectZCodeConfig(slot)
        if (!start && this.core.hooks.optionsKnown(agentId) && !check.stale) return null
        return await this.readZCodeConfigOptions(slot)
      }
      const runtime = shouldStart
        ? await this.parts.launch.ensureReady(agentId)
        : this.parts.roster.runtime(agentId)
      if (!runtime?.connection.unpromptedSessions) {
        if (runtime && genericCheck) {
          const current = await this.computeGenericOptionsFingerprint(slot)
          slot.genericOptionsUnsupportedFingerprint =
            current.fingerprint ?? genericCheck.fingerprint
        }
        return null
      }
      const config = await this.readInHiddenSession(slot, runtime, log, folder, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(codexCheck?.stale),
      })
      if (slot.def.id === 'opencode' && config && config.length > 0) {
        this.parts.externalConfig.recordOpenCodeOptionsObserved(slot, folder, openCodeCheck)
      } else if (slot.def.id === 'codex' && config && config.length > 0) {
        this.parts.externalConfig.recordCodexOptionsObserved(slot, codexCheck)
      } else if (slot.def.id === 'claude-code' && config && config.length > 0) {
        this.parts.externalConfig.recordClaudeOptionsObserved(slot, folder, claudeCheck)
      } else if (this.usesGenericOptionsFreshness(slot)) {
        if (config && config.length > 0) {
          const healthyModels =
            hasModelOption(config) &&
            !(
              slot.def.id === 'antigravity' &&
              antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
              validAgyModelChoices(config).length <= 1
            )
          await this.recordGenericOptionsObserved(slot, genericCheck, healthyModels)
        } else if (genericCheck?.stale) {
          slot.genericOptionsProbedAt = Date.now()
          slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
        }
      }
      return config
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        this.parts.signIn.authRequired(agentId)
        return null
      }
      if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
      // A background config-change refresh (e.g. mid-edit invalid JSON) must not wedge the slot
      // in `failed` and block subsequent refreshes once the user saves valid config.
      if (
        autoStartedForConfig &&
        !slot.runtime &&
        prevState !== 'failed' &&
        slot.state === 'failed'
      ) {
        slot.failures = prevFailures
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = prevDetail
        this.parts.status.emit(slot)
      }
      log(`could not read its options: ${agentError(error).message}`)
      return null
    } finally {
      if (
        autoStartedForConfig &&
        !wasRunning &&
        slot.runtime &&
        this.core.hooks.liveSessions(agentId) === 0
      ) {
        this.parts.idle.sessionsChanged(agentId)
      }
    }
  }

  /**
   * Reads the config options of an agent none are cached for, for the agent menu while New
   * session has no folder or for a newly opened agent settings page: starts the agent if it is not
   * running, installing what its first start needs, then reads them as readOptions does in the
   * hidden folder. Unlike readOptions it rejects with the reason, which the menu shows. Concurrent
   * callers share a single in-flight probe. An agent that must sign in first, or whose hidden
   * sessions would leave a trace, is not read.
   */
  readFirstOptions(agentId: AgentId): Promise<void> {
    if (this.core.isDisabled(agentId)) return Promise.resolve()
    const slot = this.core.slot(agentId)
    slot.firstOptionsRun ??= this.runReadFirstOptions(slot).finally(() => {
      slot.firstOptionsRun = null
    })
    return slot.firstOptionsRun
  }

  private async runReadFirstOptions(slot: Slot): Promise<void> {
    const agentId = slot.id
    const wasKnown = this.core.hooks.optionsKnown(agentId)
    if (slot.def.id === 'cursor') {
      if (slot.h.detection === null) await this.parts.detection.detectAll()
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (this.core.hooks.optionsKnown(agentId) || slot.signIn === 'required') return
      const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
      if (!hasSpec && !slot.runtime) {
        await this.parts.launch.ensureReady(agentId)
        if (this.core.hooks.optionsKnown(agentId) || (slot.signIn as string) === 'required') return
      }
      const log = (message: string): void =>
        this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
      await this.parts.cursor.readCursorCliModels(slot, log, { strict: true })
      return
    }
    if (slot.def.id === 'hermes') {
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (slot.signIn === 'required') return
      const stale = await this.hasStaleHermesConfig(slot)
      if (this.core.hooks.optionsKnown(agentId) && !stale) return
      const log = (message: string): void =>
        this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
      await this.readHermesConfigModels(slot, log)
      return
    }
    if (slot.def.id === 'zcode') {
      if (slot.h.detection === null) await this.parts.detection.detectAll()
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (slot.signIn === 'required') return
      const check = await this.inspectZCodeConfig(slot)
      if (this.core.hooks.optionsKnown(agentId) && !check.stale) return
      const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
      if (!hasSpec && !slot.runtime) {
        await this.parts.launch.ensureReady(agentId)
        if ((slot.signIn as string) === 'required') return
        const afterReady = await this.inspectZCodeConfig(slot)
        if (this.core.hooks.optionsKnown(agentId) && !afterReady.stale) return
      }
      await this.readZCodeConfigOptions(slot)
      return
    }
    let openCodeCheck: OpenCodeConfigCheck | null = null
    let codexCheck: CodexConfigCheck | null = null
    let claudeCheck: ClaudeConfigCheck | null = null
    let genericCheck: GenericOptionsCheck | null = null
    if (slot.def.id === 'opencode') {
      openCodeCheck = await this.parts.externalConfig.inspectOpenCodeConfig(slot, undefined)
      if (openCodeCheck.stale) {
        await this.parts.externalConfig.reconcileOpenCodeRuntime(slot, undefined, openCodeCheck)
      }
    } else if (slot.def.id === 'codex') {
      codexCheck = await this.parts.externalConfig.inspectCodexConfig(slot)
      if (codexCheck.stale) {
        await this.parts.externalConfig.reconcileCodexRuntime(slot, codexCheck)
      }
    } else if (slot.def.id === 'claude-code') {
      claudeCheck = await this.parts.externalConfig.inspectClaudeConfig(slot, undefined)
      if (claudeCheck.stale) {
        await this.parts.externalConfig.reconcileClaudeRuntime(slot, claudeCheck)
      }
    } else if (this.usesGenericOptionsFreshness(slot)) {
      genericCheck = await this.inspectGenericOptions(slot)
    }
    const runtime = await this.parts.launch.ensureReady(agentId)
    await this.afterOpenings(slot)
    await slot.limitsRun?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    if (genericCheck?.stale && this.core.hooks.optionsKnown(agentId)) {
      genericCheck = await this.inspectGenericOptions(slot)
    }
    if (
      !wasKnown &&
      this.core.hooks.optionsKnown(agentId) &&
      !openCodeCheck?.stale &&
      !codexCheck?.stale &&
      !claudeCheck?.stale &&
      !genericCheck?.stale
    ) {
      return
    }
    if (slot.signIn === 'required') return
    if (
      slot.def.id === 'antigravity' &&
      this.parts.antigravity.antigravityBusy(slot) &&
      this.core.hooks.optionsKnown(agentId)
    ) {
      slot.agyOptionsRefreshPending = true
      return
    }
    if (!runtime.connection.unpromptedSessions) {
      if (genericCheck) {
        const current = await this.computeGenericOptionsFingerprint(slot)
        slot.genericOptionsUnsupportedFingerprint = current.fingerprint ?? genericCheck.fingerprint
      }
      return
    }
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    let read: ConfigOption[] | null
    try {
      read = await this.readInHiddenSession(slot, runtime, log, undefined, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(codexCheck?.stale),
      })
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        this.parts.signIn.authRequired(agentId)
        return
      }
      if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
      throw agentError(error)
    }
    if (!read) {
      if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
      throw new HostError(
        'agent_unavailable',
        t('agent.noOptions', {
          agent: slot.name,
          seconds: String(this.core.timings.optionsMs / 1000),
        }),
      )
    }
    if (slot.def.id === 'opencode' && read.length > 0) {
      this.parts.externalConfig.recordOpenCodeOptionsObserved(slot, undefined, openCodeCheck)
    } else if (slot.def.id === 'codex' && read.length > 0) {
      this.parts.externalConfig.recordCodexOptionsObserved(slot, codexCheck)
    } else if (slot.def.id === 'claude-code' && read.length > 0) {
      this.parts.externalConfig.recordClaudeOptionsObserved(slot, undefined, claudeCheck)
    } else if (this.usesGenericOptionsFreshness(slot)) {
      if (read.length > 0) {
        const healthyModels =
          hasModelOption(read) &&
          !(
            slot.def.id === 'antigravity' &&
            antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
            validAgyModelChoices(read).length <= 1
          )
        await this.recordGenericOptionsObserved(slot, genericCheck, healthyModels)
      } else if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
    }
  }

  /**
   * `session/new` in the folder, bounded by `optionsMs`, then the session's removal. The options
   * it answered with, or null when no answer came in time.
   */
  async readInHiddenSession(
    slot: Slot,
    runtime: AgentRuntime,
    log: (message: string) => void,
    folder: string | undefined,
    options?: {
      allowAgyShrink?: boolean
      retryDegradedAgy?: boolean
      externalConfigChanged?: boolean
      limitsSnapshot?: readonly PlanLimit[]
      limitsAuthoritative?: boolean
    },
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const isAgy = slot.def.id === 'antigravity'
    const remove = (sessionId: string): Promise<void> =>
      runtime.connection.removeHidden(sessionId, (message) =>
        log(`could not remove the session its options were read in: ${message}`),
      )
    const dir = folder ?? this.deps.reportsDir
    if (!folder) await mkdir(dir, { recursive: true })

    const limitsBefore = options?.limitsSnapshot ?? [...slot.limits.values()]
    const limitsAuthoritative = options?.limitsAuthoritative === true
    const cachedConfig = isAgy ? (this.core.hooks.optionsMeta?.(agentId)?.config ?? []) : []
    const beforePlan =
      isAgy && slot.account?.kind === 'account'
        ? { label: slot.account.label, tier: slot.account.tier ?? null }
        : null
    const beforeEmail =
      isAgy && slot.account?.kind === 'account'
        ? (slot.account.email ?? slot.agyEmail)
        : slot.agyEmail
    const epochBefore = slot.agyStateEpoch
    const maxAttempts =
      isAgy && options?.retryDegradedAgy === true && runtime.init.capabilities.closeSession ? 2 : 1

    if (isAgy) slot.agyProbingOptions = true
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const opening = runtime.connection.newSession(dir, { hidden: 'options' })
        let timer: ReturnType<typeof setTimeout> | null = null
        const setup = await Promise.race([
          opening,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), this.core.timings.optionsMs)
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        if (!setup) {
          log(`gave no options within ${this.core.timings.optionsMs / 1000} s`)
          // A late answer still opened a session, which goes like any other.
          void opening.then(
            (late) => remove(late.sessionId),
            () => {},
          )
          return null
        }

        const emptyAgyConfig =
          isAgy &&
          (hasEmptyAgyModelTable(setup.config, { requireModelOption: true }) ||
            runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
        const afterPlan =
          isAgy && slot.account?.kind === 'account'
            ? { label: slot.account.label, tier: slot.account.tier ?? null }
            : null
        const planTierChanged =
          isAgy &&
          beforePlan !== null &&
          afterPlan !== null &&
          beforePlan.label !== '' &&
          afterPlan.label !== '' &&
          (beforePlan.label !== afterPlan.label || beforePlan.tier !== afterPlan.tier)
        const effectiveLimits =
          slot.limits.size > 0
            ? [...slot.limits.values()]
            : limitsAuthoritative || !planTierChanged
              ? limitsBefore
              : []
        const limitsExpectMultiple =
          isAgy &&
          (limitsAuthoritative || !planTierChanged) &&
          antigravityLimitsExpectMultipleModels(effectiveLimits)
        const allowShrink =
          isAgy &&
          (options?.allowAgyShrink === true ||
            slot.agyOptionsAllowShrink ||
            (planTierChanged && !limitsExpectMultiple))
        const contradictsLimits =
          isAgy &&
          !emptyAgyConfig &&
          limitsExpectMultiple &&
          validAgyModelChoices(setup.config).length <= 1
        const suspiciousShrink =
          isAgy &&
          !emptyAgyConfig &&
          !allowShrink &&
          isSuspiciousAgyModelShrink(cachedConfig, setup.config)
        const willRetry =
          (emptyAgyConfig || contradictsLimits || suspiciousShrink) &&
          attempt + 1 < maxAttempts &&
          !this.core.stopped &&
          !runtime.connection.isClosed &&
          !this.parts.antigravity.antigravityBusy(slot)

        const emptyDevinModels = slot.def.id === 'devin' && !hasModelOption(setup.config)

        try {
          if (willRetry) {
            log(
              emptyAgyConfig
                ? 'hidden session returned an empty or missing model table; retrying once'
                : 'hidden session returned a degraded single-model list; retrying once',
            )
          } else if (emptyAgyConfig) {
            log('hidden session returned an empty or missing model table; keeping cached options')
          } else if (suspiciousShrink) {
            log('hidden session returned a degraded single-model subset; keeping cached options')
          } else if (emptyDevinModels) {
            log('hidden session returned no selectable models; keeping cached options')
          } else {
            slot.agyOptionsRefreshPending = false
            slot.agyOptionsAllowShrink = false
            if (isAgy && !contradictsLimits) {
              slot.agyStaleCatalogProbedSignature = null
            }
            if (setup.config.length > 0) {
              const seenOptions =
                allowShrink || options?.externalConfigChanged
                  ? {
                      ...(allowShrink ? { allowAgyShrink: true } : {}),
                      ...(options?.externalConfigChanged ? { externalConfigChanged: true } : {}),
                    }
                  : undefined
              this.core.hooks.optionsSeen(
                agentId,
                setup.config,
                dir,
                setup.modelLevels,
                setup.modelSpeeds,
                seenOptions,
              )
            }
          }
          if (!willRetry && !emptyDevinModels) this.parts.signIn.signedIn(agentId)
        } finally {
          const removing = remove(setup.sessionId)
          slot.optionsRemoval = removing
          try {
            await removing
          } finally {
            slot.optionsRemoval = null
          }
        }

        if (willRetry) continue

        if (isAgy && slot.agyStateEpoch !== epochBefore && slot.signIn !== 'required') {
          await this.parts.antigravity.syncAntigravityIdentity(slot)
          if (
            slot.limits.size === 0 &&
            !slot.limitsRun &&
            limitsBefore.length > 0 &&
            beforeEmail !== null &&
            slot.agyEmail === beforeEmail &&
            !throughGateway(slot) &&
            !this.parts.limits.isOfficialDisabled(slot.id)
          ) {
            slot.limits = new Map(limitsBefore.map((item) => [item.window, item]))
            this.parts.status.emit(slot)
          }
        }

        if (emptyAgyConfig) {
          if (!runtime.init.capabilities.closeSession) {
            await this.parts.idle
              .recycleUnhealthy(agentId, 'empty model table on hidden session/new')
              .catch(() => {})
          }
          return []
        }
        if (suspiciousShrink) {
          slot.agyOptionsRefreshPending = false
          return []
        }
        return setup.config
      }
      return null
    } finally {
      if (isAgy) slot.agyProbingOptions = false
    }
  }

  usesGenericOptionsFreshness(slot: Slot): boolean {
    return (
      slot.def.id !== 'opencode' &&
      slot.def.id !== 'codex' &&
      slot.def.id !== 'claude-code' &&
      slot.def.id !== 'hermes' &&
      slot.def.id !== 'zcode' &&
      slot.def.id !== 'cursor'
    )
  }

  /**
   * Computes a lightweight runtime/binary fingerprint for a generic agent so updates to the
   * installed binary, Windows shim, or adapter invalidate cached options.
   */
  private async computeGenericOptionsFingerprint(
    slot: Slot,
    options?: { waitForBinaryVersion?: boolean },
  ): Promise<{ fingerprint: string | null; binaryMtimeMs: number }> {
    const detection = slot.h.detection
    if (detection?.state !== 'available' || !detection.spec) {
      return { fingerprint: null, binaryMtimeMs: 0 }
    }
    const program = binaryProgramOf(slot.def, detection)
    const adapter = detection.adapter
    const adapterVersion = adapter?.current?.version ?? adapter?.fallback?.version ?? null
    if (
      options?.waitForBinaryVersion === true &&
      slot.h.binaryVersion === null &&
      !detection.cli?.version &&
      slot.h.binaryVersionAsked
    ) {
      await slot.h.binaryVersionAsked
    }
    const version =
      slot.h.binaryVersion ??
      detection.cli?.version ??
      slot.h.installedCli ??
      adapterVersion ??
      slot.init?.version ??
      null

    let binaryPart = ''
    let binaryMtimeMs = 0
    if (program) {
      const resolved = await realpath(program).catch(() => program)
      const info = await stat(resolved, { bigint: true }).catch(() => null)
      if (info) {
        binaryMtimeMs =
          Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000
        binaryPart = `bin:${pathKey(resolved, this.deps.platform)}:${info.ino}:${info.size}:${info.mtimeNs}`
      } else {
        binaryPart = `cmd:${pathKey(program, this.deps.platform)}`
      }
    } else if (adapterVersion) {
      binaryPart = `adapter:${adapterVersion}`
    }
    const fingerprint = version || binaryPart ? `runtime:${version ?? ''}|${binaryPart}` : null
    return { fingerprint, binaryMtimeMs }
  }

  /**
   * Computes a lightweight runtime/binary fingerprint for a generic agent and checks whether its
   * persisted options cache is stale due to a CLI/adapter update, age past `optionsStaleMs`, or
   * cold-start absence for agents that support safe unprompted option probing (Devin).
   */
  private async inspectGenericOptions(slot: Slot): Promise<GenericOptionsCheck> {
    if (!this.usesGenericOptionsFreshness(slot)) {
      return { fingerprint: null, stale: false }
    }
    const meta = this.core.hooks.optionsMeta?.(slot.id) ?? null
    const known = meta !== null && this.core.hooks.optionsKnown(slot.id)
    if (!known && slot.def.id !== 'devin') {
      return { fingerprint: null, stale: false }
    }
    if (slot.h.detection === null) await this.parts.detection.detectAll()
    const detection = slot.h.detection
    if (detection?.state !== 'available' || !detection.spec) {
      return { fingerprint: null, stale: false }
    }
    const storedHasVersion =
      known && meta.configFingerprint !== null && /^runtime:[^|]+\|/.test(meta.configFingerprint)
    const { fingerprint, binaryMtimeMs } = await this.computeGenericOptionsFingerprint(slot, {
      waitForBinaryVersion: storedHasVersion,
    })

    const now = Date.now()
    const coldUncached = !known
    const versionChanged =
      !coldUncached &&
      fingerprint !== null &&
      (slot.genericOptionsFingerprint !== null
        ? fingerprint !== slot.genericOptionsFingerprint
        : meta.configFingerprint !== null
          ? fingerprint !== meta.configFingerprint
          : binaryMtimeMs > 0 && meta.observedAt > 0 && binaryMtimeMs > meta.observedAt)
    const ageStale =
      !coldUncached &&
      meta.observedAt > 0 &&
      now - meta.observedAt >= this.core.timings.optionsStaleMs
    const missingModel = !coldUncached && meta.hasModelOption === false
    const agyCatalogContradictsLimits =
      !coldUncached &&
      slot.def.id === 'antigravity' &&
      meta.config !== undefined &&
      antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
      validAgyModelChoices(meta.config).length <= 1
    if (
      !coldUncached &&
      !versionChanged &&
      !ageStale &&
      !missingModel &&
      !agyCatalogContradictsLimits
    ) {
      if (
        fingerprint !== null &&
        slot.genericOptionsFingerprint === null &&
        meta.configFingerprint === null &&
        meta.observedAt > 0
      ) {
        slot.genericOptionsFingerprint = fingerprint
        this.core.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      return { fingerprint, stale: false }
    }
    if (
      slot.genericOptionsUnsupportedFingerprint !== null &&
      slot.genericOptionsUnsupportedFingerprint === fingerprint
    ) {
      return { fingerprint, stale: false }
    }
    if (
      slot.genericOptionsProbedAt > 0 &&
      now - slot.genericOptionsProbedAt < this.core.timings.optionsStaleRetryMs &&
      slot.genericOptionsProbedFingerprint === fingerprint
    ) {
      return { fingerprint, stale: false }
    }
    return { fingerprint, stale: true }
  }

  private async recordGenericOptionsObserved(
    slot: Slot,
    check: GenericOptionsCheck | null,
    hasModel = true,
  ): Promise<void> {
    if (!this.usesGenericOptionsFreshness(slot)) return
    let fingerprint = check?.fingerprint ?? null
    if (fingerprint === null || /^runtime:\|/.test(fingerprint)) {
      const computed = await this.computeGenericOptionsFingerprint(slot, {
        waitForBinaryVersion: true,
      })
      fingerprint = computed.fingerprint ?? fingerprint
    }
    if (hasModel) {
      if (fingerprint !== null) {
        slot.genericOptionsFingerprint = fingerprint
        this.core.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      slot.genericOptionsProbedAt = 0
      slot.genericOptionsProbedFingerprint = null
    } else {
      if (fingerprint !== null && this.core.hooks.optionsKnown(slot.id)) {
        slot.genericOptionsFingerprint = fingerprint
        this.core.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      // Throttle retries when a live probe still reports no model option.
      slot.genericOptionsProbedAt = Date.now()
      slot.genericOptionsProbedFingerprint = fingerprint
    }
    slot.genericOptionsUnsupportedFingerprint = null
  }

  /**
   * Returns true when `agentId`'s cached model options are stale because an external config file
   * changed (OpenCode/Codex/Claude/Hermes) or a non-config-watched agent's binary/cache aged out.
   */
  async hasStaleConfigOptions(agentId: AgentId, folder?: string): Promise<boolean> {
    const slot = this.core.slots.get(agentId)
    if (!slot || slot.def.id === 'cursor') return false
    if (
      !this.core.has(agentId) ||
      this.core.stopped ||
      this.core.isDisabled(agentId) ||
      this.parts.limits.isOfficialDisabled(agentId) ||
      slot.signIn === 'required'
    ) {
      return false
    }
    if (slot.state === 'failed') return false
    if (slot.def.id === 'hermes') {
      return await this.hasStaleHermesConfig(slot)
    }
    if (slot.def.id === 'zcode') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.parts.detection.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
      }
      const check = await this.inspectZCodeConfig(slot)
      return check.stale
    }
    if (this.usesGenericOptionsFreshness(slot)) {
      const check = await this.inspectGenericOptions(slot)
      return check.stale
    }
    if (slot.def.id === 'claude-code') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.parts.detection.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!this.core.hooks.optionsKnown(agentId) && !slot.claudeOptionsDirty) return false
      }
      const check = await this.parts.externalConfig.inspectClaudeConfig(slot, folder)
      if (!check.stale) return false
      const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
      if (slot.runtime && busyCount > 0 && slot.claudeProbedFingerprint === check.probeKey) {
        return false
      }
      const activeCount = (this.core.hooks.activeSessions ?? this.core.hooks.liveSessions)(agentId)
      if (
        slot.runtime &&
        check.runtimeConfigDirChanged &&
        activeCount > 0 &&
        slot.claudeProbedFingerprint === check.probeKey
      ) {
        return false
      }
      return true
    }
    if (slot.def.id === 'codex') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.parts.detection.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!this.core.hooks.optionsKnown(agentId) && !slot.codexOptionsDirty) return false
      }
      const check = await this.parts.externalConfig.inspectCodexConfig(slot)
      if (!check.stale) return false
      const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
      if (slot.runtime && busyCount > 0 && slot.codexProbedFingerprint === check.probeKey) {
        return false
      }
      return true
    }
    if (!slot.runtime) {
      if (slot.h.detection === null) await this.parts.detection.detectAll()
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
      if (!this.core.hooks.optionsKnown(agentId) && !slot.openCodeOptionsDirty) return false
    }
    const check = await this.parts.externalConfig.inspectOpenCodeConfig(slot, folder)
    if (!check.stale) return false
    const activeCount = (this.core.hooks.activeSessions ?? this.core.hooks.liveSessions)(agentId)
    if (slot.runtime && activeCount > 0 && slot.openCodeProbedFingerprint === check.probeKey) {
      return false
    }
    return true
  }

  /**
   * Triggers non-blocking option refreshes for slots with changed external configs or stale cached
   * model lists (bounded concurrency for generic non-running agents).
   */
  async refreshStaleConfigOptions(): Promise<void> {
    if (this.core.stopped) return
    let runningGeneric = 0
    for (const slot of this.core.slots.values()) {
      if (
        this.usesGenericOptionsFreshness(slot) &&
        (slot.optionsRun !== null || slot.firstOptionsRun !== null)
      ) {
        runningGeneric++
      }
    }
    let hasDeferredGeneric = false
    for (const slot of this.core.slots.values()) {
      if (slot.def.id === 'cursor') continue
      if (!this.core.has(slot.id)) continue
      if (slot.optionsRun || slot.firstOptionsRun) continue
      const isGeneric = this.usesGenericOptionsFreshness(slot)
      if (isGeneric) {
        const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id)
        if (busyCount > 0) continue
      }
      if (!(await this.hasStaleConfigOptions(slot.id))) continue
      if (isGeneric) {
        if (runningGeneric >= MAX_CONCURRENT_GENERIC_OPTIONS_REFRESH) {
          hasDeferredGeneric = true
          continue
        }
        runningGeneric++
        void this.readOptions(slot.id).finally(() => {
          if (hasDeferredGeneric && !this.core.stopped) void this.refreshStaleConfigOptions()
        })
      } else {
        void this.readOptions(slot.id)
      }
    }
  }

  /** 在观测到最新会话选项后记录当前外部配置指纹，并持久化到 agent-options.json。 */
  async noteOptionsObserved(agentId: AgentId, folder?: string): Promise<void> {
    const slot = this.core.slots.get(agentId)
    if (!slot || slot.def.id === 'cursor') return
    if (this.usesGenericOptionsFreshness(slot)) {
      const hasModel = this.core.hooks.optionsMeta?.(slot.id)?.hasModelOption !== false
      await this.recordGenericOptionsObserved(slot, null, hasModel)
      return
    }
    if (slot.def.id === 'hermes') {
      const fingerprint = await fingerprintHermesConfig(this.hermesConfigOptions(slot))
      slot.hermesConfigFingerprint = fingerprint
      this.core.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      return
    }
    if (slot.def.id === 'zcode') {
      const snapshot = await fingerprintZCodeProviderConfig(this.zcodeConfigContext(slot))
      slot.zcodeConfigFingerprint = snapshot.fingerprint
      this.core.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
      return
    }
    if (slot.def.id === 'claude-code') {
      const check = await this.parts.externalConfig.inspectClaudeConfig(slot, folder)
      if (slot.claudeRestartPending || (slot.runtime && check.runtimeConfigDirChanged)) {
        slot.claudeRestartPending = true
        slot.claudeProbedFingerprint = check.probeKey
        return
      }
      this.parts.externalConfig.recordClaudeOptionsObserved(slot, folder, check)
      return
    }
    if (slot.def.id === 'codex') {
      const check = await this.parts.externalConfig.inspectCodexConfig(slot)
      if (slot.codexRestartPending || (slot.runtime && check.runtimeStale)) {
        slot.codexRestartPending = true
        slot.codexProbedFingerprint = check.probeKey
        return
      }
      this.parts.externalConfig.recordCodexOptionsObserved(slot, check)
      return
    }
    const check = await this.parts.externalConfig.inspectOpenCodeConfig(slot, folder)
    if (slot.openCodeRestartPending || (slot.runtime && check.runtimeStale)) {
      slot.openCodeRestartPending = true
      slot.openCodeProbedFingerprint = check.probeKey
      return
    }
    this.parts.externalConfig.recordOpenCodeOptionsObserved(slot, folder, check)
  }
}
