// The child-session slots a session holds while it starts or unarchives sessions, and the tasks of
// the sessions it started: the limits on started sessions and the refusal of a repeated task.

import type { SessionToolParts } from './parts'
import type { SessionUsage } from '@shared/thread'
import { similarTasks } from '../turns/similar-task'
import { limitError, SessionToolError } from './errors'
import { MAX_IDLE_CHILD_SUMMARIES } from './limits'
import type {
  SessionToolsDeps,
  ToolSession,
  IdleChildSummary,
  StartCandidate,
  StartLimitInfo,
  ChildSlotReservation,
} from './types'
import { contextUsageOf, count, idleChildLine, iso, titleOf, sessionActiveWork } from './text'
import { startLimit, toolStatus, WORKING } from './status'

/** What a started session was asked, and where: the same task elsewhere is another one. */
export interface StartedTask {
  ownerId: string
  where: string
  prompt: string
}

export class ChildSlots {
  private readonly childSlotReservations = new Map<string, Set<ChildSlotReservation>>()
  /** The tasks of sessions still running, by session, kept while repeats are refused. */
  private readonly startedTasks = new Map<string, StartedTask>()

  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      'autoArchiveSettings' | 'dispatcher' | 'limits' | 'started' | 'usages'
    >,
    private readonly parts: Pick<SessionToolParts, 'botMainStarts'>,
  ) {}

  private inFlightStartCandidates(ownerId: string): StartCandidate[] {
    const active = this.childSlotReservations.get(ownerId)
    if (!active || active.size === 0) return []
    const out: StartCandidate[] = []
    for (const reservation of active) {
      out.push({
        status: reservation.kind === 'start' ? 'starting' : 'ready',
        startedBy: ownerId,
        archived: false,
      })
    }
    return out
  }

  private claimedReplaceIds(ownerId: string): Set<string> {
    const out = new Set<string>()
    const active = this.childSlotReservations.get(ownerId)
    if (!active) return out
    for (const reservation of active) {
      for (const id of reservation.replacingIds) out.add(id)
    }
    return out
  }

  private addChildSlotReservation(reservation: ChildSlotReservation): void {
    let set = this.childSlotReservations.get(reservation.ownerId)
    if (!set) {
      set = new Set()
      this.childSlotReservations.set(reservation.ownerId, set)
    }
    set.add(reservation)
  }

  releaseChildSlot(reservation: ChildSlotReservation): void {
    const set = this.childSlotReservations.get(reservation.ownerId)
    if (!set) return
    set.delete(reservation)
    if (set.size === 0) this.childSlotReservations.delete(reservation.ownerId)
  }

  /**
   * Synchronously checks child limits (including in-flight reservations for the same owner) and
   * reserves a slot before any further async preparation or session creation runs.
   */
  async reserveStartSlot(
    ownerId: string,
    replaceableLocalIds: ReadonlySet<string>,
    task: StartedTask,
  ): Promise<ChildSlotReservation> {
    const localStarted = this.localStartedChildren(ownerId)
    const alreadyClaimed = this.claimedReplaceIds(ownerId)
    const claimedNow = new Set<string>()
    for (const item of localStarted) {
      if (
        replaceableLocalIds.has(item.id) &&
        !alreadyClaimed.has(item.id) &&
        !item.archived &&
        !WORKING.has(item.status)
      ) {
        claimedNow.add(item.id)
      }
    }
    const candidates: StartCandidate[] = [
      ...localStarted.map((item) =>
        claimedNow.has(item.id) || alreadyClaimed.has(item.id) ? { ...item, archived: true } : item,
      ),
      ...(this.deps.dispatcher?.remoteStartedCandidates?.(ownerId) ?? []),
      ...this.inFlightStartCandidates(ownerId),
    ]
    const limit = startLimit(ownerId, candidates, this.deps.limits())
    if (limit) {
      if (limit.kind === 'unarchived') {
        throw await this.unarchivedLimitError(localStarted, limit)
      }
      throw limitError(limit)
    }
    if (this.deps.limits().refuseRepeats) this.refuseRepeat(task, candidates)
    const reservation: ChildSlotReservation = {
      ownerId,
      kind: 'start',
      replacingIds: claimedNow,
      task,
    }
    this.addChildSlotReservation(reservation)
    return reservation
  }

  /** Refuses a task the same session already started, or is starting, that still runs. */
  private refuseRepeat(task: StartedTask, candidates: readonly StartCandidate[]): void {
    const running = new Set(
      candidates.flatMap((item) => (item.id && WORKING.has(item.status) ? [item.id] : [])),
    )
    const same = (other: StartedTask): boolean =>
      other.where === task.where && similarTasks(other.prompt, task.prompt)
    for (const [id, other] of this.startedTasks) {
      if (other.ownerId !== task.ownerId) continue
      if (!running.has(id)) this.startedTasks.delete(id)
      else if (same(other)) {
        throw new SessionToolError(
          'limit',
          `Session ${id} is already working on a nearly identical task. Wait for it, read it with ` +
            'get_session, or tell it what to change with send_message. If this is different work, ' +
            'say what is different in the prompt.',
        )
      }
    }
    for (const reservation of this.childSlotReservations.get(task.ownerId) ?? []) {
      if (reservation.task && same(reservation.task)) {
        throw new SessionToolError(
          'limit',
          'A session with a nearly identical task is being started right now. If this is different ' +
            'work, say what is different in the prompt.',
        )
      }
    }
  }

  noteStarted(sessionId: string, task: StartedTask): void {
    if (this.deps.limits().refuseRepeats) this.startedTasks.set(sessionId, task)
    else this.startedTasks.clear()
  }

  async reserveUnarchiveSlot(
    starterId: string,
    options: { ownerIsSelf: boolean; parentId?: string },
  ): Promise<ChildSlotReservation | null> {
    const unarchivedLimit = this.deps.limits().unarchived
    if (unarchivedLimit === null) return null
    const localStarted = this.localStartedChildren(starterId)
    const alreadyClaimed = this.claimedReplaceIds(starterId)
    const candidates: StartCandidate[] = [
      ...localStarted.map((item) =>
        alreadyClaimed.has(item.id) ? { ...item, archived: true } : item,
      ),
      ...(this.deps.dispatcher?.remoteStartedCandidates?.(starterId) ?? []),
      ...this.inFlightStartCandidates(starterId),
    ]
    const limit = startLimit(starterId, candidates, {
      working: null,
      unarchived: unarchivedLimit,
    })
    if (limit && limit.kind === 'unarchived') {
      throw await this.unarchivedLimitError(localStarted, limit, {
        action: 'unarchive',
        ownerIsSelf: options.ownerIsSelf,
        ...(options.parentId ? { parentId: options.parentId } : {}),
      })
    }
    const reservation: ChildSlotReservation = {
      ownerId: starterId,
      kind: 'unarchive',
      replacingIds: new Set(),
    }
    this.addChildSlotReservation(reservation)
    return reservation
  }

  /** Whether the session's started sessions, with those it is starting, reach `unarchivedLimit`. */
  atUnarchivedLimit(ownerId: string, unarchivedLimit: number): boolean {
    const localStarted = this.localStartedChildren(ownerId)
    const alreadyClaimed = this.claimedReplaceIds(ownerId)
    const candidates: StartCandidate[] = [
      ...localStarted.map((item) =>
        alreadyClaimed.has(item.id) ? { ...item, archived: true } : item,
      ),
      ...(this.deps.dispatcher?.remoteStartedCandidates?.(ownerId) ?? []),
      ...this.inFlightStartCandidates(ownerId),
    ]
    return startLimit(ownerId, candidates, { working: null, unarchived: unarchivedLimit }) !== null
  }

  /** 返回指定发起会话下属的本地非 subagent 子会话列表，用于未归档子会话数上限校验。 */
  private localStartedChildren(starterId: string): ToolSession[] {
    const keepFinishedBotWork = this.deps.autoArchiveSettings?.().finishedBotWork === false
    return (this.deps.started?.(starterId) ?? []).filter(
      (item) =>
        item.startedBy === starterId &&
        item.origin !== 'subagent' &&
        !(keepFinishedBotWork && item.origin === 'bot_work' && !WORKING.has(item.status)),
    )
  }

  /** Builds a limit error with idle child summaries so the parent can reuse or archive one. */
  private async unarchivedLimitError(
    localStarted: readonly ToolSession[],
    limit: Extract<StartLimitInfo, { kind: 'unarchived' }>,
    options?: { action?: 'start' | 'unarchive'; ownerIsSelf?: boolean; parentId?: string },
  ): Promise<SessionToolError> {
    const action = options?.action ?? 'start'
    const ownerIsSelf = options?.ownerIsSelf ?? true
    const callAgain = action === 'unarchive' ? 'unarchive_session' : 'start_session'
    const subject = ownerIsSelf
      ? 'You already have'
      : `Parent session ${options?.parentId ?? ''} already has`
    const idleAll = localStarted
      .filter(
        (session) =>
          !session.archived &&
          !WORKING.has(session.status) &&
          sessionActiveWork(session, this.parts.botMainStarts.localWork(session.id)).runningWork
            .length === 0,
      )
      .sort(
        (a, b) =>
          b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
      )
    const shown = idleAll.slice(0, MAX_IDLE_CHILD_SUMMARIES)
    const usageById = new Map<string, SessionUsage | null>()
    if (shown.length > 0 && this.deps.usages) {
      const items = await this.deps.usages(shown.map((session) => session.id)).catch(() => [])
      for (const item of items) usageById.set(item.sessionId, item.usage)
    }
    const idleChildren: IdleChildSummary[] = shown.map((session) => ({
      id: session.id,
      title: titleOf(session),
      agent: session.agentId,
      status: toolStatus(session.status),
      updated_at: iso(session.updatedAt),
      context_usage: contextUsageOf(usageById.get(session.id)),
    }))
    const message =
      idleChildren.length === 0
        ? `${subject} ${count(limit.count, 'unarchived child session', 'unarchived child sessions')} ` +
          `(limit: ${limit.limit} per parent session), and all of them are currently working. ` +
          'Wait for one to finish (or stop one with stop_session), then reuse it with send_message ' +
          `or archive it with archive_session before calling ${callAgain} again.`
        : [
            `${subject} ${count(limit.count, 'unarchived child session', 'unarchived child sessions')} ` +
              `(limit: ${limit.limit} per parent session). ` +
              'Reuse an idle child with send_message (same task, same agent/config, manageable context) ' +
              `or archive finished children with archive_session before calling ${callAgain} again ` +
              '(independent task, fresh review perspective, heavy/drifted context, or different model/worktree).',
            '',
            'Idle child sessions (newest first):',
            ...idleChildren.map(idleChildLine),
            ...(idleAll.length > shown.length
              ? [
                  `...and ${idleAll.length - shown.length} more idle child sessions (call list_sessions to see all).`,
                ]
              : []),
          ].join('\n')
    return new SessionToolError('limit', message, {
      limit: limit.limit,
      unarchived_count: limit.count,
      idle_children: idleChildren,
    })
  }
}
