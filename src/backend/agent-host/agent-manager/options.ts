// An agent's options (models, modes and the rest), read in a hidden session or from its
// configuration, and when the cached ones are stale.

import { mkdir } from 'node:fs/promises'
import type { AgentId, ConfigOption } from '@shared/thread'
import { hasModelOption } from '../agent-config/agent-options'
import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { AgentManagerDeps, AgentRuntime } from './deps'
import {
  type Slot,
  type ClaudeConfigCheck,
  type CodexConfigCheck,
  type OpenCodeConfigCheck,
  runsPerSession,
  type GenericOptionsCheck,
} from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import {
  hasEmptyAgyModelTable,
  validAgyModelChoices,
  isSuspiciousAgyModelShrink,
} from '../acp/agy-model'
import { antigravityLimitsExpectMultipleModels } from '../vendor-usage/antigravity'
import type { PlanLimit, OptionsRefresh } from '@shared/agent-host'
import { agentError } from './errors'
import { throughGateway } from './account-values'
import { checkedHidden } from '../acp/hidden-sessions'

export class AgentOptions {
  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'diagnostics' | 'reportsDir'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'configWatch'
      | 'detection'
      | 'idle'
      | 'launch'
      | 'limits'
      | 'providers'
      | 'roster'
      | 'signIn'
      | 'status'
      | 'usageLimits'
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

  /**
   * Schedules a background options re-read after a meaningful account or subscription-plan change
   * on a signed-in running agent. Coalesces concurrent requests so an in-flight read runs one
   * fresh follow-up instead of looping or dropping the newer plan's model list.
   */
  scheduleOptionsRefresh(slot: Slot): void {
    if (this.core.stopped || !this.core.has(slot.id) || this.core.isDisabled(slot.id)) return
    if (slot.signIn === 'required') return
    if (slot.def.id === 'antigravity' && this.parts.usageLimits.antigravityBusy(slot)) {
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
    if (slot.def.id === 'antigravity' && this.parts.usageLimits.antigravityBusy(slot)) {
      // Spawning a temporary hidden `agy acp` process in the shared `appDataDir` while active
      // turns or subagents are running triggers startup SQLite recovery on
      // `conversation_summaries.db`. Defer until the Antigravity home becomes idle.
      slot.agyOptionsRefreshPending = true
      return null
    }
    const putBack = this.parts.configWatch.beforeOptionsStart(slot)
    const wasRunning = Boolean(slot.runtime)
    let openCodeCheck: OpenCodeConfigCheck | null = null
    let codexCheck: CodexConfigCheck | null = null
    let claudeCheck: ClaudeConfigCheck | null = null
    let genericCheck: GenericOptionsCheck | null = null
    const { cursor } = this.parts.configWatch
    const list = () => (openCodeCheck ?? codexCheck ?? claudeCheck)?.list
    let shouldStart = start
    let autoStartedForConfig = false
    try {
      if (slot.def.id === 'opencode') {
        openCodeCheck = await this.parts.configWatch.inspectOpenCodeConfig(slot, folder)
        if (openCodeCheck.needsRead) {
          await this.parts.configWatch.reconcileOpenCodeRuntime(slot, folder, openCodeCheck)
          if (!slot.runtime && (await this.parts.configWatch.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (slot.def.id === 'codex') {
        codexCheck = await this.parts.configWatch.inspectCodexConfig(slot)
        if (codexCheck.needsRead) {
          await this.parts.configWatch.reconcileCodexRuntime(slot, codexCheck)
          if (!slot.runtime && (await this.parts.configWatch.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (slot.def.id === 'claude-code') {
        claudeCheck = await this.parts.configWatch.inspectClaudeConfig(slot, folder)
        if (claudeCheck.needsRead) {
          await this.parts.configWatch.reconcileClaudeRuntime(slot, claudeCheck)
          const busyCount = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
          if (slot.runtime && busyCount > 0 && !start) {
            // 存在忙碌会话时延迟后台刷新，避免在回合执行中抢占资源或干扰正在运行的会话。
            slot.claudeRefreshPending = true
            slot.claudeProbedFingerprint = claudeCheck.probeKey
            return null
          }
          if (!slot.runtime && (await this.parts.configWatch.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (this.usesGenericOptionsFreshness(slot)) {
        genericCheck = await this.parts.configWatch.inspectGenericOptions(slot)
        if (
          genericCheck.stale &&
          !slot.runtime &&
          (await this.parts.configWatch.canStartOpenCodeForRefresh(slot))
        ) {
          shouldStart = true
          autoStartedForConfig = !start
        }
      }
      if (slot.def.id === 'cursor') {
        if (slot.h.detection === null) await this.parts.detection.detectAll()
        if (!(await cursor.due(slot))) return null
        const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
        if (!hasSpec && !slot.runtime) {
          if (!shouldStart) return null
          await this.parts.launch.ensureReady(agentId)
          if (!(await cursor.due(slot)) || (slot.signIn as string) === 'required') return null
        }
        return await cursor.read(slot, log, { strict: false })
      }
      if (slot.def.id === 'hermes') {
        const stale = await this.parts.usageLimits.hasStaleHermesConfig(slot)
        if (!start && this.core.hooks.optionsKnown(agentId) && !stale) return null
        return await this.parts.usageLimits.readHermesConfigModels(slot, log)
      }
      if (slot.def.id === 'zcode') {
        if (slot.h.detection === null) await this.parts.detection.detectAll()
        if ((slot.signIn as string) === 'required') return null
        const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
        if (!hasSpec && !slot.runtime) return null
        const check = await this.parts.usageLimits.inspectZCodeConfig(slot)
        if (!start && this.core.hooks.optionsKnown(agentId) && !check.stale) return null
        return await this.parts.usageLimits.readZCodeConfigOptions(slot)
      }
      const runtime = shouldStart
        ? await this.parts.launch.ensureReady(agentId)
        : this.parts.roster.runtime(agentId)
      if (!runtime?.connection.unpromptedSessions) {
        if (runtime) this.parts.configWatch.lists.unread(slot, list(), true)
        if (runtime && genericCheck) {
          const current = await this.parts.configWatch.computeGenericOptionsFingerprint(slot)
          slot.genericOptionsUnsupportedFingerprint =
            current.fingerprint ?? genericCheck.fingerprint
        }
        return null
      }
      if (list()?.stale) await runtime.connection.refreshModels?.()
      const config = await this.readInHiddenSession(slot, runtime, log, folder, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(codexCheck?.stale),
      })
      if (slot.def.id === 'opencode' && config && config.length > 0) {
        this.parts.configWatch.recordOpenCodeOptionsObserved(slot, folder, openCodeCheck)
      } else if (slot.def.id === 'codex' && config && config.length > 0) {
        this.parts.configWatch.recordCodexOptionsObserved(slot, codexCheck)
      } else if (slot.def.id === 'claude-code' && config && config.length > 0) {
        this.parts.configWatch.recordClaudeOptionsObserved(slot, folder, claudeCheck)
      } else if (this.usesGenericOptionsFreshness(slot)) {
        if (config && config.length > 0) {
          const healthyModels =
            hasModelOption(config) &&
            !(
              slot.def.id === 'antigravity' &&
              antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
              validAgyModelChoices(config).length <= 1
            )
          await this.parts.configWatch.recordGenericOptionsObserved(
            slot,
            genericCheck,
            healthyModels,
          )
        } else if (genericCheck?.stale) {
          this.parts.configWatch.genericOptionsUnread(slot, genericCheck.fingerprint)
        }
      } else {
        this.parts.configWatch.lists.unread(slot, list())
      }
      return config
    } catch (error) {
      this.parts.configWatch.lists.unread(slot, list())
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        if (await this.parts.providers.checkProxyUnreachable(agentId, error)) {
          slot.proxySuppressedAuth = true
          return null
        }
        this.parts.signIn.authRequired(agentId, { error })
        return null
      }
      this.parts.providers.noteNetworkError(agentId, error)
      if (genericCheck?.stale) {
        this.parts.configWatch.genericOptionsUnread(slot, genericCheck.fingerprint)
      }
      // A background config-change refresh (e.g. mid-edit invalid JSON) must not wedge the slot
      // in `failed` and block subsequent refreshes once the user saves valid config.
      if (autoStartedForConfig) putBack()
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
  readFirstOptions(agentId: AgentId, force = false): Promise<void> {
    if (this.core.isDisabled(agentId)) return Promise.resolve()
    const slot = this.core.slot(agentId)
    slot.firstOptionsRun ??= this.runReadFirstOptions(slot, force).finally(() => {
      slot.firstOptionsRun = null
    })
    return slot.firstOptionsRun
  }

  private async runReadFirstOptions(slot: Slot, force: boolean): Promise<void> {
    const agentId = slot.id
    const known = (): boolean => !force && this.core.hooks.optionsKnown(agentId)
    const wasKnown = this.core.hooks.optionsKnown(agentId)
    if (slot.def.id === 'cursor') {
      if (slot.h.detection === null) await this.parts.detection.detectAll()
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      const { cursor } = this.parts.configWatch
      if ((!force && !(await cursor.due(slot))) || slot.signIn === 'required') return
      if (!slot.runtime && !(slot.h.detection?.state === 'available' && slot.h.detection.spec)) {
        await this.parts.launch.ensureReady(agentId)
        if (known() || (slot.signIn as string) === 'required') return
      }
      const log = (message: string): void =>
        this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
      await cursor.read(slot, log, { strict: true })
      return
    }
    if (slot.def.id === 'hermes') {
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (slot.signIn === 'required') return
      const stale = await this.parts.usageLimits.hasStaleHermesConfig(slot)
      if (this.core.hooks.optionsKnown(agentId) && !stale) return
      const log = (message: string): void =>
        this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
      await this.parts.usageLimits.readHermesConfigModels(slot, log)
      return
    }
    if (slot.def.id === 'zcode') {
      if (slot.h.detection === null) await this.parts.detection.detectAll()
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (slot.signIn === 'required') return
      const check = await this.parts.usageLimits.inspectZCodeConfig(slot)
      if (this.core.hooks.optionsKnown(agentId) && !check.stale) return
      const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
      if (!hasSpec && !slot.runtime) {
        await this.parts.launch.ensureReady(agentId)
        if ((slot.signIn as string) === 'required') return
        const afterReady = await this.parts.usageLimits.inspectZCodeConfig(slot)
        if (this.core.hooks.optionsKnown(agentId) && !afterReady.stale) return
      }
      await this.parts.usageLimits.readZCodeConfigOptions(slot)
      return
    }
    let openCodeCheck: OpenCodeConfigCheck | null = null
    let codexCheck: CodexConfigCheck | null = null
    let claudeCheck: ClaudeConfigCheck | null = null
    let genericCheck: GenericOptionsCheck | null = null
    if (slot.def.id === 'opencode') {
      openCodeCheck = await this.parts.configWatch.inspectOpenCodeConfig(slot, undefined)
      if (openCodeCheck.needsRead) {
        await this.parts.configWatch.reconcileOpenCodeRuntime(slot, undefined, openCodeCheck)
      }
    } else if (slot.def.id === 'codex') {
      codexCheck = await this.parts.configWatch.inspectCodexConfig(slot)
      if (codexCheck.needsRead) {
        await this.parts.configWatch.reconcileCodexRuntime(slot, codexCheck)
      }
    } else if (slot.def.id === 'claude-code') {
      claudeCheck = await this.parts.configWatch.inspectClaudeConfig(slot, undefined)
      if (claudeCheck.needsRead) {
        await this.parts.configWatch.reconcileClaudeRuntime(slot, claudeCheck)
      }
    } else if (this.usesGenericOptionsFreshness(slot)) {
      genericCheck = await this.parts.configWatch.inspectGenericOptions(slot)
    }
    const putBack = this.parts.configWatch.beforeOptionsStart(slot)
    const runtime = await this.parts.launch.ensureReady(agentId).catch((error: unknown) => {
      // The kept options still serve, and are read again after a while.
      if (known()) {
        putBack()
        this.parts.configWatch.lists.unread(
          slot,
          (openCodeCheck ?? codexCheck ?? claudeCheck)?.list,
        )
        if (genericCheck?.stale) {
          this.parts.configWatch.genericOptionsUnread(slot, genericCheck.fingerprint)
        }
      }
      throw error
    })
    await this.afterOpenings(slot)
    await slot.limitsRun?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    if (genericCheck?.stale && this.core.hooks.optionsKnown(agentId)) {
      genericCheck = await this.parts.configWatch.inspectGenericOptions(slot)
    }
    if (
      !wasKnown &&
      this.core.hooks.optionsKnown(agentId) &&
      !openCodeCheck?.needsRead &&
      !codexCheck?.needsRead &&
      !claudeCheck?.needsRead &&
      !genericCheck?.stale
    ) {
      return
    }
    if (slot.signIn === 'required') return
    if (
      slot.def.id === 'antigravity' &&
      this.parts.usageLimits.antigravityBusy(slot) &&
      this.core.hooks.optionsKnown(agentId)
    ) {
      slot.agyOptionsRefreshPending = true
      return
    }
    if (!runtime.connection.unpromptedSessions) {
      if (genericCheck) {
        const current = await this.parts.configWatch.computeGenericOptionsFingerprint(slot)
        slot.genericOptionsUnsupportedFingerprint = current.fingerprint ?? genericCheck.fingerprint
      }
      return
    }
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    const list = (openCodeCheck ?? codexCheck ?? claudeCheck)?.list
    let read: ConfigOption[] | null
    try {
      if (force || list?.stale) await runtime.connection.refreshModels?.()
      read = await this.readInHiddenSession(slot, runtime, log, undefined, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(codexCheck?.stale),
      })
    } catch (error) {
      this.parts.configWatch.lists.unread(slot, list)
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        if (await this.parts.providers.checkProxyUnreachable(agentId, error)) {
          slot.proxySuppressedAuth = true
          throw new HostError('agent_error', agentError(error).message)
        }
        this.parts.signIn.authRequired(agentId, { error })
        return
      }
      this.parts.providers.noteNetworkError(agentId, error)
      if (genericCheck?.stale) {
        this.parts.configWatch.genericOptionsUnread(slot, genericCheck.fingerprint)
      }
      throw agentError(error)
    }
    if (!read) {
      this.parts.configWatch.lists.unread(slot, list)
      if (genericCheck?.stale) {
        this.parts.configWatch.genericOptionsUnread(slot, genericCheck.fingerprint)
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
      this.parts.configWatch.recordOpenCodeOptionsObserved(slot, undefined, openCodeCheck)
    } else if (slot.def.id === 'codex' && read.length > 0) {
      this.parts.configWatch.recordCodexOptionsObserved(slot, codexCheck)
    } else if (slot.def.id === 'claude-code' && read.length > 0) {
      this.parts.configWatch.recordClaudeOptionsObserved(slot, undefined, claudeCheck)
    } else if (this.usesGenericOptionsFreshness(slot)) {
      if (read.length > 0) {
        const healthyModels =
          hasModelOption(read) &&
          !(
            slot.def.id === 'antigravity' &&
            antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
            validAgyModelChoices(read).length <= 1
          )
        await this.parts.configWatch.recordGenericOptionsObserved(slot, genericCheck, healthyModels)
      } else if (genericCheck?.stale) {
        this.parts.configWatch.genericOptionsUnread(slot, genericCheck.fingerprint)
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
          beforePlan.label !== afterPlan.label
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
          !this.parts.usageLimits.antigravityBusy(slot)

        const emptyDevinModels = slot.def.id === 'devin' && !hasModelOption(setup.config)
        // Signed out or offline, an agent nobody checked may list no models: what is kept stays.
        const lostModels =
          !checkedHidden(slot.def.id) &&
          !hasModelOption(setup.config) &&
          this.core.hooks.optionsMeta?.(agentId)?.hasModelOption === true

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
          } else if (emptyDevinModels || lostModels) {
            log('hidden session returned no selectable models; keeping cached options')
          } else {
            slot.agyOptionsRefreshPending = false
            slot.agyOptionsAllowShrink = false
            if (isAgy && !contradictsLimits) {
              slot.agyStaleCatalogProbedSignature = null
            }
            if (setup.config.length > 0) {
              // In Kettu's own folder a new default is the vendor's, not a change of the user's.
              const keepChoices = !folder && this.usesGenericOptionsFreshness(slot)
              const seenOptions = {
                ...(allowShrink ? { allowAgyShrink: true } : {}),
                ...(options?.externalConfigChanged ? { externalConfigChanged: true } : {}),
                ...(keepChoices ? { keepChoices } : {}),
              }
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
          await this.parts.usageLimits.syncAntigravityIdentity(slot)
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
   * Returns true when `agentId`'s cached model options are stale because an external config file
   * changed (OpenCode/Codex/Claude/Hermes) or a non-config-watched agent's binary/cache aged out.
   */
  hasStaleConfigOptions(agentId: AgentId, folder?: string): Promise<boolean> {
    return this.parts.configWatch.hasStaleConfigOptions(agentId, folder)
  }

  /**
   * Triggers non-blocking option refreshes for slots with changed external configs or stale cached
   * model lists (bounded concurrency for generic non-running agents).
   */
  refreshStaleConfigOptions(): Promise<void> {
    return this.parts.configWatch.refreshStaleConfigOptions()
  }

  refreshOptions(agentId: AgentId): Promise<OptionsRefresh> {
    return this.parts.configWatch.refreshOptions(agentId)
  }

  /** 在观测到最新会话选项后记录当前外部配置指纹，并持久化到 agent-options.json。 */
  noteOptionsObserved(agentId: AgentId, folder?: string): Promise<void> {
    return this.parts.configWatch.noteOptionsObserved(agentId, folder)
  }
}
