// agy's model option: checked when a session opens and before each prompt, with the sessions whose
// model table is broken.

import type { ConfigOption } from '@shared/thread'
import { AgentRequestError } from '../../connection'
import { t } from '../../i18n'
import { mergePreservedConfig, offersFullAccess, FULL_ACCESS } from '../agy-access'
import {
  agyModelOptionOf,
  hasEmptyAgyModelTable,
  isAgyPoisonedModelError,
  isValidAgyModelId,
  pickFallbackAgyModel,
  sanitizeAgyModelChoices,
  withAgyModelValue,
} from '../agy-model'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import { offersSessionFlag, CODEBUDDY_NO_PERSIST_FLAG, hiddenRemoval } from '../hidden-sessions'
import { offersSessionArg, AGY_APP_DATA_DIR_FLAG } from '../agy-store'

export class AgyModels {
  /** 按会话缓存 Antigravity 最新已知配置（含隐藏会话），供模型前置校验与回退使用。 */
  private readonly agySessionConfigs = new Map<string, ConfigOption[]>()
  /** Antigravity sessions whose backing `agy acp` subprocess reported an empty/poisoned model table. */
  private readonly agyPoisonedSessions = new Set<string>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'access' | 'config' | 'hidden' | 'stores' | 'updates'>,
  ) {}

  isAgySessionPoisoned(sessionId: string): boolean {
    return this.core.agy && this.agyPoisonedSessions.has(sessionId)
  }

  /** 返回 Antigravity 会话当前已知的合并配置快照（覆盖顺序：缓存 < 目标状态 < 托管态）。 */
  agyKnownConfig(sessionId: string): ConfigOption[] {
    const cached = this.agySessionConfigs.get(sessionId) ?? []
    const target = this.core.targets.get(sessionId)?.context().thread.session.config ?? []
    const access = this.parts.access.agyAccessOf(sessionId)?.config ?? []
    return mergePreservedConfig(mergePreservedConfig(cached, target), access)
  }

  /**
   * 校验并兜底 Antigravity 会话初始/恢复后的模型配置：
   * 若 `model` 选项为空串、缺省哨兵或未解析占位符且存在有效可选模型，自动回落至可用默认模型。
   */
  async ensureAgyModelForSession(
    sessionId: string,
    config: ConfigOption[],
    options: { applyRemote: boolean; preferredModel?: unknown; requireModelOption?: boolean },
  ): Promise<ConfigOption[]> {
    if (!this.core.agy) return config
    let current = sanitizeAgyModelChoices(config)
    const modelOption = agyModelOptionOf(current)
    if (hasEmptyAgyModelTable(current, { requireModelOption: options.requireModelOption })) {
      this.agyPoisonedSessions.add(sessionId)
      this.deps.hooks.log(
        'warn',
        `agy session ${sessionId} initialized with an empty model table; marking subprocess for eviction`,
      )
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    if (!modelOption || isValidAgyModelId(modelOption.value)) {
      if (modelOption && isValidAgyModelId(modelOption.value)) {
        this.agyPoisonedSessions.delete(sessionId)
      }
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    const fallback = pickFallbackAgyModel(modelOption, options.preferredModel)
    if (fallback === null) {
      this.agyPoisonedSessions.add(sessionId)
      this.deps.hooks.log(
        'warn',
        `agy session ${sessionId} reported invalid model (${JSON.stringify(modelOption.value)}) with no valid fallback choice`,
      )
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    if (!options.applyRemote) {
      current = withAgyModelValue(current, modelOption.id, fallback)
      this.agyPoisonedSessions.delete(sessionId)
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    this.deps.hooks.log(
      'warn',
      `agy session ${sessionId} reported invalid model (${JSON.stringify(modelOption.value)}); falling back to ${fallback}`,
    )
    try {
      const updated = await this.parts.config.requestConfig(sessionId, modelOption.id, fallback)
      current = mergePreservedConfig(current, updated)
      const afterModel = agyModelOptionOf(current)
      if (afterModel && isValidAgyModelId(afterModel.value)) {
        this.agyPoisonedSessions.delete(sessionId)
      }
    } catch (error) {
      if (isAgyPoisonedModelError(error)) {
        this.agyPoisonedSessions.add(sessionId)
      }
      this.deps.hooks.log(
        'warn',
        `agy session ${sessionId} failed to apply fallback model ${fallback}: ${(error as Error).message}`,
      )
    }
    this.agySessionConfigs.set(sessionId, current)
    return current
  }

  /** 在向 Antigravity 发送 `session/prompt` 前核验模型参数，避免透传空/占位 `plan model`。 */
  async ensureAgyModelBeforePrompt(sessionId: string, isAborted?: () => boolean): Promise<void> {
    if (!this.core.agy) return
    const current = this.agyKnownConfig(sessionId)
    const modelOption = agyModelOptionOf(current)
    if (!modelOption || isValidAgyModelId(modelOption.value)) return
    const fallback = pickFallbackAgyModel(modelOption)
    if (fallback !== null) {
      try {
        const updated = await this.parts.config.setConfigOption(sessionId, modelOption.id, fallback)
        if (this.core.isClosed || this.parts.updates.unregistered.has(sessionId)) return
        const merged = mergePreservedConfig(current, updated)
        if (
          this.agySessionConfigs.has(sessionId) ||
          this.parts.access.agyAccess.has(sessionId) ||
          this.core.targets.has(sessionId)
        ) {
          this.agySessionConfigs.set(sessionId, merged)
        }
        const afterModel = agyModelOptionOf(merged)
        if (!afterModel || isValidAgyModelId(afterModel.value)) {
          this.agyPoisonedSessions.delete(sessionId)
          this.core.targets.get(sessionId)?.apply({
            patches: [{ op: 'session.update', changes: { config: merged } }],
            effects: [],
          })
          return
        }
        if (isAborted?.()) return
      } catch (error) {
        if (isAborted?.() || this.core.isClosed) return
        this.deps.hooks.log(
          'warn',
          `agy session ${sessionId} pre-prompt fallback model ${fallback} failed: ${(error as Error).message}`,
        )
      }
    }
    if (isAborted?.() || this.core.isClosed) return
    this.agyPoisonedSessions.add(sessionId)
    throw new AgentRequestError(
      'agent_error',
      t('antigravity.model.notSpecified', { agent: this.deps.hooks.name ?? 'Google Antigravity' }),
    )
  }

  applyRouterCapabilities(params: unknown): void {
    if (typeof params !== 'object' || params === null || Array.isArray(params)) return
    const meta = params as Record<string, unknown>
    this.parts.access.routerCapabilitiesMeta = meta
    if (this.parts.access.initCapabilities === null) return
    this.applyRouterFlags(meta)
  }

  applyRouterFlags(meta: unknown): void {
    const prevFullAccess = this.parts.access.fullAccess
    this.parts.access.fullAccess = this.core.agy && offersFullAccess(this.core.version, meta)
    this.parts.access.codebuddyNoPersist =
      this.core.codebuddy && offersSessionFlag(meta, CODEBUDDY_NO_PERSIST_FLAG)
    this.parts.stores.agyAppDataDirRouting =
      this.core.agy && offersSessionArg(meta, AGY_APP_DATA_DIR_FLAG)
    if (this.parts.access.initCapabilities !== null) {
      this.parts.hidden.removal = hiddenRemoval(
        this.deps.hooks.agentId,
        this.parts.access.initCapabilities,
        this.core.version,
        meta,
      )
    }
    if (this.core.agy && this.parts.access.fullAccess !== prevFullAccess) {
      this.refreshAgyModeOffers()
    }
  }

  private refreshAgyModeOffers(): void {
    for (const [sessionId, access] of this.parts.access.agyAccess) {
      if (access.switching !== null) continue
      if (!this.parts.access.fullAccess && access.pending === FULL_ACCESS) {
        access.pending = null
      }
      const next = this.parts.access.formatAgyConfig(
        access.config,
        access,
        this.parts.access.pendingState(sessionId, access),
      )
      access.config = next
      this.agySessionConfigs.set(sessionId, next)
      this.core.targets.get(sessionId)?.apply({
        patches: [{ op: 'session.update', changes: { config: next } }],
        effects: [],
      })
    }
  }

  /** The config Kettu last saw for agy session `sessionId`. */
  cachedAgyConfig(sessionId: string): ConfigOption[] | undefined {
    return this.agySessionConfigs.get(sessionId)
  }

  rememberAgyConfig(sessionId: string, config: ConfigOption[]): void {
    this.agySessionConfigs.set(sessionId, config)
  }

  /** Notes that agy refused the session's model, so the next prompt picks a valid one first. */
  markAgyPoisoned(sessionId: string): void {
    this.agyPoisonedSessions.add(sessionId)
  }

  clearAgyPoisoned(sessionId: string): void {
    this.agyPoisonedSessions.delete(sessionId)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.agySessionConfigs.delete(sessionId)
    this.agyPoisonedSessions.delete(sessionId)
  }

  close(): void {
    this.agySessionConfigs.clear()
    this.agyPoisonedSessions.clear()
  }
}
