// Stopping a session from a tool, with the sessions it started.

import { backgroundTaskStopCapability } from '@shared/thread'
import { t } from '../i18n'
import { sanitizedTitle } from '../session-titles'
import type { StoppedSessionRef, ToolStopResult } from '../session-tools'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { WORKING_STATUSES } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionStop {
  /** Monotonic per-session stop epoch used to cancel in-flight report microtasks after `stop_session`. */
  readonly reportStopEpoch = new Map<string, number>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'diagnostics'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'botAccess'
      | 'cancel'
      | 'interSession'
      | 'limits'
      | 'permissions'
      | 'queue'
      | 'release'
      | 'runs'
      | 'subagents'
      | 'toolSessions'
      | 'turns'
    >,
  ) {}

  /**
   * Stops a session's active turn and clears its queued turns via the host cancellation path.
   * When `cascade` is true, also stops nested native subagents, descendant Kettu sessions, and
   * running background tasks so a subsequent `archive_session` succeeds immediately.
   */
  async stopFromTool(sessionId: string, cascade = true): Promise<ToolStopResult> {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record) {
      return {
        stoppedTurn: false,
        clearedQueue: 0,
        stoppedSubagents: [],
        stoppedSessions: [],
        stoppedTasks: [],
        alreadyIdle: true,
      }
    }

    const stoppedSubagents: StoppedSessionRef[] = []
    const stoppedSessions: StoppedSessionRef[] = []
    const stoppedTasks: string[] = []
    let clearedQueue = 0

    const descendants = cascade ? this.cascadeDescendants(sessionId) : []
    const subagentRecords = descendants.filter((item) => item.origin === 'subagent')
    const childSessionRecords = descendants.filter((item) => item.origin !== 'subagent')
    const stoppedSessionIds = new Set<string>([
      sessionId,
      ...childSessionRecords.map((item) => item.id),
    ])

    // Invalidate any in-flight report microtasks and drop already-queued completion reports for
    // stopped sessions so a late report cannot wake the caller after `stop_session`.
    for (const id of stoppedSessionIds) {
      this.reportStopEpoch.set(id, (this.reportStopEpoch.get(id) ?? 0) + 1)
    }
    const starterIds = new Set<string>()
    for (const item of [...childSessionRecords, record]) {
      if (item.startedBy) starterIds.add(item.startedBy)
    }
    for (const starterId of starterIds) {
      this.parts.toolSessions.dropPendingReports(starterId, stoppedSessionIds, null)
    }

    // Clear queued prompts and scheduled continuations first so stopping a turn never
    // immediately drains the next queued prompt.
    for (const item of [...childSessionRecords, record]) {
      clearedQueue += this.clearQueuedForStop(item.id)
    }

    const needsDetach = new Set<string>()
    const stoppedSubagentRoots = new Set<string>()

    if (cascade) {
      // 1. Stop running nested native subagents, deepest first.
      for (const subRecord of subagentRecords) {
        const subLive = this.core.live.get(subRecord.id)
        if (!subLive) continue
        const subStatus = subLive.thread.session.status
        const running =
          subLive.childRunning ||
          subLive.background ||
          subLive.permissions.size > 0 ||
          this.parts.botAccess.waitingCountOf(subLive) > 0 ||
          WORKING_STATUSES.has(subStatus)
        if (!running) continue

        stoppedSubagents.push({
          id: subLive.id,
          title:
            subLive.thread.session.subagent?.description ??
            sanitizedTitle(subLive.thread.session.title ?? subLive.record.title) ??
            t('session.untitled'),
        })
        const root = this.core.rootOf(subLive)
        if (root) stoppedSubagentRoots.add(root.id)
        this.parts.permissions.clearPermissions(subLive, 'cancelled')
        const canCancel = subLive.thread.session.subagent?.canCancel === true
        if (canCancel && subLive.connection && subLive.record.acpSessionId) {
          await subLive.connection.cancel(subLive.record.acpSessionId).catch((error: unknown) => {
            if (root) needsDetach.add(root.id)
            this.deps.diagnostics.log(
              'warn',
              `Could not cancel subagent ${subLive.id}: ${(error as Error).message}`,
            )
          })
        } else if (root) {
          needsDetach.add(root.id)
        }
        // Converge local subagent state immediately so runningWork() and archive_session() do not
        // stay blocked waiting on an asynchronous or missing agent idle notification.
        if (
          subLive.childRunning ||
          subLive.background ||
          WORKING_STATUSES.has(subLive.thread.session.status)
        ) {
          this.parts.subagents.forceSubagentStopped(subLive)
        }
      }

      // 2. Stop descendant Kettu sessions, deepest first.
      for (const childRecord of childSessionRecords) {
        const childLive = this.core.live.get(childRecord.id)
        if (!childLive) continue
        const childTasks = await this.stopBackgroundForStop(
          childLive,
          stoppedSubagentRoots.has(childLive.id),
          needsDetach,
        )
        stoppedTasks.push(...childTasks)
        const childTurnStopped = await this.stopLiveTurnForStop(childLive, true, needsDetach)
        if (childTurnStopped || childTasks.length > 0) {
          stoppedSessions.push({
            id: childLive.id,
            title:
              childLive.record.customTitle ??
              sanitizedTitle(childLive.thread.session.title ?? childLive.record.title) ??
              t('session.untitled'),
          })
        }
        if (needsDetach.has(childLive.id)) {
          await this.parts.subagents.detachAfterCascadeStop(childLive)
          needsDetach.delete(childLive.id)
        }
        if (
          childTasks.length > 0 ||
          childLive.background ||
          childLive.scheduled > 0 ||
          childLive.thread.session.waitingBackground
        ) {
          this.parts.cancel.endBackground(childLive)
        }
        this.parts.release.refreshRelease(childLive)
      }
    }

    // 3. Stop the target session itself.
    const targetLive = this.core.live.get(sessionId)
    let stoppedTurn = false
    if (targetLive) {
      let targetTasks: string[] = []
      if (cascade) {
        targetTasks = await this.stopBackgroundForStop(
          targetLive,
          stoppedSubagentRoots.has(targetLive.id),
          needsDetach,
        )
        stoppedTasks.push(...targetTasks)
      }
      stoppedTurn = await this.stopLiveTurnForStop(targetLive, cascade, needsDetach)
      if (cascade) {
        if (needsDetach.has(targetLive.id)) {
          await this.parts.subagents.detachAfterCascadeStop(targetLive)
          needsDetach.delete(targetLive.id)
        }
        if (
          targetTasks.length > 0 ||
          targetLive.background ||
          targetLive.scheduled > 0 ||
          targetLive.thread.session.waitingBackground
        ) {
          this.parts.cancel.endBackground(targetLive)
        }
      }
      this.parts.release.refreshRelease(targetLive)
    }

    const alreadyIdle =
      !stoppedTurn &&
      clearedQueue === 0 &&
      stoppedSubagents.length === 0 &&
      stoppedSessions.length === 0 &&
      stoppedTasks.length === 0

    return {
      stoppedTurn,
      clearedQueue,
      stoppedSubagents,
      stoppedSessions,
      stoppedTasks,
      alreadyIdle,
    }
  }

  /**
   * Every descendant below `sessionId` linked by `parentId` or `startedBy`, deepest first.
   */
  cascadeDescendants(sessionId: string): SessionRecord[] {
    const visited = new Set<string>([sessionId])
    const out: SessionRecord[] = []
    const visit = (parentId: string): void => {
      const byParent = this.core.childrenByParent.get(parentId)
      const byStarter = this.core.childrenByStarter.get(parentId)
      if (byParent) {
        for (const id of byParent) {
          if (visited.has(id)) continue
          const record = this.core.live.get(id)?.record ?? this.core.records.get(id)
          if (!record || record.parentId !== parentId) continue
          visited.add(id)
          visit(id)
          out.push(record)
        }
      }
      if (byStarter) {
        for (const id of byStarter) {
          if (visited.has(id)) continue
          const record = this.core.live.get(id)?.record ?? this.core.records.get(id)
          if (!record || record.startedBy !== parentId) continue
          visited.add(id)
          visit(id)
          out.push(record)
        }
      }
    }
    visit(sessionId)
    return out
  }

  /** Clears queued prompts and scheduled continuations on `sessionId`; returns cleared prompt count. */
  private clearQueuedForStop(sessionId: string): number {
    this.parts.limits.dropContinue(sessionId)
    void this.parts.queue.discardHeldUnqueued(sessionId)
    const live = this.core.live.get(sessionId)
    if (!live) {
      const stored = this.core.records.get(sessionId)
      const count = stored?.pendingInterSession?.length ?? 0
      if (count > 0 && stored) {
        delete stored.pendingInterSession
        this.core.saveIndex(sessionId)
      }
      return count
    }
    const queueCount = live.thread.session.queue.length
    const interCount = live.pendingInterSession.length
    const heldCount = live.heldFirst ? 1 : 0
    const cleared = queueCount + interCount + heldCount
    live.sendNext = false
    live.sendNextInterSession = false
    live.heldFirst = null
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    if (interCount > 0) {
      live.pendingInterSession = []
      this.parts.interSession.syncPendingInterSessionView(live)
    }
    if (queueCount > 0 || live.thread.session.queuePaused) {
      this.parts.queue.cancelPreparingSteer(live, undefined, true)
      this.core.update(live, { queue: [], queuePaused: false })
    }
    if (cleared > 0) {
      this.core.persist(live)
      this.core.touch(live.id)
      if (heldCount > 0) this.parts.release.refreshRelease(live)
    }
    return cleared
  }

  /** Stops running background tasks/commands on a live session and records any that need detach. */
  private async stopBackgroundForStop(
    live: Live,
    hadStoppedSubagents: boolean,
    needsDetach: Set<string>,
  ): Promise<string[]> {
    const stopped: string[] = []
    const tasks = live.thread.session.background ?? []
    const running = tasks.filter((task) => task.status === 'running')
    const stopTask = live.connection?.stopTask
    let listedScheduled = 0
    for (const task of running) {
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') listedScheduled++
      stopped.push(task.title)
      const capability = backgroundTaskStopCapability(task)
      const canStopDirectly =
        stopTask !== undefined &&
        (capability === 'native' || capability === 'process_tree') &&
        Boolean(live.record.acpSessionId)
      if (canStopDirectly) {
        await stopTask(live.record.acpSessionId, task.id).catch((error: unknown) => {
          needsDetach.add(live.id)
          this.deps.diagnostics.log(
            'warn',
            `Could not stop background task ${task.id} in ${live.id}: ${(error as Error).message}`,
          )
        })
      } else {
        needsDetach.add(live.id)
      }
    }
    const extraScheduled = Math.max(0, live.scheduled - listedScheduled)
    if (extraScheduled > 0) {
      stopped.push(extraScheduled === 1 ? '1 scheduled job' : `${extraScheduled} scheduled jobs`)
      needsDetach.add(live.id)
    }
    if (
      (live.background || (!live.turn && live.thread.session.waitingBackground === true)) &&
      stopped.length === 0 &&
      !hadStoppedSubagents
    ) {
      stopped.push('background work')
      needsDetach.add(live.id)
    }
    return stopped
  }

  /** Cancels a live session's active turn, waiting requests, or pending first prompt. */
  private async stopLiveTurnForStop(
    live: Live,
    cascade: boolean,
    needsDetach: Set<string>,
  ): Promise<boolean> {
    const hadFirst = live.first !== null
    if (hadFirst) live.first = null
    const activeTurn = live.turn && !live.turn.ended ? live.turn : null
    const hadWaiting = this.parts.botAccess.waitingCountOf(live) > 0
    const wasWorking =
      activeTurn !== null ||
      live.agentTurn ||
      hadFirst ||
      hadWaiting ||
      WORKING_STATUSES.has(live.thread.session.status)
    if (!wasWorking) {
      this.parts.botAccess.reconcileBotTargetAccess(live, { force: 'ended' })
      return false
    }

    if (hadWaiting) this.parts.permissions.clearPermissions(live, 'cancelled')
    if (activeTurn) {
      activeTurn.suppressReport = true
      const ended = new Promise<void>((resolve) => activeTurn.ends.push(resolve))
      let cancelFailed = false
      try {
        await this.parts.cancel.cancel(live.id)
      } catch (error) {
        cancelFailed = true
        this.deps.diagnostics.log(
          'warn',
          `Could not cancel turn of session ${live.id}: ${(error as Error).message}`,
        )
      }
      if (!activeTurn.ended) {
        if (cancelFailed || activeTurn.fallback === null) {
          if (cascade) needsDetach.add(live.id)
          else live.unansweredCancel = activeTurn
          this.parts.turns.endTurn(live, activeTurn, 'cancelled', null)
        } else {
          await ended
        }
      }
    } else {
      if (
        live.connection &&
        live.record.acpSessionId &&
        (live.agentTurn || live.thread.session.status === 'running')
      ) {
        await live.connection.cancel(live.record.acpSessionId).catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not cancel session ${live.id}: ${(error as Error).message}`,
          )
        })
      }
      live.agentTurn = false
      if (WORKING_STATUSES.has(live.thread.session.status)) {
        const now = this.core.now()
        const workedMs =
          live.thread.session.turnStartedAt !== null
            ? Math.max(0, now - live.thread.session.turnStartedAt)
            : 0
        live.record.lastTurn = { reason: 'cancelled', endedAt: now, workedMs }
        this.core.update(live, {
          status: 'ready',
          turnStartedAt: null,
          turnStartUsed: null,
          waitingBackground: false,
        })
        this.core.persist(live)
        this.core.touch(live.id)
        this.parts.runs.reportStep(live, null, true)
      }
    }
    // Settle any remaining non-blocking permission cards after the turn ends.
    if (this.parts.botAccess.waitingCountOf(live) > 0)
      this.parts.permissions.clearPermissions(live, 'cancelled')
    if (hadFirst) this.parts.release.refreshRelease(live)
    this.parts.botAccess.reconcileBotTargetAccess(live, { force: 'ended' })
    return true
  }

  hasOpenThreadEntries(live: Live): boolean {
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (!entry) continue
      if (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) {
        return true
      }
      if ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming) {
        return true
      }
    }
    return false
  }

  hasUnendedWork(live: Live): boolean {
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (!entry) continue
      if (entry.kind === 'turn_end') return false
      if (entry.kind === 'tool' || entry.kind === 'agent' || entry.kind === 'thought') return true
    }
    return false
  }
}
