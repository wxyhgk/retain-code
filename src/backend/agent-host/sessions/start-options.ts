// The options a session starts with, and the permission it inherits from what started it: a Bot's
// level, a routine's or a step's permission, or the mode of the session that started it.

import { decodeProviderModelChoice } from '@shared/agent-providers'
import { isFullAccessMode, isUnrestrictedSandboxMode } from '@shared/agents'
import { scopeLevelOf, scopeOfLevel, grantLevelOfWorkflowPermission } from '@shared/bot-grants'
import { BOT_GATED_HARNESSES, type BotGrantLevel } from '@shared/bots'
import { isExternalStarter } from '@shared/external-mcp'
import {
  effectiveModeOf,
  modeOptionIdFor,
  resolveInheritedParentMode,
  resolveWorkflowStepPermission,
  workflowPermissionForRank,
  workflowPermissionRank,
  type TaskPermissionPolicy,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import { isPluginStarter } from '@shared/plugins'
import type { PermissionScope } from '@shared/routines'
import { piPermissionModesEnabled } from '@shared/settings'
import { harnessOf, type AgentId, type ConfigOption } from '@shared/thread'
import { samePath } from '../../../common/node/paths'
import { isValidAgyModelId } from '../acp/agy-model'
import {
  isValueOf,
  resolveStartOption,
  startModeIn,
  startOrder,
  mergeStartValues,
} from '../agent-config/agent-options'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { allowsBypassPermissions as allowsClaudeBypass } from '../claude/config'
import type { CommandNeeds } from '../commands/format'
import type { AgentConnection } from '../connection'
import { HostError, invalidParams } from '../errors'
import { listOf, t } from '../i18n'
import type { FoundRole } from '../roles/service'
import { askingModeForScope } from '../routines/scope'
import { mergeConfig, SYNTHETIC_MODE_ID } from '../session-updates'
import {
  defaultMode,
  FULL_ACCESS_RANK,
  inheritedMode,
  isRanked,
  modeRank,
  normalizeModeAlias,
  resolveStartedScope,
  safeUnrankedModeFrom,
  startableModes,
  STARTED_MAX,
  startedCeiling,
  startedMode,
  unrankedCeiling,
  unrankedModeAllowed,
  type ModeRank,
  type StartedScope,
  heldCeiling,
} from '../turns/started-mode'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, StartedModeHold, StartedModeAsk } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isSyntheticOnlyConfig, modeOptionId } from './config-values'
import { modelOf } from './usage-values'

export class SessionStartOptions {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'diagnostics' | 'options' | 'platform' | 'roles' | 'settings'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'botSessions' | 'config' | 'providers' | 'toolSessions'
    >,
  ) {}

  /**
   * Sets the values New session chose, in `startOrder`, each against the options as they stand
   * after the one before. A level the model then set lacks goes to the nearest lower one it
   * offers, which is not remembered as the user's. A value the session does not offer, or one the
   * agent refuses, is logged and left at the agent's value, so the start itself never fails on it.
   * With `restore` the values are ones a session already had, a fork's source's or its own as it
   * attaches again: they are not the user's latest choice, and the model is sent again while an
   * option is missing, since an agent can list an option only once a model is set. With `from`,
   * the options are worked on apart from the session's and returned, for the caller to report once
   * all are set; `stop` ends it before the next value.
   */
  async applyStartOptions(
    live: Live,
    connection: AgentConnection,
    options: Record<string, string | boolean>,
    {
      restore = false,
      remember = true,
      skipRemember,
      from,
      stop,
      resend,
      refused,
    }: {
      restore?: boolean
      /** Whether the values count as the user's choice; not those an agent picked for a session. */
      remember?: boolean
      /** Specific option ids populated from defaults/inheritance that must not overwrite remembered values. */
      skipRemember?: ReadonlySet<string>
      from?: ConfigOption[]
      stop?: () => boolean
      /** Options sent even when they look unchanged, since the agent may not have kept them. */
      resend?: ReadonlySet<string>
      /** Takes why the agent refused a value, by the id it was asked under. */
      refused?: Map<string, string>
    } = {},
  ): Promise<ConfigOption[]> {
    const { agentId } = live.record
    const own = this.parts.botSessions.isOwnRecord(live.record)
    const canRemember = (id: string, option: ConfigOption): boolean =>
      !restore && remember && !skipRemember?.has(id) && (own || option.category === 'mode')
    let held = from
    const current = (): ConfigOption[] => held ?? live.thread.session.config
    for (const id of startOrder(current(), Object.keys(options))) {
      if (stop?.()) break
      const config = current()
      const asked = options[id]
      const resolved = asked !== undefined ? resolveStartOption(config, id, asked) : null
      const option = resolved?.option
      const targetId = option?.id ?? id
      const value = resolved ? resolved.value : asked
      const mapped = resolved?.mapped ?? false
      // When the session is already running on its Kettu-managed custom provider model (such as
      // `app_provider_<id>/<model>` on OpenCode or Pi), keep it active instead of mapping the bare model
      // id onto a colliding native model choice. OpenCode and Pi list a native model of the same
      // name without that prefix, so there the bare id itself is not the provider's model.
      const harness = harnessOf(agentId)
      const alreadyOnProviderModel =
        option?.category === 'model' &&
        typeof asked === 'string' &&
        live.record.provider !== undefined &&
        this.parts.providers.providerModelFromConfig(live.record, config) === asked &&
        !((harness === 'opencode' || harness === 'pi') && modelOf(config)?.trim() === asked)
      const offerMissing =
        restore &&
        option?.category === 'model' &&
        Object.keys(options).some((wanted) => !config.some((o) => o.id === wanted))
      if (
        value === undefined ||
        ((option?.value === value || alreadyOnProviderModel) &&
          !offerMissing &&
          !resend?.has(targetId))
      ) {
        if (
          !restore &&
          !alreadyOnProviderModel &&
          option?.category === 'model' &&
          value !== undefined &&
          value === asked
        ) {
          const syncedProvider = this.parts.providers.syncProviderModelFromConfig(live, config)
          if (syncedProvider) {
            this.core.update(live, { provider: syncedProvider })
            if (live.saved) {
              this.core.persist(live)
              this.core.touch(live.id)
            }
          }
        }
        // An explicit choice that matches the agent's own default (e.g. switching permission mode
        // back from Full access to default) still needs to update the remembered value.
        if (
          value !== undefined &&
          option &&
          canRemember(id, option) &&
          !mapped &&
          !alreadyOnProviderModel &&
          value === asked &&
          this.deps.options?.rememberedOf(agentId)[option.id] !== value
        ) {
          this.deps.options?.chose(
            agentId,
            option,
            value,
            this.parts.config.configForOptionRemember(live, config),
          )
        }
        continue
      }
      if (!option || !isValueOf(option, value)) {
        this.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} does not offer ${id} = ${String(value)}; keeping the agent's value`,
        )
        continue
      }
      if (
        option.category === 'mode' &&
        typeof value === 'string' &&
        !isRanked(harnessOf(agentId)) &&
        live.startedMode !== null
      ) {
        const ceiling =
          live.startedMode.ceiling ??
          unrankedCeiling(live.startedMode.starter, live.startedMode.scope)
        if (!unrankedModeAllowed(value, ceiling)) {
          this.deps.diagnostics.log(
            'warn',
            `${agentId} session ${live.id} blocked unranked mode ${targetId} = ${value} above caller ceiling`,
          )
          continue
        }
      }
      if (
        harnessOf(agentId) === 'antigravity' &&
        (option.category === 'model' || targetId === 'model') &&
        !isValidAgyModelId(value)
      ) {
        this.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} skipped invalid model start option ${targetId} = ${String(value)}`,
        )
        continue
      }
      try {
        let next: ConfigOption[]
        if (targetId === SYNTHETIC_MODE_ID) {
          await connection.setMode(live.record.acpSessionId, value as string)
          next = config.map((o): ConfigOption => (o.id === targetId ? { ...o, value } : o))
        } else if (this.parts.config.shouldRecreateEmptyAgyMode(live, connection, option, value)) {
          next = mergeConfig(
            config,
            await this.parts.config.recreateEmptyAgyMode(live, connection, option, value),
          )
        } else {
          next = mergeConfig(
            config,
            await connection.setConfigOption(live.record.acpSessionId, targetId, value),
          )
        }
        // Gone meanwhile: what the agent answered no longer belongs to a session.
        if (stop?.()) break
        const syncedProvider =
          option.category === 'model'
            ? this.parts.providers.syncProviderModelFromConfig(live, next)
            : null
        if (held) {
          held = next
          if (syncedProvider) {
            this.core.update(live, { provider: syncedProvider })
            if (live.saved) {
              this.core.persist(live)
              this.core.touch(live.id)
            }
          }
        } else {
          this.core.update(live, {
            config: next,
            ...(syncedProvider ? { provider: syncedProvider } : {}),
          })
          if (syncedProvider && live.saved) {
            this.core.persist(live)
            this.core.touch(live.id)
          }
        }
        if (canRemember(id, option) && !mapped && value === asked) {
          this.deps.options?.chose(
            agentId,
            option,
            value,
            this.parts.config.configForOptionRemember(live, next),
          )
        } else if (!restore && !live.record.provider) this.deps.options?.seen(agentId, next)
      } catch (error) {
        refused?.set(id, agentError(error).message)
        this.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} refused ${targetId} = ${String(value)}: ${agentError(error).message}`,
        )
      }
    }
    return current()
  }

  /**
   * A run's session starts in the mode its level names; one that cannot be set fails the run
   * before anything is sent, so it never starts in a broader mode than its scope.
   */
  async applyRoutineMode(live: Live, connection: AgentConnection): Promise<void> {
    const wanted = live.routineMode
    if (wanted === null) return
    const option = live.thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    // An agent that offers no modes has no broader one to choose, and its own rules ask.
    if (!option) return
    const choice = option.choices?.find((candidate) => candidate.value === wanted)
    if (!choice) {
      throw new HostError(
        'restricted',
        t('routines.noScopeMode', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    if (option.value === wanted) return
    try {
      await this.setModeBeforeStart(live, connection, option, wanted)
      if (option.id in live.startValues) live.startValues[option.id] = wanted
    } catch {
      throw new HostError(
        'restricted',
        t('routines.modeFailed', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
  }

  /** Sets a starting session's mode option before its first prompt; the agent's refusal throws. */
  private async setModeBeforeStart(
    live: Live,
    connection: AgentConnection,
    option: ConfigOption,
    value: string,
  ): Promise<void> {
    let config: ConfigOption[]
    if (option.id === SYNTHETIC_MODE_ID) {
      await connection.setMode(live.record.acpSessionId, value)
      config = live.thread.session.config.map((current) =>
        current.id === option.id ? { ...current, value } : current,
      )
    } else {
      config = mergeConfig(
        live.thread.session.config,
        await connection.setConfigOption(live.record.acpSessionId, option.id, value),
      )
    }
    this.core.update(live, { config })
    this.core.save(live)
  }

  /**
   * 按 Bot 权限级别配置会话初始模式与作用域：
   * - full：启用完全访问；
   * - 主人个人对话或受信任交接发起的 bot_work（write/commands）：支持原生模式分级的 Agent 直接走对应原生模式（不再把 Claude Code / Codex / Pi 锁回 default 询问模式）；
   * - 其他场景（bot_main、外部渠道/Webhook/定时任务 bot_work、read 只读）下 Claude Code / Codex / Pi 保持询问模式并由 Kettu 在对应作用域内把关；
   * - 其他具备原生模式分级的 Agent（如 Antigravity、DeepSeek）：映射到对应原生模式（read→ask、write→accept-edits、commands→auto）；
   * - 无分级 Agent：回退至默认询问模式。
   */
  configureBotLevel(
    live: Pick<
      Live,
      'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'sessionAlwaysAllow'
    >,
    agentId: AgentId,
    level: BotGrantLevel,
    requestedMode: string | null,
  ): void {
    if (level === 'full') {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel('commands'),
        permissionMode: 'full-access',
        requestedMode,
      })
      return
    }
    const harness = harnessOf(agentId)
    const isTrustedNativeWork =
      live.record.origin === 'bot_work' &&
      (live.record.bot?.sourceKind === 'main' || live.record.bot?.sourceKind === 'handoff')
    if (isTrustedNativeWork && level !== 'read' && isRanked(harness)) {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel(level),
        permissionMode: this.parts.botSessions.workflowPermissionOfBotLevel(level),
        requestedMode,
      })
      return
    }
    if (BOT_GATED_HARNESSES.has(harness)) {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel(level),
        permissionMode: null,
        requestedMode,
      })
      return
    }
    if (isRanked(harness)) {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel(level),
        permissionMode: this.parts.botSessions.workflowPermissionOfBotLevel(level),
        requestedMode,
      })
      return
    }
    // 无分级且非 Kettu 把关的 Agent：回退至默认询问模式。
    live.routineScope = null
    live.routineMode = askingModeForScope(agentId, scopeLevelOf(level))
  }

  /**
   * Configures either a legacy scope-gated asking mode or an explicit 4-tier permission policy
   * (used by routines and owner-initiated Bot work sessions). External/non-main callers must pass
   * `permissionMode: null` so they stay locked inside `scope`.
   */
  configureScopedOrTieredPermission(
    live: Pick<
      Live,
      'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'sessionAlwaysAllow'
    >,
    params: {
      agentId: AgentId
      scope: PermissionScope
      permissionMode: WorkflowPermissionMode | null
      requestedMode: string | null
    },
  ): void {
    const { agentId, scope, permissionMode, requestedMode } = params
    const harness = harnessOf(agentId)
    if (permissionMode === null) {
      live.routineScope = scope
      let asking = askingModeForScope(agentId, scope.level)
      // Allow an explicit narrower mode (e.g. read-only or plan) requested inside a scope-gated dispatch.
      if (asking !== null && requestedMode !== null && isRanked(harness)) {
        const normalized = normalizeModeAlias(harness, requestedMode)
        const askingRank = modeRank(harness, asking) ?? 1
        const wantedRank = modeRank(harness, normalized)
        if (wantedRank !== null && wantedRank <= askingRank) {
          asking =
            normalized === 'plan'
              ? 'plan'
              : startedMode(harness, normalized, askingRank, { allowFullAccess: false })
        }
      }
      live.routineMode = asking
      return
    }
    const policy: TaskPermissionPolicy = { source: 'explicit', level: permissionMode }
    if (live.record.origin !== 'bot_main') live.record.permissionPolicy = policy
    const allowFullAccess = this.allowsAgentFullAccess(agentId)
    const resolved = resolveWorkflowStepPermission({
      policy,
      targetAgentId: agentId,
      allowFullAccess,
    })
    if (isRanked(harness)) {
      if (
        permissionMode === 'ask' &&
        requestedMode !== null &&
        normalizeModeAlias(harness, requestedMode) === 'plan' &&
        modeRank(harness, 'plan') === 1
      ) {
        live.startedMode = null
        live.routineScope = scopeOfLevel('read')
        live.routineMode = 'plan'
        return
      }
      if (resolved.mode !== null) {
        const ceilingRank = modeRank(harness, resolved.mode.value) ?? 1
        let wanted = resolved.mode.value
        if (requestedMode !== null) {
          const normalized = normalizeModeAlias(harness, requestedMode)
          if (startableModes(harness, FULL_ACCESS_RANK).includes(normalized)) {
            wanted = startedMode(harness, normalized, ceilingRank, { allowFullAccess })
          }
        }
        live.startedMode = {
          starter: ceilingRank,
          wanted,
          scope: 'same-scope',
          ceiling: ceilingRank,
        }
        const effectiveRank = modeRank(harness, wanted) ?? ceilingRank
        if (
          live.record.origin !== 'bot_main' &&
          effectiveRank < workflowPermissionRank(permissionMode)
        ) {
          live.record.permissionPolicy = {
            source: 'explicit',
            level: workflowPermissionForRank(effectiveRank),
          }
        }
        live.routineScope = null
        live.routineMode = null
        if (harness === 'pi' && isFullAccessMode(wanted)) {
          live.sessionAlwaysAllow = true
          live.record.sessionAlwaysAllow = true
        }
      } else {
        live.routineScope = scope
        live.routineMode = askingModeForScope(agentId, scope.level)
      }
      return
    }
    // Unranked harnesses (e.g. OpenCode, ZCode, Cline): full-access lifts the asking lock, while
    // narrower explicit tiers keep a matching asking/read-only mode ceiling so they cannot widen.
    if (permissionMode === 'full-access') {
      live.startedMode = null
      live.routineScope = null
      live.routineMode = null
      return
    }
    const tierRank = workflowPermissionRank(permissionMode)
    const tierScopeLevel = scopeLevelOf(
      grantLevelOfWorkflowPermission(permissionMode) as Exclude<BotGrantLevel, 'full'>,
    )
    const asking = askingModeForScope(agentId, tierScopeLevel)
    live.routineScope = null
    live.routineMode = asking
    live.startedMode =
      permissionMode === 'ask' || asking === null
        ? { starter: tierRank, wanted: null, scope: 'same-scope', ceiling: tierRank }
        : null
  }

  /**
   * Resolves the effective inheritance scope and ceiling rank for a verified caller session:
   * - Top-level user sessions, regular user sessions during a direct human user turn (including
   *   adopted child/derived user sessions), and personal Bot main chats inherit up to their
   *   current effective rank (or Full access when unranked and not planning).
   * - Workflow step sessions (`task`), routines with `allowSubsessions` + explicit `permissionMode`,
   *   and owner-initiated `bot_work` sessions with an explicit `permissionPolicy` inherit up to
   *   their policy ceiling (never exceeding their live effective mode).
   * - Everything else (plugins, external Bot threads, scope-gated routines, and derived user
   *   sessions outside a direct human user turn) stays `cross-scope`.
   */
  resolveStarterGrant(starterRecord: SessionRecord | undefined): {
    scope: StartedScope
    starter: ModeRank | null
    inheritsFromPolicy: boolean
  } {
    if (!starterRecord || this.core.live.get(starterRecord.id)?.prepared) {
      return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
    }
    const isTopUser =
      starterRecord.origin === 'user' &&
      starterRecord.startedBy === undefined &&
      starterRecord.remoteStartedBy === undefined
    const isDirectUserTurn =
      starterRecord.origin === 'user' &&
      this.parts.botSessions.isDirectUserSessionTurn(starterRecord.id)
    const isPersonalBotMain =
      starterRecord.origin === 'bot_main' && starterRecord.bot?.sourceKind !== 'channel'
    if (isTopUser || isDirectUserTurn || isPersonalBotMain) {
      return {
        scope: 'same-scope',
        starter: this.parts.toolSessions.starterRank(starterRecord.id),
        inheritsFromPolicy: false,
      }
    }
    const live = this.core.live.get(starterRecord.id)
    const policy = live?.taskPermission ?? starterRecord.permissionPolicy ?? null
    if (starterRecord.origin === 'task') {
      const liveConfig = live?.thread.session.config ?? []
      const liveEffective =
        liveConfig.length > 0 && !isSyntheticOnlyConfig(liveConfig)
          ? effectiveModeOf(starterRecord.agentId, liveConfig)
          : null
      if (liveEffective?.planning) {
        return { scope: 'same-scope', starter: 1, inheritsFromPolicy: true }
      }
      if (policy?.level) {
        return {
          scope: 'same-scope',
          starter: workflowPermissionRank(policy.level),
          inheritsFromPolicy: true,
        }
      }
      const liveRank = this.parts.toolSessions.starterRank(starterRecord.id)
      if (liveRank !== null) {
        return { scope: 'same-scope', starter: liveRank, inheritsFromPolicy: true }
      }
      return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
    }
    const canInheritPolicy =
      policy !== null &&
      policy.level !== null &&
      ((starterRecord.origin === 'routine' && starterRecord.routineAllowSubsessions === true) ||
        starterRecord.origin === 'bot_work')
    if (canInheritPolicy && policy?.level) {
      const policyRank = workflowPermissionRank(policy.level)
      const liveRank = this.parts.toolSessions.starterRank(starterRecord.id)
      const effectiveRank =
        liveRank !== null ? (Math.min(policyRank, liveRank) as ModeRank) : policyRank
      return {
        scope: 'same-scope',
        starter: effectiveRank,
        inheritsFromPolicy: true,
      }
    }
    return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
  }

  /**
   * Resolves the server-authoritative permission hold for an agent-, plugin-, or workflow-started
   * session from the real parent session record, host identity, and canonical target project path.
   * Never trusts caller-supplied parent rank or scope claims.
   */
  resolveStartedHold(
    params: {
      agentId: AgentId
      parentId?: string
      startedBy?: string
      modeStarterId?: string
      startedMode: StartedModeAsk
      parentHostId?: string
      targetHostId?: string
    },
    targetProjectPath: string,
  ): StartedModeHold {
    const starterId = params.startedBy ?? params.modeStarterId
    const starterRecord =
      starterId !== undefined && !isPluginStarter(starterId) && !isExternalStarter(starterId)
        ? (this.core.live.get(starterId)?.record ?? this.core.records.get(starterId))
        : undefined
    if (
      starterId !== undefined &&
      isPluginStarter(starterId) &&
      params.startedMode.toAuto !== true
    ) {
      const { starter, wanted } = params.startedMode
      return { starter, wanted, scope: 'same-scope', ceiling: null, byPlugin: true }
    }
    const parentHostId = params.parentHostId ?? (starterRecord ? this.core.hostId : null)
    const targetHostId = params.targetHostId ?? this.core.hostId
    const parentMatches =
      starterRecord !== undefined &&
      (params.parentId === undefined || params.parentId === starterRecord.id)
    const grant = parentMatches
      ? this.resolveStarterGrant(starterRecord)
      : { scope: 'cross-scope' as StartedScope, starter: null, inheritsFromPolicy: false }
    const scope: StartedScope =
      grant.scope === 'same-scope'
        ? 'same-scope'
        : resolveStartedScope(
            {
              verifiedParent: false,
              parentHostId,
              targetHostId,
              parentProject: null,
              targetProject: targetProjectPath,
            },
            (a, b) => samePath(a, b, this.deps.platform),
          )
    const realCrossRank =
      parentMatches && starterRecord ? this.parts.toolSessions.starterRank(starterRecord.id) : null
    const starter =
      grant.scope === 'same-scope'
        ? grant.starter
        : realCrossRank !== null
          ? (Math.min(realCrossRank, STARTED_MAX) as ModeRank)
          : params.startedMode.starter !== null
            ? (Math.min(params.startedMode.starter, STARTED_MAX) as ModeRank)
            : null
    return {
      starter,
      wanted: params.startedMode.wanted,
      scope,
      ceiling: null,
    }
  }

  /**
   * Sets the start value of a started session's mode once the agent's own is known:
   * - In `same-scope` with a ranked parent, inherits the parent's current effective permission
   *   tier directly (including Full access) unless a narrower mode was explicitly asked.
   * - In `same-scope` with an unranked top-level owner parent (`starter === null`), respects the
   *   explicitly requested mode or falls back to the target agent's configured/remembered mode
   *   without imposing an artificial Auto cap.
   * - In `cross-scope`, uses the agent's start/default mode capped below Full access.
   * - On unranked harnesses below `FULL_ACCESS_RANK`, strips disallowed elevated modes from
   *   `startValues` and clamps any elevated default mode down to a safe asking/read-only choice.
   */
  holdStartedMode(live: Live, config: readonly ConfigOption[]): void {
    const hold = live.startedMode
    const { agentId } = live.record
    const harness = harnessOf(agentId)
    if (!hold) return
    if (!isRanked(harness)) {
      const ceiling = hold.ceiling ?? unrankedCeiling(hold.starter, hold.scope)
      hold.ceiling = ceiling
      if (ceiling >= FULL_ACCESS_RANK) return
      const modeOptions = config.filter(
        (option) => option.category === 'mode' && option.type === 'select',
      )
      const modeIds = new Set<string>(['mode', ...modeOptions.map((option) => option.id)])
      for (const id of modeIds) {
        const raw = live.startValues[id]
        if (typeof raw === 'string' && !unrankedModeAllowed(raw, ceiling)) {
          delete live.startValues[id]
        }
      }
      for (const option of modeOptions) {
        const effective =
          typeof live.startValues[option.id] === 'string'
            ? (live.startValues[option.id] as string)
            : typeof option.value === 'string'
              ? option.value
              : null
        if (effective !== null && !unrankedModeAllowed(effective, ceiling)) {
          const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
          if (safe !== null) {
            live.startValues[option.id] = safe
            live.skipRememberKeys = new Set([...(live.skipRememberKeys ?? []), option.id])
          }
        }
      }
      return
    }
    const optionId = modeOptionId(agentId)
    if (optionId === null) return
    // Native Pi (when Kettu-managed permission modes are off) and Pi < 1.0.0 omit the `mode`
    // option; never inject a phantom start mode into `startValues`.
    if (
      harness === 'pi' &&
      !config.some((option) => option.id === optionId && option.type === 'select')
    ) {
      return
    }
    const own = config.find((option) => option.id === optionId)?.value
    const rememberedRaw = this.deps.options?.rememberedOf(agentId)?.[optionId]
    const configuredOrDefault =
      startModeIn(this.deps.settings(), agentId) ??
      (typeof own === 'string' ? own : defaultMode(harness))
    const agentMode =
      hold.byPlugin || (hold.scope === 'same-scope' && hold.starter === null)
        ? (startModeIn(this.deps.settings(), agentId) ??
          (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
          (typeof own === 'string' ? own : defaultMode(harness)))
        : configuredOrDefault
    const allowFullAccess = this.allowsAgentFullAccess(agentId)
    hold.ceiling = heldCeiling(hold, harness, agentMode)
    const inherits = hold.scope === 'same-scope' && hold.starter !== null && !hold.byPlugin
    const fallback = inherits
      ? inheritedMode(harness, hold.ceiling, { allowFullAccess })
      : agentMode
    live.startValues[optionId] = startedMode(harness, hold.wanted ?? fallback, hold.ceiling, {
      allowFullAccess,
    })
    // 由 startedMode 自动派生的初始权限模式不写入全局 remembered 记忆，避免污染普通会话默认配置。
    live.skipRememberKeys = new Set([...(live.skipRememberKeys ?? []), optionId])
  }

  /**
   * A started session keeps a mode under its ceiling and no wider than the mode held for it,
   * falling back to the widest allowed mode the agent takes when the one held is refused; one it
   * leaves wider fails the start before anything is sent.
   */
  async applyStartedMode(live: Live, connection: AgentConnection): Promise<void> {
    const ceiling = live.startedMode?.ceiling ?? null
    const { agentId } = live.record
    const harness = harnessOf(agentId)
    if (ceiling === null) return
    if (!isRanked(harness)) {
      if (ceiling >= FULL_ACCESS_RANK) return
      const modeOptions = live.thread.session.config.filter(
        (candidate) => candidate.category === 'mode' && candidate.type === 'select',
      )
      for (const option of modeOptions) {
        if (typeof option.value !== 'string' || unrankedModeAllowed(option.value, ceiling)) continue
        const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
        if (safe !== null) {
          try {
            await this.setModeBeforeStart(live, connection, option, safe)
            const latest = live.thread.session.config.find(
              (candidate) => candidate.id === option.id && candidate.type === 'select',
            )?.value
            if (typeof latest === 'string' && unrankedModeAllowed(latest, ceiling)) {
              live.startValues[option.id] = latest
              continue
            }
          } catch {
            // Fall through to fail-closed rejection below.
          }
        }
        throw new HostError(
          'restricted',
          t('session.startedModeFailed', { agent: this.deps.agents.name(agentId) }),
        )
      }
      return
    }
    const optionId = modeOptionId(agentId)
    if (optionId === null) return
    const option = live.thread.session.config.find(
      (candidate) => candidate.id === optionId && candidate.type === 'select',
    )
    // Legacy Pi (< 1.0.0) and minimal Pi test connections omit the `mode` option and govern
    // permissions via `enforcePermissions`, `routineScope`, or `sessionAlwaysAllow` instead.
    if (harness === 'pi' && !option) return
    const held = live.startValues[optionId]
    const limit = Math.min(
      ceiling,
      typeof held === 'string' ? (modeRank(harness, held) ?? 1) : ceiling,
    ) as ModeRank
    const allowed = startableModes(harness, limit, {
      allowFullAccess: this.allowsAgentFullAccess(agentId),
    })
    const currentValue = (): string | null => {
      const latest = live.thread.session.config.find(
        (candidate) => candidate.id === optionId && candidate.type === 'select',
      )?.value
      return typeof latest === 'string' ? latest : null
    }
    const offered = option?.choices?.map((choice) => choice.value) ?? []
    if (option && typeof option.value === 'string' && allowed.includes(option.value)) {
      if (option.value === held) return
      // `held` was refused or not offered during `applyStartOptions` while the session stayed at a
      // narrower allowed mode; try any wider allowed mode up to `limit`, then keep `startValues`
      // synced with the mode that actually took effect so `lostValues` does not hold the prompt.
      const currentRank = modeRank(harness, option.value) ?? 1
      for (const mode of [...allowed].reverse()) {
        if (mode === held || mode === option.value) continue
        if ((modeRank(harness, mode) ?? 1) <= currentRank) break
        if (!offered.includes(mode)) continue
        try {
          await this.setModeBeforeStart(live, connection, option, mode)
          const actual = currentValue()
          if (
            actual !== null &&
            allowed.includes(actual) &&
            (modeRank(harness, actual) ?? 1) > currentRank
          ) {
            live.startValues[optionId] = actual
            return
          }
        } catch {
          // The next narrower mode may still be taken.
        }
      }
      const settled = currentValue()
      if (settled !== null && allowed.includes(settled)) {
        live.startValues[optionId] = settled
        return
      }
    }
    for (const mode of [...allowed].reverse()) {
      if (!option || !offered.includes(mode)) continue
      try {
        await this.setModeBeforeStart(live, connection, option, mode)
        const actual = currentValue()
        if (actual !== null && allowed.includes(actual)) {
          live.startValues[optionId] = actual
          return
        }
      } catch {
        // The next narrower mode may still be taken.
      }
    }
    throw new HostError(
      'restricted',
      t('session.startedModeFailed', { agent: this.deps.agents.name(agentId) }),
    )
  }

  /**
   * The mode option set to the start mode the settings name for the agent, for a session the
   * agent starts or the window prepares; nothing when there is none, so the agent's own stays.
   */
  startModeOf(agentId: AgentId): Record<string, string> {
    const mode = startModeIn(this.deps.settings(), agentId)
    const optionId = modeOptionId(agentId)
    return mode === undefined || optionId === null ? {} : { [optionId]: mode }
  }

  /** Cached config and per-model level options known for `agentId`. */
  knownOptionsOf(agentId: AgentId): ConfigOption[] {
    const cached = this.deps.options?.get(agentId)
    if (!cached) return []
    return [...cached.config, ...Object.values(cached.levels)]
  }

  /** Known permission mode option ids for `agentId`, including cached and synthetic mode ids. */
  modeOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string> {
    const ids = new Set<string>([SYNTHETIC_MODE_ID])
    const canonical = modeOptionIdFor(agentId)
    if (canonical !== null) ids.add(canonical)
    for (const option of config ?? this.deps.options?.get(agentId)?.config ?? []) {
      if (option.category === 'mode') ids.add(option.id)
    }
    return ids
  }

  /**
   * Resolves the permission mode a child sub-session inherits from `parentId`, reading live memory
   * or falling back to the persisted thread store when the parent is closed.
   */
  async inheritedParentModeOf(
    parentId: string,
    targetAgentId: AgentId,
    targetConfig?: readonly ConfigOption[],
  ): Promise<Record<string, string>> {
    if (harnessOf(targetAgentId) === 'pi' && !piPermissionModesEnabled(this.deps.settings())) {
      return {}
    }
    const parent = this.core.live.get(parentId)?.record ?? this.core.records.get(parentId)
    if (!parent) return {}
    const parentConfig = await this.parts.toolSessions.toolConfig(parent)
    const resolved = resolveInheritedParentMode({
      parentAgentId: parent.agentId,
      parentConfig,
      targetAgentId,
      targetConfig,
      allowFullAccess: this.allowsAgentFullAccess(targetAgentId),
    })
    return resolved ? { [resolved.optionId]: resolved.value } : {}
  }

  allowsAgentFullAccess(agentId: AgentId): boolean {
    if (typeof this.deps.agents.offersFullAccess === 'function') {
      return this.deps.agents.offersFullAccess(agentId)
    }
    return harnessOf(agentId) === 'claude-code' ? allowsClaudeBypass() : true
  }

  /** Strips any permission mode option so scoped sessions never start in a broader mode. */
  scopedStartValues(
    agentId: AgentId,
    values: Record<string, string | boolean>,
  ): Record<string, string | boolean> {
    const modeIds = this.modeOptionIdsOf(agentId)
    let filtered: Record<string, string | boolean> | null = null
    for (const optionId of modeIds) {
      if (!(optionId in values)) continue
      filtered ??= { ...values }
      delete filtered[optionId]
    }
    return filtered ?? values
  }

  /**
   * Builds start option values for a Bot session by overlaying explicit Bot `model`/`effort`
   * picks onto `base` (remembered/extra options). Clears any remembered option of the same
   * category so stale harness-specific keys (such as `effort`, `reasoning_effort`, or `thinking`)
   * never fight the explicit Bot setting, and prefers the cached real option id when available.
   */
  buildBotStartOptions(
    agentId: AgentId,
    base: Readonly<Record<string, string | boolean>>,
    overrides: { model?: string | null; effort?: string | null },
  ): {
    values: Record<string, string | boolean>
    explicitCategories: Set<ConfigOption['category']>
    explicitKeys: Set<string>
  } {
    const cached = this.deps.options?.get(agentId)
    const knownOptions: ConfigOption[] = [
      ...(cached?.config ?? []),
      ...Object.values(cached?.levels ?? {}),
    ]
    const values: Record<string, string | boolean> = mergeStartValues(knownOptions, base)
    const explicitCategories = new Set<ConfigOption['category']>()
    const explicitKeys = new Set<string>()

    if (overrides.model) {
      explicitCategories.add('model')
      const modelOpt = cached?.config.find((o) => o.category === 'model')
      for (const opt of knownOptions) {
        if (opt.category === 'model') delete values[opt.id]
      }
      delete values.model
      const key = modelOpt?.id ?? 'model'
      values[key] = overrides.model
      explicitKeys.add(key)
    }

    if (overrides.effort) {
      explicitCategories.add('thought_level')
      const effortOpt =
        cached?.config.find((o) => o.category === 'thought_level') ??
        knownOptions.find((o) => o.category === 'thought_level')
      for (const opt of knownOptions) {
        if (opt.category === 'thought_level') delete values[opt.id]
      }
      delete values.thought_level
      delete values.effort
      delete values.reasoning_effort
      delete values.thinking
      const key = effortOpt?.id ?? 'thought_level'
      values[key] = overrides.effort
      explicitKeys.add(key)
    }

    return { values, explicitCategories, explicitKeys }
  }

  /**
   * Synchronizes updated Bot `model` / `effort` settings onto an already-live idle Bot main
   * session without cold-starting closed agents, interrupting active turns, or overwriting the
   * user's global remembered options.
   */
  async syncBotModelOptions(
    sessionId: string,
    changes: { model?: string | null; effort?: string | null },
  ): Promise<void> {
    if (!changes.model && !changes.effort) return
    if (!this.core.has(sessionId)) return
    const live = this.core.live.get(sessionId)
    if (!live || !live.connection || live.thread.session.status !== 'ready' || live.turn !== null) {
      return
    }
    if (changes.model) {
      const decoded = decodeProviderModelChoice(changes.model)
      if (decoded) {
        const current = live.record.provider
        if (current?.providerId !== decoded.providerId || current?.model !== decoded.modelId) {
          await this.parts.providers.setProvider(
            sessionId,
            { providerId: decoded.providerId, model: decoded.modelId },
            true,
          )
        }
      } else {
        if (live.record.provider) {
          await this.parts.providers.setProvider(sessionId, null, true)
          const updated = this.core.live.get(sessionId)
          if (updated) {
            updated.record.model = changes.model
            this.core.save(updated)
          }
        }
        const latest = this.core.live.get(sessionId)
        if (!latest || !latest.connection || latest.thread.session.status !== 'ready') {
          return
        }
        const resolved = resolveStartOption(latest.thread.session.config, 'model', changes.model)
        if (
          resolved &&
          isValueOf(resolved.option, resolved.value) &&
          resolved.option.value !== resolved.value
        ) {
          await this.parts.config.setConfigOptionInternal(
            sessionId,
            resolved.option.id,
            resolved.value,
            {
              remember: false,
            },
          )
        }
      }
    }
    if (changes.effort) {
      const latest = this.core.live.get(sessionId)
      if (
        !latest ||
        !latest.connection ||
        latest.thread.session.status !== 'ready' ||
        latest.turn !== null
      ) {
        return
      }
      const resolved = resolveStartOption(
        latest.thread.session.config,
        'thought_level',
        changes.effort,
      )
      if (
        resolved &&
        isValueOf(resolved.option, resolved.value) &&
        resolved.option.value !== resolved.value
      ) {
        await this.parts.config.setConfigOptionInternal(
          sessionId,
          resolved.option.id,
          resolved.value,
          {
            remember: false,
          },
        )
      }
    }
  }

  /**
   * Effective option values used to decide whether a prepared session opens or can be adopted
   * in full access: remembered options, configured start mode, inherited parent mode, then picks.
   */
  async effectivePrepareOptions(
    live: Live,
    picks: Readonly<Record<string, string | boolean>>,
    targetConfig?: readonly ConfigOption[],
    options?: { ignoreRememberedMode?: boolean },
  ): Promise<Record<string, string | boolean>> {
    const { agentId, parentId } = live.record
    const inherited =
      parentId !== null ? await this.inheritedParentModeOf(parentId, agentId, targetConfig) : {}
    const knownOptions = targetConfig ?? this.knownOptionsOf(agentId)
    const rawRemembered = this.deps.options?.rememberedOf(agentId)
    let remembered = rawRemembered
    if (options?.ignoreRememberedMode && rawRemembered) {
      const modeIds = this.modeOptionIdsOf(agentId, targetConfig)
      const filtered: Record<string, string | boolean> = {}
      for (const [key, value] of Object.entries(rawRemembered)) {
        if (!modeIds.has(key)) filtered[key] = value
      }
      remembered = filtered
    }
    return mergeStartValues(knownOptions, remembered, this.startModeOf(agentId), inherited, picks)
  }

  /**
   * Whether a session takes full access from `values` (or inherits/resolves Full access from a
   * same-scope parent session or task permission policy), so its agent can open it in full access
   * at once without an extra restart; routines, scoped Bot sessions, plugins, and cross-scope
   * starts never do.
   */
  startsInFullAccess(
    live: Pick<Live, 'record' | 'routineScope' | 'routineMode' | 'startedMode'>,
    values: Record<string, string | boolean>,
  ): boolean {
    if (live.routineMode !== null || live.routineScope !== null) return false
    const { agentId } = live.record
    if (
      harnessOf(agentId) === 'pi' &&
      live.record.origin !== 'routine' &&
      live.record.origin !== 'task' &&
      live.record.origin !== 'bot_work' &&
      !piPermissionModesEnabled(this.deps.settings())
    ) {
      return false
    }
    const optionId = modeOptionId(agentId)
    if (optionId === null) return false
    if (live.startedMode) {
      const harness = harnessOf(agentId)
      if (!isRanked(harness)) return false
      const hold = live.startedMode
      if (hold.scope !== 'same-scope') return false
      if (!this.allowsAgentFullAccess(agentId)) return false
      if (hold.starter === FULL_ACCESS_RANK) {
        const ceiling = hold.ceiling ?? hold.starter
        const desired = hold.wanted ?? inheritedMode(harness, ceiling, { allowFullAccess: true })
        return isFullAccessMode(startedMode(harness, desired, ceiling, { allowFullAccess: true }))
      }
      if (hold.starter === null) {
        const ceiling = hold.ceiling ?? FULL_ACCESS_RANK
        const rememberedRaw = this.deps.options?.rememberedOf(agentId)?.[optionId]
        const fallback =
          startModeIn(this.deps.settings(), agentId) ??
          (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
          defaultMode(harness)
        const desired = hold.wanted ?? fallback
        return isFullAccessMode(startedMode(harness, desired, ceiling, { allowFullAccess: true }))
      }
      return false
    }
    const mode = values[optionId]
    return this.allowsAgentFullAccess(agentId) && typeof mode === 'string' && isFullAccessMode(mode)
  }

  /**
   * Resolves an explicit Codex initial permission mode when Kettu has an explicit override or
   * enforced permission ceiling. Returns `undefined` when Codex should follow its own local
   * `config.toml` defaults ("Follow Codex").
   */
  async explicitInitialMode(
    live: Live,
    values: Readonly<Record<string, string | boolean>>,
    cwd: string,
    options?: { ignoreRememberedMode?: boolean },
  ): Promise<string | undefined> {
    const { agentId } = live.record
    if (harnessOf(agentId) !== 'codex') return undefined
    if (live.routineMode !== null) return live.routineMode
    if (live.routineScope !== null) {
      return askingModeForScope(agentId, live.routineScope.level) ?? 'read-only'
    }
    const optionId = modeOptionId(agentId)
    const allowFullAccess = this.allowsAgentFullAccess(agentId)
    if (live.startedMode) {
      const hold = live.startedMode
      if (hold.byPlugin) {
        const remembered =
          optionId !== null ? this.deps.options?.rememberedOf(agentId)?.[optionId] : undefined
        const own =
          startModeIn(this.deps.settings(), agentId) ??
          (typeof remembered === 'string' ? remembered : null) ??
          (await this.deps.agents.defaultMode?.(agentId, cwd)) ??
          defaultMode('codex')
        const ceiling = hold.ceiling ?? heldCeiling(hold, 'codex', own)
        return startedMode('codex', hold.wanted ?? own, ceiling, { allowFullAccess })
      }
      if (hold.scope === 'same-scope' && hold.starter !== null) {
        const ceiling = hold.ceiling ?? hold.starter
        const desired = hold.wanted ?? inheritedMode('codex', ceiling, { allowFullAccess })
        return startedMode('codex', desired, ceiling, { allowFullAccess })
      }
      const configured = startModeIn(this.deps.settings(), agentId)
      if (hold.scope === 'same-scope') {
        const ceiling = hold.ceiling ?? FULL_ACCESS_RANK
        const rememberedRaw =
          !options?.ignoreRememberedMode && optionId !== null
            ? this.deps.options?.rememberedOf(agentId)?.[optionId]
            : undefined
        const explicit =
          hold.wanted ?? configured ?? (typeof rememberedRaw === 'string' ? rememberedRaw : null)
        if (explicit !== null) {
          return startedMode('codex', explicit, ceiling, { allowFullAccess })
        }
        const ownDefault =
          (await this.deps.agents.defaultMode?.(agentId, cwd)) ?? defaultMode('codex')
        const capped = Math.min(ceiling, STARTED_MAX) as ModeRank
        return startedMode('codex', ownDefault, capped, { allowFullAccess: false })
      }
      const ownDefault =
        configured ?? (await this.deps.agents.defaultMode?.(agentId, cwd)) ?? defaultMode('codex')
      const ceiling = hold.ceiling ?? startedCeiling(hold.starter, 'codex', ownDefault, hold.scope)
      const desired = hold.wanted ?? ownDefault
      return startedMode('codex', desired, ceiling, { allowFullAccess: false })
    }
    const policy = live.taskPermission ?? live.record.permissionPolicy ?? null
    if (policy?.level) {
      const ceiling = workflowPermissionRank(policy.level)
      const raw = optionId !== null ? values[optionId] : undefined
      const desired =
        typeof raw === 'string' ? raw : inheritedMode('codex', ceiling, { allowFullAccess })
      return startedMode('codex', desired, ceiling, { allowFullAccess })
    }
    if (optionId === null) return undefined
    const raw = values[optionId]
    if (typeof raw !== 'string') return undefined
    if (options?.ignoreRememberedMode && live.rememberedModeKeys?.has(optionId)) {
      return undefined
    }
    if ((isFullAccessMode(raw) || isUnrestrictedSandboxMode(raw)) && !allowFullAccess) {
      return startedMode('codex', raw, FULL_ACCESS_RANK, { allowFullAccess: false })
    }
    return raw
  }

  /** The role a reference names, or why the session cannot start as it. */
  resolveRole(ref: string): Promise<FoundRole> {
    const roles = this.deps.roles
    if (!roles) throw invalidParams(t('roles.unknown', { role: ref }))
    return roles.resolve(ref)
  }

  /** Resolves an optional role transition (`undefined` = keep, `null` = clear, `string` = switch). */
  async resolveRoleTransition(
    record: SessionRecord,
    role: string | null | undefined,
  ): Promise<
    { kind: 'set'; role: FoundRole } | { kind: 'clear'; previousTitle: string } | undefined
  > {
    if (role === undefined) return undefined
    if (record.origin === 'bot_main' || record.origin === 'task') {
      throw new HostError('restricted', t('roles.notAllowedInSession'))
    }
    if (role === null) {
      return record.role ? { kind: 'clear', previousTitle: record.role.title } : undefined
    }
    const found = await this.resolveRole(role)
    if (
      record.role &&
      record.role.name === found.ref &&
      record.role.title === found.title &&
      record.role.instructions === found.instructions
    ) {
      return undefined
    }
    return { kind: 'set', role: found }
  }

  /** The thread says which role the session started as and what the role added to it. */
  noteRole(live: Live, title: string, added: CommandNeeds | undefined): void {
    const items = [
      ...(added?.skills ?? []).map((name) => t('commands.added.skill', { name })),
      ...(added?.mcp ?? []).map((name) => t('commands.added.mcp', { name })),
    ]
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('roles.started', { role: title }),
          ...(items.length > 0 ? { description: listOf(items) } : {}),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Remembered `model` and `thought_level` values for `agentId`, excluding per-model extras. */
  rememberedModelOptions(agentId: AgentId): Record<string, string | boolean> {
    const entry = this.deps.options?.get(agentId)
    if (!entry) return {}
    const allowed = new Set(
      [...entry.config, ...Object.values(entry.levels)]
        .filter((o) => o.category === 'model' || o.category === 'thought_level')
        .map((o) => o.id),
    )
    const options: Record<string, string | boolean> = {}
    for (const [id, value] of Object.entries(entry.remembered)) {
      if (allowed.has(id)) options[id] = value
    }
    return options
  }

  /**
   * The model and level a session the caller starts with `agentId` takes when the caller names
   * none: with the caller's agent its own, with another the ones New session remembers.
   */
  carriedOptions(callerId: string, agentId: AgentId): Record<string, string | boolean> {
    const caller = this.core.recordOf(callerId)
    if (agentId !== caller.agentId) return this.rememberedModelOptions(agentId)
    const options: Record<string, string | boolean> = {}
    const config = this.core.live.get(callerId)?.thread.session.config ?? []
    for (const option of config) {
      if (option.category !== 'model' && option.category !== 'thought_level') continue
      options[option.id] = option.value
    }
    return options
  }

  /**
   * Preserves the agent's native default mode value when caching options observed from a session
   * launched directly with `fullAccess: true` or an explicit `initialMode` override, so Kettu-side
   * overrides never overwrite the agent's cached native default for later sessions.
   */
  defaultConfigForCache(
    agentId: AgentId,
    own: readonly ConfigOption[],
    cached: readonly ConfigOption[],
    options?: { explicitMode?: boolean; explicitModel?: boolean },
  ): ConfigOption[] {
    const explicitMode = options?.explicitMode === true
    const explicitModel = options?.explicitModel === true
    const harness = harnessOf(agentId)
    const fallback = isRanked(harness) ? defaultMode(harness) : null
    return own.map((option) => {
      if (explicitModel && option.category === 'model' && typeof option.value === 'string') {
        const prev = cached.find((c) => c.id === option.id)?.value
        if (typeof prev === 'string' && isValueOf(option, prev)) {
          return { ...option, value: prev }
        }
        return option
      }
      if (option.category !== 'mode' || typeof option.value !== 'string') return option
      if (!explicitMode && !isFullAccessMode(option.value)) return option
      const prevOption = cached.find((c) => c.id === option.id)
      const prev = prevOption?.value
      if (typeof prev === 'string' && (explicitMode || !isFullAccessMode(prev))) {
        if (isValueOf(option, prev)) {
          return { ...option, value: prev }
        }
        if (
          explicitMode &&
          option.type === 'select' &&
          option.choices &&
          prevOption?.type === 'select' &&
          prevOption.choices
        ) {
          const prevChoice = prevOption.choices.find((c) => c.value === prev)
          if (prevChoice) {
            const insertAt = option.choices.findIndex((c) => isFullAccessMode(c.value))
            const choices = [...option.choices]
            if (insertAt >= 0) choices.splice(insertAt, 0, prevChoice)
            else choices.push(prevChoice)
            return { ...option, value: prev, choices }
          }
        }
      }
      if (fallback !== null && isValueOf(option, fallback)) {
        return { ...option, value: fallback }
      }
      return option
    })
  }
}
