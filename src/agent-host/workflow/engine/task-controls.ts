// What the user does to a task: retry, cancel, delete, pin a step's agent, run it here, and change
// its limits, Auto pool and title.

import { type WorkflowPermissionMode, explicitTaskPermission } from '@shared/permission-modes'
import {
  type AutoModelCandidate,
  type StepPick,
  type TaskView,
  isInAutoModelPool,
  normalizeAutoModelPool,
} from '@shared/workflow'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import { arrowKey, outcomeOf, stepOf } from '../graph'
import {
  STEP_HARNESSES,
  blockedFor,
  effectiveAutoPool,
  resolveConcretePick,
  resolveStepPick,
} from '../picks'
import {
  carryOnPrompt,
  reminderPrompt,
  remoteReminderPrompt,
  structuredCarryOnPrompt,
} from '../prompts'
import { remoteSessionKey } from '../remote'
import { LIVE, WORKING, canPinStep, heldWorking, summaryOf } from '../views'
import type { TaskEngineDeps } from './deps'
import { isInteractiveStep, samePick } from './helpers'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'

export class TaskControls {
  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'agents' | 'events' | 'library' | 'log' | 'sessions' | 'store'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<
      TaskParts,
      'breakers' | 'flow' | 'hosts' | 'picks' | 'remote' | 'titles' | 'turns'
    >,
  ) {}

  /** Lets a step that waits for the user go on, with a note for its agent. */
  retry(taskId: string, stepId: string, note: string | null): Promise<TaskView> {
    return this.core.locked(() => this.retryUnlocked(taskId, stepId, note))
  }

  /** 须在持有 `this.locked()` 锁的上下文中调用，避免被 `reopenRound()` 等持锁入口调用时发生自死锁。 */
  async retryUnlocked(taskId: string, stepId: string, note: string | null): Promise<TaskView> {
    const task = this.core.task(taskId)
    if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
    if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
    const text = note?.trim() || null
    if (task.ending) {
      const ending = task.ending
      const round = task.rounds.find((r) => r.id === ending.roundId)!
      task.ending = null
      await this.parts.flow.end(task, round, ending.end)
      this.core.save(task)
      return this.core.view(task)
    }
    const held = task.rounds.findLast(
      (r) => r.stepId === stepId && WORKING.has(r.state) && r.limited,
    )
    const round = task.rounds.findLast((r) => r.stepId === stepId && r.state === 'stuck')
    if (held) {
      // It goes on in its session now; a limit still used up holds it again.
      const interactive = held.state === 'working' && isInteractiveStep(task, held.stepId)
      held.limited = null
      delete held.awaitingUser
      held.retryNote = text
      this.parts.turns.pausedByQuestion.delete(held.id)
      this.parts.turns.resumedFromStuck.delete(held.id)
      const message = [
        text,
        held.structuredReport
          ? structuredCarryOnPrompt(interactive)
          : carryOnPrompt(held.state === 'picking', interactive),
      ]
        .filter(Boolean)
        .join('\n\n')
      if (held.sessionId) void this.core.message(held.sessionId, message)
    } else if (round?.stuck) {
      const reason = round.stuck.reason
      round.stuck = null
      delete round.awaitingUser
      round.retryNote = text
      this.parts.turns.resumedFromStuck.delete(round.id)
      this.parts.remote.interruptedRemoteOnBoot.delete(round.id)
      if (reason === 'send_back_limit') {
        const step = stepOf(task.workflow, stepId)!
        const key = arrowKey(step.id, round.outcome)
        task.extra[key] = (task.extra[key] ?? 0) + 1
        const outcome = outcomeOf(step, round.outcome ?? '')!
        const needed = this.parts.picks.picksNeeded(task, round, outcome)
        if (needed.length > 0) {
          round.state = 'picking'
          round.picks = { needed, made: [], refusals: 0 }
          if (round.sessionId) void this.core.message(round.sessionId, reminderPrompt(true))
        } else await this.parts.flow.afterReport(task, round)
      } else if (reason === 'no_report' || reason === 'no_pick' || reason === 'picks_refused') {
        round.state = round.picks ? 'picking' : 'working'
        round.reminded = false
        if (round.picks) round.picks.refusals = 0
        const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
        if (round.hostId && round.sessionId) {
          const step = stepOf(task.workflow, stepId)!
          const message = [
            text,
            interactive ? structuredCarryOnPrompt(true) : remoteReminderPrompt(step, []),
          ]
            .filter(Boolean)
            .join('\n\n')
          const rt = this.parts.remote.remoteRuntime.get(round.id)
          this.parts.remote.remoteRuntime.set(round.id, {
            sawActive: false,
            baseLastTurnAt: rt?.baseLastTurnAt ?? null,
            inspecting: false,
          })
          void this.parts.hosts.sendRemoteMessage(round.hostId, round.sessionId, message)
        } else if (round.structuredReport) {
          const step = stepOf(task.workflow, stepId)!
          const message = [
            text,
            interactive ? structuredCarryOnPrompt(true) : remoteReminderPrompt(step, []),
          ]
            .filter(Boolean)
            .join('\n\n')
          if (round.sessionId) void this.core.message(round.sessionId, message)
        } else {
          const message = [
            text,
            interactive ? carryOnPrompt(false, true) : reminderPrompt(round.state === 'picking'),
          ]
            .filter(Boolean)
            .join('\n\n')
          if (round.sessionId) void this.core.message(round.sessionId, message)
        }
      } else {
        // Its session failed or is gone: retry while enforcing any locked Auto candidate pool.
        round.state = 'stopped'
        round.endedAt ??= this.core.now()
        const step = stepOf(task.workflow, stepId)
        const pool = effectiveAutoPool(task)
        const enforcePool =
          !round.hostId &&
          step !== undefined &&
          pool !== null &&
          (this.parts.picks.isAutoModeTask(task) || step.role !== undefined)
        let retryBy = round.by ? { ...round.by } : null
        let retryReason = round.reason
        if (enforcePool && pool !== null && step && retryBy) {
          const agents = this.deps.agents()
          const prevAgent = agents.find((a) => a.id === retryBy!.agentId)
          const concrete = resolveConcretePick(
            retryBy,
            this.parts.picks.inheritedPick(task),
            prevAgent,
          )
          const now = this.core.now()
          const isExplicitPin =
            round.pickedBy.kind === 'task_pin' || round.pickedBy.kind === 'workflow_pin'
          const currentValid =
            prevAgent !== undefined &&
            !prevAgent.disabled &&
            !prevAgent.missing &&
            STEP_HARNESSES.has(prevAgent.harness) &&
            (isExplicitPin || this.deps.library.autoPick(prevAgent.id, prevAgent.apiKey).allowed) &&
            isInAutoModelPool(pool, concrete.agentId, concrete.model) &&
            (prevAgent.models === null ||
              prevAgent.models.some((m) => m.value === concrete.model)) &&
            blockedFor(prevAgent, concrete, step, now, {
              ignorePlanLimits: task.ignorePlanLimits === true,
            }) === null
          if (currentValid) {
            retryBy = concrete
          } else if (reason !== 'merge_failed') {
            const picked = this.parts.picks.pickFromAutoPool(
              task,
              step,
              agents,
              pool,
              { kind: 'previous', roundId: round.id },
              concrete,
              'Retried with another candidate in the Auto pool',
            )
            if ('blocked' in picked) {
              const arrivals = [...new Set([round.lane, ...(round.merge?.lanes ?? [])])]
              task.waiting.push({
                stepId,
                since: now,
                arrivals,
                sentBack: round.sentBack,
                retryNote: text,
                blocked: picked.blocked,
                picker: null,
              })
              this.parts.flow.advance(task)
              this.core.save(task)
              this.parts.hosts.syncRemoteEvents()
              this.parts.flow.pump()
              return this.core.view(task)
            }
            retryBy = picked.by
            retryReason = picked.reason
          } else {
            const arrivals = [...new Set([round.lane, ...(round.merge?.lanes ?? [])])]
            task.waiting.push({
              stepId,
              since: now,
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
          }
        }
        const sameTarget = retryBy !== null && samePick(round.by, retryBy)
        const sessionId =
          sameTarget && !round.hostId && round.sessionId && this.deps.sessions.has(round.sessionId)
            ? round.sessionId
            : null
        const cloned = structuredClone(round)
        delete cloned.awaitingUser
        task.rounds.push({
          ...cloned,
          id: this.parts.flow.roundId(task),
          n: round.n + 1,
          state: 'queued',
          by: retryBy,
          reason: retryReason,
          pickedBy: { kind: 'previous', roundId: round.id },
          sessionId: reason === 'merge_failed' ? sessionId : null,
          queuedAt: this.core.now(),
          startedAt: null,
          endedAt: null,
          outcome: null,
          note: null,
          document: null,
          stuck: null,
          asking: false,
          reminded: false,
          turned: false,
          picks: null,
          retryNote: text,
        })
      }
    } else {
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (!waiting) throw new HostError('conflict', t('tasks.nothingToRetry'))
      if (waiting.blocked?.kind === 'host_offline' || waiting.blocked?.kind === 'host_unknown') {
        await this.parts.hosts.refreshRemoteTargets(true)
      }
      waiting.blocked = null
      if (text) waiting.retryNote = text
      this.parts.flow.advance(task)
    }
    this.core.save(task)
    this.parts.hosts.syncRemoteEvents()
    this.parts.flow.pump()
    return this.core.view(task)
  }

  cancel(taskId: string): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') return this.core.view(task)
      for (const round of task.rounds) if (LIVE.has(round.state)) this.parts.flow.stopRound(round)
      task.waiting = []
      task.ending = null
      if (task.circuitBreaker) task.circuitBreaker.tripped = null
      task.status = 'cancelled'
      task.endedAt = this.core.now()
      this.core.save(task)
      this.parts.breakers.armBreakerTimer()
      this.parts.hosts.syncRemoteEvents()
      this.deps.events.attention(summaryOf(task), 'ended')
      this.parts.flow.deliver(task)
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  delete(taskId: string): Promise<void> {
    return this.core.locked(async () => {
      const task = this.core.task(taskId)
      if (task.status === 'running') throw new HostError('conflict', t('tasks.stillRunning'))
      this.core.tasks.delete(taskId)
      const localSessions = new Set<string>()
      for (const round of task.rounds) {
        this.parts.remote.interruptedRemoteOnBoot.delete(round.id)
        this.parts.remote.remoteRuntime.delete(round.id)
        if (!round.sessionId) continue
        if (round.hostId) {
          // 遵守绝不远程删除历史会话的约束，仅清理本机内存索引。
          this.parts.remote.byRemoteSession.delete(remoteSessionKey(round.hostId, round.sessionId))
        } else {
          localSessions.add(round.sessionId)
        }
      }
      for (const sessionId of localSessions) {
        this.core.bySession.delete(sessionId)
        await this.deps.sessions.delete(sessionId).catch((error: unknown) => {
          this.deps.log('warn', `Could not delete a step's session: ${(error as Error).message}`)
        })
      }
      const pendingSave = this.core.pendingSaves.get(taskId)
      if (pendingSave) await pendingSave
      await this.deps.store.remove(taskId)
      this.deps.events.removed(taskId)
      this.parts.hosts.syncRemoteEvents()
    })
  }

  /** Who does a step for this task only; a step that waits for someone starts with them. */
  pinStep(taskId: string, stepId: string, pick: StepPick | null): Promise<TaskView> {
    return this.core.locked(async () => {
      const task = this.core.task(taskId)
      if (!canPinStep(task, stepId)) throw new HostError('conflict', t('tasks.cannotPin'))
      const hadTaskPin = Boolean(task.pins[stepId])
      const hasWorkflowPin = Boolean(this.deps.library.pins(task.workflowId)[stepId])
      if (pick) {
        task.pins[stepId] = { ...pick }
        if (task.ignoredWorkflowPins?.includes(stepId)) {
          task.ignoredWorkflowPins = task.ignoredWorkflowPins.filter((id) => id !== stepId)
          if (task.ignoredWorkflowPins.length === 0) delete task.ignoredWorkflowPins
        }
      } else {
        delete task.pins[stepId]
        // Clearing back to Auto when a workflow-level pin exists suppresses that workflow pin for this task.
        if (hasWorkflowPin && !hadTaskPin) {
          const next = new Set(task.ignoredWorkflowPins ?? [])
          next.add(stepId)
          task.ignoredWorkflowPins = [...next]
        }
      }
      const step = stepOf(task.workflow, stepId)
      if (step && this.parts.hosts.isRemoteStep(task, step)) {
        await this.parts.hosts.refreshRemoteTargets()
      }
      const resolvedPin = pick
        ? resolveStepPick(
            pick,
            this.parts.picks.inheritedPick(task),
            this.deps.agents().find((a) => a.id === pick.agentId),
          )
        : null
      if (task.status === 'running' && resolvedPin) {
        const held = task.rounds.find((r) => r.stepId === stepId && heldWorking(r))
        const stuck = task.rounds.findLast((r) => r.stepId === stepId && r.state === 'stuck')
        // 对限额挂起且换了执行者的轮次，或卡死（stuck）轮次，停止旧轮次并按新 Pin 重新排队运行。
        const takeover = held && !samePick(held.by, resolvedPin) ? held : stuck ? stuck : undefined
        if (takeover) {
          this.parts.flow.stopRound(takeover)
          // 清理旧轮次曾为下游写入的预选与 picker 绑定，避免孤儿引用残留在任务状态中。
          for (const [aheadStepId, ahead] of Object.entries(task.ahead)) {
            if (ahead.roundId === takeover.id) delete task.ahead[aheadStepId]
          }
          for (const w of task.waiting) {
            if (w.picker === takeover.id) w.picker = null
          }
          const arrivals = [...new Set([takeover.lane, ...(takeover.merge?.lanes ?? [])])]
          const existing = task.waiting.find((w) => w.stepId === stepId)
          if (existing) {
            for (const lane of arrivals) {
              if (!existing.arrivals.includes(lane)) existing.arrivals.push(lane)
            }
            existing.sentBack = takeover.sentBack
            existing.retryNote = takeover.retryNote
            existing.blocked = null
            existing.picker = null
          } else {
            task.waiting.push({
              stepId,
              since: this.core.now(),
              arrivals,
              sentBack: takeover.sentBack,
              retryNote: takeover.retryNote,
              blocked: null,
              picker: null,
            })
          }
        }
      }
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (waiting) waiting.blocked = null
      this.parts.flow.advance(task)
      this.core.save(task)
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** 一键逃生门：远端主机离线或未知时，将该步覆写回本机立即调度执行。 */
  runLocal(taskId: string, stepId: string): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const step = stepOf(task.workflow, stepId)
      if (!step) throw notFound(t('tasks.notFound'))
      const existing = task.pins[stepId] ?? this.deps.library.pins(task.workflowId)[stepId]
      const pool = effectiveAutoPool(task)
      const fallback =
        pool !== null && (this.parts.picks.isAutoModeTask(task) || step.role !== undefined)
          ? (this.parts.picks.selectCandidateFromPool(
              pool,
              step,
              this.deps.agents(),
              this.core.now(),
              task.ignorePlanLimits === true,
              this.parts.picks.inheritedPick(task),
            ) ?? this.parts.picks.inheritedPick(task))
          : this.parts.picks.inheritedPick(task)
      task.pins[stepId] = {
        agentId: existing?.agentId ?? fallback.agentId,
        model: existing?.model ?? fallback.model,
        effort: existing?.effort ?? fallback.effort,
        host: null,
        project: null,
      }
      const stuck = task.rounds.findLast((r) => r.stepId === stepId && r.state === 'stuck')
      if (stuck) {
        this.parts.flow.stopRound(stuck)
        task.waiting.push({
          stepId,
          since: this.core.now(),
          arrivals: [stuck.lane],
          sentBack: stuck.sentBack,
          retryNote: stuck.retryNote,
          blocked: null,
          picker: null,
        })
      }
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (waiting) waiting.blocked = null
      this.parts.flow.advance(task)
      this.core.save(task)
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** 一键逃生门：退回次数达到上限时追加 +1 轮上限并继续推进。 */
  extendSendBackLimit(taskId: string, stepId: string): Promise<TaskView> {
    return this.retry(taskId, stepId, null)
  }

  /**
   * Adjusts a running task's effective Auto candidate pool (without mutating global Settings) and
   * immediately re-evaluates any waiting steps held by pool unavailability or conflicts.
   */
  setAutoPool(taskId: string, pool: AutoModelCandidate[] | null): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const normalized = pool === null ? null : (normalizeAutoModelPool(pool) ?? [])
      task.autoPool = normalized
      task.autoPoolSource = 'override'
      if (task.stepModel?.mode === 'auto') {
        task.stepModel = { mode: 'auto', pool: normalized, poolSource: 'override' }
      }
      if (normalized !== null) {
        for (const [aheadStepId, ahead] of Object.entries(task.ahead)) {
          if (!isInAutoModelPool(normalized, ahead.by.agentId, ahead.by.model)) {
            delete task.ahead[aheadStepId]
          }
        }
      }
      for (const waiting of task.waiting) {
        if (
          waiting.blocked?.kind === 'pool_unavailable' ||
          waiting.blocked?.kind === 'pool_conflict' ||
          waiting.blocked?.kind === 'no_agent' ||
          waiting.blocked?.kind === 'no_picker'
        ) {
          waiting.blocked = null
        }
      }
      this.parts.flow.advance(task)
      this.core.save(task)
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  /** Explicitly approves sharing a reviewed model on `stepId` when a locked pool has no distinct candidate. */
  allowSharedReview(taskId: string, stepId: string): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (!stepOf(task.workflow, stepId)) throw notFound(t('tasks.noStep'))
      const next = new Set(task.allowSharedReviewSteps ?? [])
      next.add(stepId)
      task.allowSharedReviewSteps = [...next]
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (waiting) waiting.blocked = null
      this.parts.flow.advance(task)
      this.core.save(task)
      this.parts.hosts.syncRemoteEvents()
      this.parts.flow.pump()
      return this.core.view(task)
    })
  }

  update(
    taskId: string,
    change: {
      title?: string
      pinned?: boolean
      archived?: boolean
      unread?: boolean
      permissionMode?: WorkflowPermissionMode
    },
  ): Promise<TaskView> {
    return this.core.locked(() => {
      const task = this.core.task(taskId)
      if (change.title !== undefined && change.title.trim()) {
        task.title = change.title.trim().slice(0, 120)
        task.titleManuallySet = true
        this.parts.titles.propagateTaskTitle(task)
      }
      if (change.pinned !== undefined) task.pinnedAt = change.pinned ? this.core.now() : null
      if (change.archived !== undefined) task.archivedAt = change.archived ? this.core.now() : null
      if (change.unread !== undefined) task.unread = change.unread
      if (change.permissionMode !== undefined) {
        task.permission = explicitTaskPermission({ permissionMode: change.permissionMode })
      }
      // Archiving or unarchiving is housekeeping and must not bump the task's real activity time.
      const touchUpdatedAt =
        change.archived === undefined ||
        change.title !== undefined ||
        change.permissionMode !== undefined
      this.core.save(task, { touchUpdatedAt })
      return this.core.view(task)
    })
  }
}
