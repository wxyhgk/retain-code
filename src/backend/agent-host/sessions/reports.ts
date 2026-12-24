// Telling a routine, a workflow, a parent session, a Bot or an AutoFix run how a turn ended.
// Reports to a session are limited until its user writes there again, so sessions cannot wake each
// other without end.

import { PRODUCT_NAME } from '@shared/product'
import type {
  AgentId,
  FromSession,
  QueuedPrompt,
  SessionProviderView,
  StopReason,
  ThreadEntry,
  ThreadState,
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
import { STEP_SCOPE, stepLimit, workDir } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

// Marks a session whose reports are paused until the user writes there.
const PAUSED = -1

/**
 * 1-based round number for `entryId` in `thread`: counts non-steered, non-approval, non-report
 * user turn starts from the beginning of the thread up to and including `entryId`. Returns
 * undefined if `entryId` is not present or no turn start precedes it.
 */
function turnRoundOf(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
): number | undefined {
  let round = 0
  for (const id of thread.order) {
    const entry = thread.byId[id]
    if (entry?.kind === 'user' && !entry.steered && !entry.approval && !entry.from?.ended) {
      round++
    }
    if (id === entryId) return round > 0 ? round : undefined
  }
  return undefined
}

export class SessionReports {
  // Reports each session got since the user last wrote there; PAUSED once its notice is shown, so
  // a limit raised later lets none through before the user writes. In memory: a restart lets a
  // few more through, which the limit tolerates.
  private readonly reportsSent = new Map<string, number>()
  /** Turn completion waiters registered by automated PR AutoFix runs, indexed by session id. */
  private readonly autoFixTurnWaits = new Map<
    string,
    (outcome: { ok: boolean; error: string | null }) => void
  >()
  /** Hard timeout handles for headless AutoFix turns so an unresponsive agent cannot wedge a slot. */
  private readonly autoFixTurnTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Active headless AutoFix sessions whose out-of-scope permission requests auto-deny instead of hanging. */
  private readonly autoFixSessions = new Set<string>()
  /** Reports a finished turn owes its starter, between the turn's end and the report's queueing. */
  private readonly reportsOwed = new Map<string, number>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botWorkReportsTo'
      | 'diagnostics'
      | 'platform'
      | 'projects'
      | 'routine'
      | 'settings'
      | 'task'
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
   * Tells the session that started this one that a turn it asked for ended: one whose first
   * message (or a steered follow-up prompt) came from it without `report: false`. Not while the
   * session closes, which the user or the host chose.
   */
  reportTurn(live: Live, turn: Turn, stopReason: StopReason | null): void {
    if (turn.suppressReport) return
    const entryId = turn.reportEntryId ?? turn.entryId
    if (entryId === null || this.core.stopped || live.closing) return
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'user' || !entry.from) return
    // 回报消息本身唤醒的一轮绝不反向回报给回报者，避免会话间双向回报乒乓。
    if (entry.from.ended !== undefined) return
    // 跨主机来源的消息由发起方主机的 SessionDispatcher 负责回报，本机仅直接回报同机源会话。
    if (entry.from.hostId) return
    const starterId = entry.from.sessionId
    if (!starterId || starterId === live.id) return
    if (entry.from.report === false) return
    if (live.record.origin === 'bot_work' && this.deps.botWorkReportsTo?.(live.id, starterId)) {
      return
    }
    const agent = this.parts.toolSessions.agentName(live.id)
    const completedAt = this.core.now()
    const round = turnRoundOf(live.thread, entryId)
    const pos = live.positions.get(entryId)
    const text = reportText(agent, live.id, stopReason, round, turn.tokenLimit)
    this.reportsOwed.set(starterId, (this.reportsOwed.get(starterId) ?? 0) + 1)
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
      },
    }
    const isStillValid = this.parts.stop.untilStopped(live.id)
    queueMicrotask(() => {
      if (!isStillValid()) {
        const owed = (this.reportsOwed.get(starterId) ?? 1) - 1
        if (owed > 0) this.reportsOwed.set(starterId, owed)
        else this.reportsOwed.delete(starterId)
        this.core.touch(starterId)
        return
      }
      void this.deliverReport(starterId, text, from, isStillValid)
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not report to session ${starterId}: ${(error as Error).message}`,
          )
        })
        .finally(() => {
          const owed = (this.reportsOwed.get(starterId) ?? 1) - 1
          if (owed > 0) this.reportsOwed.set(starterId, owed)
          else this.reportsOwed.delete(starterId)
          this.core.touch(starterId)
        })
    })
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
  }): Promise<void> {
    const turnLabel = params.round >= 1 ? `the turn (round ${params.round})` : 'the turn'
    const text =
      params.stopReason === 'cancelled'
        ? `${PRODUCT_NAME}: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
          `on host "${params.targetHostName}" (${params.targetHostId}) for was stopped (cancelled; partial/incomplete). ` +
          `Do not treat it as completed or start duplicate follow-up work unless needed; inspect with ` +
          `get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}") if relevant.`
        : `${PRODUCT_NAME}: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
          `on host "${params.targetHostName}" (${params.targetHostId}) for ${
            params.stopReason === 'end_turn'
              ? 'has ended'
              : params.stopReason === 'refusal'
                ? 'ended in a refusal'
                : params.stopReason === null
                  ? 'failed'
                  : 'ended at a limit'
          }. Read its reply with get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}").`
    const from: FromSession = {
      sessionId: params.targetSessionId,
      title: params.targetTitle,
      hostId: params.targetHostId,
      hostName: params.targetHostName,
      ended: {
        agent: params.targetAgentName,
        stopReason: params.stopReason,
        round: params.round,
        completedAt: this.core.now(),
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

  /** Delivers the outcome of work handed to a Bot back to the session that handed it. */
  async deliverBotReport(sessionId: string, text: string, from: FromSession): Promise<boolean> {
    return this.deliverReport(sessionId, text, from)
  }

  /**
   * Shows a Bot's report in the session's thread without waking its agent, as when reports there
   * are paused: the user still sees how the work they handed out ended.
   */
  async showBotReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    if (!this.core.has(sessionId) || this.core.isArchived(this.core.recordOf(sessionId))) return
    let live: Live
    try {
      live = await this.parts.release.revive(sessionId)
    } catch {
      return
    }
    if (this.core.stopped || live.closing || live.removing || this.core.isArchived(live.record))
      return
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
    if (!this.core.has(sessionId) || this.core.isArchived(this.core.recordOf(sessionId)))
      return false
    const reportLimit = this.deps.settings().startedSessions.reports
    const rawSent = this.reportsSent.get(sessionId) ?? 0
    if (rawSent === PAUSED && reportLimit !== null) return false
    const sent = rawSent === PAUSED ? 0 : rawSent
    // A limit lowered below what already went pauses at the next report.
    const paused = reportLimit !== null && sent >= reportLimit
    const nextSent = paused ? PAUSED : sent + 1
    this.reportsSent.set(sessionId, nextSent)
    const live = await this.parts.release.revive(sessionId)
    if (isStillValid && !isStillValid()) {
      if (this.reportsSent.get(sessionId) === nextSent) {
        if (rawSent === 0) this.reportsSent.delete(sessionId)
        else this.reportsSent.set(sessionId, rawSent)
      }
      return false
    }
    if (this.core.stopped || live.closing || live.removing || this.core.isArchived(live.record)) {
      return false
    }
    if (paused) {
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
    const content: UserContent[] = [{ type: 'text', text }]
    const item: QueuedPrompt = { id: randomUUID(), content, at: this.core.now(), from }
    this.parts.interSession.enqueueInterSession(live, item)
    this.parts.interSession.scheduleInterSessionDelivery(live)
    return true
  }
}
