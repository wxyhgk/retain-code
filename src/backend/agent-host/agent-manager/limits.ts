// Plan limits: when they are read, the backoff after a failed read, and what the windows are shown.

import { agentStatusBroadcastKey } from './status-dedup'
import type { PlanLimit } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  pruneStaleCodexSpendLimits,
  isIncludedPlanLimit,
  isExhaustedPlanLimit,
} from '../codex/account'
import { allowedLimit, coverWithExtraUsage, endExtraUsage } from '../session-updates'
import { ANTIGRAVITY_PLAN_SIGN_INS } from '../vendor-usage/antigravity'
import type { AgentManagerDeps, CachedAgentUsageSnapshot } from './deps'
import { type Slot, rememberedJson } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { limitsForModel } from '@shared/plan-limits'
import {
  throughGateway,
  claudeWithoutSubscription,
  codexWithoutChatGptAuth,
} from './account-values'
import { IDLE_ANTIGRAVITY_STALE_MS } from './timings'
import { cursorPoolOf } from '../vendor-usage/cursor'

export class AgentLimits {
  limitsTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'diagnostics' | 'hasUsableBoundProvider' | 'isOfficialDisabled'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<AgentParts, 'status' | 'usageLimits'>,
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
        const expired = this.parts.usageLimits.hasExpiredLimits(slot, now)
        // 空闲 Antigravity 账号使用一次性子进程读取，不会拉起常驻进程；已有配额缓存一旦过期或陈旧即自动补刷。
        const idleAntigravityDue =
          !hasActive &&
          slot.def.id === 'antigravity' &&
          slot.limits.size > 0 &&
          this.parts.usageLimits.canReadAntigravityInBackground(slot) &&
          (expired || now - slot.limitsReadAt >= IDLE_ANTIGRAVITY_STALE_MS)
        if (!hasActive && !idleAntigravityDue) continue
        if (
          slot.signIn === 'required' ||
          this.deps.isOfficialDisabled?.(slot.id) === true ||
          throughGateway(slot) ||
          this.parts.usageLimits.antigravityHasNoPlan(slot) ||
          claudeWithoutSubscription(slot) ||
          codexWithoutChatGptAuth(slot) ||
          slot.limitsUnsupported ||
          this.parts.usageLimits.isLimitsInBackoff(slot, now, expired)
        ) {
          continue
        }
        if (this.parts.usageLimits.shouldDeferAntigravityUsage(slot)) {
          this.parts.usageLimits.deferAntigravityLimits(slot)
          continue
        }
        this.parts.usageLimits.refreshLimits(slot.id).catch((error: unknown) => {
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
      if (agentStatusBroadcastKey(this.parts.status.status(slot.id)) !== slot.lastStatus) {
        this.parts.status.emit(slot)
      }
    }
  }

  private clearOfficialLimits(slot: Slot): void {
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.parts.usageLimits.resetLimitsBackoff(slot)
    this.parts.usageLimits.clearLimitsError(slot)
    this.parts.usageLimits.clearAntigravityLimitsDeferred(slot)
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
        agentStatusBroadcastKey(this.parts.status.status(slot.id)) !== slot.lastStatus ||
        rememberedJson(slot, true) !== slot.remembered
      ) {
        this.parts.status.emit(slot)
      }
      return
    }
    if (agentStatusBroadcastKey(this.parts.status.status(slot.id)) !== slot.lastStatus) {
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
    this.dropExtraUsage(slot, now)
  }

  /** The vendor refused a request: extra usage covers none of the used-up windows any more. */
  private dropExtraUsage(slot: Slot, now: number): void {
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
      details.turnStartedAt < slot.accountMovedAt ||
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
      void this.parts.usageLimits.refreshLimits(agentId, { force: true }).catch(() => {})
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
      void this.parts.usageLimits.refreshLimits(agentId, { force: true }).catch(() => {})
    }
  }

  resetCursorExtraUsage(slot: Slot): void {
    slot.cursorExtraLeft = null
    slot.cursorRefused = null
    slot.cursorUsedUpSince.clear()
    slot.cursorAutoModels = null
  }

  /**
   * Records a Cursor turn that was answered: the used-up windows its model counts in, used up
   * before the turn started, are covered by on-demand spending.
   */
  noteCursorTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    const slot = this.core.slots.get(agentId)
    if (!slot || slot.def.id !== 'cursor' || throughGateway(slot)) return
    if (this.isOfficialDisabled(agentId) || details.turnStartedAt < slot.accountMovedAt) return
    const now = details.now ?? Date.now()
    const pool = cursorPoolOf(details.model?.value, slot.cursorAutoModels)
    const proven = [...slot.limits.values()].filter(
      (limit) =>
        isExhaustedPlanLimit(limit) &&
        ((limit.window !== 'auto' && limit.window !== 'other_models') || limit.window === pool) &&
        (slot.cursorUsedUpSince.get(limit.window) ?? limit.observedAt) <= details.turnStartedAt,
    )
    if (proven.length === 0) return
    slot.cursorRefused = null
    let changed = false
    for (const limit of coverWithExtraUsage(proven, now)) {
      if (limit === slot.limits.get(limit.window)) continue
      slot.limits.set(limit.window, { ...limit, observedAt: Math.max(limit.observedAt, now) })
      changed = true
    }
    if (changed) this.parts.status.emit(slot)
  }

  /** Cursor refused a turn for its limit: on-demand spending does not carry the account on. */
  noteCursorLimitRejected(agentId: AgentId, now = Date.now()): void {
    const slot = this.core.slots.get(agentId)
    if (!slot || slot.def.id !== 'cursor' || throughGateway(slot)) return
    if (this.isOfficialDisabled(agentId)) return
    slot.cursorRefused = { left: slot.cursorExtraLeft }
    this.dropExtraUsage(slot, now)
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
  refreshLimits(
    agentId: AgentId,
    options?: { force?: boolean; probePlan?: boolean; skipCooldown?: boolean },
  ): Promise<void> {
    return this.parts.usageLimits.refreshLimits(agentId, options)
  }

  /** Whether the agent tells its plan limits: from its connection, or from its report. */
  hasLimits(agentId: AgentId): boolean {
    return this.parts.usageLimits.hasLimits(agentId)
  }

  /** Whether the agent tells what fills a session's context: from its connection, or its report. */
  hasContext(agentId: AgentId): boolean {
    return this.parts.usageLimits.hasContext(agentId)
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
      const agyLimitsReason =
        slot.def.id === 'antigravity' && slot.limits.size === 0 && slot.balances.length === 0
          ? slot.agyLimitsReason
          : null
      const adminManagedLimits = agyLimitsReason === 'administrator-managed'
      const limitsReason = consoleSignIn
        ? 'console-managed'
        : (agyLimitsReason ?? slot.def.limitsReason ?? null)
      return {
        agentId: slot.id,
        harnessId: slot.def.id,
        agentName: slot.name,
        harnessName: slot.def.name,
        registered: this.core.has(slot.id),
        disabled: this.core.isDisabled(slot.id),
        hasLimits:
          this.parts.usageLimits.hasLimits(slot.id) && !consoleSignIn && !adminManagedLimits,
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
          this.parts.usageLimits.hasLimits(slot.id) &&
          hasSignedInAccount)
      ) {
        snapshots.push(build(slot))
      }
    }
    return snapshots
  }
}
