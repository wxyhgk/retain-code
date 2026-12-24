// Session config options and modes: their mapping, the requests that set them one at a time, and
// the model lists of Hermes, Gemini CLI and agents on `session/set_model`.

import type { AcpCancelTrace, PendingPrompt } from './turns'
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
  type CodebuddyModelSyncResult,
} from '../codebuddy-tools'
import { nameDevinModels } from '../devin-models'
import { applyOpenedProviderModel } from '../provider-model'

export class AcpConfig {
  /** Cursor 被规范化为布尔开关的字符串下拉选项编码表，供 `setConfigOption` 还原线上字符串值。 */
  private readonly cursorBooleanSelects = new Map<string, CursorBooleanSelectEncoding>()

  /** The effort options of Devin's models, by model id, as its sessions showed them. */
  private readonly devinEfforts = new Map<string, ConfigOption>()
  /** Sessions whose model selector came from legacy ACP `models` (`SessionModelState`) or Hermes config fallback. */
  readonly legacyModelSessions = new Set<string>()
  /** Latest known config snapshot for Hermes and legacy-model sessions, used after `session/set_model`. */
  private readonly sessionModelConfigs = new Map<string, ConfigOption[]>()
  /** Latest Hermes `config.yaml` model option read for this connection. */
  hermesConfigOption: ConfigOption | null = null

  private hermesProviderKeys: ReadonlyMap<string, string> | undefined
  /** Per-session serialization tail for config mutations and agy access restarts. */
  readonly configQueues = new Map<string, Promise<void>>()

  /** 正在执行 `session/prompt` 前置准备（配置等待、模型校验、指标基线预热）的待发送回合守卫集合（按 sessionId 索引）。 */
  readonly pendingPrompts = new Map<string, Set<PendingPrompt>>()

  /**
   * CodeBuddy sessions whose reported initial model has not yet been sent back explicitly.
   * CodeBuddy CLI reports a resolved `currentModelId` on `session/new`, `load`, `resume`, and
   * `fork` while leaving its runtime `requestOptions.model` and `options.model` empty until the
   * client explicitly sets the model; without an explicit sync, prompts fall back to the CLI's
   * default free model.
   */
  readonly codebuddyUnsyncedModels = new Map<string, CodebuddyInitialModel>()
  /** CodeBuddy sessions whose runtime model has already been explicitly synced in this attachment. */
  readonly codebuddySyncedModels = new Set<string>()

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
    if (this.core.devin) return nameDevinModels(mapped, this.devinEfforts)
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
    return this.applyConfigOption(sessionId, optionId, value)
  }

  private applyConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    fallbackConfig?: readonly ConfigOption[],
  ): Promise<ConfigOption[]> {
    return this.serializeConfig(sessionId, async () => {
      const grokAccess = this.parts.grok.grokAccess.get(sessionId)
      if (grokAccess && !grokAccess.nativeMode) {
        if (optionId === GROK_MODE_OPTION && typeof value === 'string' && isGrokMode(value)) {
          return this.parts.grok.switchGrokMode(sessionId, grokAccess, value)
        }
        const config = await this.requestConfig(sessionId, optionId, value, fallbackConfig)
        grokAccess.config = withGrokMode(config, grokAccess.mode)
        return grokAccess.config
      }
      const ompAccess = this.parts.omp.ompAccess.get(sessionId)
      if (ompAccess && !ompAccess.nativeMode) {
        if (optionId === OMP_MODE_OPTION && typeof value === 'string' && isOmpMode(value)) {
          return this.parts.omp.switchOmpMode(sessionId, ompAccess, value)
        }
        const config = await this.requestConfig(sessionId, optionId, value, fallbackConfig)
        ompAccess.config = withOmpMode(config, ompAccess.mode, ompAccess.supportsPlan)
        return ompAccess.config
      }
      const access = this.parts.access.agyAccess.get(sessionId)
      if (access) {
        await access.restarting
      }
      if (this.core.agy && optionId === MODE_OPTION && value === PLAN_MODE) {
        const mode =
          this.parts.access.agyMode(sessionId) ??
          currentMode(this.core.targets.get(sessionId)?.context().thread.session.config ?? [])
        if (mode !== null && mode !== PLAN_MODE) this.parts.plans.agyBuildModes.set(sessionId, mode)
      }
      if (access && optionId === MODE_OPTION && typeof value === 'string') {
        // Entering/leaving full access or cancelling a pending full-access switch goes via switchAccess.
        if (
          (this.parts.access.fullAccess && value === FULL_ACCESS) ||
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
        !this.isModelOption(sessionId, optionId, fallbackConfig) &&
        isCodebuddyModelDependentOption(
          optionId,
          this.core.targets.get(sessionId)?.context().thread.session.config ??
            this.sessionModelConfigs.get(sessionId) ??
            fallbackConfig ??
            [],
        )
      ) {
        await this.syncCodebuddyModel(sessionId)
      }
      const config = await this.requestConfig(sessionId, optionId, value, fallbackConfig)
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
    fallbackConfig?: readonly ConfigOption[],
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
    const isModelSwitch =
      typeof wireValue === 'string' && this.isModelOption(sessionId, optionId, fallbackConfig)
    if (isModelSwitch && this.legacyModelSessions.has(sessionId)) {
      try {
        const updated = await this.requestSessionModel(
          sessionId,
          optionId,
          wireValue,
          fallbackConfig,
        )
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
        const updated = await this.requestSessionModel(
          sessionId,
          optionId,
          wireValue,
          fallbackConfig,
        )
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
      const reconciled = this.withHermesConfig(mapped)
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

  private isModelOption(
    sessionId: string,
    optionId: string,
    fallbackConfig?: readonly ConfigOption[],
  ): boolean {
    if (optionId === 'model') return true
    if (this.codebuddyUnsyncedModels.get(sessionId)?.optionId === optionId) return true
    const known =
      this.core.targets.get(sessionId)?.context().thread.session.config ??
      this.sessionModelConfigs.get(sessionId) ??
      fallbackConfig ??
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

  async ensureCodebuddyModelBeforePrompt(
    sessionId: string,
    pending: PendingPrompt,
    settled: Promise<'cancelled'>,
  ): Promise<boolean> {
    if (!this.core.codebuddy || !this.codebuddyUnsyncedModels.has(sessionId)) return true
    for (let attempt = 0; attempt < 2; attempt++) {
      if (pending.cancelled) return false
      if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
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
      if (!(await this.waitForPendingConfig(sessionId, pending, settled))) return false
      if (pending.cancelled) return false
      if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      if (!this.codebuddyUnsyncedModels.has(sessionId)) return true
      const settledOutcome = box.result
      if (
        !settledOutcome ||
        settledOutcome.status === 'synced' ||
        settledOutcome.status === 'unsupported'
      ) {
        return true
      }
      if (
        attempt === 0 &&
        !(
          settledOutcome.error instanceof AgentRequestError &&
          settledOutcome.error.kind === 'auth_required'
        )
      ) {
        continue
      }
      throw this.codebuddySyncError(settledOutcome.model, settledOutcome.error)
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
    fallbackConfig?: readonly ConfigOption[],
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
      const reconciled = this.core.hermes ? this.withHermesConfig(mapped) : mapped
      this.sessionModelConfigs.set(sessionId, reconciled)
      return reconciled
    }
    const current =
      this.sessionModelConfigs.get(sessionId) ??
      this.core.targets.get(sessionId)?.context().thread.session.config ??
      (fallbackConfig ? [...fallbackConfig] : [])
    const base = this.core.hermes ? this.withHermesConfig(current) : current
    const reportedModelState = readHermesSessionModelState(
      responseRecord?._meta?.[SESSION_MODELS_META],
    )
    const reportedModel = sessionModelStateConfigOption(reportedModelState)
    if (reportedModelState && reportedModel) {
      let next: ConfigOption[]
      if (reportedModelState.availableModels.length > 0) {
        const index = base.findIndex(
          (option) =>
            option.type === 'select' &&
            (option.id === optionId || option.category === 'model' || option.id === 'model'),
        )
        next =
          index >= 0
            ? base.map((option, i) => (i === index ? { ...reportedModel, id: option.id } : option))
            : [...base, reportedModel]
      } else {
        next = withModelChoiceValue(base, optionId, reportedModelState.currentModelId)
      }
      const reconciled = this.core.hermes ? this.withHermesConfig(next) : next
      this.sessionModelConfigs.set(sessionId, reconciled)
      return reconciled
    }
    const updated = withModelChoiceValue(base, optionId, modelId)
    this.sessionModelConfigs.set(sessionId, updated)
    return updated
  }

  withHermesConfig(config: readonly ConfigOption[]): ConfigOption[] {
    return mergeHermesModelConfig(config, this.hermesConfigOption, this.hermesProviderKeys)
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
    options?: SessionOptions,
  ): Promise<ConfigOption[]> {
    let next = config
    if (this.core.hermes) {
      if (options?.providerLaunch) {
        // Temporary provider-run homes only mirror `providers.kettu`; never read them back into
        // the session's model list as duplicate bare entries.
        this.hermesConfigOption = null
      } else {
        const read = await readHermesConfigOption({
          env: this.deps.hooks.env,
          home: this.deps.hooks.home,
          platform: this.deps.hooks.platform,
        })
        this.hermesConfigOption = read.option
        this.hermesProviderKeys = read.providerKeys
        next = this.withHermesConfig(config)
      }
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
   * A model API for a harness Kettu runs through a driver of its own, which this ACP process is
   * not, such as Cline when its SDK did not start: the session fails rather than run on the
   * user's own account.
   */
  refuseDriverProvider(options: SessionOptions): void {
    if (options.providerLaunch?.clineProvider) {
      throw new AgentRequestError('agent_error', t('cline.provider.needsSdk'))
    }
  }

  /**
   * Aligns a provider session's ACP model config option with the model its launch names
   * (`acpModel`, and `GEMINI_MODEL` for Gemini CLI) when the harness reports a different default
   * after `session/new` / `load` / `resume` / `fork`. A launch that names `acpModel` is held to
   * it: a harness that omits a model option or stays on another model fails closed instead.
   */
  openedProviderModel(
    sessionId: string,
    config: ConfigOption[],
    options: SessionOptions,
  ): Promise<ConfigOption[]> {
    return applyOpenedProviderModel({
      sessionId,
      config,
      options,
      gemini: this.core.gemini,
      setModel: (optionId, model) => this.applyConfigOption(sessionId, optionId, model, config),
      log: (level, message) => this.deps.hooks.log(level, message),
    })
  }

  /** 等待当前会话挂起的配置队列与 agy 重启全部完成；若等待期间被取消则返回 false。 */
  async waitForPendingConfig(
    sessionId: string,
    pending: PendingPrompt,
    settled: Promise<'cancelled'>,
  ): Promise<boolean> {
    for (;;) {
      if (pending.cancelled) return false
      if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      const queued = this.configQueues.get(sessionId)
      if (queued) {
        const outcome = await Promise.race([queued.then(() => 'done' as const), settled])
        if (outcome === 'cancelled' || pending.cancelled) return false
        continue
      }
      const restarting = this.parts.access.agyAccessOf(sessionId)?.restarting
      if (restarting) {
        const outcome = await Promise.race([restarting.then(() => 'done' as const), settled])
        if (outcome === 'cancelled' || pending.cancelled) return false
        continue
      }
      return true
    }
  }

  /** 取消指定会话所有尚在 `session/prompt` 前置准备中的待发送回合。 */
  cancelPendingPrompts(sessionId: string, trace: AcpCancelTrace | null = null): boolean {
    const group = this.pendingPrompts.get(sessionId)
    if (!group || group.size === 0) return false
    this.pendingPrompts.delete(sessionId)
    for (const pending of group) pending.cancel(trace)
    return true
  }

  /** 连接关闭时拒绝全部尚在前置准备中的待发送回合，避免永久挂起。 */
  rejectAllPendingPrompts(): void {
    if (this.pendingPrompts.size === 0) return
    const closedError = new AgentRequestError('closed', 'The agent connection closed')
    const groups = [...this.pendingPrompts.values()]
    this.pendingPrompts.clear()
    for (const group of groups) {
      for (const pending of group) pending.reject(closedError)
    }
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
    this.cancelPendingPrompts(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
  }

  close(): void {
    this.configQueues.clear()
    this.rejectAllPendingPrompts()
    this.cursorBooleanSelects.clear()
    this.legacyModelSessions.clear()
    this.sessionModelConfigs.clear()
    this.codebuddyUnsyncedModels.clear()
    this.codebuddySyncedModels.clear()
    this.hermesConfigOption = null
  }
}
