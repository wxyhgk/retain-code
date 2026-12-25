// Telling a routine, a workflow, a parent session, a Bot or an AutoFix run how a turn ended.
// Reports to a session are limited until its user writes there again, so sessions cannot wake each
// other without end.

import type {
  AgentId,
  FromSession,
  SessionProviderView,
  StopReason,
  ThreadEntry,
  TokenTotals,
  UserContent,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { pathKey } from '../../../common/node/paths'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import { askingModeForScope } from '../routines/scope'
import { reportText } from '../session-tools'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { STEP_SCOPE, PAUSED } from './constants'
import { stepLimit } from './notices'
import { workDir } from './worktree-records'
import {
  type SessionEndedFailure,
  sanitizeSessionEndedFailure,
  type SessionFailureReason,
} from '@shared/session-failure'
import { turnRoundOf } from './stored-entries'
import { summarizeReportPendingWork, type ReportPendingWork } from '@shared/host-dispatch'
import { crossHostReportText } from '../session-tools/reports'

export class SessionReports {
  // Reports each session got since the user last wrote there; PAUSED once its notice is shown, so
  // a limit raised later lets none through before the user writes. In memory: a restart lets a
  // few more through, which the limit tolerates.
  readonly reportsSent = new Map<string, number>()
  /** Turn completion waiters registered by automated PR AutoFix runs, indexed by session id. */
  private readonly autoFixTurnWaits = new Map<
    string,
    (outcome: { ok: boolean; error: string | null }) => void
  >()
  /** Hard timeout handles for headless AutoFix turns so an unresponsive agent cannot wedge a slot. */
  private readonly autoFixTurnTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Active headless AutoFix sessions whose out-of-scope permission requests auto-deny instead of hanging. */
  readonly autoFixSessions = new Set<string>()
  /** Reports on their way to each session, until they are queued there or given up. */
  readonly reportsOwed = new Map<string, number>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'diagnostics' | 'platform' | 'projects' | 'routine' | 'settings' | 'task'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'attach'
      | 'cancel'
      | 'checkpoints'
      | 'create'
      | 'interSession'
      | 'prompts'
      | 'providers'
      | 'release'
      | 'removal'
      | 'stop'
      | 'subagents'
      | 'summaries'
      | 'switching'
      | 'toolSessions'
      | 'turns'
      | 'viewers'
    >,
  ) {}

  /** The user acted in the session: its count of reports starts over, and paused ones come again. */
  resumeReports(sessionId: string): void {
    this.reportsSent.delete(sessionId)
  }

  /** Whether a turn that ended still has to report to the session. */
  awaitsReport(sessionId: string): boolean {
    return (this.reportsOwed.get(sessionId) ?? 0) > 0
  }

  /** Whether the session is a headless AutoFix run, with nobody to answer its requests. */
  isAutoFix(sessionId: string): boolean {
    return this.autoFixSessions.has(sessionId)
  }

  shutdown(): void {
    for (const timer of this.autoFixTurnTimers.values()) clearTimeout(timer)
    this.autoFixTurnTimers.clear()
    for (const resolve of this.autoFixTurnWaits.values()) {
      resolve({ ok: false, error: 'Host shutting down' })
    }
    this.autoFixTurnWaits.clear()
    this.autoFixSessions.clear()
  }

  /** A session's workflow suggestions changed, which its count of what waits includes. */
  cardsChanged(sessionId: string): void {
    this.core.touch(sessionId)
  }

  /**
   * Reports the first turn of a run's session to the routines manager; true when it was one, so
   * the session sends no ordinary turn notification for it.
   */
  reportRun(
    live: Live,
    result: {
      stopReason: StopReason | null
      error: { message: string; detail?: string } | null
      usage: TokenTotals | null
      turn: Turn | null
    },
  ): boolean {
    const hooks = this.deps.routine?.current
    if (!hooks || live.record.origin !== 'routine' || live.routineTurnEnded) return false
    live.routineTurnEnded = true
    // A plain object, not an Error: a run's record is written as JSON.
    const error = result.error
      ? {
          message: result.error.message,
          ...(result.error.detail === undefined ? {} : { detail: result.error.detail }),
        }
      : null
    hooks.turnEnded(live.id, {
      stopReason: result.stopReason,
      error,
      output: result.turn ? this.parts.turns.turnAnswer(live, result.turn) : null,
      usage: result.usage,
      changedFiles: result.turn ? this.parts.turns.turnChanges(live, result.turn) : [],
    })
    return true
  }

  resolveAutoFixTurn(sessionId: string, outcome: { ok: boolean; error: string | null }): void {
    const timer = this.autoFixTurnTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.autoFixTurnTimers.delete(sessionId)
    }
    const resolve = this.autoFixTurnWaits.get(sessionId)
    if (!resolve) return
    this.autoFixTurnWaits.delete(sessionId)
    resolve(outcome)
  }

  hasActiveWritesInProject(projectPath: string): boolean {
    const targetKey = pathKey(projectPath, this.deps.platform)
    for (const live of this.core.live.values()) {
      if (!live.turn) continue
      if (pathKey(workDir(live.record), this.deps.platform) === targetKey) {
        return true
      }
    }
    return false
  }

  /**
   * Starts a headless workspace-scoped session for PR AutoFix and awaits its first turn outcome.
   */
  async runAutoFixTurn(params: {
    agentId: AgentId
    projectPath: string
    title: string
    prompt: string
    provider?: SessionProviderView | null
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<{ ok: boolean; sessionId: string | null; error: string | null }> {
    const { agents, projects } = this.deps
    if (this.core.stopped || params.signal?.aborted) {
      return { ok: false, sessionId: null, error: 'AutoFix run cancelled' }
    }
    if (!agents.has(params.agentId)) {
      return { ok: false, sessionId: null, error: t('agent.unknown', { agent: params.agentId }) }
    }
    agents.assertEnabled(params.agentId)
    const projectPath = await projects.resolveDirectory(params.projectPath)
    if (this.core.stopped || params.signal?.aborted) {
      return { ok: false, sessionId: null, error: 'AutoFix run cancelled' }
    }
    const now = this.core.now()
    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
    )
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      title: params.title,
      titleSource: 'given',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'task',
      description: null,
      branch: null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const live = this.parts.attach.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.routineScope = STEP_SCOPE
    live.routineMode = askingModeForScope(params.agentId, STEP_SCOPE.level)
    live.startedMode =
      live.routineMode === null
        ? { starter: null, wanted: null, scope: 'cross-scope', ceiling: null }
        : null
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    const entryId = this.parts.prompts.addPrompt(
      live,
      content,
      now,
      undefined,
      undefined,
      undefined,
      true,
    )
    live.first = { content, entryId, kettu: true }
    this.core.touch(live.id)

    this.autoFixSessions.add(live.id)
    const waitTurn = new Promise<{ ok: boolean; error: string | null }>((resolve) => {
      this.autoFixTurnWaits.set(live.id, resolve)
    })

    const timeoutMs = params.timeoutMs ?? 10 * 60_000
    const timeoutTimer = setTimeout(() => {
      live.closing = true
      this.resolveAutoFixTurn(live.id, { ok: false, error: 'AutoFix agent turn timed out' })
      void this.parts.cancel.cancel(live.id).catch(() => {})
    }, timeoutMs)
    timeoutTimer.unref?.()
    this.autoFixTurnTimers.set(live.id, timeoutTimer)

    const onAbort = (): void => {
      live.closing = true
      this.resolveAutoFixTurn(live.id, { ok: false, error: 'AutoFix run cancelled' })
      void this.parts.cancel.cancel(live.id).catch(() => {})
    }
    params.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (params.signal?.aborted) {
        live.closing = true
        return { ok: false, sessionId: live.id, error: 'AutoFix run cancelled' }
      }
      let earlyOutcome: { ok: boolean; error: string | null } | null = null
      try {
        earlyOutcome = await Promise.race([
          this.parts.create.startNew(live).then(() => null),
          waitTurn,
        ])
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.resolveAutoFixTurn(live.id, { ok: false, error: message })
        return {
          ok: false,
          sessionId: live.id,
          error: message,
        }
      }
      if (earlyOutcome !== null) {
        return { ...earlyOutcome, sessionId: live.id }
      }

      const active = this.core.live.get(live.id)
      if (
        this.core.stopped ||
        params.signal?.aborted ||
        !active ||
        active.thread.session.queuePaused ||
        !active.turn
      ) {
        const reason = params.signal?.aborted
          ? 'AutoFix run cancelled'
          : 'AutoFix session could not start turn'
        this.resolveAutoFixTurn(live.id, { ok: false, error: reason })
        if (active?.turn) {
          void this.parts.cancel.cancel(live.id).catch(() => {})
        }
      }

      const outcome = await waitTurn
      return { ...outcome, sessionId: live.id }
    } finally {
      params.signal?.removeEventListener('abort', onAbort)
      this.autoFixSessions.delete(live.id)
      const timer = this.autoFixTurnTimers.get(live.id)
      if (timer) {
        clearTimeout(timer)
        this.autoFixTurnTimers.delete(live.id)
      }
      this.autoFixTurnWaits.delete(live.id)
      if (!this.core.stopped) {
        if (this.core.live.has(live.id)) {
          await this.parts.removal.closeAll([live.record], false).catch(() => {})
        }
        if (this.core.has(live.id)) {
          this.parts.removal.forget(live.id)
          this.core.saveIndex([])
          this.parts.removal.removeThreads([live.id])
        }
      }
    }
  }

  /** 通知工作流引擎某步骤会话回合已结束；步骤会话返回 true 以抑制普通会话通知。 */
  reportStep(live: Live, turn?: Turn | null, cancelled = false, error?: string | null): boolean {
    if (live.record.origin !== 'task') return false
    const output = turn ? this.parts.turns.turnAnswer(live, turn) : null
    this.deps.task?.current?.turnEnded(live.id, {
      byUser: live.userTurn,
      ...(cancelled ? { cancelled: true } : {}),
      ...(error ? { error } : {}),
      limit: stepLimit(live.record),
      ...(output !== null ? { output } : {}),
      ...(live.stepStructuredReport ? { structuredReport: true } : {}),
    })
    return true
  }

  /**
   * Tells every local caller session that asked for a report on this turn (its opening prompt or
   * any steered inter-session follow-up without `report: false`) that the turn ended. Not while
   * the session closes, which the user or the host chose.
   */
  reportTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason | null,
    failure: SessionEndedFailure | null = null,
  ): void {
    if (turn.suppressReport || this.core.stopped || live.closing) return
    const targets = this.parts.subagents.turnReportTargets(live, turn)
    if (targets.length === 0) return

    const agent = this.parts.toolSessions.agentName(live.id)
    const completedAt = this.core.now()
    const endedFailure =
      stopReason === null ? sanitizeSessionEndedFailure(failure, completedAt) : null
    const isStillValid = this.parts.stop.untilStopped(live.id)

    const planned = targets.map(({ starterId, entryId }) => {
      const round = turnRoundOf(live.thread, entryId)
      const pos = live.positions.get(entryId)
      const settle = this.oweReport(starterId)
      const from: FromSession = {
        sessionId: live.id,
        title: this.parts.toolSessions.toolName(live.id),
        ended: {
          agent,
          stopReason,
          ...(round !== undefined ? { round } : {}),
          completedAt,
          entryId,
          ...(pos !== undefined ? { pos } : {}),
          ...(endedFailure
            ? {
                failureReason: endedFailure.reason,
                ...(endedFailure.retryAt !== undefined ? { retryAt: endedFailure.retryAt } : {}),
              }
            : {}),
        },
      }
      return { starterId, round, from, settle }
    })

    queueMicrotask(() => {
      if (!isStillValid()) {
        for (const { settle } of planned) settle()
        return
      }
      // Snapshot pending work after finishTurn/endTurn finish synchronously so cancelled blocking
      // permissions are cleared while non-blocking user-input requests and background work remain.
      const currentLive = this.core.live.get(live.id)
      const currentRecord = currentLive?.record ?? this.core.records.get(live.id)
      const pendingWork = currentRecord
        ? summarizeReportPendingWork(live.id, this.parts.activity.runningWork([live.id]), {
            waitingRequests: this.parts.summaries.waitingRequestsOf(currentRecord, currentLive),
          })
        : null
      for (const { starterId, round, from, settle } of planned) {
        const text = reportText(agent, live.id, stopReason, round, endedFailure, {
          tokenLimit: turn.tokenLimit,
          pendingWork,
        })
        void this.deliverReport(starterId, text, from, isStillValid)
          .catch((error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `Could not report to session ${starterId}: ${(error as Error).message}`,
            )
          })
          .finally(settle)
      }
    })
  }

  /**
   * Counts a report on its way to a session, whose agent is kept until the returned function says
   * the report was queued there or given up.
   */
  private oweReport(sessionId: string): () => void {
    this.reportsOwed.set(sessionId, (this.reportsOwed.get(sessionId) ?? 0) + 1)
    let settled = false
    return () => {
      if (settled) return
      settled = true
      const owed = (this.reportsOwed.get(sessionId) ?? 1) - 1
      if (owed > 0) this.reportsOwed.set(sessionId, owed)
      else this.reportsOwed.delete(sessionId)
      this.core.touch(sessionId)
      const live = this.core.live.get(sessionId)
      if (live) this.parts.release.refreshRelease(live)
    }
  }

  /**
   * Hands the live session to `put`, brought back when it is not live. One being closed is opened
   * again once that is done, unless it was archived or deleted. Returns false, with a log line,
   * when the report has nowhere to go; throws when the session cannot be brought back.
   */
  private async putReport(sessionId: string, put: (live: Live) => boolean): Promise<boolean> {
    const settle = this.oweReport(sessionId)
    try {
      for (;;) {
        // An archived session is marked so only after its close, and must not come back between.
        const teardown = this.parts.switching.teardownOver(sessionId)
        if (teardown !== null) {
          await this.parts.switching.teardownEnd(teardown)
          continue
        }
        if (this.core.stopped) return this.reportDropped(sessionId, 'the host is stopping')
        if (!this.core.has(sessionId)) return this.reportDropped(sessionId, 'it was deleted')
        if (this.core.isArchived(this.core.recordOf(sessionId))) {
          return this.reportDropped(sessionId, 'it is archived')
        }
        const live = await this.parts.release.revive(sessionId)
        if (this.parts.switching.teardownOver(sessionId) !== null) continue
        // `put` runs in the same tick as this check, so no close comes between them.
        if (this.parts.switching.isLiveCurrent(sessionId, live)) return put(live)
        if (
          this.core.live.get(sessionId) === live &&
          !this.parts.release.releasing.has(sessionId) &&
          !this.parts.removal.closing.has(sessionId)
        ) {
          return this.reportDropped(sessionId, 'it is closing')
        }
      }
    } finally {
      settle()
    }
  }

  private reportDropped(sessionId: string, why: string): false {
    this.deps.diagnostics.log('warn', `Dropped a report to session ${sessionId}: ${why}`)
    return false
  }

  /** Counts a wake against the user's limit on reports; false once that is reached. */
  countWake(sessionId: string): boolean {
    const limit = this.deps.settings().startedSessions.reports
    const sent = this.reportsSent.get(sessionId) ?? 0
    if (limit === null) return true
    if (sent === PAUSED || sent >= limit) return false
    this.reportsSent.set(sessionId, sent + 1)
    return true
  }

  /** Delivers a structured cross-host completion or failure report to the local origin session. */
  async deliverCrossHostReport(params: {
    originSessionId: string
    targetHostId: string
    targetHostName: string
    targetSessionId: string
    targetTitle: string
    targetAgentName: string
    stopReason: StopReason | null
    round: number
    failureReason?: SessionFailureReason
    retryAt?: number
    pendingWork?: ReportPendingWork | null
    outside?: boolean
  }): Promise<void> {
    const completedAt = this.core.now()
    const endedFailure =
      params.stopReason === null
        ? sanitizeSessionEndedFailure(
            { reason: params.failureReason, retryAt: params.retryAt },
            completedAt,
          )
        : null
    const text = crossHostReportText({
      targetAgentName: params.targetAgentName,
      targetSessionId: params.targetSessionId,
      targetHostId: params.targetHostId,
      targetHostName: params.targetHostName,
      stopReason: params.stopReason,
      round: params.round,
      failure: endedFailure,
      pendingWork: params.pendingWork,
    })
    const from: FromSession = {
      sessionId: params.targetSessionId,
      title: params.targetTitle,
      hostId: params.targetHostId,
      hostName: params.targetHostName,
      ...(params.outside ? { outside: true as const } : {}),
      ended: {
        agent: params.targetAgentName,
        stopReason: params.stopReason,
        round: params.round,
        completedAt,
        ...(endedFailure
          ? {
              failureReason: endedFailure.reason,
              ...(endedFailure.retryAt !== undefined ? { retryAt: endedFailure.retryAt } : {}),
            }
          : {}),
      },
    }
    await this.deliverReport(params.originSessionId, text, from)
  }

  /**
   * Delivers a finished workflow task's final step outcomes and replies back to the originating
   * session over the independent inter-session report channel.
   */
  async deliverWorkflowReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    await this.deliverReport(sessionId, text, from)
  }

  /** Tells a session that the user took its message out of another session's queue. */
  async deliverTaken(sessionId: string, text: string, from: FromSession): Promise<void> {
    await this.deliverReport(sessionId, text, from)
  }

  /** Delivers the outcome of work handed to a Bot back to the session that handed it. */
  async deliverBotReport(sessionId: string, text: string, from: FromSession): Promise<boolean> {
    return this.deliverReport(sessionId, text, from)
  }

  /**
   * Shows a Bot's report in the session's thread without waking its agent, as when reports there
   * are paused: the user still sees how the work they handed out ended.
   */
  async showBotReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    await this.putReport(sessionId, (live) => {
      const entry: ThreadEntry = {
        kind: 'user',
        id: this.core.nextId(live),
        content: [{ type: 'text', text }],
        at: this.core.now(),
        from,
        shown: true,
      }
      this.core.emit(live, [{ op: 'entry.add', entry }])
      if (!this.parts.viewers.inFrontForUnread(live.id, live.sender)) {
        live.unread = true
        this.parts.activity.updateBadge()
      }
      this.parts.checkpoints.checkpoint(live)
      this.core.touch(live.id)
      return true
    }).catch((error: unknown) =>
      this.reportDropped(sessionId, `it did not open: ${(error as Error).message}`),
    )
  }

  /**
   * Delivers a child-session completion report over the independent inter-session channel, never
   * mixing it into the user's composer queue or letting `queuePaused` freeze it. Multiple reports
   * arriving together are coalesced into a single turn or steering injection. An archived session
   * gets none, and exceeding the per-user-turn limit posts one notice and drops later reports.
   */
  private async deliverReport(
    sessionId: string,
    text: string,
    from: FromSession,
    isStillValid?: () => boolean,
  ): Promise<boolean> {
    if (isStillValid && !isStillValid()) return false
    const limitOf = (): number | null => this.deps.settings().startedSessions.reports
    // The notice already told the user that reports are paused.
    const pausedBefore = (): boolean =>
      this.reportsSent.get(sessionId) === PAUSED && limitOf() !== null
    if (pausedBefore()) return false
    return this.putReport(sessionId, (live) => {
      if ((isStillValid && !isStillValid()) || pausedBefore()) return false
      // Counted only here, so a report that never arrives uses up none of the limit.
      const reportLimit = limitOf()
      const rawSent = this.reportsSent.get(sessionId) ?? 0
      const sent = rawSent === PAUSED ? 0 : rawSent
      // A limit lowered below what already went pauses at the next report.
      if (reportLimit !== null && sent >= reportLimit) {
        this.reportsSent.set(sessionId, PAUSED)
        this.core.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.core.nextId(live),
              severity: 'info',
              title: t('notice.reportsPaused.title'),
              description: t('notice.reportsPaused.description', { count: sent }),
              cause: 'reports_paused',
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        this.core.touch(live.id)
        return false
      }
      this.reportsSent.set(sessionId, sent + 1)
      this.parts.interSession.enqueueInterSession(live, {
        id: randomUUID(),
        content: [{ type: 'text', text }],
        at: this.core.now(),
        from,
        interSessionKind: 'notification',
      })
      this.parts.interSession.scheduleInterSessionDelivery(live)
      const { status } = live.thread.session
      if (status === 'failed' || status === 'auth_required') {
        this.deps.diagnostics.log(
          'warn',
          `A report to session ${sessionId} waits: the session could not start (${status})`,
        )
      }
      return true
    })
  }
}
