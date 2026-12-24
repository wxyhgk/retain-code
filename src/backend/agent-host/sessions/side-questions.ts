// Questions asked beside a session, answered without touching its main thread: by its own agent, a
// fork, a hidden session or another agent. One is answered at a time; later ones wait or are
// steered into it.

import type {
  LightAgent,
  SideChatAgent,
  SideChatAskResult,
  SideChatImageInput,
} from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { SideQuestionOverrides, SideTurnSteerHandle } from '../connection'
import { answersForOthers, SideChatQueue } from '../lifecycle/side-chat'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionParts } from './parts'

export class SessionSideQuestions {
  /** The side question each session is answering, stopped through its controller. */
  readonly sideRuns = new Map<
    string,
    {
      controller: AbortController
      entryId: string
      agentId: AgentId
      model: string | null
      effort: string | null
      fast: boolean | null
      steerHandle: SideTurnSteerHandle | null
      pendingSteers: Set<Promise<unknown>>
    }
  >()
  /** Ephemeral per-session pending side questions waiting behind an active side answer. */
  readonly sideQueues = new SideChatQueue()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents'>,
    private readonly parts: Pick<SessionParts, 'sideQuestions'>,
  ) {}

  /** Whether a side question of the session is being answered or waits to be. */
  hasSideQuestions(sessionId: string): boolean {
    return this.sideRuns.has(sessionId) || this.sideQueues.has(sessionId)
  }

  shutdown(): void {
    for (const run of this.sideRuns.values()) run.controller.abort()
    this.sideRuns.clear()
    this.sideQueues.clearAll()
  }

  /**
   * Asks a side question and answers it beside the session: the request returns once it is
   * asked, queued, or steered, and the answer arrives in `sideChat` patches. While an answer is
   * already running, `mode: 'steer'` tries live steering into the active turn (Codex) and falls
   * back to queuing when unavailable or failing; otherwise it queues in FIFO order.
   */
  sideAsk(
    sessionId: string,
    question: string,
    quote: string | null,
    agentId: AgentId | null,
    mode?: 'queue' | 'steer',
    images?: readonly SideChatImageInput[],
    overrides?: SideQuestionOverrides,
  ): Promise<SideChatAskResult> {
    return this.parts.sideQuestions.sideAsk(
      sessionId,
      question,
      quote,
      agentId,
      mode,
      images,
      overrides,
    )
  }

  /** Removes one pending question from the session's side-chat queue. */
  sideUnqueue(sessionId: string, itemId: string): Promise<{ removed: boolean }> {
    return this.parts.sideQuestions.sideUnqueue(sessionId, itemId)
  }

  /**
   * Steers a queued side question directly into the running Codex side-chat turn.
   * When live steering is unavailable or fails, the item stays at the front of the queue.
   */
  sideSteer(sessionId: string, itemId: string): Promise<{ outcome: 'steered' | 'queued' }> {
    return this.parts.sideQuestions.sideSteer(sessionId, itemId)
  }

  /** Stops the side question being answered and clears any queued side questions. */
  sideStop(sessionId: string): void {
    this.parts.sideQuestions.sideStop(sessionId)
  }

  /** Empties the side chat, or with `undo` puts back what the last clear emptied. */
  sideClear(sessionId: string, undo: boolean): Promise<void> {
    return this.parts.sideQuestions.sideClear(sessionId, undo)
  }

  /** The agents of this host that can answer side questions for the session's agent. */
  sideAgents(sessionId: string): SideChatAgent[] {
    return this.parts.sideQuestions.sideAgents(sessionId)
  }

  /**
   * The agents that may ask a prompt in a hidden session for others: on, added and installed, and
   * able to remove such a session without a trace. Side questions and lightweight tasks take them.
   */
  lightAgents(): LightAgent[] {
    return this.deps.agents
      .ids()
      .filter((agentId) => {
        if (this.deps.agents.isDisabled(agentId) || !this.parts.sideQuestions.sideUsable(agentId)) {
          return false
        }
        const runtime = this.deps.agents.runtime(agentId)
        if (runtime !== null) {
          return answersForOthers(agentId) && runtime.connection.hiddenSessions
        }
        const version = this.deps.agents.status(agentId).version ?? null
        return answersForOthers(agentId, version)
      })
      .map((agentId) => ({ agentId, name: this.deps.agents.name(agentId) }))
  }

  // Permissions.

  /**
   * Whether a routine run's unattended permission boundary still governs `live`:
   * active throughout the initial run turn and any subsequent non-user continuation turns
   * (such as background command wakeups, inter-session callbacks, or limit auto-continuations)
   * until the human user explicitly takes over via a prompt or mode change.
   */
  routineRunActive(live: Live): boolean {
    if (live.record.origin !== 'routine') return false
    if (!live.routineTurnEnded) return true
    return !live.routineUserTakenOver
  }
}
