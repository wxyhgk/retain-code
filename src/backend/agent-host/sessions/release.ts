// Releasing: an idle session lets its agent go, so a CLI runs only for the sessions in use. Its
// thread is stored, and `revive` brings the session back from it: live without its agent, in
// `closed`, until a turn or a setting needs one. Also says whether a program outside Kettu has a
// session open or wrote to it since.

import type { SessionUsageItem } from '@shared/agent-host'
import { harnessOf, type SessionUsageCost, type SessionUsage, type HarnessId } from '@shared/thread'
import {
  estimateSessionCostFromTurns,
  hasValidSessionCost,
  resolveSessionUsageCost,
  type TurnCostSample,
  hasReportedSessionCost,
  hasKnownSessionTokens,
} from '@shared/turn-usage'
import { missedCache } from '../lifecycle/idle-release'
import type { RequestCache } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import {
  MINUTE,
  ACCOUNT_CHANGED_REASON,
  PER_SESSION_IDLE_HARNESSES,
  BRIDGE_ORIGIN_CHANGED_REASON,
  PROVIDER_LEVELS_CHANGED_REASON,
} from './constants'
import { workDir } from './worktree-records'
import { isEmptyStoredThread } from './stored-entries'
import type { ThreadHead, PositionedEntry } from '../threads/model'
import { logText } from '../localized-error'
import { repriceTurnUsage } from '../usage/record'
import { explicitCacheExpiresAt, cacheExpiresAt } from './usage-values'
import { pathKey } from '../../../common/node/paths'

export class SessionRelease {
  /** Sessions being brought back from their stored threads, by id. */
  readonly reviving = new Map<string, Promise<Live>>()
  /** Idle sessions being let go, by id. */
  readonly releasing = new Map<string, Promise<void>>()

  /** The process a restart ended, by session, until it is gone; the next attach waits for it. */
  readonly exiting = new Map<string, Promise<void>>()
  /** A look at the idle limit is due once the current work is done. */
  private limitCheck = false
  /** Sessions let go for idleness since this host started, whose resume the cache guard checks. */
  readonly idleReleased = new Set<string>()
  /** Sessions cleanly released while idle (`holdReason === null`), consumed on next attach/resume. */
  readonly cleanIdleReleased = new Set<string>()

  /** Sessions looked at for such a compaction right now, their agent attaching perhaps. */
  readonly idleCompactChecks = new Set<string>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botMainHasActiveWork'
      | 'botWorkHasActiveRequest'
      | 'diagnostics'
      | 'idleRelease'
      | 'outside'
      | 'platform'
      | 'threads'
      | 'usage'
      | 'workflowStepActive'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'attach'
      | 'checkpoints'
      | 'compact'
      | 'connection'
      | 'context'
      | 'decisions'
      | 'idleCompacts'
      | 'kept'
      | 'outsideTurns'
      | 'providerEfforts'
      | 'refresh'
      | 'removal'
      | 'replays'
      | 'reports'
      | 'rewind'
      | 'runningTurns'
      | 'sideChat'
      | 'switching'
      | 'userActions'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  holdReason(live: Live, options?: { ignorePromptSubmitHold?: boolean }): string | null {
    const { status } = live.thread.session
    if (status !== 'ready' && status !== 'closed') return status
    if (live.turn || live.agentTurn) return 'turn'
    // 保护待发首条消息及工作树初始化阶段，防止内存高压（limit: 0）下在首轮发出前被提前驱逐。
    if (
      live.first ||
      live.heldFirst ||
      (!options?.ignorePromptSubmitHold && live.promptSubmitHolds > 0) ||
      this.parts.worktrees.waitsForWorktreeSetup(live)
    ) {
      return 'first prompt'
    }
    if (live.opening || live.attaching) return 'attach'
    if (live.detaching) return 'detach'
    if (live.restart) return 'restart'
    if (live.deliveringInterSession || live.interSessionTimer !== null) return 'inter-session'
    if (live.rewinding || this.parts.rewind.isEditingHistory(live.id)) return 'rewind'
    if (live.handoff) return 'handoff'
    if (live.switchingBranch || this.parts.rewind.isSwitchingBranch(live.id)) return 'branch'
    if (this.parts.rewind.isUndoingTurn(live.id)) return 'turn undo'
    if (live.background || live.thread.session.waitingBackground === true) return 'background'
    if (live.scheduled > 0) return 'scheduled'
    // Non-blocking decision cards survive idle release; only blocking or other waits hold the agent.
    if (this.parts.decisions.nonDecisionWaitingCount(live) > 0) return 'waiting'
    // 未发送的 problem_report 草稿卡同样保活会话，避免用户切走后丢失草稿。
    if (this.parts.activity.hasOpenProblemReport(live)) return 'problem report'
    if (this.parts.context.isReading(live.id)) return 'context'
    if (live.proactiveCompact) return 'compact'
    if (this.parts.sideChat.hasSideQuestions(live.id)) return 'side question'
    const [first] = this.parts.activity.workingSubagents(live)
    if (first) return first.waiting ? 'subagent waiting' : 'subagent'
    if (this.deps.botMainHasActiveWork?.(live.id)) return 'bot work'
    if (live.record.origin === 'bot_work' && this.deps.botWorkHasActiveRequest?.(live.id)) {
      return 'bot work'
    }
    if (this.parts.activity.workPending(live.record, status)) return 'bot work'
    if (this.parts.reports.reportsOwed.has(live.id)) return 'report'
    if (this.deps.workflowStepActive?.(live.id)) return 'workflow step'
    return null
  }

  private holdsAgent(live: Live): boolean {
    return this.holdReason(live) !== null || this.parts.userActions.has(live.id)
  }

  /**
   * Whether a live native subagent is actively running or awaiting user approval. Once its root
   * session reported an explicit background task list with no running work, stale running flags
   * are ignored unless the subagent still holds a blocking permission request.
   */
  subagentActivity(
    child: Live,
    root: Live | null = this.core.rootOf(child),
  ): 'waiting' | 'running' | null {
    const childStatus = child.thread.session.status
    if (
      child.permissions.size > 0 ||
      childStatus === 'awaiting_permission' ||
      this.parts.compact.blockingWaitingCount(child) > 0
    ) {
      return 'waiting'
    }
    if (root && root.id !== child.id && root.backgroundListed && !root.background) {
      return null
    }
    if (
      child.childRunning ||
      child.background ||
      childStatus === 'running' ||
      childStatus === 'starting'
    ) {
      return 'running'
    }
    return null
  }

  /**
   * 批量获取已知会话的实时或持久化用量（按请求顺序去重）：
   * - 未知会话将被忽略；
   * - 协议层已上报会话级 `cost` 时标记 `source: 'reported'` 并优先采用；
   * - 协议层缺失 `cost` 时，按各轮 `turn_end.usage.costUsd` 累加估算费用兜底（USD），
   *   若历史会话尚未落盘 `turn_end.usage`，则回退查询 `usage.sessionTurnUsage` 补齐。
   */
  async usages(sessionIds: readonly string[]): Promise<SessionUsageItem[]> {
    const unique: string[] = []
    const seen = new Set<string>()
    const storedIds: string[] = []
    for (const id of sessionIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const live = this.core.live.get(id)
      if (live) {
        unique.push(id)
        // A partial live thread only keeps its tail window in memory; read full-timeline stored
        // turn_end estimates when no confirmed reported cost exists so tokens and cost stay aligned.
        if (
          live.partial &&
          !hasReportedSessionCost(live.thread.session.usage?.cost, live.record.agentId)
        ) {
          storedIds.push(id)
        }
      } else if (this.core.records.has(id)) {
        unique.push(id)
        storedIds.push(id)
      }
    }
    const stored =
      storedIds.length > 0 && this.deps.threads ? await this.deps.threads.usages(storedIds) : {}

    const enrichAntigravityUsage = async (
      record: SessionRecord | undefined,
      base: SessionUsage | null,
      estimated: SessionUsageCost | null,
      waitingBackground: boolean,
    ): Promise<{ base: SessionUsage | null; estimated: SessionUsageCost | null }> => {
      if (!record || harnessOf(record.agentId) !== 'antigravity' || !record.acpSessionId) {
        return { base, estimated }
      }
      const agentId = record.agentId
      let nextBase = base
      let nextEstimated = estimated
      const hasReported = hasReportedSessionCost(nextBase?.cost, agentId)

      // 1. Antigravity subagents write rows under `ob-sub:<agentId>:<acpSessionId>:` rather than `ob:<kettuSessionId>:`.
      if (
        record.origin === 'subagent' &&
        !hasReported &&
        !nextEstimated &&
        this.deps.usage?.subagentTurnUsage
      ) {
        const subUsage = await this.parts.checkpoints.readSubagentTurnUsage(
          agentId,
          record.acpSessionId,
        )
        if (subUsage) {
          nextEstimated = estimateSessionCostFromTurns([subUsage])
        }
      }

      // 2. Backfill cumulative tokens & estimated cost from on-disk trajectory when:
      //    - an Antigravity parent is in `waitingBackground` (mid-turn while subagents run) or missing tokens, or
      //    - an Antigravity subagent still has missing tokens or missing estimated cost.
      const needsSnapshot =
        record.origin === 'subagent'
          ? !nextBase?.tokens || (!hasReported && !nextEstimated)
          : waitingBackground || !nextBase?.tokens
      if (needsSnapshot && this.deps.usage?.readAntigravitySessionSnapshot) {
        const configDir =
          record.configDir ??
          this.deps.agents.runningConfig?.(agentId)?.chosen ??
          this.deps.agents.environmentConfig?.(agentId) ??
          null
        const snapshot = await this.parts.checkpoints.readAntigravitySessionSnapshot({
          agentId,
          configDir,
          acpSessionId: record.acpSessionId,
          project: record.projectPath,
        })
        if (snapshot) {
          const prevTotal = nextBase?.tokens?.total ?? 0
          const grew = snapshot.totals.total > prevTotal
          if (!nextBase?.tokens || grew) {
            nextBase = {
              used: nextBase?.used ?? 0,
              size: nextBase?.size ?? 0,
              cost: nextBase?.cost ?? null,
              tokens: snapshot.totals,
              ...(nextBase?.cache ? { cache: nextBase.cache } : {}),
              ...(nextBase?.pending ? { pending: true } : {}),
            }
          }
          if (!hasReported && snapshot.costUsd !== null && (grew || !nextEstimated)) {
            nextEstimated = {
              amount: snapshot.costUsd,
              currency: 'USD',
              source: 'estimated',
            }
          }
        }
      }
      return { base: nextBase, estimated: nextEstimated }
    }

    const estimateStoredTurnEnds = async (
      sessionId: string,
      liveThread?: Live['thread'],
    ): Promise<{ estimated: SessionUsageCost | null; hasLegacyTurnEnd: boolean } | null> => {
      const threads = this.deps.threads
      if (!threads?.byKind) return null
      let loaded: { head: ThreadHead; entries: PositionedEntry[] } | null
      try {
        loaded = await threads.byKind(sessionId, 'turn_end')
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `Could not read turn_end entries for session ${sessionId}: ${logText(error)}`,
        )
        return null
      }
      if (!loaded) return null
      const samples: TurnCostSample[] = []
      const seenIds = new Set<string>()
      let hasLegacyTurnEnd = false
      for (const item of loaded.entries) {
        if (item.entry.kind !== 'turn_end') continue
        seenIds.add(item.entry.id)
        if (item.entry.usage) samples.push(repriceTurnUsage(item.entry.usage))
        else hasLegacyTurnEnd = true
      }
      if (liveThread) {
        for (const entryId of liveThread.order) {
          if (seenIds.has(entryId)) continue
          const entry = liveThread.byId[entryId]
          if (entry?.kind !== 'turn_end') continue
          if (entry.usage) samples.push(repriceTurnUsage(entry.usage))
          else hasLegacyTurnEnd = true
        }
      }
      return {
        estimated: estimateSessionCostFromTurns(samples),
        hasLegacyTurnEnd,
      }
    }

    return await Promise.all(
      unique.map(async (sessionId) => {
        const live = this.core.live.get(sessionId)
        if (live) {
          const agentId = live.record.agentId
          const raw = live.thread.session.usage
          const waitingBackground = live.thread.session.waitingBackground === true
          if (raw && hasReportedSessionCost(raw.cost, agentId)) {
            const enriched = await enrichAntigravityUsage(live.record, raw, null, waitingBackground)
            return {
              sessionId,
              usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
            }
          }
          let estimated: SessionUsageCost | null = null
          let fallbackEstimated: SessionUsageCost | null = null
          if (live.partial) {
            const storedCost = stored[sessionId]?.cost
            if (
              storedCost &&
              hasValidSessionCost(storedCost) &&
              storedCost.source === 'estimated'
            ) {
              if (storedCost.partial !== true) {
                estimated = storedCost
              } else {
                fallbackEstimated = storedCost
              }
            }
            if (!estimated) {
              const fromStored = await estimateStoredTurnEnds(sessionId, live.thread)
              if (fromStored?.estimated) {
                estimated = fromStored.estimated
              } else if (fallbackEstimated && !fromStored && this.deps.usage?.sessionTurnUsage) {
                const byTurn = await this.parts.checkpoints.readSessionTurnUsage(sessionId)
                const fromUsageDb = estimateSessionCostFromTurns(Object.values(byTurn))
                if (fromUsageDb) estimated = fromUsageDb
              }
            }
          }
          if (!estimated) {
            const samples: TurnCostSample[] = []
            let hasLegacyTurnEnd = false
            for (const entryId of live.thread.order) {
              const entry = live.thread.byId[entryId]
              if (entry?.kind !== 'turn_end') continue
              if (entry.usage) samples.push(repriceTurnUsage(entry.usage))
              else hasLegacyTurnEnd = true
            }
            estimated = estimateSessionCostFromTurns(samples)
            if (
              !estimated &&
              (hasLegacyTurnEnd ||
                live.partial ||
                (samples.length === 0 && hasKnownSessionTokens(raw))) &&
              this.deps.usage?.sessionTurnUsage
            ) {
              const byTurn = await this.parts.checkpoints.readSessionTurnUsage(sessionId)
              estimated = estimateSessionCostFromTurns(Object.values(byTurn))
            }
          }
          estimated ??= fallbackEstimated
          const enriched = await enrichAntigravityUsage(
            live.record,
            raw,
            estimated,
            waitingBackground,
          )
          return {
            sessionId,
            usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
          }
        }
        const record = this.core.records.get(sessionId)
        const agentId = record?.agentId ?? null
        const storedUsage = stored[sessionId] ?? null
        if (storedUsage && hasReportedSessionCost(storedUsage.cost, agentId)) {
          const enriched = await enrichAntigravityUsage(record, storedUsage, null, false)
          return {
            sessionId,
            usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
          }
        }
        if (
          storedUsage &&
          hasValidSessionCost(storedUsage.cost) &&
          storedUsage.cost.source === 'estimated' &&
          storedUsage.cost.partial !== true
        ) {
          const enriched = await enrichAntigravityUsage(record, storedUsage, null, false)
          return {
            sessionId,
            usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
          }
        }
        const fallbackEstimated: SessionUsageCost | null =
          storedUsage &&
          hasValidSessionCost(storedUsage.cost) &&
          storedUsage.cost.source === 'estimated'
            ? storedUsage.cost
            : null
        let estimated: SessionUsageCost | null = null
        let fromStored: { estimated: SessionUsageCost | null; hasLegacyTurnEnd: boolean } | null =
          null
        if (storedUsage !== null) {
          fromStored = await estimateStoredTurnEnds(sessionId)
          if (fromStored?.estimated) estimated = fromStored.estimated
        }
        if (this.deps.usage?.sessionTurnUsage && (!estimated || fromStored?.hasLegacyTurnEnd)) {
          const byTurn = await this.parts.checkpoints.readSessionTurnUsage(sessionId)
          const fromUsageDb = estimateSessionCostFromTurns(Object.values(byTurn))
          if (
            fromUsageDb &&
            (!estimated ||
              (fromStored?.hasLegacyTurnEnd &&
                (!fromUsageDb.partial || fromUsageDb.amount > estimated.amount)))
          ) {
            estimated = fromUsageDb
          }
        }
        estimated ??= fallbackEstimated
        const enriched = await enrichAntigravityUsage(record, storedUsage, estimated, false)
        return {
          sessionId,
          usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
        }
      }),
    )
  }

  /** Arms the release of the session `from` belongs to, from when it became idle and hidden. */
  refreshRelease(from: Live): void {
    this.deps.agents.sessionActivityChanged?.(from.record.agentId)
    const live = this.core.rootOf(from)
    if (!live) return
    this.parts.outsideTurns.settle(live)
    this.parts.refresh.restartSoon(live)
    this.parts.activity.showStillRunning(live)
    if (live.releaseTimer) {
      clearTimeout(live.releaseTimer)
      live.releaseTimer = null
    }
    if (this.core.stopped || live.closing || !live.saved || live.record.origin === 'subagent')
      return
    const held =
      this.holdReason(live) ?? (this.parts.userActions.has(live.id) ? 'user action' : null)
    if (held !== null) {
      this.parts.idleCompacts.hold(live.id)
      live.idleSince = null
      // A turn is no news; what keeps an idle session's agent is.
      if (held !== live.held && held !== 'turn' && held !== 'running') {
        this.deps.diagnostics.event(live.record.agentId, 'session held', `${live.id}: ${held}`)
      }
      live.held = held
      return
    }
    live.held = null
    this.parts.compact.scheduleIdleCompact(live)
    const now = this.core.now()
    live.idleSince ??= now
    const plan = this.releaseAt(live, now)
    if (plan) {
      const { due, why } = plan
      live.releaseTimer = setTimeout(
        () => {
          live.releaseTimer = null
          if (this.core.live.get(live.id) !== live) return
          if (this.core.now() >= due && !live.closing && !this.holdsAgent(live))
            this.release(live, why)
          else this.refreshRelease(live)
        },
        Math.max(0, due - now),
      )
    }
    if (this.deps.idleRelease && PER_SESSION_IDLE_HARNESSES.has(harnessOf(live.record.agentId))) {
      this.checkIdleLimitSoon()
    }
  }

  /**
   * When an idle session lets its agent go, and why; null while nothing ends it for idleness.
   * When an `IdleRelease` policy is wired, every harness honors its rule (including `null` under
   * `release === 'never'`); Claude Code additionally applies its prompt-cache guard and cache-TTL
   * cap, while other harnesses extend past `due` to any explicit positive `usage.cache.ttl`.
   * Without `IdleRelease`, all harnesses fall back to `timings`.
   */
  private releaseAt(live: Live, now: number): { due: number; why: string } | null {
    if (live.releaseAfterIdle !== null) {
      return { due: now, why: live.releaseAfterIdle }
    }
    const idleSince = live.idleSince ?? now
    const { releaseHiddenMs, releaseShownMs, releaseUnusedMs } = this.core.timings
    if (!live.used) return { due: idleSince + releaseUnusedMs, why: 'unused' }
    const front = this.parts.viewers.inFront(live.id)
    const hiddenFrom = Math.max(idleSince, live.hiddenSince ?? now)
    const idle = this.deps.idleRelease
    const harness = harnessOf(live.record.agentId)
    if (!idle) {
      const expiry = explicitCacheExpiresAt(live)
      let due = front ? idleSince + releaseShownMs : hiddenFrom + releaseHiddenMs
      let why = front ? 'idle in view' : 'out of view'
      if (expiry !== null && expiry > now && expiry > due) {
        due = expiry
        why = 'cache expired'
      }
      if (
        harness === 'antigravity' &&
        live.agyCompletedSubagentIds.size >= this.core.timings.agyRecycleSubagents
      ) {
        const recycleDue = idleSince + this.core.timings.releaseAgySubagentMs
        if (recycleDue < due) {
          due = recycleDue
          why = 'subagent recycle'
        }
      }
      return { due, why }
    }
    const rule = idle.rule()
    if (!rule) return null
    if (rule.now) return { due: now, why: 'memory critical' }
    if (harness === 'claude-code') {
      const expiry = cacheExpiresAt(live)
      // Never sooner than the shortest wait, as when an attach sent nothing to renew the cache.
      const floor = idleSince + releaseUnusedMs
      // On a version whose resumes lost the cache, a released session would write it all again.
      if (expiry !== null && this.cacheGuarded(live)) {
        return { due: Math.max(expiry, floor), why: 'cache expired' }
      }
      let due = front ? idleSince + rule.inView * MINUTE : hiddenFrom + rule.outOfView * MINUTE
      let why = front ? 'idle in view' : 'out of view'
      // Past it the next turn writes the whole context again anyway, and the process saves little.
      if (expiry !== null && expiry < due) {
        due = expiry
        why = 'cache expired'
      }
      return { due: Math.max(due, floor), why }
    }
    const expiry = explicitCacheExpiresAt(live)
    let due = front ? idleSince + rule.inView * MINUTE : hiddenFrom + rule.outOfView * MINUTE
    let why = front ? 'idle in view' : 'out of view'
    // 非 critical 内存压力下，对携带有效显式 TTL 的会话延后至缓存过期后再释放，避免切页提前击穿缓存。
    if (expiry !== null && expiry > now && expiry > due) {
      due = expiry
      why = 'cache expired'
    }
    // Recycle a long-lived agy process once it has completed enough subagents and sits idle;
    // the session stays open in the UI and resumes in a clean process on the next prompt.
    if (
      harness === 'antigravity' &&
      live.agyCompletedSubagentIds.size >= this.core.timings.agyRecycleSubagents
    ) {
      const recycleDue = idleSince + this.core.timings.releaseAgySubagentMs
      if (recycleDue < due) {
        due = recycleDue
        why = 'subagent recycle'
      }
    }
    return { due, why }
  }

  /** Its version lost the cache on resumes, so it keeps its agent until the cache expires. */
  private cacheGuarded(live: Live): boolean {
    const idle = this.deps.idleRelease
    if (!idle || idle.memoryState() === 'critical') return false
    return idle.guard.holds(live.harnessVersion)
  }

  /** A per-session CLI session whose agent runs and is idle, which the idle limit counts. */
  private idleProcess(live: Live): boolean {
    return (
      live.record.origin !== 'subagent' &&
      PER_SESSION_IDLE_HARNESSES.has(harnessOf(live.record.agentId)) &&
      live.saved &&
      !live.prepared &&
      !live.closing &&
      !this.releasing.has(live.id) &&
      live.connection !== null &&
      live.thread.session.status === 'ready' &&
      !this.holdsAgent(live)
    )
  }

  private checkIdleLimitSoon(): void {
    if (this.limitCheck) return
    this.limitCheck = true
    queueMicrotask(() => {
      this.limitCheck = false
      this.checkIdleLimit()
    })
  }

  /**
   * Over the rule's limit, the least recently used idle sessions let their agent go: those out of
   * view by when they left it or went idle, then those in view by how long they have been idle.
   */
  private checkIdleLimit(): void {
    const limit = this.deps.idleRelease?.rule()?.limit
    if (limit === null || limit === undefined || this.core.stopped) return
    const idle = [...this.core.live.values()].filter((live) => this.idleProcess(live))
    let over = idle.length - limit
    if (over <= 0) return
    const now = this.core.now()
    const order = (live: Live): [number, number] =>
      this.parts.viewers.inFront(live.id)
        ? [1, live.idleSince ?? now]
        : [0, Math.max(live.idleSince ?? now, live.hiddenSince ?? now)]
    idle.sort((a, b) => {
      const [frontA, atA] = order(a)
      const [frontB, atB] = order(b)
      return frontA - frontB || atA - atB
    })
    for (const live of idle) {
      if (over <= 0) break
      if (
        harnessOf(live.record.agentId) === 'claude-code' &&
        this.cacheGuarded(live) &&
        (cacheExpiresAt(live) ?? 0) > now
      ) {
        continue
      }
      over--
      this.release(live, 'over limit')
    }
  }

  /** The idle rule, the memory state or a fallback changed: every idle session is armed again. */
  idleRulesChanged(): void {
    for (const live of this.core.live.values()) {
      if (live.record.origin !== 'subagent') this.refreshRelease(live)
    }
    // One whose agent was let go keeps the time it had.
    for (const id of this.parts.idleCompacts.ids()) {
      if (!this.core.live.has(id)) this.parts.idleCompacts.schedule(id)
    }
  }

  /** Keeps idle-release memory polling active only while at least one local session has a connection. */
  syncIdleRelease(): void {
    const idle = this.deps.idleRelease
    if (!idle) return
    for (const live of this.core.live.values()) {
      if (live.connection !== null) {
        idle.setActive(true)
        return
      }
    }
    idle.setActive(false)
  }

  /**
   * Notes the harness version a session attached on, and for a resume within its prompt cache's
   * lifetime, that its first request is to say how much of the cache it read.
   */
  attachedOn(live: Live, version: string | undefined, resumed: boolean): void {
    live.resumeRead = null
    if (version === undefined) return
    live.harnessVersion = version
    const idle = this.deps.idleRelease
    if (!idle) return
    if (idle.guard.seen(live.record.agentId, version)) {
      this.deps.diagnostics.log('info', `Claude Code is now ${version}: the cache fallback ended`)
      idle.notify()
    }
    // A session the quit let go, not an idle release, says nothing about releasing: across runs
    // the agent may start with other servers and instructions.
    const released = this.idleReleased.delete(live.id)
    const usage = live.thread.session.usage
    const cache = usage?.cache
    if (!resumed || !released || !cache || !usage.used) return
    const expiresAt = cacheExpiresAt(live)
    if (expiresAt !== null && expiresAt > this.core.now()) {
      live.resumeRead = { before: usage.used, lastRequestAt: cache.lastRequestAt, expiresAt }
    }
  }

  /**
   * The first request after a resume within the cache's lifetime: one that read under half the
   * context the session had is a miss, and two in a row on a version put it in fallback.
   */
  checkResumeRead(live: Live, cache: RequestCache | undefined): void {
    const check = live.resumeRead
    live.resumeRead = null
    const idle = this.deps.idleRelease
    const version = live.harnessVersion
    if (!check || !cache || !idle || version === null) return
    const now = this.core.now()
    if (now >= check.expiresAt) return
    const missed = missedCache({ before: check.before, ...cache })
    this.deps.diagnostics.event(
      live.record.agentId,
      missed ? 'cache missed after resume' : 'cache read after resume',
      `${live.id}: Claude Code ${version}, ${Math.round((now - check.lastRequestAt) / 1000)} s ` +
        `after the last request, read ${cache.read} and wrote ${cache.written} tokens of ` +
        `${check.before} before`,
    )
    idle.guard.noteRead(
      live.record.agentId,
      live.record.provider?.providerId ?? null,
      version,
      missed,
    )
    if (!idle.guard.resumed(version, missed)) return
    this.deps.diagnostics.log(
      'warn',
      `Claude Code ${version} lost the prompt cache on two resumes in a row: its idle sessions ` +
        'keep their agent until the cache expires',
    )
    idle.notify()
  }

  /** Stores the session's thread, closes its agent's session and its subagents, and drops it. */
  release(live: Live, why: string): void {
    if (this.releasing.has(live.id)) return
    const cleanIdle = this.holdReason(live) === null
    live.releaseAfterIdle = null
    if (
      harnessOf(live.record.agentId) === 'claude-code' &&
      why !== ACCOUNT_CHANGED_REASON &&
      why !== BRIDGE_ORIGIN_CHANGED_REASON &&
      why !== PROVIDER_LEVELS_CHANGED_REASON
    ) {
      this.idleReleased.add(live.id)
    }
    if (cleanIdle) {
      this.cleanIdleReleased.add(live.id)
    }
    const reason = why === 'unused' && live.typed ? 'typed, nothing sent' : why
    this.deps.diagnostics.event(live.record.agentId, 'session released', `${live.id}: ${reason}`)
    this.parts.providerEfforts.keep(live)
    const run = this.parts.removal
      .closeAll([...this.core.descendants(live.id, 'subagent'), live.record], true)
      .catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not release session ${live.id}: ${(error as Error).message}`,
        )
      })
      .finally(() => this.releasing.delete(live.id))
    this.releasing.set(live.id, run)
  }

  /** Lets the session's agent go, as `release` does, and gives the run to wait for. */
  startRelease(live: Live, why: string): Promise<void> | undefined {
    this.release(live, why)
    return this.releasing.get(live.id)
  }

  isReleasing(sessionId: string): boolean {
    return this.releasing.has(sessionId)
  }

  /** The session's release in progress, if any. */
  releaseRun(sessionId: string): Promise<void> | undefined {
    return this.releasing.get(sessionId)
  }

  isReviving(sessionId: string): boolean {
    return this.reviving.has(sessionId)
  }

  /** The session's revive in progress, if any. */
  reviveRun(sessionId: string): Promise<Live> | undefined {
    return this.reviving.get(sessionId)
  }

  /** Every revive and release in progress. */
  pendingRuns(): Promise<unknown>[] {
    return [...this.reviving.values(), ...this.releasing.values()]
  }

  /** Whether `live` is being let go, closed or removed, or is no longer its session's live one. */
  isLeaving(live: Live): boolean {
    return (
      live.closing ||
      live.removing ||
      this.releasing.has(live.id) ||
      this.parts.removal.isClosing(live.id) ||
      this.core.live.get(live.id) !== live
    )
  }

  /** Whether the session was let go while idle and nothing held it; asked once, by its attach. */
  takeCleanIdleRelease(sessionId: string): boolean {
    return this.cleanIdleReleased.delete(sessionId)
  }

  /** Drops what is kept of a session that left the index. */
  forget(sessionId: string): void {
    this.idleReleased.delete(sessionId)
    this.cleanIdleReleased.delete(sessionId)
  }

  /** The live session, brought back from its stored thread when it is not live. */
  async revive(sessionId: string): Promise<Live> {
    // A session being let go or closed comes back once teardown finishes.
    while (this.releasing.has(sessionId) || this.parts.removal.isClosing(sessionId)) {
      await this.releasing.get(sessionId)
      await this.parts.removal.closeRun(sessionId)
    }
    const live = this.core.live.get(sessionId)
    if (live) return live
    let reviving = this.reviving.get(sessionId)
    if (!reviving) {
      reviving = this.runRevive(sessionId)
        .then((revived) => {
          this.refreshRelease(revived)
          return revived
        })
        .finally(() => this.reviving.delete(sessionId))
      this.reviving.set(sessionId, reviving)
    }
    return reviving
  }

  /**
   * Its subagents come back with it, so an update the agent sends about one adds to the thread it
   * has rather than starting it again.
   */
  private async runRevive(sessionId: string): Promise<Live> {
    const rootRecord = this.core.recordOf(sessionId)
    // One whose worktree is being deleted comes back to what that left, not to an attach that fails.
    const folder = rootRecord.worktree?.path
    if (folder) await this.parts.worktrees.worktreeRemovals.get(pathKey(folder, this.deps.platform))
    // 全 harness 历史子代理统一改为按需单条恢复/只读分页，恢复父会话时不再一次性将全部子代理读进宿主内存。
    const tree = [rootRecord]
    const threads = await Promise.all(
      tree.map((record) =>
        this.core.live.has(record.id) ? null : this.parts.checkpoints.readThread(record, true),
      ),
    )
    const existing = this.core.live.get(sessionId)
    if (existing) return existing
    const record = this.core.recordOf(sessionId)
    const stored = threads[0]
    if (
      !stored ||
      isEmptyStoredThread(
        record,
        stored.entries.map((item) => item.entry),
        0,
        null,
        stored.setAside.length,
      )
    ) {
      // Keep a removed agent's uncached session closed so operations such as switching agents can
      // still take over instead of failing in an unrecoverable replay. Likewise, a gone-worktree
      // session stays closed until a user message explicitly triggers worktree recreation.
      if (
        !this.deps.agents.has(record.agentId) ||
        this.deps.agents.isDisabled?.(record.agentId) === true ||
        record.worktree?.removed === 'branch'
      ) {
        const live = this.parts.attach.makeLive(record, true, 'closed')
        if (stored && stored.session.config.length > 0) {
          live.thread.session.config = this.deps.agents.restoreConfig(
            record.agentId,
            stored.session.config,
            record,
          )
        }
        return live
      }
      // Swarm Worker 子代理不单独启动新进程，保留就绪内存态并交由父进程按需加载。
      if (record.origin === 'subagent') {
        const live = this.parts.attach.makeLive(record, true, 'ready')
        if (stored?.session.subagent) {
          live.thread.session.subagent = stored.session.subagent
        }
        return live
      }
      // Nothing stored, an empty cached replay, or nothing readable: replay from the agent.
      const live = this.parts.attach.makeLive(record, true, 'starting')
      if (stored && stored.session.config.length > 0) {
        live.thread.session.config = this.deps.agents.restoreConfig(
          record.agentId,
          stored.session.config,
          record,
        )
      }
      await this.parts.connection.runOpening(live)
      this.parts.replays.refuseStopped(live)
      return live
    }
    // What an agent that worked on without the app wrote comes from the agent itself.
    const outside = this.parts.kept.waits(record) ? 'current' : await this.outsideState(record)
    tree.forEach((item, i) => {
      const stored = threads[i]
      if (stored && !this.core.live.has(item.id) && this.core.records.has(item.id)) {
        const filled = this.parts.attach.makeLive(item, true, 'closed')
        this.parts.connection.fill(filled, stored)
        this.parts.runningTurns.takeBack(filled)
      }
    })
    const live = this.core.live.get(sessionId)!
    if (outside === 'held') {
      this.core.update(live, { heldOutside: true })
    } else if (outside === 'written') {
      // The stored thread lacks what the outside program wrote: the agent's history replaces it.
      await this.parts.connection.runOpening(live)
      this.parts.replays.refuseStopped(live)
    }
    return live
  }

  /** Whether a harness uses tail-baseline comparison (no per-line entrypoint stamp). */
  usesTailBaseline(harness: HarnessId): boolean {
    return harness === 'pi' || harness === 'codex'
  }

  /** Whether a program outside Kettu may share the session: a user's Claude Code, Codex, or Pi session. */
  sharedOutside(record: SessionRecord): boolean {
    const harness = harnessOf(record.agentId)
    return (
      this.deps.outside !== undefined &&
      (harness === 'claude-code' || harness === 'codex' || harness === 'pi') &&
      record.origin === 'user' &&
      record.acpSessionId !== '' &&
      this.deps.agents.has(record.agentId)
    )
  }

  /** Whether a program outside Kettu has the session open, such as a terminal. */
  async heldBy(record: SessionRecord): Promise<boolean> {
    if (!this.sharedOutside(record)) return false
    const holder = await this.deps
      .outside!.holder(record.agentId, record.acpSessionId, record.configDir ?? null)
      .catch(() => null)
    return holder !== null
  }

  /** Whether a program outside Kettu wrote to the session since its thread last took that. */
  async writtenOutside(record: SessionRecord): Promise<boolean> {
    if (!this.sharedOutside(record)) return false
    const pendingNote = this.parts.viewers.notingTail.get(record.id)
    if (pendingNote) await pendingNote.catch(() => {})
    const tail = await this.deps
      .outside!.tail(record.agentId, workDir(record), record.acpSessionId, record.configDir ?? null)
      .catch(() => null)
    if (!tail?.outside) return false
    if (this.usesTailBaseline(harnessOf(record.agentId))) {
      // For pre-existing cached Codex/Pi sessions without a recorded baseline, replay only when
      // the transcript file mtime is newer than the session's last updatedAt; otherwise backfill.
      if (record.outsideTail === undefined) {
        if (tail.updatedAt !== undefined && tail.updatedAt > record.updatedAt) return true
        record.outsideTail = tail.uuid
        this.core.saveIndex(record.id)
        return false
      }
      return tail.uuid !== record.outsideTail
    }
    return tail.uuid !== record.outsideTail
  }

  /**
   * Where a shared session stands against a program outside Kettu: `held` while one has it open,
   * `written` once one wrote what the stored thread lacks, else `current`. A held session is not
   * read, since its writer is not done.
   */
  async outsideState(record: SessionRecord): Promise<'held' | 'written' | 'current'> {
    if (await this.heldBy(record)) return 'held'
    return (await this.writtenOutside(record)) ? 'written' : 'current'
  }

  /** Keeps the last message an outside program wrote that the thread now holds, after a replay or turn. */
  noteOutsideTail(record: SessionRecord): Promise<void> {
    const harness = harnessOf(record.agentId)
    if (
      !this.deps.outside ||
      (harness !== 'claude-code' && !this.usesTailBaseline(harness)) ||
      record.acpSessionId === ''
    ) {
      return Promise.resolve()
    }
    const prev = this.parts.viewers.notingTail.get(record.id)
    const run = (async () => {
      if (prev) await prev.catch(() => {})
      if (this.core.stopped || !this.core.has(record.id) || record.acpSessionId === '') return
      const tail = await this.deps
        .outside!.tail(
          record.agentId,
          workDir(record),
          record.acpSessionId,
          record.configDir ?? null,
        )
        .catch(() => null)
      if (!tail?.outside || tail.uuid === record.outsideTail) return
      record.outsideTail = tail.uuid
      this.core.saveIndex(record.id)
    })().finally(() => {
      if (this.parts.viewers.notingTail.get(record.id) === run)
        this.parts.viewers.notingTail.delete(record.id)
    })
    this.parts.viewers.notingTail.set(record.id, run)
    return run
  }

  /**
   * Deduplicated outside-write resync for a session: when idle and new external transcript lines
   * exist, releases the live handle without advancing `outsideTail` and revives so `runOpening`
   * replays the full updated history.
   */
  syncLiveOutside(sessionId: string): Promise<Live | null> {
    const existing = this.parts.viewers.outsideSyncing.get(sessionId)
    if (existing) return existing
    const run = this.runSyncLiveOutside(sessionId).finally(() => {
      if (this.parts.viewers.outsideSyncing.get(sessionId) === run)
        this.parts.viewers.outsideSyncing.delete(sessionId)
    })
    this.parts.viewers.outsideSyncing.set(sessionId, run)
    return run
  }

  private async runSyncLiveOutside(sessionId: string): Promise<Live | null> {
    if (this.core.stopped || !this.core.has(sessionId)) return null
    const record = this.core.records.get(sessionId)
    if (!record || !this.sharedOutside(record)) return this.core.live.get(sessionId) ?? null
    const current = this.core.live.get(sessionId)
    if (!current) {
      if (!(await this.writtenOutside(record))) return null
      if (this.core.stopped || !this.core.has(sessionId)) return null
      return this.revive(sessionId)
    }
    if (current.opening) {
      await current.opening
      this.parts.replays.refuseStopped(current)
      return this.core.live.get(sessionId) ?? current
    }
    if (
      current.thread.session.heldOutside === true ||
      current.closing ||
      current.removing ||
      this.releasing.has(sessionId) ||
      this.parts.removal.closing.has(sessionId) ||
      this.holdReason(current, { ignorePromptSubmitHold: true }) !== null
    ) {
      return current
    }
    if (!(await this.writtenOutside(current.record))) {
      return this.core.live.get(sessionId) ?? current
    }
    const latest = this.core.live.get(sessionId)
    if (
      latest !== current ||
      current.closing ||
      current.removing ||
      this.releasing.has(sessionId) ||
      this.parts.removal.closing.has(sessionId) ||
      this.holdReason(current, { ignorePromptSubmitHold: true }) !== null
    ) {
      return latest ?? null
    }
    await this.parts.removal.closeAll(
      [...this.core.descendants(current.id, 'subagent'), current.record],
      true,
      {
        preserveOutsideTail: true,
      },
    )
    if (this.core.stopped || !this.core.has(sessionId)) return null
    return this.revive(sessionId)
  }

  /** Revives a session for sending and resyncs any external transcript writes before dispatch. */
  async reviveForSend(sessionId: string): Promise<Live> {
    const inFlightSync = this.parts.viewers.outsideSyncing.get(sessionId)
    if (inFlightSync) await inFlightSync.catch(() => null)
    const wasLive = this.core.live.has(sessionId)
    const revived = await this.revive(sessionId)
    if (!wasLive || inFlightSync) return revived
    const synced = (await this.syncLiveOutside(sessionId)) ?? revived
    if (
      this.core.stopped ||
      this.parts.switching.isLiveCurrent(sessionId, synced) ||
      this.parts.switching.isTeardownPending(sessionId) ||
      !this.core.has(sessionId) ||
      this.core.isArchived(this.core.recordOf(sessionId))
    ) {
      return synced
    }
    // The transcript check reads files with nothing holding the session yet, so an account change
    // may have let it go meanwhile: the message waits and goes to the agent's next process.
    return this.revive(sessionId)
  }
}
