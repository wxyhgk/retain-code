// Compacting a context that is about to overflow: when Kettu sends `/compact` itself, as a turn or
// steered into a waiting one, and the notice for when that cannot help.

import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { supportsCompactCommand } from '../turns/context-overflow'
import { t } from '../i18n'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn, ProactiveCompactRun } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { knownUsed, usageModelOf } from './usage-values'
import { contextOverflowNotice } from './notices'
import type { QueuedPrompt, Patch } from '@shared/thread'
import { isAutomatic } from './question-ends'
import { isUncontinuedOneOff } from './one-off'
import { harnessOf } from '@shared/agents'
import { effectiveAgyContextUsage, shouldTriggerAgyAutoCompact } from '../acp/agy-compact'
import { idleCompactPlan, IDLE_COMPACT_MIN_LEFT_MS, type IdleCompactOutcome } from './idle-compact'
import type { PromptResult } from '../connection'
import { recordRows } from '../usage/record'
import { randomUUID } from 'node:crypto'

export class SessionCompact {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'diagnostics' | 'events' | 'idleRelease' | 'settings' | 'usage'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'checkpoints'
      | 'connection'
      | 'context'
      | 'idleCompacts'
      | 'interSession'
      | 'queue'
      | 'release'
      | 'reports'
      | 'suggestions'
      | 'switching'
      | 'turns'
      | 'waits'
      | 'worktrees'
    >,
  ) {}

  /** Number of pending requests currently blocking the running turn. */
  blockingWaitingCount(live: Live): number {
    const nonBlocking =
      [...live.permissions.values()].filter((p) => p.nonBlocking).length +
      live.workRequests.size +
      live.lateCards.size
    return Math.max(0, this.parts.botAccess.waitingCountOf(live) - nonBlocking)
  }

  /**
   * Number of blocking waits that `steerItemWithOutcome` settles upon steering: blocking
   * user-question cards (`skipQuestions`), decision cards (`settleWaitingDecisionsForPrompt`),
   * and blocking GenUI cards (`settleBlockingGenUi`).
   */
  private steerDismissibleBlockingCount(live: Live): number {
    let count = 0
    for (const pending of live.permissions.values()) {
      if (pending.questions && !pending.nonBlocking) count += 1
    }
    for (const [requestId, entryId] of live.origins) {
      if (live.lateCards.has(entryId)) continue
      if (requestId.startsWith('decision:') || requestId.startsWith('genui:')) count += 1
    }
    return count
  }

  /**
   * Whether the running turn is blocked on a wait (e.g. tool approval, plan approval,
   * elicitation, or non-decision/GenUI host card) that steering cannot dismiss and would stall behind.
   */
  private hasUnsteerableBlockingWait(live: Live): boolean {
    return this.blockingWaitingCount(live) > this.steerDismissibleBlockingCount(live)
  }

  /** Whether a prompt must wait: one no person wrote waits for every answer the turn waits for. */
  blocksSteer(live: Live, item: QueuedPrompt): boolean {
    if (isAutomatic(item) && this.blockingWaitingCount(live) > 0) return true
    return this.hasUnsteerableBlockingWait(live)
  }

  /** Whether Kettu may run an automatic `/compact` turn to recover from context overflow. */
  canAutoCompact(live: Live): boolean {
    if (
      this.core.stopped ||
      live.closing ||
      live.removing ||
      live.record.origin === 'subagent' ||
      live.record.rewound !== undefined ||
      live.contextOverflowCompactTried ||
      this.parts.worktrees.waitsForWorktree(live)
    ) {
      return false
    }
    const { agentId } = live.record
    if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled(agentId)) return false
    if (live.connection?.supportsCompact === false) return false
    const version = this.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
  }

  /** Whether the session's agent supports `/compact` at all, for actionable overflow guidance. */
  agentSupportsCompact(live: Live): boolean {
    if (live.connection?.supportsCompact === false) return false
    const { agentId } = live.record
    const version = this.deps.agents.has(agentId)
      ? (this.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion)
      : live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
  }

  /**
   * Whether an idle session meets all host-side gates to run a `/compact` nobody asked for without
   * disturbing user turns, queued work, or lifecycle transitions.
   */
  private canStartIdleCompact(live: Live): boolean {
    if (
      this.core.stopped ||
      this.parts.worktrees.runsHeld() ||
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      this.core.isArchived(live.record) ||
      live.record.origin === 'subagent' ||
      isUncontinuedOneOff(live.record) ||
      live.record.rewound !== undefined ||
      live.replaying ||
      live.proactiveCompact !== null ||
      live.turn !== null ||
      live.agentTurn ||
      live.thread.session.status !== 'ready' ||
      live.connection === null ||
      live.connection.isClosed ||
      live.record.acpSessionId === '' ||
      live.first !== null ||
      live.heldFirst !== null ||
      live.promptSubmitHolds > 0 ||
      live.opening !== null ||
      live.attaching !== null ||
      live.detaching !== null ||
      live.applyingPendingSwitch !== null ||
      live.pendingModelSwitch !== null ||
      live.pendingProviderSwitch !== null ||
      live.releaseAfterIdle !== null ||
      live.archiveAfterTurn !== null ||
      live.autoSteering ||
      live.wakingInterruptible ||
      live.deliveringInterSession ||
      live.interSessionTimer !== null ||
      live.thread.session.queue.length > 0 ||
      live.pendingInterSession.length > 0 ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(live.id) ||
      this.parts.worktrees.waitsForWorktree(live) ||
      this.parts.interSession.hasActiveCompaction(live) ||
      this.blockingWaitingCount(live) > 0 ||
      this.parts.activity.hasActiveBackgroundWork(live) ||
      this.parts.activity.workingSubagents(live).length > 0
    ) {
      return false
    }
    const { agentId } = live.record
    if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled(agentId)) return false
    return this.agentSupportsCompact(live)
  }

  /** Triggers an idle-boundary proactive `/compact` for Antigravity if all gates and guards pass. */
  maybeStartProactiveAgyAutoCompact(live: Live): boolean {
    if (harnessOf(live.record.agentId) !== 'antigravity') return false
    if (!this.canStartIdleCompact(live)) return false
    const usage = effectiveAgyContextUsage(
      live.thread.session.usage,
      live.thread.session.context?.breakdown,
    )
    if (!shouldTriggerAgyAutoCompact(live.agyAutoCompact, usage) || !usage) return false
    const state = live.agyAutoCompact
    const turnCount = state.cleanTurnCount
    state.eligibleTurn = null
    this.startIdleCompact(live, `Proactive Antigravity /compact (${usage.used}/${usage.size})`, {
      settled: (outcome) => {
        live.agyAutoCompact.lastAttempt = {
          turnCount,
          baselineUsed: usage.used,
          baselineSize: usage.size,
          outcome,
        }
      },
    })
    return true
  }

  // The user's setting: an idle session is compacted once, just before its prompt cache expires.

  idleCompactOn(): boolean {
    return !this.core.stopped && this.deps.settings().idleSessions?.compact === true
  }

  /** Sets the time an idle session is looked at, by its context and cache as they are now. */
  scheduleIdleCompact(live: Live): void {
    if (!this.parts.idleCompacts.has(live.id)) return
    this.parts.idleCompacts.schedule(
      live.id,
      idleCompactPlan(live.record.agentId, live.thread.session.usage),
    )
  }

  /** Something that kept the session from being compacted is gone, and there may still be time. */
  rescheduleIdleCompact(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (!live) this.parts.idleCompacts.schedule(sessionId)
    else if (this.parts.release.holdReason(live) === null) this.scheduleIdleCompact(live)
  }

  /** What rules a compaction out whether or not the session's agent runs. */
  private mayIdleCompact(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return (
      record !== undefined &&
      this.idleCompactOn() &&
      this.parts.idleCompacts.has(sessionId) &&
      !this.core.isArchived(record) &&
      !isUncontinuedOneOff(record) &&
      (record.queue?.length ?? 0) === 0 &&
      (record.draftedOn?.length ?? 0) === 0
    )
  }

  /** The session's cache is about to expire: compacts it if it is idle and nothing speaks against. */
  async idleCompactDue(sessionId: string): Promise<void> {
    if (this.parts.release.idleCompactChecks.has(sessionId) || !this.mayIdleCompact(sessionId))
      return
    this.parts.release.idleCompactChecks.add(sessionId)
    try {
      const live = this.core.live.get(sessionId)?.connection
        ? this.core.live.get(sessionId)!
        : await this.attachForIdleCompact(sessionId)
      if (!live || !this.mayIdleCompact(sessionId)) return
      const { agentId } = live.record
      const usage = live.thread.session.usage
      const plan = idleCompactPlan(agentId, usage)
      const now = this.core.now()
      // The computer may have slept past it, which leaves no cache to read.
      if (!usage || !plan || plan.expiresAt - now < IDLE_COMPACT_MIN_LEFT_MS) return
      if (now < plan.due) {
        this.scheduleIdleCompact(live)
        return
      }
      if (
        this.parts.release.holdReason(live) !== null ||
        this.parts.botAccess.waitingCountOf(live) > 0 ||
        this.parts.suggestions.nearPlanLimit(live) ||
        !this.canStartIdleCompact(live)
      ) {
        return
      }
      this.parts.idleCompacts.disarm(sessionId)
      // What the next request reads is the summary, which says nothing about the resume.
      live.resumeRead = null
      this.startIdleCompact(live, `Idle /compact (${usage.used}/${usage.size})`, {
        settled: (outcome, result) => {
          if (result) this.recordIdleCompactUsage(live, result)
          if (outcome === 'succeeded') this.parts.context.refreshContext(live, 0, true)
        },
      })
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not look at idle session ${sessionId} to compact it: ${agentError(error).message}`,
      )
    } finally {
      this.parts.release.idleCompactChecks.delete(sessionId)
    }
  }

  /**
   * Brings back a session whose agent was let go, only when the latest resume like it read the
   * cache: otherwise the compaction would write the whole context again, which it is to save.
   */
  private async attachForIdleCompact(sessionId: string): Promise<Live | null> {
    const idle = this.deps.idleRelease
    const record = this.core.recordOf(sessionId)
    const providerId = record.provider?.providerId ?? null
    const confirmed = (): boolean => idle?.guard.confirmed(record.agentId, providerId) === true
    const memory = idle?.memoryState()
    if (memory === 'tight' || memory === 'critical') return null
    if (!confirmed() || !this.parts.connection.mayAttachUnasked(record)) return null
    if (!this.parts.connection.attachable(this.core.live.get(sessionId))) return null
    const live = await this.parts.release.revive(sessionId)
    if (!this.mayIdleCompact(sessionId) || !this.parts.connection.attachable(live)) return null
    await this.parts.connection.attachClosed(live)
    // The agent may have been updated since.
    return confirmed() ? live : null
  }

  /** Counts what a compaction of an idle session used, which no turn does. */
  private recordIdleCompactUsage(live: Live, { tokens, models }: PromptResult): void {
    if (!this.deps.usage || (!tokens && models.length === 0)) return
    this.deps.usage.record(
      recordRows({
        sessionId: live.id,
        acpSessionId: live.record.acpSessionId,
        agentId: live.record.agentId,
        project: live.record.projectPath,
        turnEntryId: `idle-compact-${randomUUID()}`,
        at: this.core.now(),
        tokens,
        models,
        model: usageModelOf(live.thread.session.config),
      }),
    )
  }

  /**
   * Sends an internal `/compact` on an idle session without entering a user-visible `running` turn
   * or emitting completion/error notifications. `settled` hears how it went, once.
   */
  private startIdleCompact(
    live: Live,
    label: string,
    { settled }: { settled(outcome: IdleCompactOutcome, result: PromptResult | null): void },
  ): void {
    const connection = live.connection
    const acpSessionId = live.record.acpSessionId
    if (!connection || connection.isClosed || acpSessionId === '') return
    this.parts.suggestions.stopSuggesting(live.id)
    const failedCompactions = (): string[] =>
      live.thread.order.filter((id) => {
        const entry = live.thread.byId[id]
        return entry?.kind === 'compaction' && entry.status === 'failed'
      })
    const failedBefore = new Set(failedCompactions())
    const run: ProactiveCompactRun = {
      connection,
      acpSessionId,
      aborted: false,
      cancelling: false,
      promise: Promise.resolve(),
    }
    live.proactiveCompact = run
    this.parts.release.refreshRelease(live)
    run.promise = (async () => {
      let outcome: IdleCompactOutcome = 'aborted'
      let result: PromptResult | null = null
      try {
        if (
          run.aborted ||
          this.core.stopped ||
          live.closing ||
          live.removing ||
          live.connection !== connection ||
          connection.isClosed ||
          live.turn !== null
        ) {
          return
        }
        result = await connection.prompt(acpSessionId, [{ type: 'text', text: '/compact' }])
        const failed = failedCompactions().some((id) => !failedBefore.has(id))
        if (result.stopReason === 'end_turn' && !failed) {
          outcome = 'succeeded'
          this.deps.diagnostics.log('info', `${label} completed for session ${live.id}`)
          if (!this.core.stopped && this.parts.switching.isLiveCurrent(live.id, live)) {
            this.core.persist(live)
            this.parts.checkpoints.checkpoint(live)
          }
        } else if (!run.aborted && result.stopReason !== 'cancelled') {
          outcome = 'failed'
          this.deps.diagnostics.log(
            'warn',
            `${label} did not complete for session ${live.id} (stopReason=${result.stopReason})`,
          )
        }
      } catch (error) {
        if (run.aborted || this.core.stopped || live.closing || live.removing) return
        outcome = 'failed'
        this.deps.diagnostics.log(
          'warn',
          `${label} failed for session ${live.id}: ${agentError(error).message}`,
        )
      } finally {
        if (outcome !== 'succeeded') this.endIdleCompactions(live, outcome)
        settled(outcome, result)
        if (live.proactiveCompact === run) live.proactiveCompact = null
        if (!this.core.stopped && this.core.live.get(live.id) === live && !live.closing) {
          this.parts.release.refreshRelease(live)
        }
      }
    })()
  }

  /** Ends the divider of a compaction that did not finish, which no turn's end does. */
  private endIdleCompactions(live: Live, outcome: 'failed' | 'aborted'): void {
    if (this.core.live.get(live.id) !== live) return
    const patches = live.thread.order.flatMap((id): Patch[] => {
      const entry = live.thread.byId[id]
      return entry?.kind === 'compaction' &&
        entry.status === 'in_progress' &&
        entry.trigger === 'idle'
        ? [
            {
              op: 'entry.update',
              id,
              changes: { status: outcome === 'failed' ? 'failed' : 'cancelled' },
            },
          ]
        : []
    })
    if (patches.length > 0) this.core.emit(live, patches)
  }

  /** Synchronously signals an in-flight proactive `/compact` to abort and cancel upstream. */
  cancelProactiveCompact(live: Live): void {
    const run = live.proactiveCompact
    if (!run) return
    run.aborted = true
    if (run.cancelling) return
    run.cancelling = true
    if (!run.connection.isClosed && run.acpSessionId) {
      void run.connection.cancel(run.acpSessionId).catch(() => {})
    }
  }

  /** Cancels an in-flight proactive `/compact` and waits (with bounded fallback) for it to settle. */
  async abortProactiveCompact(live: Live): Promise<void> {
    const run = live.proactiveCompact
    if (!run) return
    this.cancelProactiveCompact(live)
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        run.promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.core.timings.cancelFallbackMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (live.proactiveCompact === run) live.proactiveCompact = null
    }
  }

  /** Starts a Kettu-initiated `/compact` turn to recover from context overflow. */
  startAutoCompact(live: Live, options: NonNullable<Turn['autoCompact']> = {}): void {
    live.contextOverflowCompactTried = true
    live.used = true
    live.userTurn = false
    live.channelTurn = false
    const now = this.core.now()
    const turn = this.parts.turns.openTurn(
      live,
      now,
      [{ type: 'text', text: '/compact' }],
      null,
      null,
      false,
      false,
    )
    turn.autoCompact = options
    void this.parts.turns.runTurn(live, turn)
  }

  /** Emits an actionable context-overflow notice once per overflow episode, reusing an id if given. */
  emitContextOverflowNotice(
    live: Live,
    options: {
      compactFailed: boolean
      detail?: string | null
      noticeId?: string | null
      retryable?: boolean
    },
  ): void {
    const agentName = this.deps.agents.name(live.record.agentId)
    const notice = contextOverflowNotice(agentName, {
      compactSupported: this.agentSupportsCompact(live),
      compactFailed: options.compactFailed,
      detail: options.detail,
      retryable: options.retryable === true,
    })
    const reuseId =
      options.noticeId && live.thread.byId[options.noticeId]?.kind === 'notice'
        ? options.noticeId
        : null
    if (!reuseId && live.contextOverflowNoticeShown) return
    live.contextOverflowNoticeShown = true
    this.core.emit(live, [
      reuseId
        ? {
            op: 'entry.update',
            id: reuseId,
            changes: {
              severity: 'error',
              ...notice,
            },
          }
        : {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.core.nextId(live),
              severity: 'error',
              ...notice,
              after: agentEntryBefore(live.thread),
            },
          },
    ])
  }

  /**
   * Steers `/compact` into an open prompt waiting on background work before delivering queued
   * follow-ups when context has reached or exceeded 100%.
   */
  async steerAutoCompact(live: Live): Promise<'injected' | 'promptRequired'> {
    if (!live.turn || live.turn.ended || !live.connection) return 'promptRequired'
    if (!live.turn.settledByWait) {
      this.parts.waits.emitWaitingTurnEnd(live, live.turn, this.core.now())
    }
    let outcome: 'injected' | 'promptRequired'
    try {
      outcome = await this.parts.interSession.steerUntilTurnEnds(
        live.turn,
        live.connection.steer(live.record.acpSessionId, [{ type: 'text', text: '/compact' }]),
      )
    } catch (error) {
      live.contextOverflowCompactTried = true
      throw error
    }
    if (outcome === 'promptRequired') return 'promptRequired'
    live.contextOverflowCompactTried = true
    const now = this.core.now()
    if (live.turn && !live.turn.ended) {
      live.turn.segmentStartedAt = now
      live.turn.settledByWait = false
      live.turn.notifiedByWait = false
      live.turn.waitingTurnEndId = null
      live.turn.hadOutput = false
      live.turn.autoCompact = {}
    }
    live.interruptibleWaits.clear()
    this.parts.suggestions.stopSuggesting(live.id)
    this.core.update(live, {
      waitingBackground: false,
      turnStartedAt: now,
      turnStartUsed: knownUsed(live.thread.session.usage),
      updatedAt: now,
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
    })
    this.core.persist(live)
    this.core.touch(live.id)
    return 'injected'
  }

  /**
   * Unblocks a background-waiting session that cannot continue past 100% context: pauses the
   * queue, surfaces an actionable notice, and settles the wedged turn cleanly to `ready`.
   */
  settleWedgedOverflowWait(live: Live, error: unknown, compactFailed: boolean): void {
    this.parts.queue.pauseQueue(live)
    const turn = live.turn
    if (turn && !turn.ended) {
      const connection = live.connection
      const acpSessionId = live.record.acpSessionId
      if (connection && acpSessionId) {
        void connection.cancel(acpSessionId).catch(() => {})
      }
      if (error !== null) {
        this.parts.turns.failTurn(live, turn, error, { forceContextOverflow: true, compactFailed })
        return
      }
      this.parts.turns.finishTurn(live, turn, 'end_turn')
      const now = this.core.now()
      const overflowTitle = t('notice.contextOverflow.title')
      this.emitContextOverflowNotice(live, { compactFailed })
      this.core.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        error: { message: overflowTitle },
      })
      this.core.persist(live)
      this.core.touch(live.id)
      const routineTurn =
        this.parts.reports.reportRun(live, {
          stopReason: null,
          error: { message: overflowTitle },
          usage: null,
          turn,
        }) || this.parts.reports.reportStep(live, turn, false, overflowTitle)
      this.parts.reports.resolveAutoFixTurn(live.id, { ok: false, error: overflowTitle })
      if (!routineTurn) {
        this.deps.events.attention(live.id, 'error', this.core.titleOf(live), overflowTitle)
      }
      this.parts.checkpoints.checkpoint(live)
      return
    }
    this.emitContextOverflowNotice(live, {
      compactFailed,
      detail: error ? agentError(error).message : null,
    })
    this.core.persist(live)
    this.core.touch(live.id)
  }
}
