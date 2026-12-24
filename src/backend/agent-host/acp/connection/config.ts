// Session config options and modes: their mapping, the requests that set them one at a time, and
// the model lists of Hermes, Gemini CLI and agents on `session/set_model`.

import { clampConfigThoughtLevel } from '@shared/effort'
import { methods } from '@agentclientprotocol/sdk/unstable'
import type { ConfigOption } from '@shared/thread'
import { AgentRequestError, type SessionOptions } from '../../connection'
import { t } from '../../i18n'
import { mergeConfig } from '../../session-updates'
import { AUTO_MODE, FULL_ACCESS, HELD_MODE, mergePreservedConfig } from '../agy-access'
import {
  agyModelOptionOf,
  isAgyModelOptionId,
  isAgyPoisonedModelError,
  isValidAgyModelId,
  sanitizeAgyModelChoices,
} from '../agy-model'
import { currentMode, MODE_OPTION, PLAN_MODE } from '../agy-plan'
import {
  type CursorBooleanSelectEncoding,
  encodeCursorConfigValue,
  normalizeCursorConfig,
} from '../cursor-config'
import { GROK_MODE_OPTION, isGrokMode, withGrokMode } from '../grok-access'
import {
  mergeHermesModelConfig,
  readHermesConfigOption,
  readHermesSessionModelState,
  SESSION_MODELS_META,
  sessionModelStateConfigOption,
  withModelChoiceValue,
} from '../hermes-config'
import { mapConfig } from '../mapper'
import { isOmpMode, OMP_MODE_OPTION, withOmpMode } from '../omp-access'
import { withModeValue } from './access'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import {
  codebuddyModelSelection,
  type CodebuddyInitialModel,
  isCodebuddyModelDependentOption,
} from '../codebuddy-tools'
import type { CodebuddyModelSyncResult } from '../codebuddy-tools'

export class AcpConfig {
  /** Cursor 被规范化为布尔开关的字符串下拉选项编码表，供 `setConfigOption` 还原线上字符串值。 */
  private readonly cursorBooleanSelects = new Map<string, CursorBooleanSelectEncoding>()
  /** Sessions whose model selector came from legacy ACP `models` (`SessionModelState`) or Hermes config fallback. */
  private readonly legacyModelSessions = new Set<string>()
  /** Latest known config snapshot for Hermes and legacy-model sessions, used after `session/set_model`. */
  private readonly sessionModelConfigs = new Map<string, ConfigOption[]>()
  /** Latest Hermes `config.yaml` model option read for this connection. */
  private hermesConfigOption: ConfigOption | null = null
  /** Per-session serialization tail for config mutations and agy access restarts. */
  private readonly configQueues = new Map<string, Promise<void>>()
  /** 正在入口等待挂起配置或 agy 重启完成的 prompt 取消唤醒回调集合（按 sessionId 索引）。 */
  private readonly promptConfigWaiters = new Map<string, Set<() => void>>()

  /**
   * CodeBuddy sessions whose reported initial model has not yet been sent back explicitly.
   * CodeBuddy CLI reports a resolved `currentModelId` on `session/new`, `load`, `resume`, and
   * `fork` while leaving its runtime `requestOptions.model` and `options.model` empty until the
   * client explicitly sets the model; without an explicit sync, prompts fall back to the CLI's
   * default free model.
   */
  private readonly codebuddyUnsyncedModels = new Map<string, CodebuddyInitialModel>()
  /** CodeBuddy sessions whose runtime model has already been explicitly synced in this attachment. */
  private readonly codebuddySyncedModels = new Set<string>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      'access' | 'agyModels' | 'context' | 'grok' | 'omp' | 'plans'
    >,
  ) {}

  config(
    options: Parameters<typeof mapConfig>[0],
    modes: Parameters<typeof mapConfig>[1],
    meta?: Record<string, unknown> | null,
  ): ConfigOption[] {
    const mapped = mapConfig(options, modes)
    if (meta) {
      const modelIndex = mapped.findIndex((option) => option.category === 'model')
      const existingModel = modelIndex >= 0 ? mapped[modelIndex] : undefined
      const missingModelChoices =
        !existingModel ||
        existingModel.type !== 'select' ||
        (existingModel.choices?.length ?? 0) === 0
      if (missingModelChoices) {
        const modelOption = sessionModelStateConfigOption(
          readHermesSessionModelState(meta[SESSION_MODELS_META]),
        )
        if (modelOption) {
          if (modelIndex >= 0) mapped[modelIndex] = modelOption
          else mapped.push(modelOption)
        }
      }
    }
    if (this.core.cursor) return normalizeCursorConfig(mapped, this.cursorBooleanSelects)
    if (this.core.agy) return sanitizeAgyModelChoices(mapped)
    return mapped
  }

  async requestSetMode(sessionId: string, modeId: string): Promise<void> {
    await this.core.call(() =>
      this.core.connection.agent.request(methods.agent.session.setMode, { sessionId, modeId }),
    )
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const ompAccess = this.parts.omp.ompAccessOf(sessionId)
    if (ompAccess && !ompAccess.nativeMode && isOmpMode(modeId)) {
      await this.setConfigOption(sessionId, OMP_MODE_OPTION, modeId)
      return
    }
    await this.requestSetMode(sessionId, modeId)
  }

  /** Runs config mutations for a session strictly one at a time so restarts snapshot settled config. */
  serializeConfig<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.configQueues.get(sessionId)
    const result = previous ? previous.then(run) : run()
    const tail = result.then(
      () => {},
      () => {},
    )
    this.configQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (this.configQueues.get(sessionId) === tail) this.configQueues.delete(sessionId)
    })
    return result
  }

  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    return this.serializeConfig(sessionId, async () => {
      const grokAccess = this.parts.grok.grokAccessOf(sessionId)
      if (grokAccess && !grokAccess.nativeMode) {
        if (optionId === GROK_MODE_OPTION && typeof value === 'string' && isGrokMode(value)) {
          return this.parts.grok.switchGrokMode(sessionId, grokAccess, value)
        }
        const config = await this.requestConfig(sessionId, optionId, value)
        grokAccess.config = withGrokMode(config, grokAccess.mode)
        return grokAccess.config
      }
      const ompAccess = this.parts.omp.ompAccessOf(sessionId)
      if (ompAccess && !ompAccess.nativeMode) {
        if (optionId === OMP_MODE_OPTION && typeof value === 'string' && isOmpMode(value)) {
          return this.parts.omp.switchOmpMode(sessionId, ompAccess, value)
        }
        const config = await this.requestConfig(sessionId, optionId, value)
        ompAccess.config = withOmpMode(config, ompAccess.mode, ompAccess.supportsPlan)
        return ompAccess.config
      }
      const access = this.parts.access.agyAccessOf(sessionId)
      if (access) {
        await access.restarting
      }
      if (this.core.agy && optionId === MODE_OPTION && value === PLAN_MODE) {
        const mode =
          this.parts.access.agyMode(sessionId) ??
          currentMode(this.core.targets.get(sessionId)?.context().thread.session.config ?? [])
        if (mode !== null && mode !== PLAN_MODE) this.parts.plans.rememberBuildMode(sessionId, mode)
      }
      if (access && optionId === MODE_OPTION && typeof value === 'string') {
        // Entering/leaving full access or cancelling a pending full-access switch goes via switchAccess.
        if (
          (this.parts.access.offersFullAccess() && value === FULL_ACCESS) ||
          access.full ||
          access.pending !== null
        ) {
          const switched = await this.parts.access.switchAccess(sessionId, access, value)
          if (switched) return switched
        }
        // Managed Auto mode keeps the underlying agy process in default so Kettu evaluates every ask.
        if (value === AUTO_MODE) {
          let base = access.config
          if (access.rawMode !== HELD_MODE) {
            base = await this.requestConfig(sessionId, MODE_OPTION, HELD_MODE)
            access.rawMode = currentMode(base) ?? HELD_MODE
          }
          access.managedAuto = true
          access.config = this.parts.access.formatAgyConfig(
            base,
            access,
            this.parts.access.pendingState(sessionId, access),
          )
          return access.config
        }
        // Returning from managed Auto to default needs no RPC when the underlying process is already in default.
        if (value === HELD_MODE && access.managedAuto && access.rawMode === HELD_MODE) {
          access.managedAuto = false
          access.config = this.parts.access.formatAgyConfig(
            withModeValue(access.config, HELD_MODE),
            access,
            this.parts.access.pendingState(sessionId, access),
          )
          return access.config
        }
        access.managedAuto = false
      }
      if (
        this.core.codebuddy &&
        this.codebuddyUnsyncedModels.has(sessionId) &&
        !this.isModelOption(sessionId, optionId) &&
        isCodebuddyModelDependentOption(
          optionId,
          this.core.targets.get(sessionId)?.context().thread.session.config ??
            this.sessionModelConfigs.get(sessionId) ??
            [],
        )
      ) {
        await this.syncCodebuddyModel(sessionId)
      }
      const config = await this.requestConfig(sessionId, optionId, value)
      if (!access) {
        const pendingSync = this.parts.context.syncAgyWindowModel(sessionId, config, true)
        if (pendingSync) await pendingSync
        return config
      }
      access.rawMode = currentMode(config) ?? access.rawMode
      const nextBase =
        optionId === MODE_OPTION ? mergePreservedConfig(access.config, config) : config
      access.config = this.parts.access.formatAgyConfig(
        nextBase,
        access,
        this.parts.access.pendingState(sessionId, access),
      )
      const pendingSync = this.parts.context.syncAgyWindowModel(sessionId, access.config, true)
      if (pendingSync) await pendingSync
      return access.config
    })
  }

  async requestConfig(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    if (
      this.core.agy &&
      isAgyModelOptionId(optionId, this.parts.agyModels.agyKnownConfig(sessionId)) &&
      !isValidAgyModelId(value)
    ) {
      throw new AgentRequestError(
        'agent_error',
        t('antigravity.model.invalid', { model: String(value) }),
      )
    }
    const wireValue = this.core.cursor
      ? encodeCursorConfigValue(optionId, value, this.cursorBooleanSelects, {
          fallbackString: true,
        })
      : value
    const isModelSwitch = typeof wireValue === 'string' && this.isModelOption(sessionId, optionId)
    if (isModelSwitch && this.legacyModelSessions.has(sessionId)) {
      try {
        const updated = await this.requestSessionModel(sessionId, optionId, wireValue)
        if (this.core.codebuddy) this.markCodebuddyModelSynced(sessionId)
        return updated
      } catch (error) {
        if (!(error instanceof AgentRequestError && error.code === -32601)) throw error
        // Agent did not accept legacy `session/set_model`; fall back to `session/set_config_option`.
        this.legacyModelSessions.delete(sessionId)
      }
    }
    let response
    try {
      response = await this.core.call(() =>
        this.core.connection.agent.request(
          methods.agent.session.setConfigOption,
          typeof wireValue === 'boolean'
            ? { sessionId, configId: optionId, type: 'boolean', value: wireValue }
            : { sessionId, configId: optionId, value: wireValue },
        ),
      )
    } catch (error) {
      if (
        isModelSwitch &&
        (this.core.hermes || this.core.codebuddy || optionId === 'model') &&
        error instanceof AgentRequestError &&
        error.code === -32601
      ) {
        this.legacyModelSessions.add(sessionId)
        const updated = await this.requestSessionModel(sessionId, optionId, wireValue)
        if (this.core.codebuddy) this.markCodebuddyModelSynced(sessionId)
        return updated
      }
      if (
        this.core.agy &&
        isAgyModelOptionId(optionId, this.parts.agyModels.agyKnownConfig(sessionId)) &&
        isAgyPoisonedModelError(error)
      ) {
        this.parts.agyModels.markAgyPoisoned(sessionId)
      }
      throw error
    }
    if (this.core.codebuddy && isModelSwitch) {
      this.markCodebuddyModelSynced(sessionId)
    }
    let mapped = this.config(response.configOptions, null)
    if (this.core.hermes) {
      const reconciled = mergeHermesModelConfig(mapped, this.hermesConfigOption)
      this.sessionModelConfigs.set(sessionId, reconciled)
      return reconciled
    }
    if (this.core.agy) {
      if (isModelSwitch) {
        const { config: clampedConfig, clamped } = clampConfigThoughtLevel(mapped)
        if (clamped) {
          try {
            const effortRes = await this.core.call(() =>
              this.core.connection.agent.request(methods.agent.session.setConfigOption, {
                sessionId,
                configId: clamped.id,
                value: clamped.value,
              }),
            )
            mapped = clampConfigThoughtLevel(this.config(effortRes.configOptions, null)).config
          } catch {
            mapped = clampedConfig
          }
        }
      }
      const prevCached = this.parts.agyModels.cachedAgyConfig(sessionId) ?? []
      const baseCached = isModelSwitch
        ? prevCached.filter((option) => option.category !== 'thought_level')
        : prevCached
      const merged = mergePreservedConfig(baseCached, mapped)
      this.parts.agyModels.rememberAgyConfig(sessionId, merged)
      const modelOption = agyModelOptionOf(merged)
      if (modelOption && isValidAgyModelId(modelOption.value)) {
        this.parts.agyModels.clearAgyPoisoned(sessionId)
      }
    }
    return mapped
  }

  hasNativeModelOption(configOptions: Parameters<typeof mapConfig>[0]): boolean {
    return (configOptions ?? []).some(
      (option) =>
        option.category === 'model' &&
        (option.type !== 'select' || (option.options?.length ?? 0) > 0),
    )
  }

  private isModelOption(sessionId: string, optionId: string): boolean {
    if (optionId === 'model') return true
    if (this.codebuddyUnsyncedModels.get(sessionId)?.optionId === optionId) return true
    const known =
      this.core.targets.get(sessionId)?.context().thread.session.config ??
      this.sessionModelConfigs.get(sessionId) ??
      []
    return known.some((option) => option.id === optionId && option.category === 'model')
  }

  noteCodebuddyUnsyncedModel(
    sessionId: string,
    config: readonly ConfigOption[],
    options: SessionOptions,
  ): void {
    if (!this.core.codebuddy) return
    if (options.hidden === 'options' || options.hidden === 'limits') {
      this.codebuddyUnsyncedModels.delete(sessionId)
      this.codebuddySyncedModels.add(sessionId)
      return
    }
    this.codebuddySyncedModels.delete(sessionId)
    const selection = codebuddyModelSelection(config)
    if (selection) this.codebuddyUnsyncedModels.set(sessionId, selection)
    else this.codebuddyUnsyncedModels.delete(sessionId)
  }

  /** Takes the model CodeBuddy reports for a session whose own was not sent back yet. */
  noteCodebuddyConfig(sessionId: string, config: readonly ConfigOption[]): void {
    if (this.codebuddySyncedModels.has(sessionId)) return
    const selection = codebuddyModelSelection(config)
    if (selection) this.codebuddyUnsyncedModels.set(sessionId, selection)
  }

  private markCodebuddyModelSynced(sessionId: string): void {
    this.codebuddySyncedModels.add(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
  }

  private async syncCodebuddyModel(sessionId: string): Promise<CodebuddyModelSyncResult> {
    if (!this.core.codebuddy || this.core.isClosed) return { status: 'synced', config: null }
    const pending = this.codebuddyUnsyncedModels.get(sessionId)
    if (!pending) return { status: 'synced', config: null }
    try {
      const updated = await this.requestConfig(sessionId, pending.optionId, pending.value)
      return { status: 'synced', config: updated }
    } catch (error) {
      if (this.core.isClosed || (error instanceof AgentRequestError && error.kind === 'closed')) {
        return { status: 'synced', config: null }
      }
      if (error instanceof AgentRequestError && error.code === -32601) {
        this.markCodebuddyModelSynced(sessionId)
        this.deps.hooks.log(
          'warn',
          `CodeBuddy session ${sessionId} does not support syncing initial model ${pending.value}: ${error.message}`,
        )
        return { status: 'unsupported' }
      }
      this.deps.hooks.log(
        'warn',
        `CodeBuddy session ${sessionId} failed to sync initial model ${pending.value}: ${(error as Error).message}`,
      )
      return { status: 'failed', model: pending.value, error }
    }
  }

  private codebuddySyncError(model: string, error: unknown): AgentRequestError {
    if (
      error instanceof AgentRequestError &&
      (error.kind === 'closed' || error.kind === 'auth_required')
    ) {
      return error
    }
    const detail = error instanceof Error ? error.message : String(error)
    return new AgentRequestError(
      'agent_error',
      t('codebuddy.model.syncFailed', {
        agent: this.deps.hooks.name ?? 'Codebuddy Code',
        model,
        error: detail,
      }),
      error instanceof AgentRequestError ? error.code : null,
      error instanceof AgentRequestError ? error.data : undefined,
    )
  }

  async ensureCodebuddyModelBeforePrompt(sessionId: string): Promise<boolean> {
    if (!this.core.codebuddy || !this.codebuddyUnsyncedModels.has(sessionId)) return true
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.codebuddyUnsyncedModels.has(sessionId)) return true
      const box: { result: CodebuddyModelSyncResult | null } = { result: null }
      // Queue each attempt on the per-session config tail so prompt cancellation interrupts
      // waiting via `waitForPendingConfig` and concurrent config calls stay strictly ordered.
      void this.serializeConfig(sessionId, async () => {
        const outcome = await this.syncCodebuddyModel(sessionId)
        box.result = outcome
        if (
          outcome.status !== 'synced' ||
          !outcome.config ||
          outcome.config.length === 0 ||
          this.core.isClosed
        ) {
          return
        }
        const target = this.core.targets.get(sessionId)
        if (!target) return
        const current = target.context().thread.session.config
        const merged = mergeConfig(current, outcome.config)
        if (JSON.stringify(current) !== JSON.stringify(merged)) {
          target.apply({
            patches: [{ op: 'session.update', changes: { config: merged } }],
            effects: [],
          })
        }
      })
      if (!(await this.waitForPendingConfig(sessionId))) return false
      if (this.core.isClosed) return true
      if (!this.codebuddyUnsyncedModels.has(sessionId)) return true
      const settled = box.result
      if (!settled || settled.status === 'synced' || settled.status === 'unsupported') return true
      if (
        attempt === 0 &&
        !(settled.error instanceof AgentRequestError && settled.error.kind === 'auth_required')
      ) {
        continue
      }
      throw this.codebuddySyncError(settled.model, settled.error)
    }
    return true
  }

  /**
   * Sends ACP `session/set_model` for agents (such as Hermes ACP) that expose session models via
   * `SessionModelState` rather than `configOptions`, returning the updated `ConfigOption[]`.
   */
  private async requestSessionModel(
    sessionId: string,
    optionId: string,
    modelId: string,
  ): Promise<ConfigOption[]> {
    const rawResponse = await this.core.call(() =>
      this.core.connection.agent.request('session/set_model', { sessionId, modelId }),
    )
    const responseRecord =
      typeof rawResponse === 'object' && rawResponse !== null
        ? (rawResponse as {
            configOptions?: Parameters<typeof mapConfig>[0]
            _meta?: Record<string, unknown> | null
          })
        : null
    if (Array.isArray(responseRecord?.configOptions)) {
      const mapped = this.config(responseRecord.configOptions, null, responseRecord._meta)
      const reconciled = this.core.hermes
        ? mergeHermesModelConfig(mapped, this.hermesConfigOption)
        : mapped
      this.sessionModelConfigs.set(sessionId, reconciled)
      return reconciled
    }
    const current =
      this.sessionModelConfigs.get(sessionId) ??
      this.core.targets.get(sessionId)?.context().thread.session.config ??
      []
    const base = this.core.hermes
      ? mergeHermesModelConfig(current, this.hermesConfigOption)
      : current
    const updated = withModelChoiceValue(base, optionId, modelId)
    this.sessionModelConfigs.set(sessionId, updated)
    return updated
  }

  /**
   * Reconciles live ACP session options with Hermes's `config.yaml` model catalog and records
   * sessions whose model option originated from legacy `SessionModelState` (`models`) so
   * in-session switches route cleanly to `session/set_model`.
   */
  async openedHermes(
    sessionId: string,
    config: ConfigOption[],
    hasNativeModelOption: boolean,
  ): Promise<ConfigOption[]> {
    let next = config
    if (this.core.hermes) {
      const read = await readHermesConfigOption({
        env: this.deps.hooks.env,
        home: this.deps.hooks.home,
        platform: this.deps.hooks.platform,
      })
      this.hermesConfigOption = read.option
      next = mergeHermesModelConfig(config, read.option)
    }
    const hasModel = next.some((option) => option.category === 'model')
    if (!hasNativeModelOption && hasModel) {
      this.legacyModelSessions.add(sessionId)
    } else if (hasNativeModelOption) {
      this.legacyModelSessions.delete(sessionId)
    }
    if (this.core.hermes || this.legacyModelSessions.has(sessionId)) {
      this.sessionModelConfigs.set(sessionId, next)
    }
    return next
  }

  /**
   * Aligns a Gemini CLI provider session's ACP model config option with `GEMINI_MODEL` when the
   * harness reports a different default model after `session/new` / `load` / `resume` / `fork`.
   */
  async openedGemini(
    sessionId: string,
    config: ConfigOption[],
    options: SessionOptions,
  ): Promise<ConfigOption[]> {
    if (!this.core.gemini || options.hidden) return config
    const wanted = options.providerLaunch?.env.GEMINI_MODEL?.trim()
    if (!wanted) return config
    const modelOption = config.find(
      (option) =>
        option.type === 'select' && (option.category === 'model' || option.id === 'model'),
    )
    if (!modelOption || modelOption.value === wanted) return config
    try {
      const updated = await this.requestConfig(sessionId, modelOption.id, wanted)
      return mergeConfig(config, updated)
    } catch (error) {
      this.deps.hooks.log(
        'warn',
        `Gemini CLI session ${sessionId} did not accept ACP model ${wanted}: ${(error as Error).message}`,
      )
      return config
    }
  }

  /** 等待当前会话挂起的配置队列与 agy 重启全部完成；若等待期间被取消则返回 false。 */
  async waitForPendingConfig(sessionId: string): Promise<boolean> {
    let cancelled = false
    let notifyCancel: (() => void) | null = null
    const cancelPromise = new Promise<'cancelled'>((resolve) => {
      notifyCancel = () => {
        cancelled = true
        resolve('cancelled')
      }
    })
    let waiters = this.promptConfigWaiters.get(sessionId)
    if (!waiters) {
      waiters = new Set()
      this.promptConfigWaiters.set(sessionId, waiters)
    }
    const wake = notifyCancel!
    waiters.add(wake)
    try {
      for (;;) {
        if (cancelled) return false
        const queued = this.configQueues.get(sessionId)
        if (queued) {
          const outcome = await Promise.race([queued.then(() => 'done' as const), cancelPromise])
          if (outcome === 'cancelled' || cancelled) return false
          continue
        }
        const restarting = this.parts.access.agyAccessOf(sessionId)?.restarting
        if (restarting) {
          const outcome = await Promise.race([
            restarting.then(() => 'done' as const),
            cancelPromise,
          ])
          if (outcome === 'cancelled' || cancelled) return false
          continue
        }
        return true
      }
    } finally {
      waiters.delete(wake)
      if (waiters.size === 0 && this.promptConfigWaiters.get(sessionId) === waiters) {
        this.promptConfigWaiters.delete(sessionId)
      }
    }
  }

  /** 唤醒指定会话正在入口等待配置/重启的 prompt，使其立即按取消退出。 */
  cancelPromptConfigWaiters(sessionId: string): boolean {
    const waiters = this.promptConfigWaiters.get(sessionId)
    if (!waiters || waiters.size === 0) return false
    this.promptConfigWaiters.delete(sessionId)
    for (const wake of waiters) wake()
    return true
  }

  /** 连接关闭时唤醒全部等待中的 prompt 入口，避免永久挂起。 */
  cancelAllPromptConfigWaiters(): void {
    for (const waiters of this.promptConfigWaiters.values()) {
      for (const wake of waiters) wake()
    }
    this.promptConfigWaiters.clear()
  }

  /** Whether session `sessionId` reports its model only by the legacy `models`. */
  isLegacyModelSession(sessionId: string): boolean {
    return this.legacyModelSessions.has(sessionId)
  }

  /** Notes that session `sessionId` reported a model option of its own. */
  noteNativeModel(sessionId: string): void {
    this.legacyModelSessions.delete(sessionId)
  }

  /** The model option Hermes reported last. */
  hermesOption(): ConfigOption | null {
    return this.hermesConfigOption
  }

  rememberModelConfig(sessionId: string, config: ConfigOption[]): void {
    this.sessionModelConfigs.set(sessionId, config)
  }

  /** Forgets a closed or deleted session, and wakes its prompts waiting on a config change. */
  forget(sessionId: string): void {
    this.legacyModelSessions.delete(sessionId)
    this.sessionModelConfigs.delete(sessionId)
    this.configQueues.delete(sessionId)
    this.cancelPromptConfigWaiters(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
  }

  close(): void {
    this.configQueues.clear()
    this.cancelAllPromptConfigWaiters()
    this.cursorBooleanSelects.clear()
    this.legacyModelSessions.clear()
    this.sessionModelConfigs.clear()
    this.codebuddyUnsyncedModels.clear()
    this.codebuddySyncedModels.clear()
    this.hermesConfigOption = null
  }
}
