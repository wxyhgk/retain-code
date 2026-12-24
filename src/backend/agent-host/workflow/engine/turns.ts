// What a step's session tells the engine: its turns, its questions to the user, a new agent, and
// its end.

import type { AgentId } from '@shared/thread'
import type { SessionTaskRef, StepPick, StuckReason } from '@shared/workflow'
import { stepOf } from '../graph'
import type { RoundRecord, TaskRecord } from '../model'
import {
  parseRemoteStepReport,
  reminderPrompt,
  remoteReminderPrompt,
  holdsWholeReport,
} from '../prompts'
import { LIVE, WORKING } from '../views'
import type { StepLimit, TaskEngineDeps, TaskSessionHooks } from './deps'
import type { PrecheckedReport } from './reports'
import { worktreeWorkDir } from './worktree-paths'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import {
  isInteractiveStep,
  isPickStuck,
  isReportStuck,
  samePick,
  isPathsStuck,
} from '../round-state'
import { takeAnswer, questionIn } from '../ask-user'

export class StepTurns {
  /**
   * Rounds whose non-user turn ended while an unanswered question/request was open, so the usual
   * reminder or stuck handling was paused until the user replies or dismisses the question.
   */
  readonly pausedByQuestion = new Set<string>()

  /** Rounds whose running turn took the user's answer to what they asked. */
  readonly answering = new Set<string>()
  /**
   * Rounds that were stuck waiting for a report or picks and were reopened by a user turn in
   * their step session. If that user turn ends without advancing the round, it returns to its
   * prior stuck state instead of lingering in an idle working/picking state.
   */
  readonly resumedFromStuck = new Map<string, { reason: StuckReason; detail: string | null }>()
  private readonly deferredChecks = new Set<NodeJS.Immediate>()

  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'documents' | 'events' | 'pickOf'>,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow' | 'launch' | 'reports' | 'titles'>,
  ) {}

  /** Forgets that the round's question paused it and that a user turn reopened it from stuck. */
  forget(roundId: string): void {
    this.pausedByQuestion.delete(roundId)
    this.resumedFromStuck.delete(roundId)
  }

  /** Forgets that the round's question paused it: the question was answered or cleared. */
  unpause(roundId: string): void {
    this.pausedByQuestion.delete(roundId)
  }

  /** Forgets that a user turn reopened the round from stuck; whether one had. */
  dropResume(roundId: string): boolean {
    return this.resumedFromStuck.delete(roundId)
  }

  /** The round returns to `prior` if the user turn that reopened it ends without moving it on. */
  markResumed(roundId: string, prior: { reason: StuckReason; detail: string | null }): void {
    this.resumedFromStuck.set(roundId, prior)
  }

  /** Stops the question checks put off to the next tick. */
  close(): void {
    for (const handle of this.deferredChecks) clearImmediate(handle)
    this.deferredChecks.clear()
  }

  sessionCreated(sessionId: string, ref: SessionTaskRef): void {
    const found = this.core.roundOf(ref.taskId, ref.roundId)
    if (
      this.core.closed ||
      !found ||
      found.task.status !== 'running' ||
      found.round.state !== 'starting'
    ) {
      return
    }
    this.core.bySession.set(sessionId, { taskId: ref.taskId, roundId: ref.roundId })
    this.deps.events.sessionBound?.(sessionId)
    if (found.round.sessionId !== null) return
    found.round.sessionId = sessionId
    // Kept at once, so a restart before the step starts goes on in this session.
    this.core.save(found.task)
  }

  turnStarted(sessionId: string, turn: { byUser: boolean }): void {
    void this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (turn.byUser) this.answered(task, round)
      if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
      if (this.resumeStuck(round, turn.byUser)) {
        delete round.awaitingUser
        this.pausedByQuestion.delete(round.id)
        this.core.save(task)
        return
      }
      if (round.awaitingUser) {
        // 新一轮对话开始，退出等待用户态并恢复运行态显示。
        delete round.awaitingUser
        this.core.save(task)
      }
      if (turn.byUser) return
      this.resumedFromStuck.delete(round.id)
      if (this.pausedByQuestion.delete(round.id) && round.reminded) {
        // The user's reply started a new turn, so it owes its report anew.
        round.reminded = false
        this.core.save(task)
      }
    })
  }

  userJoined(sessionId: string): void {
    void this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      if (found?.task.status === 'running') this.answered(found.task, found.round)
    })
  }

  /** The user replied to what the step asked, so the turn with the reply owes a report. */
  private answered(task: TaskRecord, round: RoundRecord): void {
    if (!takeAnswer(round)) return
    if (!isInteractiveStep(task, round.stepId)) this.answering.add(round.id)
    this.core.save(task)
  }

  resumeStuck(round: RoundRecord, byUser: boolean): boolean {
    if (isReportStuck(round) || (byUser && isPathsStuck(round))) {
      const prev = round.stuck!
      round.state = 'working'
      round.stuck = null
      round.limited = null
      round.reminded = false
      delete round.awaitingUser
      if (byUser) this.resumedFromStuck.set(round.id, { ...prev })
      else this.resumedFromStuck.delete(round.id)
      return true
    }
    if (isPickStuck(round)) {
      const prev = round.stuck!
      round.state = 'picking'
      round.stuck = null
      round.limited = null
      round.reminded = false
      delete round.awaitingUser
      round.picks!.refusals = 0
      if (byUser) this.resumedFromStuck.set(round.id, { ...prev })
      else this.resumedFromStuck.delete(round.id)
      return true
    }
    return false
  }

  turnEnded(
    sessionId: string,
    turn: {
      byUser: boolean
      cancelled?: boolean
      error?: string | null
      limit?: StepLimit | null
      output?: string | null
      structuredReport?: boolean
    },
  ): void {
    const limit = turn.limit
    if (limit) {
      // The step did not stop by itself: it waits for the limit, as a step that cannot start does.
      void this.core.locked(() => {
        const found = this.core.roundOfSession(sessionId)
        if (!found || found.task.status !== 'running') return
        this.pausedByQuestion.delete(found.round.id)
        if (this.hold(found.round, limit)) this.core.save(found.task)
      })
      return
    }
    // A turn that answered the user's own message owes no report; only the agent's own turns do.
    // If that user turn temporarily reopened a stuck round and ended without reporting or picking,
    // restore the stuck state so the step does not linger in an idle working state.
    if (turn.byUser) {
      void this.core.locked(() => {
        const found = this.core.roundOfSession(sessionId)
        if (!found) return
        const { task, round } = found
        if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
        if (round.question || this.answering.has(round.id)) {
          this.ownTurnEnded(sessionId, turn)
          return
        }
        const prior = this.resumedFromStuck.get(round.id)
        if (task.status !== 'running' || (round.state !== 'working' && round.state !== 'picking')) {
          this.resumedFromStuck.delete(round.id)
          return
        }
        if (turn.cancelled) {
          // 用户主动停止了步骤会话中的回合：直接收敛为 stuck，避免残留成空闲的 working 阻塞切模型。
          this.pausedByQuestion.delete(round.id)
          this.resumedFromStuck.delete(round.id)
          const reason = prior?.reason ?? (round.state === 'picking' ? 'no_pick' : 'no_report')
          this.parts.flow.stick(round, reason, prior?.detail ?? null)
          this.core.save(task)
          this.parts.flow.pump()
          return
        }
        const interactiveWorking =
          round.state === 'working' && isInteractiveStep(task, round.stepId)
        if (interactiveWorking) {
          if (turn.error) {
            // 交互式步骤遇到异常报错/崩溃/溢出时绝不吞错，按原错误路径收敛为 stuck 供用户排查或重试。
            this.pausedByQuestion.delete(round.id)
            this.resumedFromStuck.delete(round.id)
            this.parts.flow.stick(round, 'no_report', turn.error)
            this.core.save(task)
            this.parts.flow.pump()
            return
          }
          if (round.asking) {
            delete round.awaitingUser
            this.resumedFromStuck.delete(round.id)
            this.pausedByQuestion.add(round.id)
            return
          }
          this.pausedByQuestion.delete(round.id)
          this.resumedFromStuck.delete(round.id)
          const structured = round.structuredReport === true || turn.structuredReport === true
          if (structured) {
            round.structuredReport = true
            const parsed = parseRemoteStepReport(turn.output ?? '')
            if (parsed.ok || parsed.reason !== 'missing') {
              void this.settleLocalStructuredTurn(task.id, round.id, sessionId, turn.output ?? '')
              return
            }
          }
          // 交互式步骤正常结束用户对话回合：保持会话存活等待用户继续多轮交互，绝不催促或标 stuck。
          round.awaitingUser = true
          round.reminded = false
          if (turn.output && turn.output.trim().length >= 12) {
            this.parts.titles.maybeGenerateStepTitle(task, round, turn.output)
          }
          this.core.save(task)
          this.parts.flow.pump()
          return
        }
        if (!prior) return
        if (round.asking) {
          this.pausedByQuestion.add(round.id)
          return
        }
        this.pausedByQuestion.delete(round.id)
        this.resumedFromStuck.delete(round.id)
        this.parts.flow.stick(round, prior.reason, prior.detail)
        this.core.save(task)
        this.parts.flow.pump()
      })
      return
    }
    void this.core.locked(() => this.ownTurnEnded(sessionId, turn))
  }

  /** The end of a turn that owes a report: the agent's own, or one that took the user's answer. */
  private ownTurnEnded(
    sessionId: string,
    turn: Parameters<TaskSessionHooks['turnEnded']>[1],
  ): void {
    const found = this.core.roundOfSession(sessionId)
    if (!found) return
    const { task, round } = found
    if (task.status !== 'running') return
    if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
    if (round.state !== 'working' && round.state !== 'picking') return
    this.answering.delete(round.id)
    if (round.question) {
      this.pausedByQuestion.delete(round.id)
      this.resumedFromStuck.delete(round.id)
      return
    }
    if (turn.cancelled) {
      // 用户或外部主动取消步骤会话回合时，不再自动发送 reminder 重启会话，直接收敛为 stuck 供重试或切模型接管。
      this.pausedByQuestion.delete(round.id)
      this.resumedFromStuck.delete(round.id)
      this.parts.flow.stick(round, round.state === 'picking' ? 'no_pick' : 'no_report', null)
      this.core.save(task)
      this.parts.flow.pump()
      return
    }
    const interactiveWorking = round.state === 'working' && isInteractiveStep(task, round.stepId)
    const structured = round.structuredReport === true || turn.structuredReport === true
    const reported =
      structured && round.state === 'working' && holdsWholeReport(turn.output, interactiveWorking)
    if (turn.error && !reported) {
      // The model call failed, so the agent did not forget to report: no reminder is sent or used
      // up, and the step waits for Retry with the error itself.
      this.pausedByQuestion.delete(round.id)
      this.resumedFromStuck.delete(round.id)
      this.parts.flow.stick(round, round.state === 'picking' ? 'no_pick' : 'no_report', turn.error)
      this.core.save(task)
      this.parts.flow.pump()
      return
    }
    if (round.asking) {
      // The step ended its turn to wait for the user's answer on a non-blocking question.
      delete round.awaitingUser
      this.pausedByQuestion.add(round.id)
      return
    }
    this.pausedByQuestion.delete(round.id)
    if (structured && round.state === 'working') {
      round.structuredReport = true
      if (interactiveWorking) {
        const parsed = parseRemoteStepReport(turn.output ?? '')
        if (!parsed.ok && parsed.reason === 'missing') {
          round.awaitingUser = true
          round.reminded = false
          this.core.save(task)
          this.parts.flow.pump()
          return
        }
      }
      void this.settleLocalStructuredTurn(task.id, round.id, sessionId, turn.output ?? '')
      return
    }
    if (turn.output && turn.output.trim().length >= 12) {
      this.parts.titles.maybeGenerateStepTitle(task, round, turn.output)
    }
    if (interactiveWorking) {
      // 交互式步骤正常结束回合而未调 report_step：保持会话存活进入等待用户多轮对话态，不追促也不标 stuck。
      round.awaitingUser = true
      round.reminded = false
      this.core.save(task)
      this.parts.flow.pump()
      return
    }
    this.finishUnreportedTurn(task, round, sessionId)
  }

  /** Parses and validates a fenced `kettu-step-report` reply for a local step without Kettu MCP. */
  private async settleLocalStructuredTurn(
    taskId: string,
    roundId: string,
    sessionId: string,
    output: string,
  ): Promise<void> {
    const initial = await this.core.locked(() => {
      const found = this.core.roundOf(taskId, roundId)
      if (!found || found.task.status !== 'running' || found.round.state !== 'working') return null
      const step = stepOf(found.task.workflow, found.round.stepId)
      if (!step) return null
      const lane = found.task.lanes.find((l) => l.id === found.round.lane)
      return {
        projectPath: found.task.projectPath,
        baseFolder: lane?.worktree ? worktreeWorkDir(lane.worktree) : found.task.projectPath,
        step,
      }
    })
    if (!initial) return

    const question = questionIn(output)
    if (question) {
      await this.parts.reports.ask(sessionId, question)
      return
    }
    const parsed = parseRemoteStepReport(output)
    let prebuiltDocument: RoundRecord['document'] = null
    let documentError: string | null = null
    if (parsed.ok && initial.step.handIn === 'document' && parsed.document) {
      if (this.deps.documents.createFromRemote) {
        try {
          prebuiltDocument = await this.deps.documents.createFromRemote({
            projectPath: initial.projectPath,
            sessionId,
            title: parsed.document.title,
            content: parsed.document.content,
            note: parsed.note ?? undefined,
          })
        } catch (error) {
          documentError = `Could not save document artifact: ${(error as Error).message}`
        }
      } else {
        documentError = 'This host cannot store a structured document artifact.'
      }
    }

    // 在进入全局锁前完成本地结构化回报的交付物文件存在性校验，避免锁内阻塞磁盘 stat()。
    let precheckedDeliverables: PrecheckedReport['deliverables']
    if (parsed.ok && !documentError && parsed.deliverables && parsed.deliverables.length > 0) {
      const checked = await this.parts.reports.checkDeliverablesReadOnly(
        initial.baseFolder,
        parsed.deliverables,
      )
      precheckedDeliverables = { baseFolder: initial.baseFolder, items: checked }
    }

    await this.core.locked(async () => {
      const found = this.core.roundOf(taskId, roundId)
      if (!found || found.task.status !== 'running' || found.round.state !== 'working') return
      const { task, round } = found
      const step = stepOf(task.workflow, round.stepId)!

      const sendStructuredReminder = (failures: readonly string[], detail: string | null) => {
        if (!round.reminded) {
          round.reminded = true
          this.core.save(task)
          const due = () =>
            task.status === 'running' &&
            round.state === 'working' &&
            round.reminded &&
            !round.asking &&
            this.core.roundOfSession(sessionId)?.round === round
          void this.core.message(sessionId, remoteReminderPrompt(step, failures), due)
        } else {
          this.parts.flow.stick(round, 'no_report', detail)
          this.core.save(task)
          this.parts.flow.pump()
        }
      }

      if (!parsed.ok && parsed.reason === 'missing' && step.interactive === true) {
        // 防御性兜底：交互式结构化步骤未附汇报块时保持等待用户对话态，不追促也不标 stuck。
        round.awaitingUser = true
        round.reminded = false
        this.core.save(task)
        this.parts.flow.pump()
        return
      }
      if (!parsed.ok || documentError) {
        const failureText = documentError ?? (parsed.ok ? '' : parsed.detail)
        sendStructuredReminder(failureText ? [failureText] : [], failureText || null)
        return
      }

      const reportResult = await this.parts.reports.applyReport(
        task,
        round,
        sessionId,
        {
          outcome: parsed.outcome,
          note: parsed.note,
          artifactId: prebuiltDocument?.artifactId ?? null,
          deliverables: parsed.deliverables,
        },
        {
          remote: false,
          structured: true,
          prebuiltDocument,
          prechecked: precheckedDeliverables ? { deliverables: precheckedDeliverables } : undefined,
        },
      )
      if (!reportResult.accepted && reportResult.next.kind !== 'stuck') {
        const failures = reportResult.checks.filter((c) => !c.ok).map((c) => c.detail ?? c.check)
        sendStructuredReminder(failures, failures.join('; ') || null)
      }
    })
  }

  private finishUnreportedTurn(task: TaskRecord, round: RoundRecord, sessionId: string): void {
    const picking = round.state === 'picking'
    if (round.question) return
    if (!round.reminded) {
      round.reminded = true
      this.core.save(task)
      // Queued behind other messages, it may come after the step already reported, picked, or
      // opened another question.
      const state = round.state
      const due = () =>
        task.status === 'running' &&
        round.state === state &&
        round.reminded &&
        !round.asking &&
        this.core.roundOfSession(sessionId)?.round === round
      void this.core.message(sessionId, reminderPrompt(picking), due)
      return
    }
    this.parts.flow.stick(round, picking ? 'no_pick' : 'no_report', null)
    this.core.save(task)
    this.parts.flow.pump()
  }

  turnLimit(sessionId: string, limit: StepLimit | null): void {
    void this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (limit) {
        if (this.hold(round, limit)) this.core.save(task)
      } else if (round.limited) {
        round.limited = null
        this.core.save(task)
      }
    })
  }

  /**
   * Holds a round whose session a used-up plan limit stopped, until it carries on; a round stuck
   * by that same turn ending without its report is held instead. False when it cannot be.
   */
  private hold(round: RoundRecord, limit: StepLimit): boolean {
    if (!round.by || round.question) return false
    const stuckByTurn =
      round.state === 'stuck' &&
      (round.stuck?.reason === 'no_report' || round.stuck?.reason === 'no_pick')
    if (round.state !== 'working' && round.state !== 'picking' && !stuckByTurn) return false
    if (stuckByTurn) {
      round.state = round.picks ? 'picking' : 'working'
      round.stuck = null
    }
    // The turn after the limit owes its report anew, so a reminder still comes once.
    this.resumedFromStuck.delete(round.id)
    delete round.awaitingUser
    round.reminded = false
    round.limited = {
      kind: 'limit',
      agentId: round.by.agentId,
      resetsAt: limit.continuesAt,
      ...(limit.continuePaused ? { continuePaused: { ...limit.continuePaused } } : {}),
      ...(limit.continuePaused && typeof limit.limitResetsAt === 'number'
        ? { limitResetsAt: limit.limitResetsAt }
        : {}),
    }
    return true
  }

  waiting(sessionId: string, waiting: boolean): void {
    void this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      if (!found) return
      const { task, round } = found
      if (waiting && (task.status !== 'running' || !WORKING.has(round.state))) return
      if (round.asking === waiting) return
      round.asking = waiting
      if (waiting) delete round.awaitingUser
      this.core.save(task)
      if (!waiting && this.pausedByQuestion.has(round.id)) {
        // settlePermission notifies waiting(false) synchronously before the async question handler's
        // microtask starts the reply turn via target.send(). Defer past the microtask queue so a
        // normal answer starts its turn without a spurious reminder, while skipping or cancelling
        // while idle still wakes the step.
        this.deferQuestionResume(sessionId, task.id, round.id)
      }
    })
  }

  private deferQuestionResume(sessionId: string, taskId: string, roundId: string): void {
    if (this.core.closed) return
    const handle = setImmediate(() => {
      this.deferredChecks.delete(handle)
      if (this.core.closed) return
      void this.core.locked(() => {
        const found = this.core.roundOf(taskId, roundId)
        if (!found) return
        const { task, round } = found
        if (
          !this.pausedByQuestion.delete(round.id) ||
          task.status !== 'running' ||
          (round.state !== 'working' && round.state !== 'picking') ||
          round.asking ||
          round.limited ||
          this.core.roundOfSession(sessionId)?.round !== round
        ) {
          return
        }
        if (round.state === 'working' && isInteractiveStep(task, round.stepId)) {
          // 交互式步骤关闭/跳过非阻塞提问卡后回到等待用户自由对话态，不发送催促 report_step 消息。
          this.resumedFromStuck.delete(round.id)
          round.awaitingUser = true
          round.reminded = false
          this.core.save(task)
          this.parts.flow.pump()
          return
        }
        const prior = this.resumedFromStuck.get(round.id)
        if (prior) {
          this.resumedFromStuck.delete(round.id)
          this.parts.flow.stick(round, prior.reason, prior.detail)
          this.core.save(task)
          this.parts.flow.pump()
          return
        }
        this.finishUnreportedTurn(task, round, sessionId)
      })
    })
    this.deferredChecks.add(handle)
  }

  sessionAgentChanged(
    sessionId: string,
    agentId: AgentId,
    options: Record<string, string | boolean>,
  ): void {
    void this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      if (!found) return
      const { task, round } = found
      // 已结束的轮次保留其完成时的执行者，仅对尚未结束（含执行中、等待或卡住）的轮次同步切换。
      if (!LIVE.has(round.state)) return
      const nextPick = this.deps.pickOf(agentId, options)
      const nextBy: StepPick = {
        ...nextPick,
        ...(round.by?.host ? { host: round.by.host } : {}),
        ...(round.by?.project !== undefined ? { project: round.by.project } : {}),
      }
      const byChanged = !samePick(round.by, nextBy)
      const limitCleared = round.limited != null && round.limited.agentId !== agentId
      if (!byChanged && !limitCleared) return
      round.by = nextBy
      if (limitCleared) round.limited = null
      this.core.save(task)
    })
  }

  sessionGone(sessionId: string): void {
    void this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      this.core.bySession.delete(sessionId)
      if (!found) return
      const { task, round } = found
      this.pausedByQuestion.delete(round.id)
      this.resumedFromStuck.delete(round.id)
      this.parts.launch.forget(round.id)
      round.asking = false
      if (task.status === 'running' && LIVE.has(round.state) && round.state !== 'reviewing') {
        this.parts.flow.stick(round, 'session_gone', null)
      }
      for (const r of task.rounds) if (r.sessionId === sessionId) r.sessionId = null
      this.core.save(task)
      this.parts.flow.pump()
    })
  }

  /** Called when the user renames a step session, locking its dynamic title suffix while preserving prefix. */
  stepRenamed(sessionId: string, title: string | null): void {
    void this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      if (!found) return
      const { task, round } = found
      round.generatedTitle = title
      if (title !== null) round.titleLocked = true
      else delete round.titleLocked
      this.core.save(task, { touchUpdatedAt: false })
    })
  }

  /** 判断某本地会话是否正处于运行中的工作流步骤（供 SessionManager 阻止 idle in view 误释放）。 */
  isActiveStepSession(sessionId: string): boolean {
    const found = this.core.roundOfSession(sessionId)
    return Boolean(
      found &&
      found.task.status === 'running' &&
      found.task.circuitBreaker?.tripped == null &&
      !found.round.pausedByCircuitBreaker &&
      WORKING.has(found.round.state),
    )
  }
}
