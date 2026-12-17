// Whether a session is at work: its own turn, its background work and its sub-sessions', for the
// badge, the release and the list.

import type { RunningWork, StillRunning } from '@shared/agent-host'
import { isWorkingSessionStatus } from '@shared/bots'
import type { BackgroundWork, BusyCounts } from '@shared/host-control'
import type { AgentId, SessionStatus } from '@shared/thread'
import { t } from '../i18n'
import { sanitizedTitle } from '../session-titles'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { CONNECTED, WORKING_STATUSES } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

/** Notes when each of `ids` began to wait, and forgets the requests that no longer do. */
function stampWaiting(live: Live, ids: readonly string[], now: number): void {
  const current = new Set(ids)
  for (const id of live.waitingSince.keys()) if (!current.has(id)) live.waitingSince.delete(id)
  for (const id of ids) if (!live.waitingSince.has(id)) live.waitingSince.set(id, now)
}

export function sameStillRunning(a: StillRunning | null, b: StillRunning | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return (
    a.commands === b.commands &&
    a.subagents === b.subagents &&
    a.monitors === b.monitors &&
    a.scheduled === b.scheduled &&
    a.reportsBack === b.reportsBack &&
    a.unnamed === b.unnamed
  )
}

export class SessionActivityState {
  /** Whether each started session last counted as unfinished work for its starter or parent. */
  private readonly busyShown = new Map<string, boolean>()
  private badgeCount = 0
  private waitingIds = '{}'
  private busyCounts: BusyCounts = { running: 0, waiting: 0 }

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'cards' | 'events'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'botAccess' | 'recovery' | 'runs' | 'sideChat' | 'stop' | 'switching'
    >,
  ) {}

  connectedCount(agentId: AgentId, includePrepared = true): number {
    let count = 0
    for (const live of this.core.live.values()) {
      if (!includePrepared && live.prepared) continue
      if (live.record.agentId === agentId && CONNECTED.has(live.thread.session.status)) count++
    }
    return count
  }

  /**
   * Whether `live` currently has active work (a running turn, pending user prompt/approval,
   * background command/timer, or running/waiting subagent).
   */
  private isSessionBusy(live: Live): boolean {
    if (live.closing && !live.connection && !live.turn && !live.agentTurn) return false
    if (
      live.prepared &&
      !live.turn &&
      !live.agentTurn &&
      !live.background &&
      live.scheduled === 0 &&
      this.parts.botAccess.waitingCountOf(live) === 0
    ) {
      return false
    }
    const { status, waitingBackground, background } = live.thread.session
    if (WORKING_STATUSES.has(status)) return true
    if (live.turn !== null || live.agentTurn) return true
    if (live.opening || live.attaching || this.parts.switching.hasActiveTransition(live))
      return true
    if (this.parts.botAccess.waitingCountOf(live) > 0) return true
    if (live.background || live.scheduled > 0 || waitingBackground === true) return true
    if ((background ?? []).some((task) => task.status === 'running')) return true
    if (this.parts.sideChat.sideRuns.has(live.id) || this.parts.sideChat.sideQueues.has(live.id))
      return true
    if (live.record.origin === 'subagent') {
      return live.childRunning
    }
    if (this.workingSubagents(live).length > 0) return true
    for (const record of this.core.descendants(live.id, 'subagent')) {
      const child = this.core.live.get(record.id)
      if (child && this.parts.botAccess.waitingCountOf(child) > 0) return true
    }
    return false
  }

  busyCount(agentId: AgentId): number {
    let count = 0
    for (const live of this.core.live.values()) {
      if (live.record.agentId !== agentId) continue
      // Subagents attached to a live root are evaluated via `workingSubagents(root)` so the
      // parent's authoritative `backgroundListed` list prevents stale subagent state from pinning
      // busy forever; only evaluate orphaned subagents on their own.
      if (live.record.origin === 'subagent' && this.core.rootOf(live) !== null) continue
      if (this.isSessionBusy(live)) count++
    }
    return count
  }

  /**
   * Whether `live` currently has active or unfinished ACP conversation/turn activity that could
   * race with external CLI startup recovery (e.g. `agy usage --json`). Keeps counting
   * `waitingBackground` (where the ACP `session/prompt` RPC is still open), active background
   * commands, and working subagents, while excluding idle sessions that only hold scheduled
   * timers/crons or post-turn non-blocking waiting cards.
   */
  private hasActiveTurnActivity(live: Live): boolean {
    if (live.closing && !live.connection && !live.turn && !live.agentTurn) return false
    if (live.prepared && !live.turn && !live.agentTurn && !live.background) return false
    const { status, waitingBackground, background } = live.thread.session
    if (WORKING_STATUSES.has(status)) return true
    if (live.turn !== null || live.agentTurn) return true
    if (live.opening || live.attaching || live.rewinding) return true
    if (waitingBackground === true) return true
    if (live.background) return true
    if (
      (background ?? []).some(
        (task) =>
          task.status === 'running' &&
          task.schedule?.mode !== 'timer' &&
          task.schedule?.mode !== 'cron',
      )
    ) {
      return true
    }
    if (this.parts.sideChat.sideRuns.has(live.id) || this.parts.sideChat.sideQueues.has(live.id))
      return true
    if (live.record.origin === 'subagent') {
      return live.childRunning
    }
    if (this.workingSubagents(live).length > 0) return true
    return false
  }

  activeTurnCount(agentId: AgentId): number {
    let count = 0
    for (const live of this.core.live.values()) {
      if (live.record.agentId !== agentId) continue
      if (live.record.origin === 'subagent' && this.core.rootOf(live) !== null) continue
      if (this.hasActiveTurnActivity(live)) count++
    }
    return count
  }

  /** 汇总 Swarm 根会话及全部后代子代理的待审批/提问数量。 */
  swarmWaitingApprovalCount(rootId: string, ownCount: number, now: number): number {
    let total = ownCount
    for (const sub of this.core.descendants(rootId, 'subagent')) {
      const subLive = this.core.live.get(sub.id)
      const subPersisted =
        !subLive && sub.archivedAt === undefined ? (sub.waitingDecisions?.length ?? 0) : 0
      total +=
        (subLive ? this.parts.botAccess.waitingCountOf(subLive, now) : subPersisted) +
        (this.deps.cards?.waiting(sub.id) ?? 0)
    }
    return total
  }

  /** 沿 parentId 链查找给定子代理会话对应的活跃根会话。 */
  swarmRootLiveOf(sessionId: string): Live | null {
    let current = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    const seen = new Set<string>()
    while (current && current.origin === 'subagent' && current.parentId && !seen.has(current.id)) {
      seen.add(current.id)
      current =
        this.core.live.get(current.parentId)?.record ?? this.core.records.get(current.parentId)
    }
    return current && current.origin !== 'subagent'
      ? (this.core.live.get(current.id) ?? null)
      : null
  }

  /**
   * Whether a Bot's session waits, between its turns, on work it started: its subagents, the
   * sessions it started and theirs, and reports on their way to it. Its work is done only once
   * none is left.
   */
  workPending(record: SessionRecord, status: SessionStatus): boolean {
    if (!record.bot || record.origin === 'subagent') return false
    if (status !== 'ready' && status !== 'closed') return false
    return this.familyBusy(record.id, false)
  }

  /** Whether a session or anything under it still works; `ownTurn` counts its own turn too. */
  familyBusy(sessionId: string, ownTurn: boolean): boolean {
    const own = this.core.live.get(sessionId)
    if (own && this.workOpen(own, ownTurn)) return true
    if ((this.parts.runs.reportsOwed.get(sessionId) ?? 0) > 0) return true
    for (const record of this.parts.stop.cascadeDescendants(sessionId)) {
      // A subagent counts through its parent's report, which knows when one ended unseen.
      if (record.origin === 'subagent') continue
      if ((this.parts.runs.reportsOwed.get(record.id) ?? 0) > 0) return true
      const live = this.core.live.get(record.id)
      if (live && this.workOpen(live, true)) return true
    }
    return false
  }

  private workOpen(live: Live, ownTurn: boolean): boolean {
    if (ownTurn && (isWorkingSessionStatus(live.thread.session.status) || live.turn)) return true
    if (live.pendingInterSession.length > 0 || live.deliveringInterSession) return true
    if (live.agentTurn) return true
    if (this.hasActiveBackgroundWork(live)) return true
    return this.workingSubagents(live).length > 0
  }

  /** 判断会话是否仍有运行中的后台任务（后台命令 / Monitor / 工作流或后台等待态，不含纯定时任务）。 */
  private hasActiveBackgroundWork(live: Live): boolean {
    if (live.background || live.thread.session.waitingBackground === true) return true
    return (live.thread.session.background ?? []).some(
      (task) =>
        task.status === 'running' &&
        task.schedule?.mode !== 'timer' &&
        task.schedule?.mode !== 'cron',
    )
  }

  /** Whether the session or one it was started from belongs to a Bot. */
  underBot(sessionId: string): boolean {
    const seen = new Set<string>()
    let id: string | null | undefined = sessionId
    while (id && !seen.has(id)) {
      seen.add(id)
      const record: SessionRecord | undefined =
        this.core.live.get(id)?.record ?? this.core.records.get(id)
      if (!record) return false
      if (record.bot) return true
      id = record.startedBy ?? record.parentId
    }
    return false
  }

  /** Touches the starter or parent of a started session once it starts or stops counting as work. */
  propagateBusy(sessionId: string): void {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin === 'subagent') return
    const upId = record.startedBy ?? record.parentId
    if (!upId || !this.underBot(upId)) return
    const busy = this.familyBusy(sessionId, true)
    if (this.busyShown.get(sessionId) === busy) return
    this.busyShown.set(sessionId, busy)
    this.core.touch(upId)
  }

  updateBadge(): void {
    let count = 0
    const waiting: Record<string, string[]> = {}
    const now = this.core.now()
    for (const live of this.core.live.values()) {
      // bot_work 的工具权限由所属 Bot 接管或上报到主对话，此处仅计入无法上报的直审等待项（站点/应用/设备/控制等）。
      const liveCount =
        live.record.origin === 'bot_work'
          ? this.parts.botAccess.directWaitingCountOf(live, now)
          : this.parts.botAccess.waitingCountOf(live, now)
      const ids =
        live.record.origin === 'bot_work'
          ? this.parts.botAccess.directWaitingIdsOf(live, now)
          : this.parts.botAccess.waitingIdsOf(live, now)
      count += liveCount
      if (ids.length > 0) waiting[live.id] = ids
      stampWaiting(live, ids, now)
    }
    for (const id of this.core.waitingDecisionRecords) {
      if (this.core.live.has(id)) continue
      const record = this.core.records.get(id)
      if (!record || record.archivedAt !== undefined) continue
      const pending = record.waitingDecisions
      if (!pending || pending.length === 0) continue
      count += pending.length
      waiting[record.id] = [...pending]
    }
    // One request can end as another starts, which leaves the count as it was.
    const json = JSON.stringify(waiting)
    if (json !== this.waitingIds) {
      this.waitingIds = json
      this.deps.events.waiting(waiting)
    }
    if (count === this.badgeCount) return
    this.badgeCount = count
    this.deps.events.badge(count)
  }

  /** A session's status or pending requests show in its summary, so each change passes here. */
  updateBusy(changedId?: string): void {
    const now = this.core.now()
    if (changedId !== undefined) {
      this.core.syncSessionBusy(changedId, now)
      for (const id of this.core.botTargetWaitIds) {
        if (id !== changedId) this.core.syncSessionBusy(id, now)
      }
    } else {
      this.core.runningSessionIds.clear()
      this.core.waitingSessionIds.clear()
      this.core.botTargetWaitIds.clear()
      for (const live of this.core.live.values()) {
        this.core.syncSessionBusy(live.id, now)
      }
      for (const id of this.core.waitingDecisionRecords) {
        if (!this.core.live.has(id)) this.core.syncSessionBusy(id, now)
      }
    }
    const running = this.core.runningSessionIds.size
    const waiting = this.core.waitingSessionIds.size
    if (running !== this.busyCounts.running || waiting !== this.busyCounts.waiting) {
      this.busyCounts = { running, waiting }
      this.deps.events.busy(this.busyCounts)
    }
    this.parts.recovery.syncRunningSnapshot()
  }

  /**
   * Why a session needs its agent now, or null: work runs, waits for the user, or runs on unseen.
   * Once the agent listed its background work, that list alone says whether subagents run, so a
   * subagent whose end never came does not keep the agent; one waiting for the user still does.
   */
  /** 会话内是否仍存在尚未发送/处理的 report_problem 草稿卡。 */
  hasOpenProblemReport(live: Live): boolean {
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'problem_report' && entry.outcome === null) return true
    }
    return false
  }

  /**
   * The session's subagents that run or wait for the user. Once the agent listed its background
   * work, a running one counts only while that list says work runs.
   */
  workingSubagents(live: Live): { child: Live; waiting: boolean }[] {
    const out: { child: Live; waiting: boolean }[] = []
    for (const record of this.core.descendants(live.id, 'subagent')) {
      const child = this.core.live.get(record.id)
      if (!child) continue
      const childStatus = child.thread.session.status
      if (child.permissions.size > 0 || childStatus === 'awaiting_permission') {
        out.push({ child, waiting: true })
        continue
      }
      if (live.backgroundListed && !live.background) continue
      if (
        child.childRunning ||
        child.background ||
        childStatus === 'running' ||
        childStatus === 'starting'
      ) {
        out.push({ child, waiting: false })
      }
    }
    return out
  }

  /**
   * What a top-level session currently runs in the background (both between turns and while a turn
   * is active), by its agent's reports, for the composer live dock and idle sidebar rows; null
   * when the session is inactive or nothing runs in the background.
   */
  stillRunning(live: Live): StillRunning | null {
    const { status, waitingBackground } = live.thread.session
    if (live.record.origin === 'subagent') return null
    const idleWaiting = status === 'running' && waitingBackground === true
    if (status !== 'ready' && status !== 'running' && status !== 'awaiting_permission') {
      return null
    }
    const hasSwarm = Boolean(live.thread.session.swarm)
    const subagents = this.workingSubagents(live).length
    const workingSwarmMembers =
      live.thread.session.swarm?.members.filter(
        (member) => member.role !== 'coordinator' && member.state === 'working',
      ).length ?? 0
    const activeSubagents = Math.max(subagents, workingSwarmMembers)

    let commands = 0
    let monitors = 0
    let scheduled = 0
    let passiveDaemons = 0
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') scheduled++
      else if (task.kind === 'monitor') monitors++
      else if (
        (task.daemon === true && !task.schedule) ||
        (hasSwarm && activeSubagents === 0 && task.kind === 'shell' && !task.schedule)
      ) {
        passiveDaemons++
      } else {
        commands++
      }
    }
    const totalScheduled = Math.max(scheduled, live.scheduled)
    if (commands + monitors + totalScheduled + activeSubagents === 0) {
      if (!idleWaiting) return null
      if (passiveDaemons > 0 || hasSwarm || live.turn?.notifiedByWait === true) {
        return null
      }
      return { commands: 0, subagents: 0, reportsBack: true, unnamed: true }
    }
    return {
      commands,
      subagents: activeSubagents,
      ...(monitors > 0 ? { monitors } : {}),
      ...(totalScheduled > 0 ? { scheduled: totalScheduled } : {}),
      reportsBack: idleWaiting || live.connection?.reportsBack === true,
    }
  }

  /** Sends the session's summary again once its running background work changed. */
  showStillRunning(live: Live): void {
    if (!sameStillRunning(this.stillRunning(live), live.stillShown)) this.core.touch(live.id)
  }

  /** What the session runs beside a turn, as `holdReason` counts it; null when nothing. */
  backgroundWork(live: Live): BackgroundWork | null {
    const commands: string[] = []
    const tasks: string[] = []
    let listedScheduled = 0
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') {
        listedScheduled++
        tasks.push(task.title)
      } else {
        ;(task.kind === 'shell' ? commands : tasks).push(task.title)
      }
    }
    const subagents = this.workingSubagents(live).map(
      ({ child }) =>
        child.thread.session.subagent?.description ??
        child.thread.session.title ??
        t('session.untitled'),
    )
    const extraScheduled = Math.max(0, live.scheduled - listedScheduled)
    const named = commands.length + tasks.length + subagents.length > 0
    const unnamed = live.background && !named
    if (!named && !unnamed && extraScheduled === 0) return null
    return { commands, tasks, subagents, scheduled: extraScheduled, unnamed }
  }

  /** What ending the session's agent would stop; null when nothing runs. */
  private workOf(live: Live): RunningWork | null {
    const status = live.thread.session.status
    const turn = live.turn !== null || status === 'running'
    const waiting = this.parts.botAccess.waitingCountOf(live)
    const background = this.backgroundWork(live)
    if (!turn && waiting === 0 && !background) return null
    return {
      sessionId: live.id,
      agentId: live.record.agentId,
      title:
        live.record.customTitle ?? sanitizedTitle(live.thread.session.title ?? live.record.title),
      turn,
      waiting,
      commands: background?.commands ?? [],
      tasks: background?.tasks ?? [],
      subagents: background?.subagents ?? [],
      scheduled: background?.scheduled ?? 0,
      unnamed: background?.unnamed ?? false,
    }
  }

  /**
   * What ending these sessions and their sub-sessions would stop, for the ones with any: a session
   * not in memory runs nothing. Subagents count with the session that started them.
   */
  runningWork(sessionIds: readonly string[]): RunningWork[] {
    const seen = new Set<string>()
    const out: RunningWork[] = []
    for (const id of sessionIds) {
      const record = this.core.live.get(id)?.record ?? this.core.records.get(id)
      if (!record) continue
      for (const item of [record, ...this.core.descendants(id)]) {
        if (item.origin === 'subagent' || seen.has(item.id)) continue
        seen.add(item.id)
        const live = this.core.live.get(item.id)
        const work = live ? this.workOf(live) : null
        if (work) out.push(work)
      }
    }
    return out
  }
}
