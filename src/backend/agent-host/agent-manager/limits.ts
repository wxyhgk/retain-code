// Plan limits: when they are read, the backoff after a failed read, and what the windows are shown.

import { mkdir } from 'node:fs/promises'
import type { LimitsErrorAction, PlanLimit } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { antigravityLimitsErrorAction } from '../antigravity/antigravity-usage'
import { pruneStaleCodexSpendLimits } from '../codex/account'
import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { hasContextReport, limitsReport, type LimitsReport, runReport } from '../turns/reports'
import {
  allowedLimit,
  coverWithExtraUsage,
  endExtraUsage,
  mergeReadLimits,
} from '../session-updates'
import { ANTIGRAVITY_PLAN_SIGN_INS } from '../vendor-usage/antigravity'
import type { VendorUsage } from '../vendor-usage/common'
import { storedSignInReader } from '../vendor-usage/readers'
import { agentError } from './agent-error'
import type { AgentManagerDeps, AgentRuntime, CachedAgentUsageSnapshot } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { hasEmptyAgyModelTable } from '../acp/agy-model'
import { accountModelsMayHaveChanged } from './account-changes'
import {
  antigravityQuotaGroupsChanged,
  antigravityQuotaGroupsShrank,
  antigravityQuotaSignature,
} from '../vendor-usage/antigravity'
import { isIncludedPlanLimit, isExhaustedPlanLimit } from '../codex/account'
import type { ConfigOption } from '@shared/thread'
import { limitsForModel } from '@shared/plan-limits'
import { rememberedJson } from './remembered'

/**
 * The agent's models go through a gateway, which has no plan: a sign-in it keeps, such as Codex's
 * ChatGPT one under a provider of the user's own, still answers for a plan that holds nothing back.
 */
export function throughGateway(slot: Slot): boolean {
  return slot.account?.kind === 'gateway'
}

/** Codex only exposes rate limits for ChatGPT subscriptions, never for API-key accounts. */
export function codexWithoutChatGptAuth(slot: Slot): boolean {
  return slot.def.id === 'codex' && slot.account?.kind === 'api_key'
}

/** Claude Code 仅官方订阅账号拥有套餐配额；自定义网关、API key 和第三方云服务商均无套餐配额。 */
export function claudeWithoutSubscription(slot: Slot): boolean {
  return (
    slot.def.id === 'claude-code' &&
    slot.account !== null &&
    slot.account.kind !== 'account' &&
    slot.account.kind !== 'none'
  )
}

/** Whether a limits-read error reflects an auth mode that cannot read plan limits until auth changes. */
function isPermanentLimitsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /chatgpt authentication required/i.test(message)
}

/** 存在已过期窗口时的短防抖间隔（10 秒），避免重置时间已过却仍被 60 秒常规冷却拦截。 */
export const EXPIRED_LIMITS_DEBOUNCE_MS = 10_000

/** 瞬时读取失败时的指数退避起步上限（1 分钟），避免单次超时直接锁死 5 分钟。 */
const LIMITS_BACKOFF_BASE_CAP_MS = 60_000

/** 瞬时读取失败时的指数退避最大上限（15 分钟），防止偶发波动长期卡在旧缓存上。 */
const LIMITS_BACKOFF_MAX_MS = 15 * 60_000

/** 空闲 Antigravity 账号已有配额缓存时的最大陈旧阈值（15 分钟），超时后由后台定时自动补刷。 */
const IDLE_ANTIGRAVITY_STALE_MS = 15 * 60_000

/** Maps a failed request to the agent to the port error the renderer acts on. */
function sameLimitsErrorAction(a: LimitsErrorAction | null, b: LimitsErrorAction | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.kind === b.kind && a.url === b.url && a.learnMoreUrl === b.learnMoreUrl
}

function limitsErrorActionOf(error: unknown): LimitsErrorAction | null {
  const direct = antigravityLimitsErrorAction(error)
  if (direct) return direct
  if (error instanceof HostError && error.data && typeof error.data === 'object') {
    const candidate = (error.data as { limitsErrorAction?: unknown }).limitsErrorAction
    if (
      candidate &&
      typeof candidate === 'object' &&
      (candidate as { kind?: unknown }).kind === 'verify-account'
    ) {
      return candidate as LimitsErrorAction
    }
  }
  return null
}

export class AgentLimits {
  private limitsTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'diagnostics' | 'hasUsableBoundProvider' | 'isOfficialDisabled' | 'reportsDir'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'antigravity'
      | 'detection'
      | 'launch'
      | 'limitReads'
      | 'options'
      | 'providers'
      | 'signIn'
      | 'status'
    >,
  ) {}

  /** Stops the background reads at quit. */
  shutdown(): void {
    if (this.limitsTimer) clearInterval(this.limitsTimer)
    this.limitsTimer = null
  }

  /**
   * Keeps the plan limits current while agents are in use, since rate-limit events rarely carry
   * the used share: only agents already running with a live session, so none starts or stays up
   * for it.
   */
  startLimitReads(): void {
    if (this.limitsTimer || this.core.stopped) return
    this.limitsTimer = setInterval(() => {
      const now = Date.now()
      const activeCount = this.core.hooks.activeSessions ?? this.core.hooks.liveSessions
      for (const slot of this.core.slots.values()) {
        const hasActive = !!slot.runtime && activeCount(slot.id) > 0
        const expired = this.hasExpiredLimits(slot, now)
        // 空闲 Antigravity 账号使用一次性子进程读取，不会拉起常驻进程；已有配额缓存一旦过期或陈旧即自动补刷。
        const idleAntigravityDue =
          !hasActive &&
          slot.def.id === 'antigravity' &&
          slot.limits.size > 0 &&
          this.parts.antigravity.canReadAntigravityInBackground(slot) &&
          (expired || now - slot.limitsReadAt >= IDLE_ANTIGRAVITY_STALE_MS)
        if (!hasActive && !idleAntigravityDue) continue
        if (
          slot.signIn === 'required' ||
          this.deps.isOfficialDisabled?.(slot.id) === true ||
          throughGateway(slot) ||
          this.parts.antigravity.antigravityHasNoPlan(slot) ||
          claudeWithoutSubscription(slot) ||
          codexWithoutChatGptAuth(slot) ||
          slot.limitsUnsupported ||
          this.isLimitsInBackoff(slot, now, expired)
        ) {
          continue
        }
        if (this.parts.antigravity.shouldDeferAntigravityUsage(slot)) {
          this.parts.antigravity.deferAntigravityLimits(slot)
          continue
        }
        this.refreshLimits(slot.id).catch((error: unknown) => {
          const message = (error as Error).message
          this.deps.diagnostics.log('warn', `${slot.name}: the plan limits read failed: ${message}`)
        })
      }
    }, this.core.timings.limitsBackgroundMs)
    this.limitsTimer.unref?.()
  }

  isOfficialDisabled(agentId: AgentId): boolean {
    return this.deps.isOfficialDisabled?.(agentId) === true
  }

  /** Whether the agent can run through a model provider the user bound to it. */
  hasUsableBoundProvider(agentId: AgentId): boolean {
    return this.deps.hasUsableBoundProvider?.(agentId) === true
  }

  /** Re-emits agent statuses whose bound Model API provider availability changed. */
  refreshProviderStates(agentId?: AgentId): void {
    const targets =
      agentId !== undefined ? [this.core.slots.get(agentId)] : [...this.core.slots.values()]
    for (const slot of targets) {
      if (!slot) continue
      if (JSON.stringify(this.parts.status.status(slot.id)) !== slot.lastStatus) {
        this.parts.status.emit(slot)
      }
    }
  }

  private clearOfficialLimits(slot: Slot): void {
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.resetLimitsBackoff(slot)
    this.clearLimitsError(slot)
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    slot.balances = []
    if (slot.def.id === 'deepseek') {
      slot.balance = null
      slot.balanceReadAt = 0
      slot.balanceRoute = null
    }
    if (slot.def.id === 'opencode') {
      slot.providersReadAt = 0
      slot.providersNextReadAt = 0
      slot.providersError = null
      slot.providers = slot.providers.map((provider) =>
        provider.usage !== null ? { ...provider, usage: null } : provider,
      )
    }
    if (slot.resetsRetry) {
      clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
    slot.resets = null
    slot.resetsError = null
    slot.resetsReadAt = 0
    this.resetCodexCreditsTracking(slot)
  }

  /** Clears cached official plan limits when disabled and refreshes emitted agent status. */
  officialDisabledChanged(agentId: AgentId, disabled: boolean): void {
    const slot = this.core.slots.get(agentId)
    if (!slot) return
    if (disabled) {
      this.clearOfficialLimits(slot)
      if (
        JSON.stringify(this.parts.status.status(slot.id)) !== slot.lastStatus ||
        rememberedJson(slot, true) !== slot.remembered
      ) {
        this.parts.status.emit(slot)
      }
      return
    }
    if (JSON.stringify(this.parts.status.status(slot.id)) !== slot.lastStatus) {
      this.parts.status.emit(slot)
    }
  }

  /** The plan limits the agent reported last, one per window. */
  limitsOf(agentId: AgentId): PlanLimit[] {
    if (this.isOfficialDisabled(agentId)) return []
    return [...(this.core.slots.get(agentId)?.limits.values() ?? [])]
  }

  setLimit(agentId: AgentId, limit: PlanLimit): void {
    const slot = this.core.slots.get(agentId)
    if (!slot || throughGateway(slot) || this.isOfficialDisabled(agentId)) return
    const before = slot.limits.get(limit.window)
    // Claude Code often reports a window without its utilization; the use `/usage` read for the
    // same period still holds. `/usage` gives the reset to the minute, the events to the second.
    const samePeriod =
      before?.resetsAt != null &&
      limit.resetsAt !== null &&
      Math.abs(before.resetsAt - limit.resetsAt) < 60_000
    const keep = limit.usedPercent === null && before?.usedPercent != null && samePeriod
    let next = keep ? { ...limit, usedPercent: before.usedPercent } : limit
    const keepExtraUsage =
      before?.extraUsage === true &&
      !next.extraUsage &&
      next.state === 'reached' &&
      (before.resetsAt === null || before.resetsAt > next.observedAt) &&
      (samePeriod || before.resetsAt === null || limit.resetsAt === null)
    if (keepExtraUsage) next = { ...next, extraUsage: true }
    slot.limits.set(limit.window, next)
    if (slot.def.id === 'codex') {
      const current = [...slot.limits.values()]
      const pruned = pruneStaleCodexSpendLimits(current, {
        olderThanObservedAt: limit.observedAt,
      })
      if (pruned.length !== current.length) {
        slot.limits = new Map(pruned.map((item) => [item.window, item]))
      }
      this.syncCodexExhaustionReset(slot)
    }
    this.parts.status.emit(slot)
  }

  resetCodexCreditsTracking(slot: Slot): void {
    slot.codexCreditsState = 'unknown'
    slot.codexCreditsObservedAt = 0
    slot.codexWhamAllowedObserved = false
    slot.codexExtraUsageConfirmedByTurnAt = 0
    slot.codexTurnRefreshAt = 0
  }

  revokeCodexExtraUsage(slot: Slot, now: number): void {
    slot.codexExtraUsageConfirmedByTurnAt = 0
    let changed = false
    for (const [window, limit] of slot.limits) {
      if (!limit.extraUsage) continue
      const next = { ...limit, observedAt: Math.max(limit.observedAt, now) }
      delete next.extraUsage
      slot.limits.set(window, next)
      changed = true
    }
    if (changed) this.parts.status.emit(slot)
  }

  syncCodexExhaustionReset(slot: Slot): void {
    if (slot.def.id !== 'codex') return
    const anyExhausted = [...slot.limits.values()].some(
      (limit) => isIncludedPlanLimit(limit) && isExhaustedPlanLimit(limit),
    )
    if (!anyExhausted) {
      slot.codexWhamAllowedObserved = false
      slot.codexExtraUsageConfirmedByTurnAt = 0
    }
  }

  /**
   * Records a completed official Codex turn that produced output or consumed tokens.
   * When an included window governing the session's model is still marked exhausted and credits
   * were not freshly reported unavailable during this turn, marks that window covered by extra
   * usage and triggers a background quota refresh if credit availability has not been confirmed.
   */
  noteCodexTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    const slot = this.core.slots.get(agentId)
    if (
      !slot ||
      slot.def.id !== 'codex' ||
      throughGateway(slot) ||
      codexWithoutChatGptAuth(slot) ||
      this.isOfficialDisabled(agentId)
    ) {
      return
    }
    const now = details.now ?? Date.now()
    const matching = limitsForModel([...slot.limits.values()], details.model)
    const exhausted = matching.filter(
      (limit) =>
        isIncludedPlanLimit(limit) &&
        isExhaustedPlanLimit(limit) &&
        (limit.resetsAt === null || limit.resetsAt > now),
    )
    if (exhausted.length === 0) return

    const hasPositiveBalance = slot.balances.some((item) => item.amount > 0)
    const creditsFreshlyUnavailable =
      slot.codexCreditsState === 'unavailable' &&
      !hasPositiveBalance &&
      slot.codexCreditsObservedAt >= details.turnStartedAt
    if (creditsFreshlyUnavailable) return

    let changed = false
    for (const limit of exhausted) {
      if (limit.extraUsage) continue
      slot.limits.set(limit.window, {
        ...limit,
        state: 'reached',
        extraUsage: true,
        observedAt: Math.max(limit.observedAt, now),
      })
      changed = true
    }
    slot.codexExtraUsageConfirmedByTurnAt = now
    if (changed) this.parts.status.emit(slot)

    const creditsConfirmed = slot.codexCreditsState === 'available' || hasPositiveBalance
    if (!creditsConfirmed && slot.runtime && now - slot.codexTurnRefreshAt >= 30_000) {
      slot.codexTurnRefreshAt = now
      slot.resetsReadAt = 0
      void this.refreshLimits(agentId, { force: true }).catch(() => {})
    }
  }

  /**
   * Revokes active Codex extra-usage coverage when the backend rejects a turn for quota or credit
   * exhaustion so blocking limit notices and auto-fallback immediately resume.
   */
  noteCodexLimitRejected(agentId: AgentId, now = Date.now()): void {
    const slot = this.core.slots.get(agentId)
    if (
      !slot ||
      slot.def.id !== 'codex' ||
      throughGateway(slot) ||
      codexWithoutChatGptAuth(slot) ||
      this.isOfficialDisabled(agentId)
    ) {
      return
    }
    this.revokeCodexExtraUsage(slot, now)
    if (slot.runtime && now - slot.codexTurnRefreshAt >= 30_000) {
      slot.codexTurnRefreshAt = now
      slot.resetsReadAt = 0
      void this.refreshLimits(agentId, { force: true }).catch(() => {})
    }
  }

  /** The plan accepts requests again: a window's block is over unless the window is full. */
  allowLimits(agentId: AgentId): void {
    const slot = this.core.slots.get(agentId)
    if (!slot || this.isOfficialDisabled(agentId)) return
    let changed = false
    for (const [window, limit] of slot.limits) {
      const allowed = allowedLimit(limit)
      if (allowed === limit) continue
      slot.limits.set(window, allowed)
      changed = true
    }
    if (changed) this.parts.status.emit(slot)
  }

  /** Extra usage starts or stops covering the plan's used-up windows, as an event says. */
  setExtraUsage(agentId: AgentId, inUse: boolean): void {
    const slot = this.core.slots.get(agentId)
    if (!slot || this.isOfficialDisabled(agentId)) return
    if (!inUse && slot.def.id === 'codex') slot.codexExtraUsageConfirmedByTurnAt = 0
    const before = [...slot.limits.values()]
    const now = Date.now()
    const after = inUse ? coverWithExtraUsage(before, now) : endExtraUsage(before, now)
    if (after.length === before.length && after.every((limit, i) => limit === before[i])) return
    slot.limits = new Map(after.map((limit) => [limit.window, limit]))
    this.parts.status.emit(slot)
  }

  /**
   * Reads the current use of every plan limit from the agent's report (`/usage`, `/status`), at
   * most once a minute, starting the agent if needed; the windows arrive in its status. Rate-limit
   * events report a window only when it changes, so without this most windows would stay unknown.
   */
  async refreshLimits(
    agentId: AgentId,
    options?: { force?: boolean; probePlan?: boolean; skipCooldown?: boolean },
  ): Promise<void> {
    if (!this.core.has(agentId) || this.core.isDisabled(agentId)) return
    if (this.isOfficialDisabled(agentId)) return
    const slot = this.core.slot(agentId)
    if (slot.def.id === 'opencode')
      return this.parts.providers.refreshProviders(slot, options?.force === true)
    if (slot.def.id === 'deepseek')
      return this.parts.providers.refreshBalance(slot, options?.force === true)
    if (!this.hasLimits(agentId)) return
    await this.parts.detection.detectAll()
    const force = options?.force === true
    const skipCooldown = options?.skipCooldown === true
    const probePlan = options?.probePlan ?? force
    if (force) this.resetLimitsBackoff(slot)
    // A forced read is how a finished sign-in clears "required": the last failure must not stick.
    if (!slot.runtime && slot.h.detection?.state !== 'available') return
    if (slot.def.id === 'claude-code' && slot.signIn === 'required') {
      // 外部重新启用第三方 API（如 Magpie 或编辑 settings.json/settings.local.json）后，先轻量同步配置以自愈。
      await this.parts.accounts.syncClaudeConfiguredAccount(slot)
    }
    if (slot.def.id === 'codex' && slot.signIn === 'required') {
      await this.parts.accounts.syncCodexConfiguredAccount(slot)
    }
    if (!force && slot.signIn === 'required') {
      this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
      return
    }
    if (slot.limitsRun) {
      if (
        (slot.def.id !== 'antigravity' && slot.def.id !== 'codex') ||
        !probePlan ||
        slot.limitsRunProbesPlan
      ) {
        return slot.limitsRun
      }
      // 强制刷新到达时若已有非套餐探测请求在途，先等待其结束再继续探测最新套餐。
      await slot.limitsRun.catch(() => {})
      if (this.core.stopped || !this.core.has(agentId) || this.core.isDisabled(agentId)) return
      if (slot.limitsRun) return slot.limitsRun
    }
    let now = Date.now()
    let expired = this.hasExpiredLimits(slot, now)
    // 窗口重置时间已过，或调用方（如 Bot 无人值守配额保护核验）要求跳过常规冷却时，改用更短防抖间隔并仍保留忙碌避让保护。
    const minGapOf = (isExpired: boolean): number =>
      isExpired || skipCooldown
        ? Math.min(this.core.timings.limitsMs, EXPIRED_LIMITS_DEBOUNCE_MS)
        : this.core.timings.limitsMs
    const inCooldown =
      !force &&
      (slot.limitsUnsupported ||
        this.isLimitsInBackoff(slot, now, expired || skipCooldown) ||
        now - slot.limitsReadAt < minGapOf(expired))
    if (inCooldown && slot.def.id === 'antigravity') {
      // Check read-only local files/logs before honoring the cooldown so an external `agy` account
      // switch invalidates cached limits immediately without spawning `agy` when unchanged.
      await this.parts.antigravity.syncAntigravityIdentity(slot)
      if (slot.limitsRun) return slot.limitsRun
      if (slot.signIn === 'required') {
        this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
        return
      }
      now = Date.now()
      expired = this.hasExpiredLimits(slot, now)
    }
    if (
      !force &&
      (slot.limitsUnsupported || this.isLimitsInBackoff(slot, now, expired || skipCooldown))
    ) {
      return
    }
    if (!force && now - slot.limitsReadAt < minGapOf(expired)) {
      this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
      return
    }
    if (!force && this.parts.antigravity.shouldDeferAntigravityUsage(slot)) {
      if (!inCooldown && slot.def.id === 'antigravity' && !this.core.ownHome(slot)) {
        await this.parts.antigravity.syncAntigravityIdentity(slot)
        if (slot.limitsRun) return slot.limitsRun
        if (slot.signIn === 'required' || this.parts.antigravity.antigravityHasNoPlan(slot)) {
          this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
          return
        }
      }
      if (this.parts.antigravity.shouldDeferAntigravityUsage(slot)) {
        this.parts.antigravity.deferAntigravityLimits(slot)
        return
      }
    }
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    const probesPlan = (slot.def.id === 'antigravity' || slot.def.id === 'codex') && probePlan
    slot.limitsRunProbesPlan = probesPlan
    slot.limitsRun = this.parts.options
      .afterOpenings(slot)
      .then(() => this.limitedRead(slot, this.parts.limitReads.readLimits(slot, force, probesPlan)))
      .then(
        () => {
          if (this.isOfficialDisabled(slot.id)) return
          if (!slot.limitsDeferred && !slot.limitsUnsupported) {
            this.resetLimitsBackoff(slot)
            this.limitsReadEnded(slot, null)
          }
        },
        (error: unknown) => {
          if (this.isOfficialDisabled(slot.id)) return
          this.noteLimitsFailure(slot, error)
          this.limitsReadEnded(slot, agentError(error).message, limitsErrorActionOf(error))
          throw error
        },
      )
      .finally(() => {
        slot.limitsRun = null
        slot.limitsRunProbesPlan = false
        if (slot.limitsDeferred && !this.parts.antigravity.antigravityUsageBusy(slot)) {
          this.parts.antigravity.scheduleDeferredLimitsFlush(slot)
        }
      })
    return slot.limitsRun
  }

  resetLimitsBackoff(slot: Slot): void {
    slot.limitsFailures = 0
    slot.limitsNextReadAt = 0
    slot.limitsFailedAt = 0
    slot.limitsUnsupported = false
  }

  private noteLimitsFailure(slot: Slot, error: unknown): void {
    if (isPermanentLimitsError(error)) {
      slot.limitsUnsupported = true
      slot.limitsNextReadAt = 0
      slot.limitsFailedAt = 0
      return
    }
    slot.limitsFailures++
    // 瞬时失败从不超过 1 分钟起步做指数退避，上限 15 分钟，避免单次抖动把刷新锁死 1 小时。
    const base = Math.min(this.core.timings.limitsBackgroundMs, LIMITS_BACKOFF_BASE_CAP_MS)
    const wait = Math.min(base * 2 ** (slot.limitsFailures - 1), LIMITS_BACKOFF_MAX_MS)
    const failedAt = Date.now()
    slot.limitsFailedAt = failedAt
    slot.limitsNextReadAt = failedAt + wait
  }

  /** 检查槽位是否已有重置时刻已过但观测值仍停留在重置前的配额窗口。 */
  hasExpiredLimits(slot: Slot, now: number): boolean {
    for (const limit of slot.limits.values()) {
      if (limit.resetsAt !== null && limit.resetsAt <= now && limit.observedAt < limit.resetsAt) {
        return true
      }
    }
    return false
  }

  /** 判断当前是否处于失败退避期；若窗口已过期，距上次失败满退避基准间隔后即可重试。 */
  isLimitsInBackoff(slot: Slot, now: number, expired: boolean): boolean {
    if (now >= slot.limitsNextReadAt) return false
    if (!expired) return true
    const retryGap = Math.min(this.core.timings.limitsBackgroundMs, LIMITS_BACKOFF_BASE_CAP_MS)
    return now - slot.limitsFailedAt < retryGap
  }

  clearLimitsError(slot: Slot): void {
    slot.limitsError = null
    slot.limitsErrorAction = null
  }

  /**
   * Keeps how the last limits read ended, so a page tells a failed read from an agent that reports
   * no limits; the limits read before stay as they were.
   */
  limitsReadEnded(slot: Slot, error: string | null, action: LimitsErrorAction | null = null): void {
    if (this.isOfficialDisabled(slot.id)) return
    const nextAction = error ? action : null
    if (slot.limitsError === error && sameLimitsErrorAction(slot.limitsErrorAction, nextAction)) {
      return
    }
    slot.limitsError = error
    slot.limitsErrorAction = nextAction
    this.parts.status.emit(slot)
  }

  /**
   * A limits read that fails once `limitsReadMs` pass, so a read the agent never answers holds
   * the refreshes that share it only that long; a later refresh starts a read of its own.
   */
  limitedRead(slot: Slot, read: Promise<void>): Promise<void> {
    const ms = this.core.timings.limitsReadMs
    let timer: ReturnType<typeof setTimeout> | null = null
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new HostError(
            'agent_error',
            t('agent.noLimits', { agent: slot.name, seconds: String(ms / 1000) }),
          ),
        )
      }, ms)
    })
    return Promise.race([read, late]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  /** Whether the agent tells its plan limits: from its connection, or from its report. */
  hasLimits(agentId: AgentId): boolean {
    const slot = this.core.slots.get(agentId)
    return (
      !!slot &&
      (slot.def.id === 'opencode' ||
        limitsReport(slot.def.id) !== null ||
        [
          'grok',
          'mistral-vibe',
          'copilot',
          'qoder',
          'qoder-cn',
          'kilo',
          'auggie',
          'antigravity',
        ].includes(slot.def.id) ||
        storedSignInReader(slot.def.id) !== null ||
        this.parts.launch.driver(slot).reads?.limits === true)
    )
  }

  /** Whether the agent tells what fills a session's context: from its connection, or its report. */
  hasContext(agentId: AgentId): boolean {
    const slot = this.core.slots.get(agentId)
    return (
      !!slot &&
      (hasContextReport(slot.def.id) ||
        this.parts.launch.driver(slot).reads?.context === true ||
        slot.def.readsContext === true)
    )
  }

  applyVendorUsage(
    slot: Slot,
    usage: VendorUsage,
    now: number,
    options?: { skipOptionsRefresh?: boolean },
  ): void {
    if (this.isOfficialDisabled(slot.id)) return
    const wasRequired = slot.signIn === 'required'
    const beforeAccount = slot.account
    const beforeLimits = [...slot.limits.values()]
    // Keep previously valid balances when a read returns empty limits and empty balances.
    if (usage.balances.length > 0 || usage.limits.length > 0) {
      slot.balances = usage.balances
    }
    const gateway = throughGateway(slot)
    if (usage.account && !gateway) {
      slot.account = {
        ...usage.account,
        email: usage.account.email ?? (slot.def.id === 'antigravity' ? slot.agyEmail : null),
      }
    } else if (usage.tier && !gateway) {
      slot.account =
        slot.account && slot.account.kind !== 'none'
          ? { ...slot.account, label: usage.tier, email: slot.account.email ?? slot.agyEmail }
          : { kind: 'account', label: usage.tier, email: slot.agyEmail }
    } else if (slot.account?.kind === 'none') {
      slot.account = null
    }
    if (slot.def.id === 'antigravity' && !gateway && !slot.account && slot.agyEmail) {
      slot.account = { kind: 'account', label: '', email: slot.agyEmail }
    }
    // 成功读到厂商配额即证明当前凭据有效，需同步翻转登录态避免卡在「需要登录」。
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    slot.limitsReadAt = now
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    this.clearLimitsError(slot)
    const dropLimits = gateway || (usage.account?.kind === 'api_key' && usage.limits.length === 0)
    slot.limits = new Map(
      (dropLimits ? [] : mergeReadLimits([...slot.limits.values()], usage.limits, now)).map(
        (item) => [item.window, item],
      ),
    )
    this.parts.status.emit(slot)
    if (wasRequired) this.core.hooks.signedIn(slot.id)
    if (!options?.skipOptionsRefresh) {
      const modelsChangedByAccount = accountModelsMayHaveChanged(slot, beforeAccount, slot.account)
      if (slot.def.id === 'antigravity') {
        const afterLimits = [...slot.limits.values()]
        const quotaChanged = antigravityQuotaGroupsChanged(beforeLimits, afterLimits)
        const quotaShrank = antigravityQuotaGroupsShrank(beforeLimits, afterLimits)
        const catalogStale = this.parts.antigravity.shouldAutoReprobeStaleAntigravityCatalog(slot)
        if (modelsChangedByAccount || quotaChanged || catalogStale) {
          if (catalogStale) {
            slot.agyStaleCatalogProbedSignature = antigravityQuotaSignature(afterLimits)
          }
          if (quotaShrank) slot.agyOptionsAllowShrink = true
          if (slot.runtime || slot.starting) {
            this.parts.options.scheduleOptionsRefresh(slot)
          } else if (quotaChanged || catalogStale) {
            void this.parts.antigravity.probeAntigravityPlan(slot, {
              allowShrink: quotaShrank,
              limitsSnapshot: afterLimits,
              limitsAuthoritative: true,
            })
          }
        }
      } else if (slot.def.id === 'devin') {
        const missingModels =
          !this.core.hooks.optionsKnown(slot.id) ||
          this.core.hooks.optionsMeta?.(slot.id)?.hasModelOption === false
        if (wasRequired || modelsChangedByAccount || missingModels) {
          slot.genericOptionsProbedAt = 0
          slot.genericOptionsProbedFingerprint = null
          if (slot.runtime || slot.starting) {
            this.parts.options.scheduleOptionsRefresh(slot)
          } else if (
            !this.core.stopped &&
            !this.core.isDisabled(slot.id) &&
            !slot.optionsRun &&
            !slot.firstOptionsRun
          ) {
            void this.parts.options.readOptions(slot.id)
          }
        }
      } else if (modelsChangedByAccount) {
        this.parts.options.scheduleOptionsRefresh(slot)
      }
    }
  }

  /**
   * Runs the agent's report in a hidden session; null when the agent cannot run one. A report
   * Kettu cannot read is a failed read, whose error never quotes the agent's reply.
   */
  async reportLimits(
    slot: Slot,
    runtime: AgentRuntime,
    report: LimitsReport,
  ): Promise<{ usage: VendorUsage; now: number } | null> {
    const dir = this.deps.reportsDir
    await mkdir(dir, { recursive: true })
    const log = (message: string): void => this.deps.diagnostics.log('warn', message)
    let messages: string[]
    try {
      messages = await runReport(
        runtime,
        async () => {
          const setup = await runtime.connection.newSession(dir, { hidden: 'limits' })
          const degradedAgy =
            slot.def.id === 'antigravity' &&
            (hasEmptyAgyModelTable(setup.config, { requireModelOption: true }) ||
              runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
          // Only while none are known: the empty folder's defaults never replace a session's.
          if (!this.core.hooks.optionsKnown(slot.id) && !degradedAgy) {
            this.core.hooks.optionsSeen(
              slot.id,
              setup.config,
              dir,
              setup.modelLevels,
              setup.modelSpeeds,
            )
          }
          return setup.sessionId
        },
        report,
        log,
      )
    } catch (error) {
      throw this.limitsError(slot, error)
    }
    const now = Date.now()
    slot.limitsReadAt = now
    const usage = messages
      .map((text) => report.parse(text, now))
      .findLast((parsed) => parsed !== null)
    if (usage) return { usage, now }
    // No hidden session ran the report, which `runReport` logged.
    if (!runtime.connection.hiddenSessions) return null
    log(`${slot.name}: ${report.command} gave no report Kettu can read`)
    throw new HostError(
      'agent_error',
      t('agent.unreadableLimits', { agent: slot.name, command: report.command }),
    )
  }

  limitsError(slot: Slot, error: unknown): HostError {
    if (error instanceof AgentRequestError && error.kind === 'auth_required') {
      this.parts.signIn.authRequired(slot.id)
    }
    return agentError(error)
  }

  /**
   * Pure read-only snapshot of cached per-account subscription quota state across configured
   * agent slots (in-memory and disk-restored cache only; never spawns processes or makes network
   * requests).
   */
  cachedUsageLimits(agentId?: AgentId): CachedAgentUsageSnapshot[] {
    const build = (slot: Slot): CachedAgentUsageSnapshot => {
      const consoleSignIn =
        slot.def.id === 'antigravity' &&
        slot.signInMethod !== null &&
        !ANTIGRAVITY_PLAN_SIGN_INS.includes(slot.signInMethod)
      const limitsReason = consoleSignIn ? 'console-managed' : (slot.def.limitsReason ?? null)
      return {
        agentId: slot.id,
        harnessId: slot.def.id,
        agentName: slot.name,
        harnessName: slot.def.name,
        registered: this.core.has(slot.id),
        disabled: this.core.isDisabled(slot.id),
        hasLimits: this.hasLimits(slot.id) && !consoleSignIn,
        limitsUnsupported: slot.limitsUnsupported,
        limitsReason,
        signIn: slot.signIn,
        account: slot.account ? { ...slot.account } : null,
        accountIdentity: slot.account?.email ?? slot.agyEmail ?? null,
        limits: [...slot.limits.values()].map((limit) => ({
          ...limit,
          ...(limit.amount ? { amount: { ...limit.amount } } : {}),
          ...(limit.models ? { models: [...limit.models] } : {}),
        })),
        limitsReadAt: slot.limitsReadAt > 0 ? slot.limitsReadAt : null,
      }
    }

    if (agentId !== undefined) {
      const slot = this.core.slots.get(agentId)
      if (!slot || this.isOfficialDisabled(slot.id)) return []
      if (!this.core.has(slot.id) && slot.limits.size === 0) return []
      return [build(slot)]
    }

    const snapshots: CachedAgentUsageSnapshot[] = []
    for (const slot of this.core.slots.values()) {
      if (this.isOfficialDisabled(slot.id)) continue
      const registered = this.core.has(slot.id)
      const hasCached = slot.limits.size > 0
      const hasSignedInAccount =
        slot.signIn === 'signed-in' || (slot.account !== null && slot.account.kind !== 'none')
      if (
        hasCached ||
        (registered &&
          !this.core.isDisabled(slot.id) &&
          this.hasLimits(slot.id) &&
          hasSignedInAccount)
      ) {
        snapshots.push(build(slot))
      }
    }
    return snapshots
  }
}
