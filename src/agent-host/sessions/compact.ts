// Compacting a context that is about to overflow.

import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { supportsCompactCommand } from '../context-overflow'
import { t } from '../i18n'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import { knownUsed } from './thread-entries'
import { contextOverflowNotice } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionCompact {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'events'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'botAccess'
      | 'checkpoints'
      | 'interSession'
      | 'queue'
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

  /** Whether follow-up messages can be steered straight into an open prompt waiting on background work. */
  canAutoSteer(live: Live): boolean {
    return (
      !live.autoSteering &&
      !live.wakingInterruptible &&
      !live.deliveringInterSession &&
      !this.parts.switching.hasActiveTransition(live) &&
      !this.parts.switching.isTeardownPending(live.id) &&
      live.pendingModelSwitch === null &&
      live.pendingProviderSwitch === null &&
      live.applyingPendingSwitch === null &&
      live.thread.session.waitingBackground === true &&
      live.thread.session.status === 'running' &&
      live.turn !== null &&
      !live.turn.ended &&
      !live.turn.autoCompact &&
      !this.parts.interSession.hasActiveCompaction(live) &&
      live.connection !== null &&
      this.blockingWaitingCount(live) === 0 &&
      this.deps.agents.status(live.record.agentId).capabilities.steering
    )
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
    const version = this.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
  }

  /** Whether the session's agent supports `/compact` at all, for actionable overflow guidance. */
  agentSupportsCompact(live: Live): boolean {
    const { agentId } = live.record
    const version = this.deps.agents.has(agentId)
      ? (this.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion)
      : live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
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
      outcome = await live.connection.steer(live.record.acpSessionId, [
        { type: 'text', text: '/compact' },
      ])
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
