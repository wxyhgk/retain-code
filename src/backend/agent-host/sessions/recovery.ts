// The sessions that were running when the last host stopped. While sessions run they are kept in
// `running-sessions.json`, so the next launch can tell an update, a restart or a crash cut them
// off, mark them, and resume them on request or, where the settings allow, on their own, a few at a
// time.

import type { BusySession } from '@shared/host-control'
import { PRODUCT_NAME } from '@shared/product'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type {
  FromDevice,
  FromKettuEvent,
  FromSession,
  InterruptedResumeWaiting,
  SessionInterrupted,
  SessionInterruptedReason,
} from '@shared/thread'
import {
  normalizeUpdateResumeSessions,
  type UpdateResumeFile,
  type UpdateResumeSession,
} from '@shared/update-resume'
import { HostError } from '../errors'
import { t } from '../i18n'
import {
  isFreshInterruption,
  nextAutoResumes,
  restartResumePrompt,
} from '../lifecycle/restart-resume'
import type { RunningSessionsFile } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { canSend, isFolder, isRecoverableInterruptedOrigin, UNUSABLE_STATES } from './records'
import { busyError } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import type { SessionRecord, RunningSessionSnapshot } from '../storage'

/** Default maximum concurrent sessions auto-resumed at once after an app update restart. */
const DEFAULT_UPDATE_AUTO_RESUME_CONCURRENCY = 2

/** Marks Kettu's interrupted-resume prompt so the thread renders it as a Kettu divider. */
function interruptedResumeFrom(interrupted: SessionInterrupted, appVersion?: string): FromSession {
  const waiting: InterruptedResumeWaiting | undefined = interrupted.waitingForUser
    ? 'user'
    : interrupted.waitingBackground
      ? 'background'
      : undefined
  const version = appVersion?.trim() || undefined
  const event: FromKettuEvent = {
    kind: 'resumed',
    reason: interrupted.reason,
    ...(waiting !== undefined ? { waiting } : {}),
    ...(version !== undefined ? { version } : {}),
  }
  return { sessionId: '', title: '', report: false, event }
}

/** Builds a side-effect-safe continuation prompt when the user explicitly resumes an interrupted session. */
function interruptedResumePrompt(interrupted: SessionInterrupted): string {
  if (interrupted.waitingForUser) {
    return `${PRODUCT_NAME} restarted while this session was waiting for user approval or input. Review the current workspace state, avoid repeating any already-completed side effects, and tell me what still needs confirmation or continue from where you left off.`
  }
  if (interrupted.waitingBackground) {
    if (interrupted.reason === 'update') {
      return `${PRODUCT_NAME} restarted to install an update while this session was waiting on background tasks or subagents. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.`
    }
    if (interrupted.reason === 'crash') {
      return `${PRODUCT_NAME} exited unexpectedly while this session was waiting on background tasks or subagents. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.`
    }
    return `${PRODUCT_NAME} restarted while this session was waiting on background tasks or subagents. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.`
  }
  if (interrupted.reason === 'update') {
    return `${PRODUCT_NAME} restarted to install an update while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.`
  }
  if (interrupted.reason === 'crash') {
    return `${PRODUCT_NAME} exited unexpectedly while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.`
  }
  return `${PRODUCT_NAME} restarted while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.`
}

export class SessionRecovery {
  /** Running-session snapshot loaded from the prior host launch, consumed once at startup. */
  private previousRunning: RunningSessionsFile | null = null
  /** Last running-session snapshot state to avoid redundant disk writes without JSON stringify. */
  private lastRunningSnapshot: {
    gracefulShutdown: boolean
    entries: readonly {
      sessionId: string
      waitingForUser: boolean
      waitingBackground: boolean
      origin: SessionRecord['origin'] | undefined
      parentId: string | undefined
    }[]
  } | null = null
  /** Heartbeat timer refreshing `running-sessions.json` while any session is actively running. */
  private runningHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  /** Guards against double-click duplicate prompts while an interrupted session is resuming. */
  private readonly resumingInterrupted = new Set<string>()
  /** Update-interrupted sessions waiting for a startup auto-resume concurrency slot, newest first. */
  private readonly updateAutoResumeQueue: string[] = []
  /** Sessions currently holding a post-update auto-resume concurrency slot (launching or running). */
  private readonly updateAutoResuming = new Set<string>()
  /** Sessions currently inside the async revive/attach/send launch phase of post-update auto-resume. */
  private readonly updateAutoResumeLaunching = new Set<string>()
  /** Re-entrancy guard for draining the post-update auto-resume queue. */
  private updateAutoResumeDraining = false
  /** Requests another drain pass when a slot freed mid-drain. */
  private updateAutoResumeDrainAgain = false

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'appVersion'
      | 'botPaused'
      | 'diagnostics'
      | 'file'
      | 'runningSessions'
      | 'settings'
      | 'updateAutoResumeConcurrency'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'compact'
      | 'connection'
      | 'prompts'
      | 'release'
      | 'reports'
      | 'summaries'
      | 'switching'
      | 'worktrees'
    >,
  ) {}

  /**
   * Single source of truth for whether a live session is actively executing work, awaiting user
   * approval/input, or waiting on background tasks/subagents. Covers all session origins (`user`,
   * `bot_main`, `bot_work`, `task`, `routine`, and `subagent`) while excluding unsaved sessions,
   * prepared drafts, archived/closing/removing sessions, and idle ready sessions only holding
   * finished-turn background shell commands.
   */
  activeRunningState(
    live: Live,
    options: { includeCancelling?: boolean } = {},
  ): RunningSessionSnapshot | null {
    if (
      !live.saved ||
      live.prepared !== null ||
      live.closing ||
      live.removing ||
      (!options.includeCancelling && live.turn?.cancelRequested) ||
      this.core.isArchived(live.record) ||
      this.parts.worktrees.isProjectArchived(live.record)
    ) {
      return null
    }
    const { status, waitingBackground, turnStartedAt } = live.thread.session
    if (live.record.origin === 'subagent') {
      const root = this.core.rootOf(live)
      if (root && (root.closing || root.removing)) return null
      const state = this.parts.release.subagentActivity(live, root)
      if (state === null) return null
      return {
        sessionId: live.id,
        startedAt: live.childStartedAt ?? turnStartedAt ?? live.record.updatedAt ?? this.core.now(),
        waitingForUser: state === 'waiting',
        origin: live.record.origin,
        ...(live.record.parentId ? { parentId: live.record.parentId } : {}),
      }
    }
    const subagents = this.parts.activity.workingSubagents(live)
    const subagentWaiting = subagents.some((item) => item.waiting)
    const subagentRunning = subagents.some((item) => !item.waiting)
    const hasActiveTurn = live.turn !== null || live.agentTurn
    const waitingForUser =
      (hasActiveTurn &&
        (status === 'awaiting_permission' || this.parts.compact.blockingWaitingCount(live) > 0)) ||
      subagentWaiting
    const activeForeground = status === 'running' && waitingBackground !== true && hasActiveTurn
    const activeBackground =
      (status === 'running' && waitingBackground === true) || (!activeForeground && subagentRunning)
    if (!waitingForUser && !activeForeground && !activeBackground) return null
    const snapshotWaitingBackground = !waitingForUser && !activeForeground && activeBackground
    const subagentStartedAt = subagents.reduce<number | null>(
      (min, { child }) =>
        child.childStartedAt !== null && (min === null || child.childStartedAt < min)
          ? child.childStartedAt
          : min,
      null,
    )
    return {
      sessionId: live.id,
      startedAt: turnStartedAt ?? live.turn?.startedAt ?? subagentStartedAt ?? this.core.now(),
      waitingForUser,
      ...(snapshotWaitingBackground ? { waitingBackground: true } : {}),
      origin: live.record.origin,
      ...(live.record.parentId ? { parentId: live.record.parentId } : {}),
    }
  }

  /** The sessions quitting would stop: a turn runs or waits, or work runs beside one. */
  busy(): BusySession[] {
    const out: BusySession[] = []
    for (const live of this.core.live.values()) {
      if (
        live.prepared !== null ||
        live.closing ||
        live.removing ||
        this.core.isArchived(live.record) ||
        this.parts.worktrees.isProjectArchived(live.record)
      ) {
        continue
      }
      // A subagent's work counts with the session that started it; only orphaned live subagents
      // report on their own.
      if (live.record.origin === 'subagent') {
        if (this.core.rootOf(live) !== null) continue
        if (this.parts.release.subagentActivity(live, null) === null) continue
        out.push({
          sessionId: live.id,
          agentId: live.record.agentId,
          title:
            live.record.customTitle ??
            live.thread.session.subagent?.description ??
            live.thread.session.title,
          turnStartedAt:
            live.childStartedAt ?? live.thread.session.turnStartedAt ?? this.core.now(),
          background: null,
        })
        continue
      }
      const status = live.thread.session.status
      const active = this.activeRunningState(live, { includeCancelling: true })
      const turn =
        status === 'running' ||
        status === 'awaiting_permission' ||
        (active !== null && !active.waitingBackground)
      const background = this.parts.activity.backgroundWork(live)
      if (turn || background) {
        out.push({
          sessionId: live.id,
          agentId: live.record.agentId,
          title: live.record.customTitle ?? live.thread.session.title,
          turnStartedAt: turn
            ? (live.thread.session.turnStartedAt ??
              (live.thread.session.waitingBackground === true
                ? null
                : (live.turn?.startedAt ?? null)))
            : null,
          background,
        })
      }
    }
    return out
  }

  /**
   * Local recoverable sessions actively executing work or waiting on background tasks/subagents
   * right now that an immediate update restart would interrupt. Excludes workflow steps, routines,
   * and native subagents whose own orchestrators or owning parent sessions manage recovery.
   */
  interruptedByUpdate(): UpdateResumeSession[] {
    const out: UpdateResumeSession[] = []
    for (const snapshot of this.parts.summaries.activeRunningSnapshots()) {
      const record =
        this.core.live.get(snapshot.sessionId)?.record ?? this.core.records.get(snapshot.sessionId)
      if (!record || !isRecoverableInterruptedOrigin(record.origin)) continue
      out.push({
        sessionId: snapshot.sessionId,
        waitingForUser: snapshot.waitingForUser,
        ...(snapshot.waitingBackground ? { waitingBackground: true } : {}),
      })
    }
    return out
  }

  /** Takes what the last host left running, for `reconcileInterruptedOnStartup` to go through. */
  setPreviousRunning(previous: RunningSessionsFile | null): void {
    this.previousRunning = previous
  }

  /** Comes first in a clean exit, before `core.stopped` is set and the threads are stored. */
  shutdown(): void {
    this.syncRunningSnapshot({ gracefulShutdown: true })
    this.stopRunningHeartbeat()
    this.updateAutoResumeQueue.length = 0
    this.updateAutoResuming.clear()
    this.updateAutoResumeLaunching.clear()
  }

  private stopRunningHeartbeat(): void {
    if (this.runningHeartbeatTimer !== null) {
      clearInterval(this.runningHeartbeatTimer)
      this.runningHeartbeatTimer = null
    }
  }

  /**
   * Persists the current set of all actively running sessions to `running-sessions.json` so a
   * graceful restart or unexpected crash can be detected on the next launch.
   */
  syncRunningSnapshot(options: { gracefulShutdown?: boolean; force?: boolean } = {}): void {
    const store = this.deps.runningSessions
    if (!store) return
    const gracefulShutdown = options.gracefulShutdown === true
    if (this.core.stopped && !gracefulShutdown) return
    // Never overwrite an unconsumed crash/restart snapshot before startup reconciliation reads it.
    if (
      !gracefulShutdown &&
      this.previousRunning !== null &&
      this.previousRunning.sessions.length > 0
    ) {
      return
    }

    const sessions = this.parts.summaries.activeRunningSnapshots()
    if (gracefulShutdown || sessions.length === 0) {
      this.stopRunningHeartbeat()
    } else if (this.runningHeartbeatTimer === null && this.core.timings.runningHeartbeatMs > 0) {
      this.runningHeartbeatTimer = setInterval(() => {
        this.syncRunningSnapshot({ force: true })
      }, this.core.timings.runningHeartbeatMs)
      this.runningHeartbeatTimer.unref?.()
    }

    const sameSnapshot =
      this.lastRunningSnapshot !== null &&
      this.lastRunningSnapshot.gracefulShutdown === gracefulShutdown &&
      this.lastRunningSnapshot.entries.length === sessions.length &&
      this.lastRunningSnapshot.entries.every((prev, i) => {
        const cur = sessions[i]!
        return (
          prev.sessionId === cur.sessionId &&
          prev.waitingForUser === cur.waitingForUser &&
          prev.waitingBackground === Boolean(cur.waitingBackground) &&
          prev.origin === cur.origin &&
          prev.parentId === cur.parentId
        )
      })
    if (!options.force && !gracefulShutdown) {
      if (sameSnapshot) return
      if (this.lastRunningSnapshot === null && sessions.length === 0) {
        this.lastRunningSnapshot = { gracefulShutdown, entries: [] }
        return
      }
    }
    this.lastRunningSnapshot = {
      gracefulShutdown,
      entries: sessions.map((item) => ({
        sessionId: item.sessionId,
        waitingForUser: item.waitingForUser,
        waitingBackground: Boolean(item.waitingBackground),
        origin: item.origin,
        parentId: item.parentId,
      })),
    }
    store.save({
      version: 1,
      updatedAt: this.core.now(),
      gracefulShutdown,
      sessions,
    })
  }

  /**
   * Reconciles running-session snapshots from the previous launch (update restart, graceful
   * quit/restart, or unexpected crash) and flags affected user sessions with a persisted
   * `interrupted` marker. Sends nothing itself: `autoResumeInterrupted` does, where settings allow.
   */
  async reconcileInterruptedOnStartup(pendingUpdate?: UpdateResumeFile | null): Promise<string[]> {
    if (this.core.stopped) return []
    const previous = this.previousRunning
    this.previousRunning = null
    const now = this.core.now()

    const candidates = new Map<string, SessionInterrupted>()
    if (previous && previous.sessions.length > 0) {
      const reason: SessionInterruptedReason = previous.gracefulShutdown ? 'restart' : 'crash'
      const at = previous.updatedAt > 0 ? previous.updatedAt : now
      for (const item of previous.sessions) {
        const waitingBackground = !item.waitingForUser && item.waitingBackground === true
        candidates.set(item.sessionId, {
          at,
          reason,
          ...(item.waitingForUser ? { waitingForUser: true } : {}),
          ...(waitingBackground ? { waitingBackground: true } : {}),
        })
      }
    }

    if (pendingUpdate && pendingUpdate.sessions.length > 0) {
      const updateAt = pendingUpdate.createdAt > 0 ? pendingUpdate.createdAt : now
      const fromVersion = pendingUpdate.fromVersion || undefined
      if (previous?.gracefulShutdown) {
        for (const [id, existing] of candidates) {
          candidates.set(id, {
            ...existing,
            at: updateAt,
            reason: 'update',
            ...(fromVersion ? { fromVersion } : {}),
          })
        }
      }
      for (const item of normalizeUpdateResumeSessions(pendingUpdate.sessions)) {
        const existing = candidates.get(item.sessionId)
        const waitingForUser = item.waitingForUser || existing?.waitingForUser === true
        const waitingBackground =
          !waitingForUser &&
          (item.waitingBackground === true || existing?.waitingBackground === true)
        candidates.set(item.sessionId, {
          at: updateAt,
          reason: 'update',
          ...(waitingForUser ? { waitingForUser: true } : {}),
          ...(waitingBackground ? { waitingBackground: true } : {}),
          ...(fromVersion ? { fromVersion } : {}),
        })
      }
    }

    const marked: string[] = []
    for (const [sessionId, interrupted] of candidates) {
      const record = this.core.records.get(sessionId)
      if (
        !record ||
        !isRecoverableInterruptedOrigin(record.origin) ||
        this.core.isArchived(record) ||
        this.parts.worktrees.isProjectArchived(record)
      ) {
        continue
      }
      record.interrupted = interrupted
      const live = this.core.live.get(sessionId)
      if (live) {
        this.core.update(live, { interrupted: { ...interrupted } })
      }
      marked.push(sessionId)
    }

    if (this.deps.runningSessions) {
      const active = this.parts.summaries.activeRunningSnapshots()
      const hadPrevious = Boolean(
        previous &&
        (previous.sessions.length > 0 || previous.gracefulShutdown || previous.updatedAt > 0),
      )
      if (active.length > 0 || hadPrevious) {
        this.syncRunningSnapshot({ force: true })
        await this.deps.runningSessions.flush()
      } else {
        this.lastRunningSnapshot = { gracefulShutdown: false, entries: [] }
      }
    }

    if (marked.length > 0) {
      this.core.saveIndex()
      await this.deps.file.flush()
      for (const sessionId of marked) {
        this.core.touch(sessionId)
      }
    }

    return marked
  }

  /** Clears any persisted interrupted-by-restart marker on a session. */
  clearInterrupted(sessionId: string, options: { save?: boolean; touch?: boolean } = {}): boolean {
    this.dropFromUpdateAutoResumeQueue(sessionId)
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record || record.interrupted === undefined) return false
    delete record.interrupted
    this.core.markDirty(sessionId)
    if (live && live.thread.session.interrupted) {
      this.core.update(live, { interrupted: null })
    }
    if (options.save !== false) {
      this.core.saveIndex(sessionId)
      this.core.writeIndexNow()
    }
    if (options.touch !== false) {
      this.core.touch(sessionId)
    }
    return true
  }

  /** Dismisses the persisted interrupted-by-restart marker without sending a prompt. */
  dismissInterrupted(sessionId: string): void {
    this.core.recordOf(sessionId)
    this.clearInterrupted(sessionId)
  }

  /**
   * Explicitly resumes a session interrupted by a host restart, update, or crash.
   * Bypassing startup auto-resume throttling lets users prioritize any queued session immediately.
   */
  async resumeInterrupted(
    sessionId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ resumed: boolean }> {
    this.parts.prompts.assertRegistered(sessionId)
    const record = this.core.recordOf(sessionId)
    if (!isRecoverableInterruptedOrigin(record.origin)) {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.parts.worktrees.refuseIfCannotSend(sessionId)
    if (!record.interrupted || this.resumingInterrupted.has(sessionId)) {
      return { resumed: false }
    }
    this.resumingInterrupted.add(sessionId)
    try {
      const interrupted = record.interrupted
      if (!interrupted) return { resumed: false }
      this.parts.reports.resumeReports(sessionId)
      const live = await this.parts.release.revive(sessionId)
      if (!live.record.interrupted) return { resumed: false }
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        !canSend(live.thread.session.status) ||
        live.turn !== null ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId) ||
        this.parts.botAccess.waitingCountOf(live) > 0 ||
        this.parts.worktrees.waitsForWorktree(live)
      ) {
        throw busyError(live.thread.session.status)
      }
      const promptText = interruptedResumePrompt(interrupted)
      delete live.record.cancelledLimit
      this.parts.prompts.sendPrompt(
        live,
        [{ type: 'text', text: promptText }],
        interruptedResumeFrom(interrupted, this.deps.appVersion),
        portId,
        device,
        undefined,
        true,
      )
      return { resumed: true }
    } finally {
      this.resumingInterrupted.delete(sessionId)
    }
  }

  /**
   * Whether the settings let a session cut off for `reason` carry on by itself: after an update by
   * default, after a crash or an ordinary restart only where the user turned it on.
   */
  private autoResumesAfter(reason: SessionInterruptedReason): boolean {
    const settings = this.deps.settings()
    return reason === 'update'
      ? (settings.autoResumeAfterUpdate ?? DEFAULT_SETTINGS.general.autoResumeAfterUpdate)
      : (settings.autoResumeAfterRestart ?? DEFAULT_SETTINGS.general.autoResumeAfterRestart)
  }

  private autoResumeEnabled(): boolean {
    return this.autoResumesAfter('update') || this.autoResumesAfter('restart')
  }

  /** Configured max concurrent sessions auto-resumed after an update restart. */
  private updateAutoResumeConcurrency(): number {
    const configured = this.deps.updateAutoResumeConcurrency
    if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 1) {
      return Math.floor(configured)
    }
    return DEFAULT_UPDATE_AUTO_RESUME_CONCURRENCY
  }

  /** Removes a session from the pending post-update auto-resume queue if present. */
  dropFromUpdateAutoResumeQueue(sessionId: string): void {
    const at = this.updateAutoResumeQueue.indexOf(sessionId)
    if (at >= 0) this.updateAutoResumeQueue.splice(at, 1)
  }

  /**
   * Walks `parentId` and `startedBy` ancestors to detect child sessions owned by a workflow step,
   * routine, Bot work session, or paused Bot so startup auto-resume never re-triggers managed or
   * already-completed step work.
   */
  private hasManagedNonAutoResumeAncestor(record: SessionRecord): boolean {
    const seen = new Set<string>([record.id])
    const queue: string[] = []
    if (record.parentId) queue.push(record.parentId)
    if (record.startedBy) queue.push(record.startedBy)
    while (queue.length > 0) {
      const id = queue.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      const ancestor = this.core.live.get(id)?.record ?? this.core.records.get(id)
      if (!ancestor) continue
      if (
        ancestor.origin === 'task' ||
        ancestor.origin === 'routine' ||
        ancestor.origin === 'bot_work'
      ) {
        return true
      }
      if (
        ancestor.origin === 'bot_main' &&
        ancestor.bot?.botId &&
        this.deps.botPaused?.(ancestor.bot.botId)
      ) {
        return true
      }
      if (ancestor.parentId) queue.push(ancestor.parentId)
      if (ancestor.startedBy) queue.push(ancestor.startedBy)
    }
    return false
  }

  /**
   * Whether a session is eligible for auto-resume right now.
   * Only `user` and non-paused `bot_main` sessions without `waitingForUser` qualify, where the
   * setting for what interrupted them is on; `bot_work` is managed by `BotManager`, and sessions of
   * workflows and routines, or their children, are never auto-resumed here.
   */
  private isEligibleForUpdateAutoResume(sessionId: string): boolean {
    const record = this.core.records.get(sessionId)
    if (!record) return false
    if (record.origin !== 'user' && record.origin !== 'bot_main') return false
    if (this.core.isArchived(record) || this.parts.worktrees.isProjectArchived(record)) return false
    if (
      record.origin === 'bot_main' &&
      record.bot?.botId &&
      this.deps.botPaused?.(record.bot.botId)
    ) {
      return false
    }
    if (this.hasManagedNonAutoResumeAncestor(record)) return false
    const interrupted = record.interrupted
    if (!interrupted || interrupted.waitingForUser === true) return false
    if (!this.autoResumesAfter(interrupted.reason)) return false
    if (interrupted.reason !== 'update' && !isFreshInterruption(interrupted, this.core.now())) {
      return false
    }
    if (record.worktree && record.worktree.removed !== undefined) return false
    return true
  }

  /** Whether a tracked session still occupies an active foreground post-update auto-resume slot. */
  private isActiveUpdateAutoResume(sessionId: string): boolean {
    if (this.updateAutoResumeLaunching.has(sessionId)) return true
    const live = this.core.live.get(sessionId)
    if (!live || live.closing || live.removing) return false
    return (
      live.turn !== null &&
      !live.turn.ended &&
      live.thread.session.status === 'running' &&
      live.thread.session.waitingBackground !== true
    )
  }

  /** Synchronously prunes any finished, paused, or closed sessions from active auto-resume slots. */
  private pruneUpdateAutoResuming(): void {
    for (const id of [...this.updateAutoResuming]) {
      if (!this.isActiveUpdateAutoResume(id)) {
        this.updateAutoResuming.delete(id)
      }
    }
  }

  /** Releases a startup auto-resume slot and schedules draining remaining queued sessions. */
  releaseUpdateAutoResumeSlot(sessionId: string): void {
    if (this.updateAutoResumeLaunching.has(sessionId)) return
    if (!this.updateAutoResuming.delete(sessionId)) return
    if (!this.core.stopped && this.updateAutoResumeQueue.length > 0) {
      this.scheduleDrainUpdateAutoResume()
    }
  }

  /** Frees a post-update auto-resume slot as soon as the session leaves active foreground running. */
  handleUpdateAutoResumeStatusChange(live: Live): void {
    if (!this.updateAutoResuming.has(live.id)) return
    if (this.updateAutoResumeLaunching.has(live.id)) return
    const { status, waitingBackground } = live.thread.session
    if (status !== 'running' || waitingBackground === true) {
      this.releaseUpdateAutoResumeSlot(live.id)
    }
  }

  /** Triggers an asynchronous drain of any pending post-update auto-resume queue items. */
  private scheduleDrainUpdateAutoResume(): void {
    void this.drainUpdateAutoResume().catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Could not drain post-update auto-resume queue: ${String(error)}`,
      )
    })
  }

  /** Drops what waits to auto-resume and no longer may, once the user changed the settings. */
  autoResumeSettingsChanged(): void {
    const kept = this.updateAutoResumeQueue.filter((id) => this.isEligibleForUpdateAutoResume(id))
    this.updateAutoResumeQueue.splice(0, this.updateAutoResumeQueue.length, ...kept)
  }

  /**
   * Automatically resumes sessions this launch found interrupted, by an update restart or, where the
   * user turned it on, by a crash or an ordinary restart, skipping `waitingForUser` sessions and
   * throttling startup concurrency (most recently active first).
   * Sessions that cannot safely resume remain flagged `interrupted` for explicit manual recovery.
   */
  async autoResumeInterrupted(sessionIds: readonly string[]): Promise<void> {
    if (this.core.stopped || !this.autoResumeEnabled()) return
    const seen = new Set<string>([...this.updateAutoResumeQueue, ...this.updateAutoResuming])
    const candidates: { sessionId: string; activityAt: number }[] = []
    for (const sessionId of sessionIds) {
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      if (!this.isEligibleForUpdateAutoResume(sessionId)) continue
      const record = this.core.records.get(sessionId)
      if (!record?.interrupted) continue
      candidates.push({
        sessionId,
        activityAt: Math.max(record.updatedAt || 0, record.interrupted.at || 0),
      })
    }
    if (candidates.length === 0) return
    candidates.sort((a, b) =>
      b.activityAt !== a.activityAt
        ? b.activityAt - a.activityAt
        : a.sessionId < b.sessionId
          ? -1
          : a.sessionId > b.sessionId
            ? 1
            : 0,
    )
    for (const candidate of candidates) {
      this.updateAutoResumeQueue.push(candidate.sessionId)
    }
    await this.drainUpdateAutoResume()
  }

  /**
   * Launches eligible update-interrupted sessions from the queue up to the concurrency cap.
   * Resolves once active slots are filled (or the queue empties) for the current wave; remaining
   * queued sessions drain automatically as active turns finish, pause for approval, or close.
   */
  private async drainUpdateAutoResume(): Promise<void> {
    if (this.updateAutoResumeDraining) {
      this.updateAutoResumeDrainAgain = true
      return
    }
    this.updateAutoResumeDraining = true
    try {
      do {
        this.updateAutoResumeDrainAgain = false
        if (this.core.stopped || !this.autoResumeEnabled()) {
          this.updateAutoResumeQueue.length = 0
          return
        }
        this.pruneUpdateAutoResuming()
        const limit = this.updateAutoResumeConcurrency()
        const wave: Promise<void>[] = []
        while (
          !this.core.stopped &&
          this.autoResumeEnabled() &&
          this.updateAutoResumeQueue.length > 0 &&
          this.updateAutoResuming.size < limit
        ) {
          const sessionId = this.updateAutoResumeQueue.shift()!
          if (!this.isEligibleForUpdateAutoResume(sessionId)) continue
          if (this.resumingInterrupted.has(sessionId)) continue
          this.updateAutoResuming.add(sessionId)
          this.updateAutoResumeLaunching.add(sessionId)
          wave.push(this.launchOneUpdateAutoResume(sessionId))
        }
        if (wave.length > 0) {
          await Promise.allSettled(wave)
          this.pruneUpdateAutoResuming()
          if (
            !this.core.stopped &&
            this.autoResumeEnabled() &&
            this.updateAutoResumeQueue.length > 0 &&
            this.updateAutoResuming.size < limit
          ) {
            this.updateAutoResumeDrainAgain = true
          }
        }
      } while (this.updateAutoResumeDrainAgain && !this.core.stopped)
    } finally {
      this.updateAutoResumeDraining = false
    }
  }

  /**
   * Safely validates, attaches, and sends the continuation prompt for one update-interrupted
   * session. Never creates/recreates missing worktrees and leaves `interrupted` set on any skip
   * or failure so the user still has the manual Continue banner.
   */
  private async launchOneUpdateAutoResume(sessionId: string): Promise<void> {
    if (this.resumingInterrupted.has(sessionId)) {
      this.updateAutoResumeLaunching.delete(sessionId)
      this.updateAutoResuming.delete(sessionId)
      return
    }
    this.resumingInterrupted.add(sessionId)
    let started = false
    try {
      if (this.core.stopped || !this.autoResumeEnabled()) return
      if (!this.isEligibleForUpdateAutoResume(sessionId)) return
      const record = this.core.records.get(sessionId)
      if (!record?.interrupted) return

      // Pre-check workspace & worktree without recreating missing branches/directories.
      if (!(await isFolder(record.projectPath))) {
        this.deps.diagnostics.log(
          'info',
          `Skipped auto-resume for ${sessionId}: project directory is missing`,
        )
        return
      }
      if (record.worktree) {
        const worktreeState = this.parts.worktrees.worktreeSummary(record.worktree).state
        const targetCwd = record.worktree.cwd ?? record.worktree.path
        const worktreeReady =
          record.worktree.removed === undefined &&
          worktreeState === 'ready' &&
          (await isFolder(record.worktree.path)) &&
          (targetCwd === record.worktree.path || (await isFolder(targetCwd)))
        if (!worktreeReady) {
          this.deps.diagnostics.log(
            'info',
            `Skipped auto-resume for ${sessionId}: worktree is not ready (${worktreeState})`,
          )
          return
        }
      }

      // Pre-check agent availability and sign-in status.
      const { agentId } = record
      if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled(agentId)) {
        this.deps.diagnostics.log(
          'info',
          `Skipped auto-resume for ${sessionId}: agent ${agentId} is unavailable or disabled`,
        )
        return
      }
      const agentStatus = this.deps.agents.status(agentId)
      if (
        agentStatus.uninstalled ||
        UNUSABLE_STATES.has(agentStatus.state) ||
        agentStatus.state === 'failed' ||
        agentStatus.signIn === 'required'
      ) {
        this.deps.diagnostics.log(
          'info',
          `Skipped auto-resume for ${sessionId}: agent ${agentId} is ${agentStatus.state} (signIn=${agentStatus.signIn})`,
        )
        return
      }

      const { reason } = record.interrupted
      if (reason !== 'update') {
        const times = nextAutoResumes(record.autoResumes, this.core.now())
        if (!times) {
          this.deps.diagnostics.log(
            'warn',
            `Left ${sessionId} for the user: it was cut off again right after being auto-resumed`,
          )
          return
        }
        // Stored before anything starts, so a session that takes the host down is counted.
        record.autoResumes = times
        this.core.saveIndex(sessionId)
        if (!(await this.deps.file.flushWritten())) {
          this.deps.diagnostics.log(
            'warn',
            `Skipped auto-resume for ${sessionId}: the attempt could not be stored`,
          )
          return
        }
      }

      const live = await this.parts.release.revive(sessionId)
      if (this.core.stopped || live.closing || live.removing || !this.autoResumeEnabled()) {
        return
      }
      if (!this.isEligibleForUpdateAutoResume(sessionId)) return
      if (live.thread.session.heldOutside) {
        this.deps.diagnostics.log(
          'info',
          `Skipped auto-resume for ${sessionId}: session is open in an external terminal`,
        )
        return
      }
      if (
        !canSend(live.thread.session.status) ||
        live.turn !== null ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId) ||
        this.parts.botAccess.waitingCountOf(live) > 0 ||
        this.parts.worktrees.waitsForWorktree(live) ||
        (live.thread.session.queue.length > 0 && !live.thread.session.queuePaused)
      ) {
        return
      }

      // Attach before sending so a failed connect leaves `interrupted` intact without writing a
      // spurious continuation divider into the thread.
      if (live.thread.session.status === 'closed') {
        await this.parts.connection.attachClosed(live)
      }
      if (this.core.stopped || live.closing || live.removing || !this.autoResumeEnabled()) {
        return
      }
      if (!this.isEligibleForUpdateAutoResume(sessionId)) return
      const interrupted = live.record.interrupted
      if (
        !interrupted ||
        live.thread.session.heldOutside ||
        !canSend(live.thread.session.status) ||
        live.turn !== null ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId) ||
        this.parts.botAccess.waitingCountOf(live) > 0 ||
        this.parts.worktrees.waitsForWorktree(live) ||
        (live.thread.session.queue.length > 0 && !live.thread.session.queuePaused)
      ) {
        return
      }

      this.parts.reports.resumeReports(sessionId)
      delete live.record.cancelledLimit
      const promptText =
        interrupted.reason === 'update'
          ? interruptedResumePrompt(interrupted)
          : restartResumePrompt(interrupted)
      this.parts.prompts.sendPrompt(
        live,
        [{ type: 'text', text: promptText }],
        interruptedResumeFrom(interrupted, this.deps.appVersion),
        undefined,
        undefined,
        undefined,
        true,
      )
      started = true
      this.deps.diagnostics.log('info', `Auto-resumed session ${sessionId} after ${reason}`)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not auto-resume session ${sessionId}: ${(error as Error).message}`,
      )
    } finally {
      this.updateAutoResumeLaunching.delete(sessionId)
      this.resumingInterrupted.delete(sessionId)
      if (!started || !this.isActiveUpdateAutoResume(sessionId)) {
        this.updateAutoResuming.delete(sessionId)
      }
    }
  }
}
