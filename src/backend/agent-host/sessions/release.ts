// Releasing: an idle session lets its agent go, so a CLI runs only for the sessions in use. Its
// thread is stored, and `revive` brings the session back from it: live without its agent, in
// `closed`, until a turn or a setting needs one. Also says whether a program outside Kettu has a
// session open or wrote to it since.

import type { SessionUsageItem } from '@shared/agent-host'
import { harnessOf, type SessionUsageCost } from '@shared/thread'
import {
  estimateSessionCostFromTurns,
  hasValidSessionCost,
  resolveSessionUsageCost,
  type TurnCostSample,
  type TurnUsage,
} from '@shared/turn-usage'
import { missedCache } from '../lifecycle/idle-release'
import type { RequestCache } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { MINUTE, workDir } from './records'
import { isEmptyStoredThread } from './thread-entries'
import { ACCOUNT_CHANGED_REASON } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isPlaceholderSessionCost, hasReportedSessionCost } from '@shared/turn-usage'

/** Harnesses that keep one full CLI process per live session and share the idle process budget. */
const PER_SESSION_IDLE_HARNESSES: ReadonlySet<string> = new Set([
  'claude-code',
  'antigravity',
  'codebuddy',
])

/** How long a prompt cache lasts when the agent's own records do not say. */
const CACHE_TTL_MS = 5 * MINUTE

/** When the session's prompt cache expires, from its main thread's latest request, if any. */
function cacheExpiresAt(live: Live): number | null {
  const cache = live.thread.session.usage?.cache
  return cache ? cache.lastRequestAt + (cache.ttl ?? CACHE_TTL_MS) : null
}

/** 非 claude-code 会话仅在显式携带正数 `usage.cache.ttl` 时才返回缓存过期时间，避免无显式 TTL 的会话被默认 5 分钟兜底拖住空闲释放。 */
function explicitCacheExpiresAt(live: Live): number | null {
  const cache = live.thread.session.usage?.cache
  return cache && cache.ttl !== null && cache.ttl > 0 ? cache.lastRequestAt + cache.ttl : null
}

export class SessionRelease {
  /** Sessions being brought back from their stored threads, by id. */
  private readonly reviving = new Map<string, Promise<Live>>()
  /** Idle sessions being let go, by id. */
  private readonly releasing = new Map<string, Promise<void>>()
  /** A look at the idle limit is due once the current work is done. */
  private limitCheck = false
  /** Sessions let go for idleness since this host started, whose resume the cache guard checks. */
  private readonly idleReleased = new Set<string>()
  /** Sessions cleanly released while idle (`holdReason === null`), consumed on next attach/resume. */
  private readonly cleanIdleReleased = new Set<string>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botMainHasActiveWork'
      | 'botWorkHasActiveRequest'
      | 'diagnostics'
      | 'idleRelease'
      | 'outside'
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
      | 'removal'
      | 'rewind'
      | 'sideChat'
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
    if (this.parts.sideChat.hasSideQuestions(live.id)) return 'side question'
    const [first] = this.parts.activity.workingSubagents(live)
    if (first) return first.waiting ? 'subagent waiting' : 'subagent'
    if (this.deps.botMainHasActiveWork?.(live.id)) return 'bot work'
    if (live.record.origin === 'bot_work' && this.deps.botWorkHasActiveRequest?.(live.id)) {
      return 'bot work'
    }
    if (this.deps.workflowStepActive?.(live.id)) return 'workflow step'
    return null
  }

  private holdsAgent(live: Live): boolean {
    return this.holdReason(live) !== null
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
    const turnUsageReader = this.deps.usage?.sessionTurnUsage
    return await Promise.all(
      unique.map(async (sessionId) => {
        const live = this.core.live.get(sessionId)
        if (live) {
          const agentId = live.record.agentId
          const raw = live.thread.session.usage
          if (raw && hasReportedSessionCost(raw.cost, agentId)) {
            return { sessionId, usage: resolveSessionUsageCost(raw, null, { agentId }) }
          }
          let estimated: SessionUsageCost | null = null
          if (live.partial) {
            const storedCost = stored[sessionId]?.cost
            if (
              storedCost &&
              hasValidSessionCost(storedCost) &&
              storedCost.source === 'estimated'
            ) {
              estimated = storedCost
            }
          }
          if (!estimated) {
            const samples: TurnCostSample[] = []
            let hasLegacyTurnEnd = false
            for (const entryId of live.thread.order) {
              const entry = live.thread.byId[entryId]
              if (entry?.kind !== 'turn_end') continue
              if (entry.usage) samples.push(entry.usage)
              else hasLegacyTurnEnd = true
            }
            estimated = estimateSessionCostFromTurns(samples)
            if (!estimated && (hasLegacyTurnEnd || live.partial) && turnUsageReader) {
              const byTurn = await turnUsageReader(sessionId).catch(
                () => ({}) as Record<string, TurnUsage>,
              )
              estimated = estimateSessionCostFromTurns(Object.values(byTurn))
            }
          }
          return { sessionId, usage: resolveSessionUsageCost(raw, estimated, { agentId }) }
        }
        const agentId = this.core.records.get(sessionId)?.agentId ?? null
        const storedUsage = stored[sessionId] ?? null
        if (
          storedUsage &&
          hasValidSessionCost(storedUsage.cost) &&
          !isPlaceholderSessionCost(storedUsage.cost, agentId)
        ) {
          return { sessionId, usage: resolveSessionUsageCost(storedUsage, null, { agentId }) }
        }
        let estimated: SessionUsageCost | null = null
        if (turnUsageReader) {
          const byTurn = await turnUsageReader(sessionId).catch(
            () => ({}) as Record<string, TurnUsage>,
          )
          estimated = estimateSessionCostFromTurns(Object.values(byTurn))
        }
        return { sessionId, usage: resolveSessionUsageCost(storedUsage, estimated, { agentId }) }
      }),
    )
  }

  /** Arms the release of the session `from` belongs to, from when it became idle and hidden. */
  refreshRelease(from: Live): void {
    this.deps.agents.sessionActivityChanged?.(from.record.agentId)
    const live = this.core.rootOf(from)
    if (!live) return
    this.parts.activity.showStillRunning(live)
    if (live.releaseTimer) {
      clearTimeout(live.releaseTimer)
      live.releaseTimer = null
    }
    if (this.core.stopped || live.closing || !live.saved || live.record.origin === 'subagent')
      return
    const held = this.holdReason(live)
    if (held !== null) {
      live.idleSince = null
      // A turn is no news; what keeps an idle session's agent is.
      if (held !== live.held && held !== 'turn' && held !== 'running') {
        this.deps.diagnostics.event(live.record.agentId, 'session held', `${live.id}: ${held}`)
      }
      live.held = held
      return
    }
    live.held = null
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
   * Claude Code's follow the idle rule; per-session CLI harnesses also tighten under memory
   * pressure, while the rest follow `timings`.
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
    if (!idle || harness !== 'claude-code') {
      const rule = idle?.rule()
      const critical = rule?.now === true || idle?.memoryState() === 'critical'
      const expiry = explicitCacheExpiresAt(live)
      if (harness === 'antigravity' || harness === 'codebuddy') {
        if (critical) return { due: now, why: 'memory critical' }
        const tight = idle?.memoryState() === 'tight' && rule
        const shownMs = tight ? Math.min(releaseShownMs, rule.inView * MINUTE) : releaseShownMs
        const hiddenMs = tight
          ? Math.min(releaseHiddenMs, rule.outOfView * MINUTE)
          : releaseHiddenMs
        let due = front ? idleSince + shownMs : hiddenFrom + hiddenMs
        let why = front
          ? tight && shownMs < releaseShownMs
            ? 'memory tight'
            : 'idle in view'
          : 'out of view'
        // 非 critical 内存压力下，携带有效 usage.cache 时延后至缓存过期后再释放，避免切页提前击穿缓存。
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
      let due = front ? idleSince + releaseShownMs : hiddenFrom + releaseHiddenMs
      let why = front ? 'idle in view' : 'out of view'
      // 非 critical 内存压力下，对所有携带有效 usage.cache 的 harness 统一等待缓存过期后再回收。
      if (!critical && expiry !== null && expiry > now && expiry > due) {
        due = expiry
        why = 'cache expired'
      }
      return { due, why }
    }
    const rule = idle.rule()
    if (!rule) return null
    if (rule.now) return { due: now, why: 'memory critical' }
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
      this.holdReason(live) === null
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
    if (harnessOf(live.record.agentId) === 'claude-code' && why !== ACCOUNT_CHANGED_REASON) {
      this.idleReleased.add(live.id)
    }
    if (cleanIdle) {
      this.cleanIdleReleased.add(live.id)
    }
    const reason = why === 'unused' && live.typed ? 'typed, nothing sent' : why
    this.deps.diagnostics.event(live.record.agentId, 'session released', `${live.id}: ${reason}`)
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
      if (!this.deps.agents.has(record.agentId) || record.worktree?.removed === 'branch') {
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
      return live
    }
    const outside = await this.outsideState(record)
    tree.forEach((item, i) => {
      const stored = threads[i]
      if (stored && !this.core.live.has(item.id) && this.core.records.has(item.id)) {
        this.parts.connection.fill(this.parts.attach.makeLive(item, true, 'closed'), stored)
      }
    })
    const live = this.core.live.get(sessionId)!
    if (outside === 'held') {
      this.core.update(live, { heldOutside: true })
    } else if (outside === 'written') {
      // The stored thread lacks what the outside program wrote: the agent's history replaces it.
      await this.parts.connection.runOpening(live)
    }
    return live
  }

  /** Whether a program outside Kettu may share the session: a user's Claude Code or Pi session. */
  sharedOutside(record: SessionRecord): boolean {
    const harness = harnessOf(record.agentId)
    return (
      this.deps.outside !== undefined &&
      (harness === 'claude-code' || harness === 'pi') &&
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
    const tail = await this.deps
      .outside!.tail(record.agentId, workDir(record), record.acpSessionId, record.configDir ?? null)
      .catch(() => null)
    if (!tail?.outside) return false
    if (harnessOf(record.agentId) === 'pi') {
      // 对升级前已缓存但尚未记录基线的 Pi 会话，仅当 JSONL 文件修改时间晚于最后记录时间时重放，
      // 否则直接补记当前尾部 id 作为基线，避免无意义的重复重放。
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
   * Where a Claude Code or Pi session stands against a program outside Kettu: `held` while one has
   * it open, `written` once one wrote what the stored thread lacks, else `current`. A held session
   * is not read, since its writer is not done.
   */
  async outsideState(record: SessionRecord): Promise<'held' | 'written' | 'current'> {
    if (await this.heldBy(record)) return 'held'
    return (await this.writtenOutside(record)) ? 'written' : 'current'
  }

  /** Keeps the last message an outside program wrote that the thread now holds, after a replay. */
  async noteOutsideTail(record: SessionRecord): Promise<void> {
    const harness = harnessOf(record.agentId)
    if (!this.deps.outside || (harness !== 'claude-code' && harness !== 'pi')) return
    const tail = await this.deps.outside
      .tail(record.agentId, workDir(record), record.acpSessionId, record.configDir ?? null)
      .catch(() => null)
    if (!tail?.outside || tail.uuid === record.outsideTail) return
    record.outsideTail = tail.uuid
    this.core.saveIndex(record.id)
  }
}
