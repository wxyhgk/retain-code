// What the user does to a step: a review, an answer, an input, a step marked done or run again, a
// note, and a question cleared.

import { REMOTE_ATTACHMENT_MAX_BYTES, REMOTE_ATTACHMENT_TOTAL_BYTES } from './reports'
import {
  MAX_TASK_NOTES,
  type StepInputAttachment,
  type StepUserInput,
  type TaskView,
  type WorkflowOutcome,
} from '@shared/workflow'
import { HostError, invalidParams, notFound } from '../../errors'
import { t } from '../../i18n'
import { arrowKey, outcomeOf, stepOf } from '../graph'
import {
  carryOnPrompt,
  notePrompt,
  structuredCarryOnPrompt,
  type StepAttachmentResolver,
  collectPromptAttachments,
  type ResolvedStepAttachment,
} from '../prompts'
import { LIVE, WORKING } from '../views'
import type { TaskEngineDeps } from './deps'
import { MAIN } from './helpers'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { firstLine } from '@shared/outline'
import { isInteractiveStep, isPathsStuck } from '../round-state'
import type { MaterializedStepAttachment } from '../../files/attachments'
import type { TaskRecord, RoundRecord } from '../model'
import { cutText } from '@shared/whole-text'
import { takeAnswer, UNANSWERED } from '../ask-user'

export class UserSteps {
  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'agentInbox' | 'attachments' | 'documents' | 'log' | 'sessions'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<
      TaskParts,
      | 'breakers'
      | 'controls'
      | 'flow'
      | 'hosts'
      | 'lanes'
      | 'launch'
      | 'remote'
      | 'titles'
      | 'turns'
    >,
  ) {}

  // What the user does.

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
      this.parts.flow.dropEnding(task, round)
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

  private async materializeInputAttachments(
    attachments: readonly StepInputAttachment[] | undefined,
  ): Promise<{ materialized: StepInputAttachment[]; releaseIds: string[] }> {
    if (!attachments || attachments.length === 0) {
      return { materialized: [], releaseIds: [] }
    }
    const resolvedById = new Map<string, MaterializedStepAttachment>()
    const materialized: StepInputAttachment[] = []
    const releaseIds: string[] = []
    for (const att of attachments) {
      if (att.attachmentId !== undefined) {
        if (!this.deps.attachments) {
          throw invalidParams(t('session.noAttachments'))
        }
        let resolved = resolvedById.get(att.attachmentId)
        if (!resolved) {
          resolved = await this.deps.attachments.materialize(att.attachmentId)
          resolvedById.set(att.attachmentId, resolved)
          releaseIds.push(att.attachmentId)
        }
        const mimeType = att.mimeType ?? resolved.mimeType ?? undefined
        materialized.push({
          kind: att.kind,
          name: att.name,
          path: resolved.path,
          attachmentId: att.attachmentId,
          ...(mimeType ? { mimeType } : {}),
          ...(att.dataUrl ? { dataUrl: att.dataUrl } : {}),
        })
      } else {
        materialized.push({ ...att })
      }
    }
    return { materialized, releaseIds }
  }

  private async releaseInputAttachments(ids: readonly string[]): Promise<void> {
    if (ids.length === 0 || !this.deps.attachments?.release) return
    await this.deps.attachments.release(ids).catch((error: unknown) => {
      this.deps.log(
        'warn',
        `Could not release workflow step attachments: ${(error as Error).message}`,
      )
    })
  }

  /**
   * Fallback resolver for local step launches if a stored round ever holds an `attachmentId`
   * without a materialized host `path`. Runs disk I/O outside `this.core.locked`.
   */
  async resolveLocalPromptAttachments(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<StepAttachmentResolver | undefined> {
    if (!this.deps.attachments) return undefined
    const missingIds = await this.core.locked(() => {
      if (!this.core.isStartingRound(taskId, roundId, task, round)) return []
      const ids = new Set<string>()
      for (const att of collectPromptAttachments(task, round)) {
        if (att.attachmentId && !att.path) ids.add(att.attachmentId)
      }
      return [...ids]
    })
    if (missingIds.length === 0) return undefined
    const resolvedPaths = new Map<string, string>()
    for (const id of missingIds) {
      try {
        const materialized = await this.deps.attachments.materialize(id)
        resolvedPaths.set(id, materialized.path)
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not materialize workflow attachment ${id}: ${(error as Error).message}`,
        )
      }
    }
    if (resolvedPaths.size === 0) return undefined
    return (att) => {
      if (!att.attachmentId || att.path) return undefined
      return resolvedPaths.get(att.attachmentId)
    }
  }

  /**
   * Resolves coordinator-hosted uploaded attachments for remote worker steps so the remote agent
   * receives bounded UTF-8 file text inline rather than an unreachable coordinator filesystem path.
   */
  async resolveRemotePromptAttachments(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
    coordinatorName: string,
  ): Promise<StepAttachmentResolver | undefined> {
    const uploaded = await this.core.locked(() => {
      if (!this.core.isStartingRound(taskId, roundId, task, round)) return []
      const seen = new Set<string>()
      const out: StepInputAttachment[] = []
      for (const att of collectPromptAttachments(task, round)) {
        if (!att.attachmentId || seen.has(att.attachmentId)) continue
        seen.add(att.attachmentId)
        out.push({ ...att })
      }
      return out
    })
    if (uploaded.length === 0) return undefined

    const resolved = new Map<string, ResolvedStepAttachment>()
    let remainingBytes = REMOTE_ATTACHMENT_TOTAL_BYTES
    for (const att of uploaded) {
      const id = att.attachmentId!
      let effectivePath = att.path
      if (!effectivePath && this.deps.attachments) {
        try {
          effectivePath = (await this.deps.attachments.materialize(id)).path
        } catch {
          effectivePath = undefined
        }
      }
      if (effectivePath && this.deps.attachments?.readRemoteText && remainingBytes > 0) {
        const budget = Math.min(REMOTE_ATTACHMENT_MAX_BYTES, remainingBytes)
        const text = await this.deps.attachments.readRemoteText(
          { ...att, path: effectivePath },
          budget,
        )
        if (text !== null) {
          remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(text, 'utf8'))
          resolved.set(id, { path: null, text })
          continue
        }
      }
      resolved.set(id, {
        path: null,
        note: `stored on coordinator "${coordinatorName}"`,
      })
    }
    return (att) => (att.attachmentId ? resolved.get(att.attachmentId) : undefined)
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
      const rawAttachments = params.attachments ?? []
      if (step.input?.allowAttachments === false && rawAttachments.length > 0) {
        throw invalidParams(t('tasks.attachmentsNotAllowed'))
      }
      if (step.input?.required === true && !text && !choice && rawAttachments.length === 0) {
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
      const { materialized: attachments, releaseIds } =
        await this.materializeInputAttachments(rawAttachments)
      const userInput: StepUserInput = {
        text: text || null,
        at: this.core.now(),
        ...(choice ? { choice } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      }
      round.userInput = userInput
      this.parts.controls.dropUnreadMark(task)
      const noteParts = [choice && choice !== outcome.name ? choice : null, text || null].filter(
        Boolean,
      )
      round.outcome = outcome.name
      round.note = noteParts.length > 0 ? noteParts.join('\n\n') : null
      round.startedAt ??= round.queuedAt
      const summary = [choice, text].filter(Boolean).join(' · ')
      if (summary) {
        this.parts.titles.maybeGenerateStepTitle(task, round, summary, {
          directTitle: cutText(firstLine(summary), 48),
        })
      }
      await this.parts.flow.follow(task, round)
      await this.releaseInputAttachments(releaseIds)
      return this.core.view(task)
    })
  }

  /**
   * Explicitly completes an active `collab` (interactive) step and advances to the chosen or sole
   * downstream branch without relying on the agent guessing when collaboration is finished.
   */
  async completeStep(
    taskId: string,
    params: {
      stepId: string
      roundId?: string
      outcome?: string
      note?: string
    },
  ): Promise<TaskView> {
    // Asked before the lock is taken, which must not wait for another computer.
    const before = this.core.tasks.get(taskId)
    const asked = before?.rounds.findLast((r) =>
      params.roundId ? r.id === params.roundId : r.stepId === params.stepId && LIVE.has(r.state),
    )
    const remoteOutside =
      before?.status === 'running' &&
      asked &&
      LIVE.has(asked.state) &&
      !isPathsStuck(asked) &&
      isInteractiveStep(before, asked.stepId)
        ? await this.parts.lanes.remoteOutsideFiles(before, asked)
        : null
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
      // Another round took over while the paired computer answered for the one before.
      if (round.hostId && round !== asked) throw new HostError('conflict', t('tasks.notCollab'))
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
      // Completing a step already stopped for its paths means the user has seen the files listed.
      if (!isPathsStuck(round)) {
        const outside =
          remoteOutside ??
          (await this.parts.lanes.outsideFiles(task, round, this.core.closeController.signal))
        if (outside.error !== null) throw new HostError('conflict', outside.error)
        if (outside.files.length > 0) {
          this.parts.lanes.stickOutside(task, round, outside)
          if (round.sessionId && round.hostId) {
            void this.parts.hosts.stopRemoteSession(round.hostId, round.sessionId)
          } else if (round.sessionId) {
            void this.deps.sessions.cancel(round.sessionId).catch(() => {})
          }
          return this.core.view(task)
        }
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
      const rawAttachments = params.attachments ?? []
      if (
        step.by === 'you' &&
        step.input?.allowAttachments === false &&
        rawAttachments.length > 0
      ) {
        throw invalidParams(t('tasks.attachmentsNotAllowed'))
      }
      const hasInput = Boolean(text || choice || rawAttachments.length > 0)
      let personOutcome: WorkflowOutcome | undefined
      if (step.by === 'you' && (hasInput || params.outcome !== undefined)) {
        if (params.outcome !== undefined) {
          personOutcome = outcomeOf(step, params.outcome)
          if (!personOutcome) {
            throw invalidParams(t('tasks.noOutcome', { step: step.name, outcome: params.outcome }))
          }
        } else if (choice && outcomeOf(step, choice)) {
          personOutcome = outcomeOf(step, choice)
        } else if (step.outcomes.length === 1) {
          personOutcome = step.outcomes[0]
        }
        if (personOutcome && step.input?.required === true && !hasInput) {
          throw invalidParams(t('tasks.inputRequired'))
        }
      }
      const { materialized: attachments, releaseIds } =
        await this.materializeInputAttachments(rawAttachments)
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

      if (personOutcome) {
        const fresh = task.rounds.findLast((r) => r.stepId === step.id && r.state === 'person')
        if (fresh) {
          fresh.userInput = userInput ?? { text: null, at: this.core.now() }
          const noteParts = [
            choice && choice !== personOutcome.name ? choice : null,
            text || null,
          ].filter(Boolean)
          fresh.outcome = personOutcome.name
          fresh.note = noteParts.length > 0 ? noteParts.join('\n\n') : null
          fresh.startedAt ??= fresh.queuedAt
          const summary = [choice, text].filter(Boolean).join(' · ')
          if (summary) {
            this.parts.titles.maybeGenerateStepTitle(task, fresh, summary, {
              directTitle: cutText(firstLine(summary), 48),
            })
          }
          await this.parts.flow.follow(task, fresh)
          await this.releaseInputAttachments(releaseIds)
          return this.core.view(task)
        }
      }

      this.core.save(task)
      this.parts.breakers.armBreakerTimer()
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      await this.releaseInputAttachments(releaseIds)
      return this.core.view(task)
    })
  }

  /** A note for the running steps and every later one; it moves nothing. */
  note(taskId: string, text: string): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      const clean = text.trim()
      if (!clean) throw invalidParams(t('tasks.noteEmpty'))
      this.parts.controls.dropUnreadMark(task)
      task.notes = [...task.notes, { at: this.core.now(), text: clean }].slice(-MAX_TASK_NOTES)
      for (const round of task.rounds) {
        if (
          (WORKING.has(round.state) || this.parts.launch.dispatchPending(round.id)) &&
          round.sessionId
        ) {
          if (round.hostId) {
            void this.parts.hosts.deliverRemoteRoundMessage(
              task.id,
              round.id,
              round.hostId,
              round.sessionId,
              notePrompt(clean),
              { onlyOnNotFound: true },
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
        const carryOn = round.structuredReport
          ? structuredCarryOnPrompt(interactive)
          : carryOnPrompt(round.state === 'picking', interactive)
        const msg = takeAnswer(round) ? `${UNANSWERED}\n\n${carryOn}` : carryOn
        if (round.hostId) {
          const sendToken = this.parts.remote.resetRemoteRuntimeForSend(round.id)
          void this.parts.hosts.deliverRemoteRoundMessage(
            task.id,
            round.id,
            round.hostId,
            round.sessionId,
            msg,
            { sendToken },
          )
        } else {
          void this.core.message(round.sessionId, msg)
        }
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
            takeAnswer(round) && !text ? UNANSWERED : text,
            round.structuredReport
              ? structuredCarryOnPrompt(interactive)
              : carryOnPrompt(round.state === 'picking', interactive),
          ]
            .filter(Boolean)
            .join('\n\n')
          if (round.hostId) {
            const sendToken = this.parts.remote.resetRemoteRuntimeForSend(round.id)
            void this.parts.hosts.deliverRemoteRoundMessage(
              task.id,
              round.id,
              round.hostId,
              round.sessionId,
              msg,
              { sendToken },
            )
          } else {
            void this.core.message(round.sessionId, msg)
          }
        }
        this.core.save(task)
        this.parts.flow.pump()
        return this.core.view(task)
      }
      // 已 stopped/done 但任务仍在运行且该步需重跑：停止该步下游并原车道重排一轮。
      const arrivals: string[] = [round.lane]
      for (const mergeLane of round.merge?.lanes ?? []) {
        if (
          task.lanes.some((l) => l.id === mergeLane && (l.id === MAIN || l.state === 'open')) &&
          !arrivals.includes(mergeLane)
        ) {
          arrivals.push(mergeLane)
        }
      }
      this.parts.flow.stopFrom(task, round.stepId, round.id, arrivals)
      round.state = 'stopped'
      round.endedAt ??= this.core.now()
      this.parts.flow.leaveWorking(round)
      task.waiting.push({
        stepId: round.stepId,
        since: this.core.now(),
        arrivals,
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
