// The API provider a session runs on: which one it starts with, changing it, what
// becomes of it when the agent's providers change, and the lease of the bridge that serves it.

import {
  classifyProviderSwitch,
  decodeProviderModelChoice,
  resolveProviderRoute,
  routeUpstreamProtocol,
  sameSessionProvider,
  type AgentProvidersConfig,
  type SessionProviderSwitchResult,
  type SessionProviderTarget,
} from '@shared/agent-providers'
import {
  harnessOf,
  type AgentId,
  type ConfigOption,
  type PendingSessionProvider,
  type SessionProviderView,
} from '@shared/thread'
import { isValueOf } from '../agent-config/agent-options'
import type { AgentRuntime } from '../agents'
import { parseCodexResumeProviderError } from '../codex/connection'
import type { AgentConnection, SessionOptions, SessionSetup } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import type { AgentProvidersChangeMeta, PreparedSessionProviderLaunch } from '../providers/manager'
import { modelOf } from '../session-updates'
import type { SessionRecord } from '../storage'
import {
  currentProviderKey,
  isManagedProviderKey,
  managedModelOf,
  managedProviderKey,
} from '@shared/managed-provider-key'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { RECOVERED_CARRY_ID } from './fork-values'
import { canSend } from './agent-tasks'
import { busyError } from './notices'
import { createAgyAutoCompactState } from '../acp/agy-compact'
import { providerName, providerLine } from './provider-line'
import type { SessionManager } from '../sessions'
import { BRIDGE_ORIGIN_CHANGED_REASON } from './constants'

/**
 * A launch with its provider under the name a Codex thread was started with, which Codex lets no
 * resume change. Threads from before the names changed go on so.
 */
function underCodexKey(
  launch: PreparedSessionProviderLaunch['launch'],
  key: string,
): PreparedSessionProviderLaunch['launch'] {
  const thread = launch.codexThreadConfig
  if (!thread || thread.modelProvider === key) return launch
  const providers = thread.config.model_providers as Record<string, unknown>
  return {
    ...launch,
    codexThreadConfig: {
      ...thread,
      modelProvider: key,
      config: {
        ...thread.config,
        model_provider: key,
        model_providers: { [key]: providers[thread.modelProvider] },
      },
    },
  }
}

export class SessionProviders {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agentProviders' | 'agents' | 'diagnostics' | 'options'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'config'
      | 'connection'
      | 'failures'
      | 'prepared'
      | 'promptPrefixes'
      | 'providerEfforts'
      | 'release'
      | 'switching'
      | 'userActions'
      | 'worktrees'
    >,
  ) {}

  /**
   * Determines whether a Claude Code session selecting the default/native slot (`provider: null`)
   * should enable `explicitOfficial` endpoint isolation (clearing terminal `ANTHROPIC_*` env vars):
   * - Non-`claude-code` harnesses keep existing semantics;
   * - If the native `settings.json` / `settings.local.json` or shell env has no custom
   *   `ANTHROPIC_BASE_URL`, official isolation is allowed (and is a no-op when unconfigured);
   * - If a custom `ANTHROPIC_BASE_URL` is configured externally and Kettu has NOT written terminal
   *   config (`terminal.enabled` is false across all bindings), never enable official isolation so
   *   external proxy managers (e.g. local proxies writing `~/.claude/settings.json`) keep working
   *   with zero-intrusion passthrough even when Kettu model providers are bound for per-session use;
   * - If Kettu terminal write IS enabled alongside a native `apiKeyHelper`, only isolate when an
   *   official Anthropic OAuth subscription account is confirmed (preventing permanent 401s).
   */
  shouldIsolateOfficialClaude(agentId: AgentId): boolean {
    if (harnessOf(agentId) !== 'claude-code') return true
    const agentProviders = this.deps.agentProviders
    if (!agentProviders) return true
    const cfg = agentProviders.getConfig(agentId)
    const hasKettuTerminalWrite = cfg.bindings.some((b) => b.terminal?.enabled) === true
    const native = agentProviders.inspectClaudeNativeEndpoint(agentId)
    if (!native.customBaseUrl) return true
    if (!hasKettuTerminalWrite) {
      return false
    }
    if (native.hasApiKeyHelper) {
      const account = this.deps.agents.status(agentId).account ?? null
      return account?.kind === 'account'
    }
    return true
  }

  /**
   * Whether an explicit official Codex session (`provider: null`) should pass `modelProvider: 'openai'`
   * to override a Kettu-managed `app_provider_*` provider written into `config.toml` (leaving user-authored
   * external providers untouched).
   */
  shouldIsolateOfficialCodex(agentId: AgentId): boolean {
    if (harnessOf(agentId) !== 'codex') return false
    const agentProviders = this.deps.agentProviders
    if (!agentProviders) return false
    const cfg = agentProviders.getConfig(agentId)
    if (cfg.bindings.some((b) => b.terminal?.enabled)) return true
    return agentProviders.inspectCodexManagedProvider(agentId) !== null
  }

  shouldIsolateOfficial(agentId: AgentId): boolean {
    const harness = harnessOf(agentId)
    if (harness === 'claude-code') return this.shouldIsolateOfficialClaude(agentId)
    if (harness === 'codex') return this.shouldIsolateOfficialCodex(agentId)
    return true
  }

  /**
   * Whether an explicit switch to official/native models on Codex may mark `explicitOfficial`
   * so recovery treats the target as official `'openai'` rather than a removed `app_provider_*` provider.
   */
  isCodexExplicitOfficialAllowed(agentId: AgentId): boolean {
    if (harnessOf(agentId) !== 'codex') return false
    return this.deps.agentProviders?.getConfig(agentId)?.officialDisabled !== true
  }

  isCodexProviderFailure(live: Live): boolean {
    if (harnessOf(live.record.agentId) !== 'codex') return false
    return (
      live.failure?.codexProvider === true ||
      parseCodexResumeProviderError(live.thread.session.error?.message) !== null
    )
  }

  /**
   * Pins `record.provider` when Codex starts or resumes an unpinned thread on a Kettu-managed
   * `app_provider_<id>` provider so later default-provider changes or external `config.toml` edits cannot
   * drift or break future resumes.
   */
  async pinCodexProviderFromSetup(
    live: Live,
    setup: Pick<SessionSetup, 'config' | 'modelProvider'>,
  ): Promise<boolean> {
    const { record } = live
    if (record.provider || record.explicitOfficial === true) return false
    if (harnessOf(record.agentId) !== 'codex') return false
    const key = setup.modelProvider?.trim()
    if (!key || !isManagedProviderKey(key)) return false
    const agentProviders = this.deps.agentProviders
    if (!agentProviders) return false
    const matched = await agentProviders.findProviderByCodexKey(record.agentId, key)
    if (!matched) return false
    const model =
      modelOf(setup.config)?.trim() ||
      record.model?.trim() ||
      matched.binding?.mainModel?.trim() ||
      matched.provider.models.find((m) => m.enabled)?.id ||
      matched.provider.models[0]?.id ||
      ''
    const modelMeta = matched.provider.models.find((m) => m.id === model) ?? null
    const protocol =
      routeUpstreamProtocol(
        resolveProviderRoute('codex', matched.provider, matched.binding, modelMeta),
      ) ?? 'responses'
    record.provider = {
      providerId: matched.provider.id,
      model,
      protocol,
    }
    if (model) record.model = model
    this.core.update(live, { provider: { ...record.provider } })
    if (this.core.records.has(record.id)) {
      this.core.saveIndex(record.id)
    }
    return true
  }

  async prepareCodexProviderLaunchByKey(
    record: SessionRecord,
    modelProviderKey: string,
    projectTrusted?: boolean,
  ): Promise<PreparedSessionProviderLaunch | null> {
    const agentProviders = this.deps.agentProviders
    if (!agentProviders) return null
    const matched = await agentProviders.findProviderByCodexKey(record.agentId, modelProviderKey)
    if (!matched) return null
    const model =
      record.model?.trim() ||
      matched.binding?.mainModel?.trim() ||
      matched.provider.models.find((m) => m.enabled)?.id ||
      matched.provider.models[0]?.id ||
      ''
    const prepared = await agentProviders.prepareSessionLaunch({
      agentId: record.agentId,
      providerId: matched.provider.id,
      model,
      projectTrusted,
    })
    return prepared && { ...prepared, launch: underCodexKey(prepared.launch, modelProviderKey) }
  }

  /**
   * 当智能体的模型服务商绑定变动（如断开最后一个服务商或关闭终端直写）时，
   * 清理已失效的 `explicitOfficial` 标记并回收空闲中的隔离进程，避免既有会话永久卡在 401。
   */
  reconcileAgentProvidersChanged(
    agentId: AgentId,
    config: AgentProvidersConfig,
    meta?: AgentProvidersChangeMeta,
  ): void {
    this.deps.options?.purgeSyntheticModels(agentId)
    const defaultSelectionOnly = meta?.defaultSelectionOnly === true
    if (harnessOf(agentId) !== 'claude-code') {
      if (meta?.providerDefinitionChanged === true) {
        void this.parts.prepared.dropPreparedFor(
          agentId,
          (live) => live.record.provider !== undefined,
        )
      } else if (!defaultSelectionOnly) {
        void this.parts.prepared.dropPreparedFor(agentId)
      }
      return
    }
    if (meta?.providerDefinitionChanged === true) {
      // A bound provider definition changed: drop only prepared sessions using a custom provider.
      void this.parts.prepared.dropPreparedFor(
        agentId,
        (live) => live.record.provider !== undefined,
      )
      return
    }
    const shouldClear = config.bindings.length === 0 || !this.shouldIsolateOfficialClaude(agentId)
    if (!shouldClear) {
      if (!defaultSelectionOnly) {
        void this.parts.prepared.dropPreparedFor(agentId)
      }
      return
    }
    const changedIds: string[] = []
    const resetLive: Live[] = []
    for (const record of this.core.records.values()) {
      if (record.agentId !== agentId || record.explicitOfficial !== true || record.provider) {
        continue
      }
      delete record.explicitOfficial
      changedIds.push(record.id)
      const live = this.core.live.get(record.id)
      if (live && live.record !== record && live.record.explicitOfficial === true) {
        delete live.record.explicitOfficial
      }
      if (live && !live.prepared) resetLive.push(live)
    }
    for (const live of this.core.live.values()) {
      if (
        live.prepared ||
        live.record.agentId !== agentId ||
        live.record.explicitOfficial !== true ||
        live.record.provider
      ) {
        continue
      }
      delete live.record.explicitOfficial
      if (!resetLive.includes(live)) resetLive.push(live)
    }
    if (changedIds.length > 0) {
      this.core.saveIndex(changedIds)
    }
    for (const live of resetLive) {
      if (live.closing || live.opening || live.turn || live.handoff) continue
      if (live.connection) {
        void this.parts.switching
          .letGo(live)
          .then(() => {
            if (live.closing || this.core.live.get(live.id) !== live) return
            live.failure = null
            if (live.thread.session.status !== 'closed' || live.thread.session.error !== null) {
              this.core.update(live, { status: 'closed', error: null })
            }
          })
          .catch(() => {})
      } else if (
        live.thread.session.status === 'failed' ||
        live.thread.session.status === 'auth_required'
      ) {
        live.failure = null
        this.core.update(live, { status: 'closed', error: null })
      }
    }
    if (!defaultSelectionOnly) {
      void this.parts.prepared.dropPreparedFor(agentId)
    } else {
      // Changing only the remembered default selection leaves bindings and isolation unchanged;
      // only drop prepared sessions whose explicitOfficial isolation is actually invalidated.
      void this.parts.prepared.dropPreparedFor(
        agentId,
        (live) => live.record.explicitOfficial === true && !live.record.provider,
      )
    }
  }

  private resolveProviderForBareModel(
    agentId: AgentId,
    bareModel: string,
    preferredProviderId: string | null | undefined,
    fallbackProviderId?: string | null,
  ): SessionProviderView | null {
    const trimmed = bareModel.trim()
    if (!trimmed) return null
    if (harnessOf(agentId) === 'claude-code' && trimmed === 'default') return null
    const agentProviders = this.deps.agentProviders
    if (!agentProviders) return null
    const matched = agentProviders.resolveBoundProviderForModelSync(
      agentId,
      trimmed,
      preferredProviderId,
    )
    if (matched) return matched
    if (
      fallbackProviderId &&
      agentProviders.canPassThroughBareModelSync(agentId, fallbackProviderId)
    ) {
      const model = managedModelOf(fallbackProviderId, trimmed) ?? trimmed
      if (model) return { providerId: fallbackProviderId, model }
    }
    return null
  }

  /**
   * Normalizes a runtime `session.config` model option value into the bare provider model ID for a
   * provider-backed session, returning `null` when empty, a placeholder sentinel (such as Claude
   * Code's `'default'`), or explicitly prefixed with another provider namespace.
   */
  providerModelFromConfig(
    record: Pick<SessionRecord, 'agentId' | 'provider'>,
    config: readonly ConfigOption[],
  ): string | null {
    const provider = record.provider
    if (!provider) return null
    const raw = modelOf(config)?.trim() ?? ''
    if (!raw) return null
    const decoded = decodeProviderModelChoice(raw)
    if (decoded) {
      return decoded.providerId === provider.providerId ? decoded.modelId : null
    }
    const harness = harnessOf(record.agentId)
    if (harness === 'claude-code' && raw === 'default') return null
    if (harness === 'opencode' || harness === 'pi') {
      const bare = managedModelOf(provider.providerId, raw)
      if (bare !== null) return bare || null
      if (raw.includes('/')) return null
    }
    if (harness === 'deepseek') {
      const bare = managedModelOf(provider.providerId, raw)
      if (bare !== null) return bare || null
    }
    return raw
  }

  /**
   * Keeps `live.record.provider.model` and `live.record.model` synchronized with runtime
   * `session.config` model updates on provider-backed sessions. Returns the updated provider view
   * when changed, or `null` when unchanged or inapplicable.
   */
  syncProviderModelFromConfig(
    live: Live,
    config: readonly ConfigOption[],
  ): SessionProviderView | null {
    const current = live.record.provider
    if (!current) return null
    const nextModel = this.providerModelFromConfig(live.record, config)
    if (!nextModel || nextModel === current.model) return null
    const updated: SessionProviderView = { ...current, model: nextModel }
    live.record.provider = updated
    live.record.model = nextModel
    return { ...updated }
  }

  /**
   * 解析新建/预建会话的初始模型服务商目标：
   * - `explicit === null`：用户主动显式选回官方账号，仅当允许官方隔离时置 `explicitOfficial: true`；
   * - `explicit` 为对象：直接使用指定模型服务商；
   * - `explicit === undefined`：先检查模型选项是否编码了服务商选项，否则遵循智能体默认选择；
   *   若默认选择为空（或官方但未开启 Kettu 终端直写），返回 `explicitOfficial: false`，保持默认零侵入透传。
   */
  resolveInitialProvider(
    agentId: AgentId,
    explicit: SessionProviderView | null | undefined,
    options?: Record<string, string | boolean>,
  ): {
    provider: SessionProviderView | null
    explicitOfficial: boolean
    options: Record<string, string | boolean>
  } {
    const cleanOptions: Record<string, string | boolean> = options ? { ...options } : {}
    let decodedFromOption: SessionProviderView | null = null
    let bareModelFromOption: string | null = null
    for (const modelId of this.modelOptionIdsOf(agentId)) {
      const raw = cleanOptions[modelId]
      if (typeof raw !== 'string') continue
      const decoded = decodeProviderModelChoice(raw)
      if (decoded) {
        decodedFromOption ??= { providerId: decoded.providerId, model: decoded.modelId }
        cleanOptions[modelId] = decoded.modelId
        continue
      }
      const trimmed = raw.trim()
      if (trimmed) bareModelFromOption ??= trimmed
    }
    const cfg = this.deps.agentProviders?.getConfig(agentId)
    const officialDisabled = cfg?.officialDisabled === true
    if (explicit !== undefined) {
      if (explicit) {
        const explicitModel = explicit.model?.trim() ?? ''
        // Strip conflicting bare model keys when an explicit provider+model is chosen so stale
        // remembered models from startValues never overwrite the chosen provider model.
        if (explicitModel) {
          for (const modelId of this.modelOptionIdsOf(agentId)) {
            if (modelId in cleanOptions) delete cleanOptions[modelId]
          }
        }
        const fallbackModel =
          bareModelFromOption ??
          (decodedFromOption?.providerId === explicit.providerId ? decodedFromOption.model : null)
        return {
          provider: {
            ...explicit,
            model: explicitModel || fallbackModel || '',
          },
          explicitOfficial: false,
          options: cleanOptions,
        }
      }
      return {
        provider: null,
        explicitOfficial: !officialDisabled && this.shouldIsolateOfficial(agentId),
        options: cleanOptions,
      }
    }
    if (decodedFromOption) {
      return { provider: decodedFromOption, explicitOfficial: false, options: cleanOptions }
    }
    // A provider whose models the user unticked is no default: only an explicit choice names it.
    const cleared = (providerId: string): boolean =>
      this.deps.agentProviders?.isProviderClearedSync?.(providerId) === true
    const def =
      cfg?.defaultSelection?.kind === 'provider' && cleared(cfg.defaultSelection.providerId)
        ? undefined
        : cfg?.defaultSelection
    if (def?.kind === 'provider') {
      const binding = cfg?.bindings.find((b) => b.providerId === def.providerId)
      const model = def.model?.trim() || binding?.mainModel?.trim() || ''
      if (binding || model) {
        const matched = bareModelFromOption
          ? this.resolveProviderForBareModel(
              agentId,
              bareModelFromOption,
              def.providerId,
              def.providerId,
            )
          : null
        return {
          provider: matched ?? { providerId: def.providerId, model },
          explicitOfficial: false,
          options: cleanOptions,
        }
      }
    }
    if (officialDisabled && cfg && cfg.bindings.length > 0) {
      // Never fall back to the official account when officialDisabled is set, even if signed in.
      const picked =
        this.deps.agentProviders?.pickUsableBindingSync(agentId) ??
        (() => {
          const offering = cfg.bindings.filter((b) => !cleared(b.providerId))
          const binding = offering.find((b) => Boolean(b.mainModel?.trim())) ?? offering[0]
          if (binding) {
            return { providerId: binding.providerId, model: binding.mainModel?.trim() || '' }
          }
          // Naming no model makes the start fail with the reason instead of using an unticked one.
          return { providerId: cfg.bindings[0]!.providerId, model: '' }
        })()
      if (picked) {
        const matched = bareModelFromOption
          ? this.resolveProviderForBareModel(
              agentId,
              bareModelFromOption,
              picked.providerId,
              picked.providerId,
            )
          : null
        return {
          provider: matched ?? picked,
          explicitOfficial: false,
          options: cleanOptions,
        }
      }
    }
    if (!def && cfg && cfg.bindings.length > 0) {
      const status = this.deps.agents.status(agentId)
      const isAdded = status.isDefault === false
      const nativeClaudeCustom =
        harnessOf(agentId) === 'claude-code' &&
        this.deps.agentProviders?.inspectClaudeNativeEndpoint(agentId).customBaseUrl === true
      const missingNativeSignIn =
        status.signIn === 'required' ||
        status.account?.kind === 'none' ||
        (isAdded && !nativeClaudeCustom && status.signIn !== 'signed-in' && status.account === null)
      if (missingNativeSignIn) {
        const picked =
          this.deps.agentProviders?.pickUsableBindingSync(agentId) ??
          (() => {
            const offering = cfg.bindings.filter((b) => !cleared(b.providerId))
            const binding = offering.find((b) => Boolean(b.mainModel?.trim())) ?? offering[0]
            return binding
              ? { providerId: binding.providerId, model: binding.mainModel?.trim() || '' }
              : null
          })()
        if (picked) {
          const matched = bareModelFromOption
            ? this.resolveProviderForBareModel(
                agentId,
                bareModelFromOption,
                picked.providerId,
                picked.providerId,
              )
            : null
          return {
            provider: matched ?? picked,
            explicitOfficial: false,
            options: cleanOptions,
          }
        }
      }
    }
    const hasKettuTerminalWrite = cfg?.bindings.some((b) => b.terminal?.enabled) === true
    return {
      provider: null,
      explicitOfficial:
        !officialDisabled &&
        def?.kind === 'official' &&
        hasKettuTerminalWrite &&
        this.shouldIsolateOfficial(agentId),
      options: cleanOptions,
    }
  }

  /** 返回某智能体配置中 `category === 'model'` 的选项 ID 集合（含兜底 `'model'`）。 */
  modelOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string> {
    const ids = new Set<string>(['model'])
    const list = config ?? this.deps.options?.get(agentId)?.config ?? []
    for (const option of list) {
      if (option.category === 'model') ids.add(option.id)
    }
    return ids
  }

  /** 当会话使用模型服务商时，从历史记忆选项中剔除模型键，防止官方记忆模型覆写服务商模型。 */
  withoutRememberedModels(
    agentId: AgentId,
    remembered: Record<string, string | boolean>,
    config?: readonly ConfigOption[],
  ): Record<string, string | boolean> {
    const modelIds = this.modelOptionIdsOf(agentId, config)
    const filtered: Record<string, string | boolean> = {}
    for (const [k, v] of Object.entries(remembered)) {
      if (!modelIds.has(k)) filtered[k] = v
    }
    return filtered
  }

  /** `session/new` in place of a session the agent does not have; the thread stays as it is. */
  async recoverCodexAttachProviderError(params: {
    live: Live
    runtime: AgentRuntime
    connection: AgentConnection
    attach: SessionOptions
    error: unknown
    resolvedCwd?: string
    useLoad: boolean
  }): Promise<{
    setup: SessionSetup
    attach: SessionOptions
    providerLaunch?: SessionOptions['providerLaunch']
    renewed: boolean
  } | null> {
    const { live, runtime, connection, attach, error, resolvedCwd, useLoad } = params
    const { record } = live
    if (harnessOf(record.agentId) !== 'codex') return null
    const parsed = parseCodexResumeProviderError(error)
    if (!parsed) return null

    const diskProvider = parsed.kind === 'missing' ? parsed.modelProvider : parsed.from
    const wantedProvider = record.provider
      ? managedProviderKey(record.provider.providerId)
      : record.explicitOfficial === true
        ? 'openai'
        : null
    const cwd = resolvedCwd ?? (await this.parts.worktrees.cwdOf(live))
    const resumeOrLoad = (nextAttach: SessionOptions): Promise<SessionSetup> =>
      useLoad
        ? this.parts.connection.loadQuietly(live, connection, nextAttach)
        : connection.resumeSession(record.acpSessionId, cwd, nextAttach)

    // Session did not target a different provider: restore its original provider inline from
    // Kettu's store (for app_provider_<id>) or preserve its original model_provider across config.toml
    // edits without drifting or overwriting record.provider.
    if (
      wantedProvider === null ||
      currentProviderKey(wantedProvider) === currentProviderKey(diskProvider)
    ) {
      if (isManagedProviderKey(diskProvider)) {
        const alreadySent =
          attach.providerLaunch?.codexThreadConfig?.modelProvider?.toLowerCase() ===
          diskProvider.toLowerCase()
        if (alreadySent) return null
        const prepared = await this.prepareCodexProviderLaunchByKey(
          record,
          diskProvider,
          attach.projectTrusted,
        ).catch(() => null)
        if (!prepared) return null
        const retryAttach: SessionOptions = {
          ...attach,
          providerLaunch: prepared.launch,
          codexModelProvider: undefined,
          officialProviderIsolation: undefined,
        }
        try {
          const setup = await resumeOrLoad(retryAttach)
          record.provider = {
            providerId: prepared.providerId,
            model: prepared.model,
            protocol: prepared.protocol,
          }
          if (prepared.model) record.model = prepared.model
          this.core.update(live, { provider: { ...record.provider } })
          if (this.core.records.has(record.id)) this.core.saveIndex(record.id)
          return {
            setup,
            attach: retryAttach,
            providerLaunch: prepared.launch,
            renewed: false,
          }
        } catch (retryError) {
          prepared.launch.bridgeLease?.release()
          throw retryError
        }
      }
      if (parsed.kind === 'mismatch' && attach.codexModelProvider !== diskProvider) {
        const retryAttach: SessionOptions = {
          ...attach,
          providerLaunch: undefined,
          codexModelProvider: diskProvider,
          officialProviderIsolation: undefined,
        }
        const setup = await resumeOrLoad(retryAttach)
        return { setup, attach: retryAttach, providerLaunch: undefined, renewed: false }
      }
      return null
    }

    if (record.folderMoved) return null
    // Session explicitly targets a different model_provider than the persisted thread.
    // Codex 0.174+ forbids changing model_provider on thread/resume, so start a fresh thread
    // under the target provider and carry Kettu's stored conversation into the next turn.
    const freshBase = await this.parts.connection.freshAttachForRenew(live, runtime, attach)
    const freshAttach: SessionOptions =
      !freshBase.providerLaunch && wantedProvider === 'openai'
        ? { ...freshBase, codexModelProvider: 'openai' }
        : freshBase
    try {
      const renewedSetup = await this.parts.connection.renew(
        live,
        connection,
        freshAttach,
        runtime,
        resolvedCwd,
      )
      const hasHistory =
        live.partial || live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
      if (hasHistory) {
        record.carry = record.carry
          ? { ...record.carry, fromTurn: 1 }
          : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
        this.core.save(live)
      }
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} (${record.agentId}): Codex thread provider (${diskProvider}) differs from target (${wantedProvider}); renewed with carried context`,
      )
      return {
        setup: renewedSetup,
        attach: freshAttach,
        providerLaunch: freshAttach.providerLaunch,
        renewed: true,
      }
    } catch (renewError) {
      freshAttach.providerLaunch?.bridgeLease?.release()
      throw renewError
    }
  }

  /** Checks whether switching providers while a turn is running requires a full session handoff. */
  private isProviderHandoffWhileRunning(
    live: Live,
    prev: SessionProviderView | null,
    next: SessionProviderView | null,
  ): boolean {
    const harnessId = harnessOf(live.record.agentId)
    const fallbackProtocol = harnessId === 'codex' ? 'responses' : 'anthropic'
    const toTarget = (view: SessionProviderView | null): SessionProviderTarget =>
      view
        ? {
            kind: 'provider',
            providerId: view.providerId,
            protocol: view.protocol ?? fallbackProtocol,
            model: view.model,
          }
        : { kind: 'official' }
    return (
      classifyProviderSwitch({
        harnessId,
        current: toTarget(prev),
        next: toTarget(next),
        hasTurns: true,
      }).kind === 'handoff'
    )
  }

  /**
   * 立即落地一次兼容的模型服务商切换（空闲态或当前回合结束后调用）：
   * - 同服务商换模型：优先尝试原地 `setConfigOption`，若当前进程未列出该模型或切换失败则优雅断开以便下一轮带新启动参数重连；
   * - 同协议跨服务商或切回官方：优雅断开当前进程但保留 `acpSessionId`，下一轮连接自动注入新服务商配置。
   */
  async applyProviderSwitch(
    live: Live,
    provider: SessionProviderView | null,
    sameProtocol: boolean,
  ): Promise<SessionProviderSwitchResult> {
    const prev = live.record.provider ?? null
    const prevPid = prev?.providerId ?? null
    const nextPid = provider?.providerId ?? null
    const hasTurns =
      live.partial || live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')

    if (provider) {
      live.record.provider = { ...provider }
      delete live.record.explicitOfficial
      live.record.model = provider.model
    } else {
      delete live.record.provider
      const explicitOfficial =
        harnessOf(live.record.agentId) === 'codex'
          ? this.isCodexExplicitOfficialAllowed(live.record.agentId)
          : this.shouldIsolateOfficial(live.record.agentId)
      if (explicitOfficial) {
        live.record.explicitOfficial = true
      } else {
        delete live.record.explicitOfficial
      }
    }
    if (prevPid !== nextPid) {
      delete live.record.cache
      live.lastCacheSample = null
    }
    const nextConfig = provider
      ? await this.parts.providerEfforts.switched(live, provider)
      : undefined
    const modelChanged = prevPid !== nextPid || prev?.model !== provider?.model
    if (modelChanged) {
      live.contextRevision++
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.agyAutoCompact = createAgyAutoCompactState()
    }
    this.core.update(live, {
      provider: live.record.provider ? { ...live.record.provider } : null,
      pendingProvider: null,
      ...(nextConfig ? { config: nextConfig } : {}),
      ...(prevPid !== nextPid ? { cacheDrop: null } : {}),
      ...(modelChanged
        ? { context: { key: '', breakdown: null, loading: false, error: null } }
        : {}),
    })
    if (hasTurns && prevPid !== nextPid) {
      const name = providerName(this.deps.agentProviders, provider)
      const agent = this.deps.agents.name(live.record.agentId)
      const id = this.core.nextId(live)
      this.core.emit(live, [providerLine(live.thread, id, provider, name ?? agent)])
    }
    this.core.save(live)
    this.core.touch(live.id)

    if (prevPid === nextPid) {
      if (
        !provider &&
        !live.connection &&
        (live.thread.session.status === 'failed' ||
          live.thread.session.status === 'auth_required') &&
        this.isCodexProviderFailure(live)
      ) {
        live.failure = null
        this.core.update(live, { status: 'closed', error: null })
        this.core.save(live)
      }
      if (provider && live.connection && prev?.model !== provider.model) {
        // Codex keeps the context window a thread was opened with, and Claude Code the effort levels.
        const staysOpen =
          harnessOf(live.record.agentId) !== 'codex' &&
          this.parts.providerEfforts.covers(live, provider) &&
          (!prev?.protocol || !provider.protocol || prev.protocol === provider.protocol)
        const modelOpt = live.thread.session.config.find((o) => o.category === 'model')
        let appliedInPlace = false
        if (staysOpen && modelOpt && isValueOf(modelOpt, provider.model)) {
          appliedInPlace = await this.parts.config
            .setConfigOptionInternal(live.id, modelOpt.id, provider.model, {
              remember: false,
              fromPendingSwitch: true,
            })
            .then(
              () => true,
              () => false,
            )
        }
        // When a custom provider model is absent from the live option list, switches wire
        // protocol, or fails in-place switching, disconnect so the next turn relaunches with
        // the updated providerLaunch config.
        if (appliedInPlace) this.parts.providerEfforts.starting(live)
        else if (live.connection) {
          await this.parts.switching.letGo(live)
          if (live.thread.session.status !== 'closed') {
            this.core.update(live, { status: 'closed' })
          }
        }
      }
      return {
        applied: 'in-place',
        provider: live.record.provider ? { ...live.record.provider } : null,
        pending: false,
      }
    }

    const harnessId = harnessOf(live.record.agentId)
    const fallbackProtocol = harnessId === 'codex' ? 'responses' : 'anthropic'
    const toTarget = (view: SessionProviderView | null): SessionProviderTarget =>
      view
        ? {
            kind: 'provider',
            providerId: view.providerId,
            protocol: view.protocol ?? fallbackProtocol,
            model: view.model,
          }
        : { kind: 'official' }
    const decision = classifyProviderSwitch({
      harnessId,
      current: toTarget(prev),
      next: toTarget(provider),
      hasTurns,
    })
    if (harnessId === 'codex') {
      // Codex 0.174+ rejects changing a thread's model_provider on thread/resume (both across
      // custom app_provider_<id> providers and across official openai <-> app_provider_<id>). Always start a
      // fresh thread on the next turn and carry conversation history when turns exist.
      await this.parts.switching.letGo(live)
      if (!live.record.imported || hasTurns) {
        live.record.acpSessionId = ''
        delete live.record.codexStuckCompactionModel
        live.codexLastCompletedModel = null
        this.parts.promptPrefixes.clearPromptPrefix(live.record)
        if (hasTurns) {
          live.record.carry = live.record.carry
            ? { ...live.record.carry, fromTurn: 1 }
            : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
        }
      }
      live.failure = null
      this.core.update(live, {
        acpSessionId: live.record.acpSessionId,
        status: 'closed',
        error: null,
      })
      this.core.save(live)
      return {
        applied: hasTurns ? 'next-turn' : 'in-place',
        provider: live.record.provider ? { ...live.record.provider } : null,
        pending: false,
      }
    }
    if (!hasTurns || sameProtocol || decision.kind !== 'handoff') {
      // Disconnect the current agent process while keeping acpSessionId so the next turn respawns
      // and resumes with the newly selected provider/protocol configuration.
      await this.parts.switching.letGo(live)
      live.failure = null
      if (live.thread.session.status !== 'closed' || live.thread.session.error !== null) {
        this.core.update(live, { status: 'closed', error: null })
      }
      return {
        applied: hasTurns ? 'next-turn' : 'in-place',
        provider: live.record.provider ? { ...live.record.provider } : null,
        pending: false,
      }
    }

    return {
      applied: 'next-turn',
      provider: live.record.provider ? { ...live.record.provider } : null,
      pending: false,
    }
  }

  /**
   * 原地或预约在下一轮切换当前会话的模型服务商（或显式切回官方登录）。
   * - 会话运行中：支持同服务商换模型与同协议服务商预约，在当前回合结束后、出队执行排队消息前自动生效；
   * - 跨协议或跨官方订阅边界的切换必须走 `switchAgent({ provider })` 交接新建原生会话，运行中明确报错拦截。
   */
  setProvider(
    ...args: Parameters<SessionManager['setProviderNow']>
  ): Promise<SessionProviderSwitchResult> {
    return this.parts.userActions.during(args[0], () => this.setProviderNow(...args))
  }

  async setProviderNow(
    sessionId: string,
    provider: SessionProviderView | null,
    sameProtocol = false,
  ): Promise<SessionProviderSwitchResult> {
    const pendingConfig = this.parts.config.configQueues.get(sessionId)
    if (pendingConfig) await pendingConfig
    const live = await this.parts.release.revive(sessionId)
    if (live.applyingPendingSwitch) {
      await live.applyingPendingSwitch.catch(() => {})
      if (live.closing || this.core.live.get(sessionId) !== live) {
        return {
          applied: 'in-place',
          provider: live.record.provider ? { ...live.record.provider } : null,
          pending: false,
        }
      }
    }
    const { status } = live.thread.session
    if (
      live.opening ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(status)
    }
    if (this.parts.switching.isTurnBusyForModelSwitch(live)) {
      const prev = live.record.provider ?? null
      // 切回当前会话原本生效的服务商与模型时，取消运行中预约态。
      if (sameSessionProvider(prev, provider)) {
        const hadPendingProvider =
          live.pendingProviderSwitch !== null || Boolean(live.thread.session.pendingProvider)
        live.pendingProviderSwitch = null
        // Canceling a deferred switch back to a third-party provider (or undoing a pending
        // provider switch) must also clear any companion pending native model/effort switch so
        // turn-end does not write it onto the live session.
        if ((provider !== null || hadPendingProvider) && live.pendingModelSwitch !== null) {
          const baseThought = live.pendingModelSwitch.baseThoughtLevel
          live.pendingModelSwitch = null
          this.parts.switching.syncPendingModelView(live, baseThought)
        }
        if (live.thread.session.pendingProvider) {
          this.core.update(live, { pendingProvider: null })
        }
        return {
          applied: 'in-place',
          provider: prev ? { ...prev } : null,
          pending: false,
        }
      }
      if (this.isProviderHandoffWhileRunning(live, prev, provider)) {
        throw new HostError('busy', t('session.providerHandoffWhileRunning'))
      }
      const nextPending: PendingSessionProvider = {
        provider: provider ? { ...provider } : null,
        sameProtocol: (prev?.providerId ?? null) !== (provider?.providerId ?? null),
      }
      live.pendingProviderSwitch = nextPending
      // 切换到具体第三方服务商时清理冲突的官方模型预约，避免回合结束后互相覆盖。
      if (provider !== null && live.pendingModelSwitch !== null) {
        const baseThought = live.pendingModelSwitch.baseThoughtLevel
        live.pendingModelSwitch = null
        this.parts.switching.syncPendingModelView(live, baseThought)
      }
      this.core.update(live, { pendingProvider: nextPending })
      return {
        applied: 'next-turn',
        provider: provider ? { ...provider } : null,
        pending: true,
      }
    }
    const prev = live.record.provider ?? null
    const providerChanged = (prev?.providerId ?? null) !== (provider?.providerId ?? null)
    const hasTurns = live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
    const canRecoverCodexOfficial =
      harnessOf(live.record.agentId) === 'codex' &&
      provider === null &&
      live.record.explicitOfficial !== true &&
      this.isCodexExplicitOfficialAllowed(live.record.agentId)
    const canRecoverWithProvider =
      (status === 'failed' || status === 'auth_required') &&
      (providerChanged || canRecoverCodexOfficial) &&
      (!hasTurns || sameProtocol || !this.isProviderHandoffWhileRunning(live, prev, provider))
    if (!canSend(status) && !canRecoverWithProvider) throw busyError(status)
    live.pendingProviderSwitch = null
    return this.applyProviderSwitch(live, provider, sameProtocol)
  }

  /** Binds a per-process bridge token lease to a live session, releasing any prior lease first. */
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void {
    const nextLease = launch?.bridgeLease ?? null
    if (live.bridgeLease && live.bridgeLease.token !== nextLease?.token) {
      live.bridgeOriginUnsub?.()
      live.bridgeOriginUnsub = null
      live.bridgeLease.release()
    }
    live.bridgeLease = nextLease
    live.lastBridgeToken = nextLease?.token ?? null
    if (!nextLease) {
      live.bridgeOriginUnsub?.()
      live.bridgeOriginUnsub = null
      return
    }
    live.bridgeOriginUnsub?.()
    live.bridgeOriginUnsub =
      nextLease.onOriginChange?.((nextOrigin, previousOrigin) => {
        this.handleBridgeOriginChanged(live, nextOrigin, previousOrigin)
      }) ?? null
    if (nextLease.launchOrigin && nextLease.origin && nextLease.origin !== nextLease.launchOrigin) {
      this.handleBridgeOriginChanged(live, nextLease.origin, nextLease.launchOrigin)
    }
  }

  /** Refreshes a live session whose active bridge lease moved to a new loopback origin. */
  private handleBridgeOriginChanged(live: Live, nextOrigin: string, previousOrigin: string): void {
    if (live.closing || live.removing || this.core.live.get(live.id) !== live) return
    if (!live.connection && !live.opening && !live.attaching && !live.bridgeLease) return
    if (!this.parts.failures.canReopen(live)) return
    this.deps.diagnostics.log(
      'info',
      `Session ${live.id} (${live.record.agentId}): protocol bridge origin changed from ${previousOrigin} to ${nextOrigin}; refreshing session connection`,
    )
    const canDetachNow =
      !live.turn &&
      !live.agentTurn &&
      !live.opening &&
      !live.attaching &&
      !live.rewinding &&
      !live.handoff &&
      !live.background &&
      live.scheduled === 0 &&
      live.promptSubmitHolds === 0 &&
      this.parts.botAccess.waitingCountOf(live) === 0 &&
      this.parts.activity.workingSubagents(live).length === 0 &&
      !live.prepared?.adopting
    if (canDetachNow && live.connection) {
      void this.parts.failures.detachStale(live)
      return
    }
    live.releaseAfterIdle = BRIDGE_ORIGIN_CHANGED_REASON
  }

  /** Releases the live session's active bridge token lease while keeping lastBridgeToken for error lookup. */
  releaseLiveBridgeLease(live: Live): void {
    live.bridgeOriginUnsub?.()
    live.bridgeOriginUnsub = null
    if (!live.bridgeLease) return
    live.bridgeLease.release()
    live.bridgeLease = null
  }
}
