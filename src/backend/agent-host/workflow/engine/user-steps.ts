// What the user does to a step: a review, an answer, an input, a step marked done or run again, a
// note, and a question cleared.

import {
  MAX_TASK_NOTES,
  type StepInputAttachment,
  type StepUserInput,
  type TaskView,
} from '@shared/workflow'
import { HostError, invalidParams, notFound } from '../../errors'
import { t } from '../../i18n'
import { arrowKey, outcomeOf, stepOf } from '../graph'
import { carryOnPrompt, notePrompt, structuredCarryOnPrompt } from '../prompts'
import { LIVE, WORKING } from '../views'
import type { TaskEngineDeps } from './deps'
import { MAIN, firstLine, isInteractiveStep } from './helpers'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'

export class UserSteps {
  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'agentInbox' | 'documents' | 'sessions'>,
    private readonly core: TaskCore,
    private readonly parts: Pick<
      TaskParts,
      'breakers' | 'controls' | 'flow' | 'hosts' | 'launch' | 'titles' | 'turns'
    >,
  ) {}

  /** Approves what a step handed in, or sends it back to the same step. */
  review(
    taskId: string,
    roundId: string,
    approve: boolean,
    note: string | null,
  ): Promise<TaskView> {
    return this.core.locked(async () => {
      const { task, round } = this.core.mustRound(taskId, roundId)
      if (round.state !== 'reviewing') throw new HostError('conflict', t('tasks.notReviewing'))
      if (approve) {
        await this.parts.flow.follow(task, round)
        return this.core.view(task)
      }
      const text = note?.trim() || null
      const comments = round.document
        ? await this.deps.documents.openComments(round.document.artifactId).catch(() => [])
        : []
      // The next round must have something to fix.
      if (text === null && comments.length === 0) throw invalidParams(t('tasks.sendBackEmpty'))
      const key = arrowKey(round.stepId, null)
      task.arrows[key] = (task.arrows[key] ?? 0) + 1
      round.state = 'done'
      this.parts.flow.leaveWorking(round)
      this.parts.launch.stepEvent(task, round, 'ended')
      for (const [stepId, held] of Object.entries(task.ahead)) {
        if (held.roundId === round.id) delete task.ahead[stepId]
      }
      for (const waiting of task.waiting) if (waiting.picker === round.id) waiting.picker = null
      this.parts.flow.activate(task, round.stepId, round.lane, {
        sentBack: {
          stepId: round.stepId,
          roundId: round.id,
          outcome: null,
          note: text,
          comments,
          by: 'person',
          count: task.arrows[key]!,
          limit: task.workflow.sendBackLimit,
        },
      })
      this.parts.flow.advance(task)
      this.core.save(task)
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** The user's answer on a person's step. */
  answer(
    taskId: string,
    roundId: string,
    outcomeName: string,
    note: string | null,
  ): Promise<TaskView> {
    return this.core.locked(async () => {
      const { task, round } = this.core.mustRound(taskId, roundId)
      if (round.state !== 'person') throw new HostError('conflict', t('tasks.notPerson'))
      const step = stepOf(task.workflow, round.stepId)!
      const outcome = outcomeOf(step, outcomeName)
      if (!outcome)
        throw invalidParams(t('tasks.noOutcome', { step: step.name, outcome: outcomeName }))
      round.outcome = outcome.name
      round.note = note?.trim() || null
      round.startedAt ??= round.queuedAt
      await this.parts.flow.follow(task, round)
      return this.core.view(task)
    })
  }

  /**
   * Submits user input (text, attachments, optional quick choice) on an `input` (`by: you`) step,
   * injecting it into downstream context and immediately triggering the next step(s).
   */
  triggerInput(
    taskId: string,
    params: {
      stepId: string
      roundId?: string
      text?: string
      choice?: string
      outcome?: string
      attachments?: StepInputAttachment[]
    },
  ): Promise<TaskView> {
    return this.core.locked(async () => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
      const round = params.roundId
        ? this.core.mustRound(taskId, params.roundId).round
        : task.rounds.findLast((r) => r.stepId === params.stepId && r.state === 'person')
      if (!round || round.stepId !== params.stepId || round.state !== 'person') {
        throw new HostError('conflict', t('tasks.notPerson'))
      }
      const step = stepOf(task.workflow, round.stepId)!
      const text = params.text?.trim() || ''
      const choice = params.choice?.trim() || null
      const attachments = params.attachments?.length
        ? params.attachments.map((att) => ({ ...att }))
        : []
      if (step.input?.required === true && !text && !choice && attachments.length === 0) {
        throw invalidParams(t('tasks.inputRequired'))
      }
      const outcome = params.outcome
        ? outcomeOf(step, params.outcome)
        : choice && outcomeOf(step, choice)
          ? outcomeOf(step, choice)
          : step.outcomes.length === 1
            ? step.outcomes[0]
            : undefined
      if (!outcome) {
        throw invalidParams(
          params.outcome
            ? t('tasks.noOutcome', { step: step.name, outcome: params.outcome })
            : t('tasks.outcomeRequired', { step: step.name }),
        )
      }
      const userInput: StepUserInput = {
        text: text || null,
        at: this.core.now(),
        ...(choice ? { choice } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      }
      round.userInput = userInput
      const noteParts = [choice && choice !== outcome.name ? choice : null, text || null].filter(
        Boolean,
      )
      round.outcome = outcome.name
      round.note = noteParts.length > 0 ? noteParts.join('\n\n') : null
      round.startedAt ??= round.queuedAt
      const summary = [choice, text].filter(Boolean).join(' · ')
      if (summary) {
        this.parts.titles.maybeGenerateStepTitle(task, round, summary, {
          directTitle: firstLine(summary).slice(0, 48),
        })
      }
      await this.parts.flow.follow(task, round)
      return this.core.view(task)
    })
  }

  /**
   * Explicitly completes an active `collab` (interactive) step and advances to the chosen or sole
   * downstream branch without relying on the agent guessing when collaboration is finished.
   */
  completeStep(
    taskId: string,
    params: {
      stepId: string
      roundId?: string
      outcome?: string
      note?: string
    },
  ): Promise<TaskView> {
    return this.core.locked(async () => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
      const step = stepOf(task.workflow, params.stepId)
      if (!step) throw notFound(t('tasks.noStep'))
      if (!isInteractiveStep(task, step.id)) {
        throw new HostError('conflict', t('tasks.notCollab'))
      }
      const round = params.roundId
        ? this.core.mustRound(taskId, params.roundId).round
        : task.rounds.findLast((r) => r.stepId === params.stepId && LIVE.has(r.state))
      if (!round || round.stepId !== params.stepId || !LIVE.has(round.state)) {
        throw new HostError('conflict', t('tasks.notCollab'))
      }
      const outcome = params.outcome
        ? outcomeOf(step, params.outcome)
        : step.outcomes.length === 1
          ? step.outcomes[0]
          : undefined
      if (!outcome) {
        throw invalidParams(
          params.outcome
            ? t('tasks.noOutcome', { step: step.name, outcome: params.outcome })
            : t('tasks.outcomeRequired', { step: step.name }),
        )
      }
      this.parts.flow.leaveWorking(round)
      if (round.sessionId) {
        if (round.hostId) {
          void this.parts.hosts.stopRemoteSession(round.hostId, round.sessionId)
        } else {
          void this.deps.sessions.cancel(round.sessionId).catch(() => {})
          this.deps.agentInbox?.resolveOpenForSessions?.([round.sessionId], {
            kinds: ['failed'],
            autoGeneratedOnly: true,
            label: 'Resolved',
            outcome: 'Step completed',
          })
        }
      }
      round.outcome = outcome.name
      const note = params.note?.trim() || null
      if (note !== null) round.note = note
      round.endedAt = this.core.now()
      round.stuck = null
      round.limited = null
      round.reminded = false
      if (note) {
        this.parts.titles.maybeGenerateStepTitle(task, round, note)
      }
      await this.parts.flow.afterReport(task, round)
      return this.core.view(task)
    })
  }

  /**
   * Retriggers any step (completed, waiting, stuck, or on an ended task) with new user instructions
   * and/or attachments, stopping downstream work and re-running from this step forward.
   */
  retriggerStep(
    taskId: string,
    params: {
      stepId: string
      text?: string
      attachments?: StepInputAttachment[]
      outcome?: string
      choice?: string
    },
  ): Promise<TaskView> {
    return this.core.locked(async () => {
      const task = this.core.task(taskId)
      if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
      const step = stepOf(task.workflow, params.stepId)
      if (!step) throw notFound(t('tasks.noStep'))
      const text = params.text?.trim() || ''
      const choice = params.choice?.trim() || null
      const attachments = params.attachments?.length
        ? params.attachments.map((att) => ({ ...att }))
        : []
      const hasInput = Boolean(text || choice || attachments.length > 0)
      const userInput: StepUserInput | null = hasInput
        ? {
            text: text || null,
            at: this.core.now(),
            ...(choice ? { choice } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
          }
        : null

      if (task.status !== 'running') {
        task.status = 'running'
        task.end = null
        task.endedAt = null
        task.ending = null
        for (const r of task.rounds) delete r.pausedByCircuitBreaker
      }

      const isReusableLane = (id: string): boolean =>
        task.lanes.some((l) => l.id === id && (l.id === MAIN || l.state === 'open'))
      const prevRound = task.rounds.findLast((r) => r.stepId === step.id)
      const currentWaiting = task.waiting.find((w) => w.stepId === step.id)
      const waitingArrivals = currentWaiting ? currentWaiting.arrivals.filter(isReusableLane) : []
      const reuseArrivals: string[] = []
      if (waitingArrivals.length > 0) {
        reuseArrivals.push(...waitingArrivals)
      } else if (prevRound && isReusableLane(prevRound.lane)) {
        reuseArrivals.push(prevRound.lane)
        for (const mergeLane of prevRound.merge?.lanes ?? []) {
          if (isReusableLane(mergeLane) && !reuseArrivals.includes(mergeLane)) {
            reuseArrivals.push(mergeLane)
          }
        }
      } else {
        reuseArrivals.push(MAIN)
      }

      this.parts.flow.stopFrom(task, step.id, '', reuseArrivals)
      for (const arrival of reuseArrivals) {
        this.parts.flow.activate(task, step.id, arrival, {
          retryNote: text || null,
          userInput,
        })
      }
      this.parts.flow.advance(task)

      if (step.by === 'you' && (hasInput || params.outcome !== undefined)) {
        const fresh = task.rounds.findLast((r) => r.stepId === step.id && r.state === 'person')
        if (fresh) {
          const outcome = params.outcome
            ? outcomeOf(step, params.outcome)
            : choice && outcomeOf(step, choice)
              ? outcomeOf(step, choice)
              : step.outcomes.length === 1
                ? step.outcomes[0]
                : undefined
          if (outcome) {
            if (step.input?.required === true && !hasInput) {
              throw invalidParams(t('tasks.inputRequired'))
            }
            fresh.userInput = userInput ?? { text: null, at: this.core.now() }
            const noteParts = [
              choice && choice !== outcome.name ? choice : null,
              text || null,
            ].filter(Boolean)
            fresh.outcome = outcome.name
            fresh.note = noteParts.length > 0 ? noteParts.join('\n\n') : null
            fresh.startedAt ??= fresh.queuedAt
            const summary = [choice, text].filter(Boolean).join(' · ')
            if (summary) {
              this.parts.titles.maybeGenerateStepTitle(task, fresh, summary, {
                directTitle: firstLine(summary).slice(0, 48),
              })
            }
            await this.parts.flow.follow(task, fresh)
            return this.core.view(task)
          }
        }
      }

      this.core.save(task)
      this.parts.breakers.armBreakerTimer()
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** A note for the running steps and every later one; it moves nothing. */
  note(taskId: string, text: string): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      const clean = text.trim()
      if (!clean) throw invalidParams(t('tasks.noteEmpty'))
      task.notes = [...task.notes, { at: this.core.now(), text: clean }].slice(-MAX_TASK_NOTES)
      for (const round of task.rounds) {
        if (
          (WORKING.has(round.state) || this.parts.launch.dispatchPending(round.id)) &&
          round.sessionId
        ) {
          if (round.hostId) {
            void this.parts.hosts.sendRemoteMessage(
              round.hostId,
              round.sessionId,
              notePrompt(clean),
            )
          } else {
            void this.core.message(round.sessionId, notePrompt(clean))
          }
        }
      }
      this.core.save(task)
      return this.core.view(task)
    })
  }

  /** 一键逃生门（KR-P4SZS2）：强清失效/阻塞的待答标志与挂起请求，唤醒步骤继续交件。 */
  clearAsking(taskId: string, roundId: string): Promise<TaskView> {
    return this.core.locked(() => {
      const { task, round } = this.core.mustRound(taskId, roundId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (round.sessionId && !round.hostId) {
        this.deps.sessions.withdrawPending(round.sessionId)
      }
      round.asking = false
      delete round.awaitingUser
      this.parts.turns.forget(round.id)
      if (WORKING.has(round.state) && round.sessionId) {
        const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
        const msg = round.structuredReport
          ? structuredCarryOnPrompt(interactive)
          : carryOnPrompt(round.state === 'picking', interactive)
        if (round.hostId)
          void this.parts.hosts.sendRemoteMessage(round.hostId, round.sessionId, msg)
        else void this.core.message(round.sessionId, msg)
      }
      this.core.save(task)
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** 一键逃生门（KR-N4KHC3）：针对失步/异常停止/卡死的轮次，原地重开新轮次恢复执行。 */
  reopenRound(taskId: string, roundId: string, note: string | null): Promise<TaskView> {
    return this.core.locked(async () => {
      const { task, round } = this.core.mustRound(taskId, roundId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const text = note?.trim() || null
      if (round.state === 'stuck') {
        return this.parts.controls.retryUnlocked(taskId, round.stepId, text)
      }
      if (round.state === 'working' || round.state === 'picking') {
        round.asking = false
        round.limited = null
        round.reminded = false
        delete round.awaitingUser
        this.parts.turns.unpause(round.id)
        if (round.sessionId) {
          const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
          const msg = [
            text,
            round.structuredReport
              ? structuredCarryOnPrompt(interactive)
              : carryOnPrompt(round.state === 'picking', interactive),
          ]
            .filter(Boolean)
            .join('\n\n')
          if (round.hostId)
            void this.parts.hosts.sendRemoteMessage(round.hostId, round.sessionId, msg)
          else void this.core.message(round.sessionId, msg)
        }
        this.core.save(task)
        this.parts.flow.pump()
        return this.core.view(task)
      }
      // 已 stopped/done 但任务仍在运行且该步需重跑：停止该步下游并原车道重排一轮。
      this.parts.flow.stopFrom(task, round.stepId, round.id)
      round.state = 'stopped'
      round.endedAt ??= this.core.now()
      this.parts.flow.leaveWorking(round)
      task.waiting.push({
        stepId: round.stepId,
        since: this.core.now(),
        arrivals: [round.lane],
        sentBack: round.sentBack,
        retryNote: text,
        blocked: null,
        picker: null,
      })
      this.parts.flow.advance(task)
      this.core.save(task)
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }
}
