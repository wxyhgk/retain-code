// What happens when a turn runs into a plan's limit: the switch to a backup account, or the
// continuation once the limit resets. The timers are in memory; `lastTurn.continuesAt` in the
// record says when, so a restart plans them again.

import type {
  AgentStatus,
  LastTurnLimit,
  PlanLimit,
  LastTurn,
  ContinuePausedInfo,
} from '@shared/agent-host'
import { isWorktreeUnreadable } from '@shared/git'
import {
  type SelectedLimitBackupAccount,
  type LimitBackupAccountCandidate,
  limitBackupAccounts,
  evaluatePreSendAccountSwitch,
  type PreSendAccountSwitchDecision,
  type PreSendAccountSwitchReason,
} from '@shared/limit-account-fallback'
import { isNonLimitTurnError } from '@shared/plan-limits'
import { reachedLimit } from '@shared/session-groups'
import {
  failedAfterTurnEnd,
  retryableTurn,
  type AgentId,
  type ConfigOption,
  type SessionView,
  type SessionProviderView,
  type UserContent,
  type InterSessionKind,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import type { CancelledLimitWindow, SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { canSend } from './agent-tasks'
import {
  CONTINUE_AFTER_RESET_MS,
  MAX_LIMIT_AUTO_SWITCHES,
  CONTINUE_STAGGER_MS,
  CONTINUE_COLD_CACHE_MIN_CONTEXT_TOKENS,
  CONTINUE_COLD_CACHE_IDLE_MS,
  CONTINUE_RETRIES,
  CONTINUE_RETRY_MS,
} from './constants'
import { stepLimit } from './notices'
import {
  lastTurnLimit,
  limitWindowOf,
  sameLimitWindow,
  formatLimitWindowName,
} from './limit-windows'
import { agentAddedNothing } from './thread-activity'
import { RETRY_CONTINUE_PROMPT, retryContinueFrom, CONTINUE_PROMPT } from './resume'
import { sanitizeRetryAt } from '@shared/session-failure'
import type { BotSessionRef } from '@shared/bots'
import { mergeStartValues } from '../agent-config/agent-options'
import { chosenConfig } from './config-values'
import type { SessionManager } from '../sessions'
import { agentGone } from '../agent-manager/errors'
import { harnessOf } from '@shared/agents'
import { HostError } from '../errors'
import { sanitizeModelRetryError } from '../session-updates'
import type { RoutedAccount } from './plugin-routing'
import type { PluginRoute } from '../plugin-runtime/hooks'
import { knownUsed } from './usage-values'
import type { CreateSwitch } from './create-types'

export class SessionLimits {
  /** The timers that carry sessions on once the window that stopped them resets, by session. */
  private readonly continues = new Map<string, ReturnType<typeof setTimeout>>()
  /** Scheduled wake-up timestamps (epoch ms) for active continuation timers, by session. */
  private readonly continueDue = new Map<string, number>()
  /** How many times a continuation re-armed because its window still read reached. */
  readonly continueRetries = new Map<string, number>()
  /** 会话当前正在执行限额自动切号接力的并发防重入锁。 */
  readonly autoSwitchingLimit = new Set<string>()
  /** 当前连续限额接力链中已尝试过的账号集合（防 A -> B -> A 循环互切）。 */
  readonly limitRelayChain = new Map<string, Set<AgentId>>()

  /** Sessions whose latest failed turn was explicitly classified as non-limit (blocks delayed turnLimited upgrades). */
  readonly nonLimitFailedTurns = new Set<string>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'botWorkSuperseded' | 'diagnostics' | 'events' | 'options' | 'settings' | 'task'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botSessions'
      | 'checkpoints'
      | 'compact'
      | 'create'
      | 'interSession'
      | 'pluginRouting'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'release'
      | 'removal'
      | 'reports'
      | 'rewind'
      | 'startOptions'
      | 'summaries'
      | 'switching'
      | 'turns'
      | 'viewers'
    >,
  ) {}

  /**
   * A used-up window was noticed just after a session's turn failed: the window stopped it.
   * Upgrades a `failed` turn, or enriches an inferred `limit` turn that lacked a reset time,
   * while no turn has started since.
   */
  turnLimited(sessionId: string, status: AgentStatus, limit: PlanLimit): void {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    const last = record?.lastTurn
    const canUpgrade =
      last?.reason === 'failed' ||
      (last?.reason === 'limit' &&
        last.limit?.resetsAt == null &&
        last.continuesAt === undefined &&
        limit.resetsAt !== null)
    if (
      !record ||
      !last ||
      live?.thread.session.status === 'auth_required' ||
      !canUpgrade ||
      this.nonLimitFailedTurns.has(sessionId) ||
      isNonLimitTurnError(last.error) ||
      live?.turn
    ) {
      return
    }
    const retryAt = sanitizeRetryAt(limit.resetsAt, this.core.now())
    record.lastTurn = {
      ...last,
      reason: 'limit',
      limit: lastTurnLimit(status, limit),
      failureReason: 'usage_limit',
      ...(retryAt !== undefined ? { retryAt } : {}),
    }
    const backup = this.selectAutoSwitchBackup(
      record,
      live?.thread.session.config ?? this.deps.options?.get(record.agentId)?.config,
      live?.thread.session.heldOutside === true,
    )
    if (backup) {
      if (live) this.core.persist(live)
      else this.core.saveIndex(sessionId)
      this.core.touch(sessionId)
      void this.runDelayedAutoSwitchOnLimit(sessionId, backup, {
        reason: 'limit',
        limit: record.lastTurn.limit ?? null,
      })
      return
    }
    this.planContinue(record)
    if (live) this.core.persist(live)
    else this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    this.tellStepLimit(record)
  }

  /** Builds candidate records for `selectLimitBackupAccount`, optionally filtered by task pool rules. */
  private backupAccountCandidates(
    checkTaskPool: ((agentId: AgentId, model: string) => boolean) | null = null,
  ): LimitBackupAccountCandidate[] {
    if (typeof this.deps.agents.statuses !== 'function') return []
    return this.deps.agents.statuses().map((status) => {
      const opts = this.deps.options?.get(status.id)
      const filteredConfig =
        checkTaskPool && opts?.config
          ? opts.config.map((option) => {
              if (option.category !== 'model' || option.type !== 'select') return option
              if (option.choices && option.choices.length > 0) {
                const choices = option.choices.filter((choice) =>
                  checkTaskPool(status.id, choice.value),
                )
                const value =
                  typeof option.value === 'string' && checkTaskPool(status.id, option.value)
                    ? option.value
                    : ''
                return { ...option, choices, value }
              }
              if (typeof option.value === 'string' && !checkTaskPool(status.id, option.value)) {
                return { ...option, value: '' }
              }
              return option
            })
          : opts?.config
      return {
        id: status.id,
        name: status.name,
        state: status.state,
        registered: status.registered,
        disabled: status.disabled,
        officialDisabled: status.officialDisabled,
        hidden: status.hidden,
        uninstalled: status.uninstalled,
        signIn: status.signIn,
        credentialExpired: status.credentialExpired,
        startable: status.cli?.installed?.problem?.kind !== 'too-old',
        config: filteredConfig,
        levels: opts?.levels,
        limits: status.limits,
      }
    })
  }

  /**
   * Evaluates whether a session may automatically hand off to a ready, same-harness,
   * same-canonical-model backup account under the opt-in `autoSwitchAccountOnLimit` setting,
   * respecting per-session loop prevention (`limitRelayChain`) and concurrency locks.
   */
  selectAutoSwitchBackup(
    record: SessionRecord,
    config: readonly ConfigOption[] | undefined,
    heldOutside: boolean,
  ): SelectedLimitBackupAccount | null {
    return this.standInAccounts(record, config, heldOutside)[0] ?? null
  }

  /** The accounts that may take a session over now, the best first. */
  private standInAccounts(
    record: SessionRecord,
    config: readonly ConfigOption[] | undefined,
    heldOutside: boolean,
  ): SelectedLimitBackupAccount[] {
    if (this.core.stopped || this.deps.settings().autoSwitchAccountOnLimit !== true) return []
    if (record.origin === 'subagent' || record.origin === 'bot_work') return []
    if (this.core.isArchived(record) || record.provider || heldOutside) return []
    if (record.worktree && isWorktreeUnreadable(record.worktree)) return []
    if (this.autoSwitchingLimit.has(record.id)) return []
    if (typeof this.deps.agents.statuses !== 'function') return []

    const tried = this.limitRelayChain.get(record.id)
    if (tried && tried.size >= MAX_LIMIT_AUTO_SWITCHES) return []
    const excludeAgentIds = new Set<AgentId>(tried ?? [])
    excludeAgentIds.add(record.agentId)

    const taskHooks = record.origin === 'task' ? this.deps.task?.current : null
    const checkTaskPool = taskHooks?.allowsAutoFallback
      ? (agentId: AgentId, model: string) =>
          taskHooks.allowsAutoFallback!(record.id, agentId, model)
      : null
    const candidates = this.backupAccountCandidates(checkTaskPool)
    const accounts = limitBackupAccounts({
      currentAgentId: record.agentId,
      sourceConfig: config,
      summaryModel: record.model,
      candidates,
      now: this.core.now(),
      excludeAgentIds,
    })
    return checkTaskPool
      ? accounts.filter((one) => checkTaskPool(one.agentId, one.modelValue))
      : accounts
  }

  /**
   * The accounts that may stand in for the one `sessions.create` is about to run a prompt on, the
   * best first, with what it would run there; null when none may.
   */
  private createStandIns(params: {
    agentId: AgentId
    options?: Record<string, string | boolean>
    provider?: SessionProviderView | null
    prompt?: UserContent[]
    bot?: BotSessionRef
  }): { model: ConfigOption | undefined; accounts: () => SelectedLimitBackupAccount[] } | null {
    if (this.core.stopped || this.deps.settings().autoSwitchAccountOnLimit !== true) return null
    if (!params.prompt || params.prompt.length === 0) return null
    if (params.bot !== undefined) return null
    if (typeof this.deps.agents.statuses !== 'function') return null
    if (!this.deps.agents.has(params.agentId)) return null

    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    if (resolvedProvider.provider) return null

    const knownOptions = this.parts.startOptions.knownOptionsOf(params.agentId)
    const remembered = this.deps.options?.rememberedOf(params.agentId) ?? {}
    const startMode = this.parts.startOptions.startModeOf(params.agentId)
    const mergedStart = mergeStartValues(
      knownOptions,
      remembered,
      startMode,
      resolvedProvider.options,
    )
    const sourceConfig = chosenConfig(knownOptions, mergedStart)
    const explicitModel =
      typeof mergedStart.model === 'string' && mergedStart.model.trim() !== ''
        ? mergedStart.model.trim()
        : null
    return {
      model: this.parts.turns.modelOptionOf(sourceConfig, explicitModel),
      accounts: () =>
        limitBackupAccounts({
          currentAgentId: params.agentId,
          sourceConfig,
          summaryModel: explicitModel,
          candidates: this.backupAccountCandidates(),
          now: this.core.now(),
          excludeAgentIds: new Set<AgentId>([params.agentId]),
        }),
    }
  }

  /**
   * Evaluates pre-send backup switching for `sessions.create` when a prompt is about to run on an
   * official account that is already exhausted, disabled, or credential-revoked.
   */
  resolveCreatePreSendSwitch(
    params: Pick<
      Parameters<SessionManager['create']>[0],
      'agentId' | 'options' | 'provider' | 'prompt' | 'bot'
    >,
  ): CreateSwitch | null {
    const found = this.createStandIns(params)
    if (!found) return null
    const currentStatus = this.deps.agents.status(params.agentId)
    const decision = evaluatePreSendAccountSwitch({
      registered: true,
      disabled: this.deps.agents.isDisabled?.(params.agentId) === true,
      status: currentStatus,
      model: found.model,
      now: this.core.now(),
    })
    const backup = decision && found.accounts()[0]
    if (!backup) return null
    return {
      fromAgentId: params.agentId,
      fromName: this.deps.agents.name(params.agentId),
      backup,
      why: {
        reason: decision.reason,
        limit: decision.limit ? lastTurnLimit(currentStatus, decision.limit) : null,
        preSend: true,
      },
    }
  }

  /** The account a plugin chose for a session of the user's own that is about to start. */
  async routeCreate(params: Parameters<SessionManager['create']>[0]): Promise<CreateSwitch | null> {
    const found = this.createStandIns(params)
    if (!found) return null
    const { agentId } = params
    const model = typeof found.model?.value === 'string' ? found.model.value : null
    const routed = await this.parts.pluginRouting.choose(null, { agentId, model }, found.accounts())
    if (!routed || !this.deps.agents.has(routed.backup.agentId)) return null
    const fromName = this.deps.agents.name(agentId)
    return { fromAgentId: agentId, fromName, backup: routed.backup, why: routed.route }
  }

  /**
   * Like `assertRegistered`, but permits a disabled agent through to pre-send evaluation when
   * `autoSwitchAccountOnLimit` is enabled and a same-platform backup account can take over.
   */
  assertRegisteredOrPreSendRescuable(sessionId: string): void {
    const record = this.core.recordOf(sessionId)
    if (!this.deps.agents.has(record.agentId)) {
      throw agentGone(record.agentId)
    }
    if (
      typeof this.deps.agents.isDisabled !== 'function' ||
      !this.deps.agents.isDisabled(record.agentId)
    ) {
      this.deps.agents.assertEnabled(record.agentId)
      return
    }
    if (
      this.core.stopped ||
      this.deps.settings().autoSwitchAccountOnLimit !== true ||
      record.origin === 'subagent' ||
      record.origin === 'bot_work' ||
      this.core.isArchived(record) ||
      record.provider ||
      (record.worktree && isWorktreeUnreadable(record.worktree)) ||
      typeof this.deps.agents.statuses !== 'function'
    ) {
      this.deps.agents.assertEnabled(record.agentId)
      return
    }
    const live = this.core.live.get(sessionId)
    const config =
      live && live.thread.session.config.length > 0
        ? live.thread.session.config
        : this.deps.options?.get(record.agentId)?.config
    if (this.selectAutoSwitchBackup(record, config, live?.thread.session.heldOutside === true)) {
      return
    }
    // Cold session whose model lives only in stored thread config: allow revive to inspect it
    // if another same-harness agent exists; tryPreSendAutoSwitch + assertEnabled still gate send.
    if (!live && !config && !record.model) {
      const sourceHarness = harnessOf(record.agentId)
      const hasOtherSameHarness = this.deps.agents
        .statuses()
        .some(
          (status) =>
            status.id !== record.agentId &&
            harnessOf(status.id) === sourceHarness &&
            !status.disabled &&
            !status.officialDisabled &&
            status.registered !== false,
        )
      if (hasOtherSameHarness) return
    }
    this.deps.agents.assertEnabled(record.agentId)
  }

  /**
   * Checks whether an idle/auth_required/failed live session needs a pre-send switch to a healthy
   * same-platform backup account before sending a prompt.
   */
  evaluatePreSendSwitchForLive(live: Live): {
    decision: PreSendAccountSwitchDecision
    backup: SelectedLimitBackupAccount
  } | null {
    const { record } = live
    if (this.core.stopped || this.deps.settings().autoSwitchAccountOnLimit !== true) return null
    if (this.autoSwitchingLimit.has(record.id)) return null
    if (record.origin === 'subagent' || record.origin === 'bot_work') return null
    if (
      this.core.isArchived(record) ||
      record.provider ||
      live.thread.session.heldOutside === true
    ) {
      return null
    }
    if (record.worktree && isWorktreeUnreadable(record.worktree)) return null
    if (typeof this.deps.agents.statuses !== 'function') return null
    if (!this.deps.agents.has(record.agentId)) return null

    const config =
      live.thread.session.config.length > 0
        ? live.thread.session.config
        : this.deps.options?.get(record.agentId)?.config
    const model = this.parts.turns.modelOptionOf(config ?? [], record.model)
    const decision = evaluatePreSendAccountSwitch({
      registered: true,
      disabled: this.deps.agents.isDisabled?.(record.agentId) === true,
      status: this.deps.agents.status(record.agentId),
      sessionStatus: live.thread.session.status,
      model,
      now: this.core.now(),
    })
    if (!decision) return null
    const backup = this.selectAutoSwitchBackup(record, config, false)
    if (!backup) return null
    return { decision, backup }
  }

  /**
   * Atomically hands a session over to the best eligible healthy backup account before sending a
   * prompt when the current account is known exhausted, disabled, or credential-revoked.
   */
  async tryPreSendAutoSwitch(live: Live): Promise<{
    switched: true
    fromAgentId: AgentId
    toAgentId: AgentId
  } | null> {
    const sessionId = live.id
    if (!this.mayPreSendSwitch(live)) return null
    const evaluated = this.evaluatePreSendSwitchForLive(live)
    const routed = this.parts.pluginRouting.due(sessionId) ? await this.routeLive(live) : null
    const backup = routed?.backup ?? evaluated?.backup
    if (!backup || (routed && !this.mayPreSendSwitch(live))) return null

    const fromAgentId = live.record.agentId
    const fromName = this.deps.agents.name(fromAgentId)

    this.autoSwitchingLimit.add(sessionId)
    // A plugin's choice is no relay from a used-up account, so it leaves that chain as it is.
    if (!routed) {
      const chain = this.limitRelayChain.get(sessionId) ?? new Set<AgentId>()
      chain.add(fromAgentId)
      chain.add(backup.agentId)
      this.limitRelayChain.set(sessionId, chain)
    }
    const activeHandoff = this.parts.switching.beginHandoff(live)
    let handedOver = false
    try {
      if (
        this.core.stopped ||
        !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation) ||
        live.turn ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        this.deps.settings().autoSwitchAccountOnLimit !== true ||
        !this.deps.agents.has(backup.agentId) ||
        this.deps.agents.isDisabled?.(backup.agentId) === true
      ) {
        throw new HostError('busy', 'pre-send auto-switch preconditions no longer met')
      }
      if (live.record.rewound) {
        await this.parts.rewind.applyRewind(live)
        if (
          !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
        ) {
          throw new HostError('busy', 'pre-send auto-switch interrupted during rewind')
        }
      }
      if (routed) this.emitRouteNotice(live, backup, routed.route)
      else if (evaluated) {
        const { reason, limit } = evaluated.decision
        this.emitAccountAutoSwitchNotice(live, fromName, backup, {
          reason,
          limit: limit ? lastTurnLimit(this.deps.agents.status(fromAgentId), limit) : null,
          preSend: true,
        })
      }
      await this.parts.switching.handOver(
        live,
        backup.agentId,
        backup.options,
        false,
        null,
        activeHandoff,
      )
      if (
        !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
      ) {
        throw new HostError('busy', 'pre-send auto-switch interrupted during handoff')
      }
      this.parts.botSessions.applyBotChatLevelToTakeover(live)
      live.failure = null
      delete live.record.cancelledLimit
      this.nonLimitFailedTurns.delete(sessionId)
      handedOver = true
      return { switched: true, fromAgentId, toAgentId: backup.agentId }
    } catch (error) {
      const detail = sanitizeModelRetryError((error as Error)?.message ?? String(error))
      this.deps.diagnostics.log(
        'warn',
        `Pre-send auto-switch for session ${sessionId} (${fromAgentId} -> ${backup.agentId}, ${routed ? routed.route.pluginId : evaluated?.decision.reason}) failed: ${detail || 'unknown error'}`,
      )
      if (
        !handedOver &&
        this.parts.switching.isLiveCurrent(sessionId, live) &&
        !live.turn &&
        !live.closing
      ) {
        this.core.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.core.nextId(live),
              severity: 'error',
              title: t('notice.accountAutoSwitchFailed.title', { to: backup.name }),
              description: t('notice.accountAutoSwitchFailed.description', {
                from: fromName,
                to: backup.name,
                detail: detail || t('notice.turnFailed'),
              }),
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        this.core.persist(live)
        this.core.touch(sessionId)
      }
      if (error instanceof HostError) throw error
      throw new HostError(
        'agent_error',
        t('notice.accountAutoSwitchFailed.description', {
          from: fromName,
          to: backup.name,
          detail: detail || t('notice.turnFailed'),
        }),
      )
    } finally {
      if (live.handoff === activeHandoff.token) live.handoff = null
      if (this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  /** Whether a session may change accounts before its next message: idle, with nothing under way. */
  private mayPreSendSwitch(live: Live): boolean {
    const { status } = live.thread.session
    return (
      !this.core.stopped &&
      this.deps.settings().autoSwitchAccountOnLimit === true &&
      !this.autoSwitchingLimit.has(live.id) &&
      this.parts.switching.isLiveCurrent(live.id, live) &&
      !live.closing &&
      !live.removing &&
      !live.turn &&
      !live.opening &&
      !this.parts.switching.hasActiveTransition(live) &&
      !this.parts.switching.isTeardownPending(live.id) &&
      this.parts.compact.blockingWaitingCount(live) === 0 &&
      (canSend(status) || status === 'auth_required' || status === 'failed')
    )
  }

  /** Whether a plugin is to be asked about the message that is next in the queue. */
  routesNext(live: Live): boolean {
    return (
      live.record.origin === 'user' &&
      this.parts.pluginRouting.due(live.id) &&
      this.mayPreSendSwitch(live)
    )
  }

  /** The account a plugin chose for the session's next turn, among the ones that may stand in. */
  private async routeLive(live: Live): Promise<RoutedAccount | null> {
    const { record } = live
    const { config, heldOutside } = live.thread.session
    if (record.origin !== 'user' || !this.deps.agents.has(record.agentId)) return null
    const known = config.length > 0 ? config : this.deps.options?.get(record.agentId)?.config
    const model = this.parts.turns.modelOptionOf(known ?? [], record.model)
    return this.parts.pluginRouting.choose(
      this.parts.summaries.summary(live.id),
      { agentId: record.agentId, model: typeof model?.value === 'string' ? model.value : null },
      this.standInAccounts(record, known, heldOutside === true),
    )
  }

  /** Says in the thread which plugin sent the turn to another account, and why. */
  emitRouteNotice(live: Live, to: SelectedLimitBackupAccount, route: PluginRoute): void {
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.pluginRouted', { plugin: route.plugin, to: to.name }),
          description: route.reason,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Performs pre-send backup switching for a queued prompt before draining the session queue. */
  async runPreSendSwitchAndDrainQueue(live: Live, chosen: boolean): Promise<void> {
    try {
      const routing = this.routesNext(live)
      const switched = await this.tryPreSendAutoSwitch(live)
      if ((switched || routing) && this.parts.switching.isLiveCurrent(live.id, live)) {
        this.parts.queue.drainQueue(live, chosen)
      }
    } catch {
      // Error notice and diagnostic log were already emitted by tryPreSendAutoSwitch.
    }
  }

  /** Appends a transparent info notice in the thread explaining an automatic account switch. */
  emitAccountAutoSwitchNotice(
    live: Live,
    fromName: string,
    backup: SelectedLimitBackupAccount,
    info: {
      reason: PreSendAccountSwitchReason
      limit: LastTurnLimit | null
      preSend?: boolean
    },
  ): void {
    const limitLabel = info.limit ? formatLimitWindowName(info.limit) : ''
    let description: string
    if (info.reason === 'disabled') {
      description = t('notice.limitAutoSwitched.descriptionDisabled', {
        from: fromName,
        to: backup.name,
        model: backup.modelName,
      })
    } else if (info.reason === 'revoked') {
      description = t('notice.limitAutoSwitched.descriptionRevoked', {
        from: fromName,
        to: backup.name,
        model: backup.modelName,
      })
    } else if (info.preSend) {
      description = limitLabel
        ? t('notice.limitAutoSwitched.descriptionPreSendLimit', {
            from: fromName,
            to: backup.name,
            limit: limitLabel,
            model: backup.modelName,
          })
        : t('notice.limitAutoSwitched.descriptionPreSendNoLimit', {
            from: fromName,
            to: backup.name,
            model: backup.modelName,
          })
    } else {
      description = limitLabel
        ? t('notice.limitAutoSwitched.description', {
            from: fromName,
            to: backup.name,
            limit: limitLabel,
            model: backup.modelName,
          })
        : t('notice.limitAutoSwitched.descriptionNoLimit', {
            from: fromName,
            to: backup.name,
            model: backup.modelName,
          })
    }
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.limitAutoSwitched.title', { to: backup.name }),
          description,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /**
   * Executes an automatic same-harness, same-model backup handoff immediately after `failTurn`
   * hit a plan limit or disabled/revoked account failure. Falls back cleanly without looping on
   * error.
   */
  async runInlineAutoSwitchOnLimit(
    live: Live,
    backup: SelectedLimitBackupAccount,
    ctx: {
      turn: Turn
      canReplayDirect: boolean
      reason: PreSendAccountSwitchReason
      limit: LastTurnLimit | null
      mapped: { message: string; detail?: string }
      cutNotice: { title: string; description?: string; cause: 'agent_stopped' } | null
      authRequired?: boolean
    },
  ): Promise<void> {
    const sessionId = live.id
    if (this.autoSwitchingLimit.has(sessionId)) return
    const fromAgentId = live.record.agentId
    const fromName = this.deps.agents.name(fromAgentId)
    this.autoSwitchingLimit.add(sessionId)
    const chain = this.limitRelayChain.get(sessionId) ?? new Set<AgentId>()
    chain.add(fromAgentId)
    chain.add(backup.agentId)
    this.limitRelayChain.set(sessionId, chain)
    let handedOver = false
    let activeHandoff: { token: symbol; generation: number } | null = null
    try {
      if (
        this.core.stopped ||
        live.closing ||
        live.removing ||
        this.core.live.get(sessionId) !== live ||
        live.turn ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId) ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        this.deps.settings().autoSwitchAccountOnLimit !== true ||
        !this.deps.agents.has(backup.agentId) ||
        this.deps.agents.isDisabled?.(backup.agentId) === true
      ) {
        throw new Error('auto-switch preconditions no longer met')
      }
      activeHandoff = this.parts.switching.beginHandoff(live)
      if (live.record.rewound) {
        await this.parts.rewind.applyRewind(live)
        if (
          !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
        ) {
          throw new Error('auto-switch preconditions no longer met')
        }
      }
      this.emitAccountAutoSwitchNotice(live, fromName, backup, {
        reason: ctx.reason,
        limit: ctx.limit,
      })
      await this.parts.switching.handOver(
        live,
        backup.agentId,
        backup.options,
        false,
        null,
        activeHandoff,
      )
      if (
        !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
      ) {
        throw new Error('auto-switch preconditions no longer met')
      }
      this.parts.botSessions.applyBotChatLevelToTakeover(live)
      live.failure = null
      handedOver = true
      if (!this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
        return
      if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
      live.used = true
      delete live.record.cancelledLimit
      if (ctx.canReplayDirect && ctx.turn.entryId !== null) {
        this.parts.turns.startTurn(
          live,
          ctx.turn.content,
          this.core.now(),
          ctx.turn.entryId,
          ctx.turn.portId,
          ctx.turn.interSession,
        )
      } else {
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          ctx.turn.portId ?? undefined,
          undefined,
          undefined,
          true,
        )
      }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Auto-switch backup handoff for session ${sessionId} (${fromAgentId} -> ${backup.agentId}) fell back: ${(error as Error).message}`,
      )
      if (!handedOver && !live.closing && this.core.live.get(sessionId) === live && !live.turn) {
        const handoffDetail = sanitizeModelRetryError((error as Error)?.message ?? String(error))
        const noticeDetails = ctx.authRequired
          ? {
              title: t('notice.signInNeeded', { agent: fromName }),
              description: handoffDetail
                ? `${ctx.mapped.message}\n${t('notice.accountAutoSwitchFailed.description', { from: fromName, to: backup.name, detail: handoffDetail })}`
                : ctx.mapped.message,
            }
          : (ctx.cutNotice ?? {
              title: t('notice.turnFailed'),
              description: ctx.mapped.message,
              ...(ctx.turn.byAgent ? {} : { cause: 'turn_failed' as const }),
            })
        const fallbackNoticeId = this.core.nextId(live)
        if (ctx.authRequired) live.signInNotices.push(fallbackNoticeId)
        this.core.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: fallbackNoticeId,
              severity: 'error',
              ...noticeDetails,
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        if (ctx.authRequired) {
          live.failure = ctx.turn.byAgent
            ? null
            : {
                action: 'prompt',
                content: ctx.turn.content,
                entryId: ctx.turn.entryId,
                ...(ctx.turn.interSession ? { interSession: ctx.turn.interSession } : {}),
              }
          this.core.update(live, {
            status: 'auth_required',
            turnStartedAt: null,
            turnStartUsed: null,
            updatedAt: this.core.now(),
          })
        } else {
          this.planContinue(live.record)
        }
        this.parts.queue.pauseQueue(live)
        this.parts.activity.cancelInterSessionTimer(live)
        this.core.persist(live)
        this.core.touch(live.id)
        if (!ctx.authRequired && ctx.canReplayDirect) this.parts.turns.giveBack(live, ctx.turn)
        const runError = ctx.cutNotice
          ? {
              message: ctx.cutNotice.title,
              ...(ctx.cutNotice.description ? { detail: ctx.cutNotice.description } : {}),
            }
          : ctx.mapped
        const stepError =
          'detail' in runError && runError.detail
            ? `${runError.message}: ${runError.detail}`
            : runError.message
        const routineTurn =
          this.parts.reports.reportRun(live, {
            stopReason: null,
            error: runError,
            usage: null,
            turn: ctx.turn,
          }) || this.parts.reports.reportStep(live, ctx.turn, false, stepError)
        this.parts.reports.resolveAutoFixTurn(live.id, { ok: false, error: runError.message })
        if (!routineTurn) {
          this.deps.events.attention(
            live.id,
            'error',
            this.core.titleOf(live),
            ctx.cutNotice?.description ?? ctx.cutNotice?.title ?? ctx.mapped.message,
          )
        }
      }
    } finally {
      if (activeHandoff && live.handoff === activeHandoff.token) live.handoff = null
      if (this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  /**
   * Executes an automatic backup handoff when a plan limit or disabled/revoked failure is
   * confirmed after `failTurn` already settled (via `turnLimited` or `failConnect`). Falls back
   * cleanly without looping on any error.
   */
  async runDelayedAutoSwitchOnLimit(
    sessionId: string,
    backup: SelectedLimitBackupAccount,
    info: { reason: PreSendAccountSwitchReason; limit: LastTurnLimit | null },
  ): Promise<void> {
    if (this.autoSwitchingLimit.has(sessionId)) return
    const initialRecord = this.core.records.get(sessionId)
    if (!initialRecord) return
    const fromAgentId = initialRecord.agentId
    const fromName = this.deps.agents.name(fromAgentId)
    this.autoSwitchingLimit.add(sessionId)
    const chain = this.limitRelayChain.get(sessionId) ?? new Set<AgentId>()
    chain.add(fromAgentId)
    chain.add(backup.agentId)
    this.limitRelayChain.set(sessionId, chain)
    let handedOver = false
    let handoffLive: Live | null = null
    let activeHandoff: { token: symbol; generation: number } | null = null
    try {
      const live = this.core.live.get(sessionId) ?? (await this.parts.release.revive(sessionId))
      if (
        this.core.stopped ||
        live.closing ||
        live.removing ||
        this.core.live.get(sessionId) !== live ||
        live.turn ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId) ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        (info.reason === 'limit' && live.record.lastTurn?.reason !== 'limit') ||
        this.deps.settings().autoSwitchAccountOnLimit !== true ||
        !this.deps.agents.has(backup.agentId) ||
        this.deps.agents.isDisabled?.(backup.agentId) === true
      ) {
        throw new Error('delayed auto-switch preconditions no longer met')
      }
      const status = live.thread.session.status
      if (!canSend(status) && status !== 'failed' && status !== 'auth_required') {
        throw new Error(`session status ${status} cannot auto-switch`)
      }
      const failed = canSend(status) ? retryableTurn(live.thread) : null
      const failedAfterEnd = failed ? failedAfterTurnEnd(live.thread, failed) : false
      const prevFailure = live.failure
      const hadNoAgentOutput = failed
        ? agentAddedNothing(live.thread, failed.prompt.id)
        : prevFailure?.action === 'prompt'
          ? agentAddedNothing(live.thread, prevFailure.entryId)
          : false
      const isInterSession: false | InterSessionKind = failed
        ? this.parts.interSession.interSessionKindOfEntry(live.thread, failed.prompt)
        : prevFailure?.action === 'prompt'
          ? (prevFailure.interSession ?? false)
          : false

      handoffLive = live
      activeHandoff = this.parts.switching.beginHandoff(live)
      if (live.record.rewound) {
        await this.parts.rewind.applyRewind(live)
        if (
          !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
        ) {
          throw new Error('delayed auto-switch preconditions no longer met')
        }
      }
      this.emitAccountAutoSwitchNotice(live, fromName, backup, info)
      await this.parts.switching.handOver(
        live,
        backup.agentId,
        backup.options,
        false,
        null,
        activeHandoff,
      )
      if (
        !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
      ) {
        throw new Error('delayed auto-switch preconditions no longer met')
      }
      this.parts.botSessions.applyBotChatLevelToTakeover(live)
      live.failure = null
      handedOver = true
      if (!this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
        return
      if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
      live.used = true
      delete live.record.cancelledLimit
      if (failed && hadNoAgentOutput && !failedAfterEnd) {
        this.parts.turns.startTurn(
          live,
          failed.prompt.content,
          this.core.now(),
          failed.prompt.id,
          null,
          isInterSession,
        )
      } else if (prevFailure?.action === 'prompt' && hadNoAgentOutput) {
        this.parts.turns.startTurn(
          live,
          prevFailure.content,
          this.core.now(),
          prevFailure.entryId,
          null,
          isInterSession,
        )
      } else {
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          undefined,
          undefined,
          undefined,
          true,
        )
      }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Delayed auto-switch backup handoff for session ${sessionId} (${fromAgentId} -> ${backup.agentId}) fell back: ${(error as Error).message}`,
      )
      if (!handedOver) {
        const live = this.core.live.get(sessionId)
        const record = live?.record ?? this.core.records.get(sessionId)
        if (record && record.lastTurn?.reason === 'limit') {
          this.planContinue(record)
          if (live) this.core.persist(live)
          else this.core.saveIndex(sessionId)
          this.core.touch(sessionId)
          this.tellStepLimit(record)
        }
      }
    } finally {
      if (handoffLive && activeHandoff && handoffLive.handoff === activeHandoff.token) {
        handoffLive.handoff = null
      }
      if (handoffLive && this.parts.switching.isLiveCurrent(sessionId, handoffLive)) {
        this.parts.release.refreshRelease(handoffLive)
        this.parts.switching.resumeDeferredDispatch(handoffLive)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  /**
   * Plans to carry the session on when the window that stopped its last turn resets, unless the
   * user turned that off, the window gives no reset, the session is a subagent's, or the planned
   * wake-up is already guaranteed to trigger a cold-cache pause.
   */
  planContinue(record: SessionRecord): void {
    const turn = record.lastTurn
    if (turn?.reason !== 'limit' || !turn.limit?.resetsAt) return
    const currentWindow: CancelledLimitWindow = {
      window: turn.limit.window,
      resetsAt: turn.limit.resetsAt,
    }
    if (record.cancelledLimit) {
      if (sameLimitWindow(record.cancelledLimit, currentWindow)) {
        // 同一限额窗口已被用户主动取消自动继续：保持 continuesAt: null，不重新排期。
        if (record.origin !== 'subagent' && !this.core.isArchived(record)) {
          turn.continuesAt = null
          delete turn.continuePaused
        }
        this.clearContinue(record.id)
        return
      }
      // 限额窗口已变更（进入新周期或切换到其他窗口）：清除旧取消态，按常规流程评估自动继续。
      delete record.cancelledLimit
    }
    if (
      record.origin === 'subagent' ||
      this.core.isArchived(record) ||
      (record.origin === 'bot_work' && this.deps.botWorkSuperseded?.(record.id))
    ) {
      if (record.origin === 'bot_work') {
        turn.continuesAt = null
        delete turn.continuePaused
        this.clearContinue(record.id)
      }
      return
    }
    if (!this.deps.settings().continueAfterLimit) return
    const live = this.core.live.get(record.id)
    const plannedWakeAt = Math.max(turn.limit.resetsAt + CONTINUE_AFTER_RESET_MS, this.core.now())
    const coldCacheTokens = this.coldCachePauseTokens(
      record,
      turn.endedAt,
      live?.thread.session.usage,
      plannedWakeAt,
      live?.thread.session.context?.breakdown?.used,
    )
    if (coldCacheTokens !== null) {
      turn.continuesAt = null
      turn.continuePaused = { reason: 'cold_cache', contextTokens: coldCacheTokens }
      this.clearContinueTimer(record.id)
      this.continueRetries.delete(record.id)
      return
    }
    delete turn.continuePaused
    turn.continuesAt = turn.limit.resetsAt
    this.continueRetries.delete(record.id)
    this.scheduleContinue(record.id, turn.limit.resetsAt + CONTINUE_AFTER_RESET_MS)
  }

  scheduleContinue(sessionId: string, at: number): void {
    this.clearContinueTimer(sessionId)
    if (this.core.stopped) return
    const record = this.core.records.get(sessionId)
    const scheduledAt = record ? this.staggerContinueAt(sessionId, record.agentId, at) : at
    const delay = Math.min(Math.max(scheduledAt - this.core.now(), 0), 2 ** 31 - 1)
    const timer = setTimeout(() => {
      this.continues.delete(sessionId)
      this.continueDue.delete(sessionId)
      void this.continueSession(sessionId)
    }, delay)
    timer.unref?.()
    this.continues.set(sessionId, timer)
    this.continueDue.set(sessionId, scheduledAt)
  }

  /**
   * Staggers continuation wake-ups for sessions sharing the same `agentId` so multiple waiting
   * sessions never cold-start simultaneously at the exact quota reset second.
   */
  private staggerContinueAt(sessionId: string, agentId: AgentId, baseAt: number): number {
    const existing: number[] = []
    for (const [otherId, dueAt] of this.continueDue) {
      if (otherId === sessionId) continue
      if (this.core.records.get(otherId)?.agentId === agentId) existing.push(dueAt)
    }
    if (existing.length === 0) return baseAt
    existing.sort((a, b) => a - b)
    let candidate = Math.max(baseAt, this.core.now())
    for (const otherDue of existing) {
      if (
        candidate >= otherDue - CONTINUE_STAGGER_MS &&
        candidate < otherDue + CONTINUE_STAGGER_MS
      ) {
        candidate = otherDue + CONTINUE_STAGGER_MS
      }
    }
    return candidate
  }

  /**
   * Returns the session's context token count when automatic continuation at `at` would hit an
   * expired prompt cache (idle at least `CONTINUE_COLD_CACHE_IDLE_MS` and past any known cache TTL)
   * on a heavy context (`>= CONTINUE_COLD_CACHE_MIN_CONTEXT_TOKENS`), or `null` when automatic
   * continuation can proceed without a cold-cache rewrite.
   */
  private coldCachePauseTokens(
    record: Pick<SessionRecord, 'cache'>,
    lastTurnEndedAt: number,
    usage: SessionView['usage'] | null | undefined,
    at: number,
    breakdownUsed?: number | null,
  ): number | null {
    const usedFromUsage = knownUsed(usage)
    const contextUsed =
      usedFromUsage !== null && usedFromUsage > 0
        ? usedFromUsage
        : usage?.pending !== true && typeof breakdownUsed === 'number' && breakdownUsed > 0
          ? breakdownUsed
          : 0
    if (contextUsed < CONTINUE_COLD_CACHE_MIN_CONTEXT_TOKENS) return null
    const idleMs = at - lastTurnEndedAt
    if (idleMs < CONTINUE_COLD_CACHE_IDLE_MS) return null
    const cache = usage?.cache ?? record.cache ?? null
    if (
      cache &&
      typeof cache.ttl === 'number' &&
      cache.ttl > 0 &&
      at < cache.lastRequestAt + cache.ttl
    ) {
      return null
    }
    return Math.round(contextUsed)
  }

  /**
   * Clears a session's planned continuation and how often it was tried, as something else takes
   * over. What the last turn's record says of it stays; `dropContinue` changes that too.
   */
  clearContinue(sessionId: string): void {
    this.clearContinueTimer(sessionId)
    this.continueRetries.delete(sessionId)
  }

  /** The accounts tried so far count no more: the next limit may switch to any of them. */
  endRelayChain(sessionId: string): void {
    this.limitRelayChain.delete(sessionId)
  }

  forget(sessionId: string): void {
    this.clearContinue(sessionId)
    this.limitRelayChain.delete(sessionId)
    this.autoSwitchingLimit.delete(sessionId)
    this.nonLimitFailedTurns.delete(sessionId)
  }

  shutdown(): void {
    for (const timer of this.continues.values()) clearTimeout(timer)
    this.continues.clear()
    this.continueDue.clear()
    this.continueRetries.clear()
  }

  clearContinueTimer(sessionId: string): void {
    const timer = this.continues.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.continues.delete(sessionId)
    }
    this.continueDue.delete(sessionId)
  }

  /**
   * Carries a session on once the window that stopped its last turn has reset. A window that still
   * holds the model, such as the weekly one behind the 5-hour one, is waited for instead.
   */
  private async continueSession(sessionId: string): Promise<void> {
    const record = this.core.records.get(sessionId)
    const turn = record?.lastTurn
    if (!record || turn?.reason !== 'limit' || typeof turn.continuesAt !== 'number') return
    if (
      !this.deps.settings().continueAfterLimit ||
      this.core.isArchived(record) ||
      (record.origin === 'bot_work' && this.deps.botWorkSuperseded?.(sessionId))
    ) {
      this.dropContinue(sessionId)
      return
    }
    const { agentId } = record
    if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled(agentId)) {
      this.dropContinue(sessionId)
      return
    }
    // Reading the limits costs no model call, and the reading decides whether it can run now.
    await this.deps.agents.refreshLimits(agentId).catch(() => {})
    if (!this.deps.agents.has(agentId)) return
    const page = await this.parts.checkpoints.readPage(record, (store) =>
      store.page(sessionId, null, null, 'refs'),
    )
    const model = this.parts.turns.modelOptionOf(page?.session.config ?? [], record.model)
    const agentStatus = this.deps.agents.status(agentId)
    const held = reachedLimit(agentStatus, model, this.core.now())
    if (held) {
      if (held.resetsAt !== null && held.resetsAt > this.core.now()) {
        this.setContinue(sessionId, held.resetsAt, {
          usage: page?.session.usage ?? null,
          limit: lastTurnLimit(agentStatus, held),
        })
        return
      }
      // The reset has passed but the reading has not caught up with it; look again shortly.
      const tried = (this.continueRetries.get(sessionId) ?? 0) + 1
      if (tried <= CONTINUE_RETRIES) {
        this.continueRetries.set(sessionId, tried)
        this.scheduleContinue(sessionId, this.core.now() + CONTINUE_RETRY_MS)
        return
      }
      this.dropContinue(sessionId)
      return
    }
    let live: Live
    try {
      live = await this.parts.release.revive(sessionId)
    } catch {
      this.dropContinue(sessionId)
      return
    }
    const current = live.record.lastTurn
    if (current?.reason !== 'limit' || current.continuesAt !== turn.continuesAt) return
    if (live.record.origin === 'bot_work' && this.deps.botWorkSuperseded?.(sessionId)) {
      this.dropContinue(sessionId)
      return
    }
    const { status, queue, queuePaused } = live.thread.session
    if (!canSend(status)) {
      this.dropContinue(sessionId)
      return
    }
    const usage = live.thread.session.usage ?? page?.session.usage ?? null
    const coldCacheTokens = this.coldCachePauseTokens(
      live.record,
      current.endedAt,
      usage,
      this.core.now(),
      live.thread.session.context?.breakdown?.used,
    )
    if (coldCacheTokens !== null) {
      const contextK = `${Math.round(coldCacheTokens / 1_000)}k`
      if (queue.length > 0 && !queuePaused) {
        this.core.update(live, { queuePaused: true })
      }
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.core.nextId(live),
            severity: 'warning',
            title: t('notice.continueColdCachePaused.title'),
            description: t('notice.continueColdCachePaused.description', { tokens: contextK }),
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      this.dropContinue(sessionId, { reason: 'cold_cache', contextTokens: coldCacheTokens })
      if (!this.parts.viewers.inFrontForUnread(live.id, live.sender)) {
        this.parts.removal.markUnread(live.id, true)
      }
      return
    }
    // What waited in the queue goes first, such as what the user typed during the wait.
    if (queue.length > 0) {
      if (queuePaused) this.core.update(live, { queuePaused: false })
      this.parts.queue.drainQueue(live)
      if (live.turn) return
    }
    try {
      // Dropped when the user carried the session on meanwhile, so it does not go twice.
      await this.parts.create.sendFromKettu(sessionId, CONTINUE_PROMPT, () => {
        const last = this.core.records.get(sessionId)?.lastTurn
        return last?.reason === 'limit' && last.endedAt === current.endedAt
      })
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not carry session ${sessionId} on: ${(error as Error).message}`,
      )
      this.dropContinue(sessionId)
    }
  }

  /**
   * Moves a session's continuation to a window that resets later, or pauses it immediately when
   * the new reset time is already guaranteed to trigger a cold-cache rewrite.
   */
  private setContinue(
    sessionId: string,
    resetsAt: number,
    options: { usage?: SessionView['usage'] | null; limit?: LastTurnLimit } = {},
  ): void {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record?.lastTurn || record.lastTurn.reason !== 'limit') return
    const nextLimit =
      options.limit ?? (record.lastTurn.limit ? { ...record.lastTurn.limit, resetsAt } : undefined)
    const usage = live?.thread.session.usage ?? options.usage ?? null
    const plannedWakeAt = Math.max(resetsAt + CONTINUE_AFTER_RESET_MS, this.core.now())
    const coldCacheTokens = this.coldCachePauseTokens(
      record,
      record.lastTurn.endedAt,
      usage,
      plannedWakeAt,
      live?.thread.session.context?.breakdown?.used,
    )
    if (coldCacheTokens !== null) {
      this.clearContinueTimer(sessionId)
      this.continueRetries.delete(sessionId)
      record.lastTurn = {
        ...record.lastTurn,
        ...(nextLimit ? { limit: nextLimit } : {}),
        continuesAt: null,
        continuePaused: { reason: 'cold_cache', contextTokens: coldCacheTokens },
      }
      if (live) this.core.persist(live)
      else this.core.saveIndex(sessionId)
      this.core.touch(sessionId)
      this.tellStepLimit(record)
      return
    }
    const nextLastTurn: LastTurn = {
      ...record.lastTurn,
      ...(nextLimit ? { limit: nextLimit } : {}),
      continuesAt: resetsAt,
    }
    delete nextLastTurn.continuePaused
    record.lastTurn = nextLastTurn
    if (live) this.core.persist(live)
    else this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    this.continueRetries.delete(sessionId)
    this.scheduleContinue(sessionId, resetsAt + CONTINUE_AFTER_RESET_MS)
    this.tellStepLimit(record)
  }

  /**
   * Stops a session's continuation, leaving the last turn's ending as it was: clients show that
   * it will not carry on by itself.
   */
  dropContinue(sessionId: string, continuePaused?: ContinuePausedInfo): void {
    this.clearContinue(sessionId)
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record?.lastTurn || (record.lastTurn.continuesAt == null && !continuePaused)) return
    const nextLastTurn: LastTurn = {
      ...record.lastTurn,
      continuesAt: null,
    }
    if (continuePaused) nextLastTurn.continuePaused = continuePaused
    else delete nextLastTurn.continuePaused
    record.lastTurn = nextLastTurn
    if (live) this.core.persist(live)
    else this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    this.tellStepLimit(record)
  }

  /** Drops the continuation planned for a session, as its Don't continue line asks. */
  async cancelContinue(sessionId: string): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (record) {
      // 记录用户主动取消自动继续的限额窗口签名；若点击瞬间恰逢后台唤醒回合刚清掉 lastTurn，则从 priorLimit 兜底捕获。
      const cancelled =
        limitWindowOf(record.lastTurn) ??
        (live?.turn?.byAgent && typeof live.turn.priorLimit?.resetsAt === 'number'
          ? {
              window: live.turn.priorLimit.window,
              resetsAt: live.turn.priorLimit.resetsAt,
            }
          : null)
      const needsRecord =
        cancelled !== null &&
        (!record.cancelledLimit || !sameLimitWindow(record.cancelledLimit, cancelled))
      if (needsRecord) record.cancelledLimit = cancelled
      const hadPlanned = record.lastTurn?.continuesAt != null
      this.dropContinue(sessionId)
      if (needsRecord && !hadPlanned) {
        if (live) this.core.persist(live)
        else this.core.saveIndex(sessionId)
      }
      return
    }
    this.dropContinue(sessionId)
  }

  /** The setting that carries sessions on was turned off: none waits to continue any more. */
  continueSettingChanged(on: boolean): void {
    if (on) return
    let changed = false
    for (const record of this.core.records.values()) {
      if (record.lastTurn?.continuesAt == null) continue
      record.lastTurn = { ...record.lastTurn, continuesAt: null }
      this.clearContinue(record.id)
      const live = this.core.live.get(record.id)
      if (live) this.core.persist(live)
      else changed = true
      this.core.touch(record.id)
      this.tellStepLimit(record)
    }
    if (changed) this.core.saveIndex()
  }

  /** Tells the task engine how a step session's last turn stands against a plan limit now. */
  tellStepLimit(record: SessionRecord): void {
    if (record.origin !== 'task') return
    this.deps.task?.current?.turnLimit(record.id, stepLimit(record))
  }
}
