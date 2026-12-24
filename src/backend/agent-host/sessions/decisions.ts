// Questions a session puts to the user: decision cards, whose answer goes out after a moment in
// which it can be undone, and the cards of the inbox with the answers delivered back.

import type { DecisionAnswer, DecisionAnswerKind } from '@shared/decision'
import type { FromDevice, FromKettuEvent } from '@shared/thread'
import type {
  DecisionCreateRequest,
  DecisionCreateResult,
  DecisionUpdateRequest,
  DecisionUpdateResult,
  DecisionWaitOutcome,
} from '../decision/tools'
import type { InboxSessionMeta } from '../inbox/auto-report'
import type { StoredBlob } from '../threads/model'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { SessionEntryMap } from './entry-map'

export class SessionDecisions {
  /** Blocking decision cards waiting for an answer, withdrawal, or expiry, scoped by `(sessionId, entryId)`. */
  readonly decisionWaits = new SessionEntryMap<(outcome: DecisionWaitOutcome) => void>()
  readonly decisionDispatches = new SessionEntryMap<{
    timer: ReturnType<typeof setTimeout>
    answer: DecisionAnswer
    portId?: string
    device?: FromDevice
  }>()

  constructor(
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'botAccess' | 'decisionsUnit'>,
  ) {}

  /** Reads an existing decision card's title and context so v2+ updates can omit unchanged fields. */
  decisionTitleAndContext(
    sessionId: string,
    entryId: string,
  ): { title: string; context: string } | null {
    const entry = this.core.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'decision') return null
    return { title: entry.title, context: entry.context }
  }

  /** Creates a visual decision card in the session thread; non-blocking by default. */
  decisionCreated(
    sessionId: string,
    req: DecisionCreateRequest,
    waitMs?: number,
  ): DecisionCreateResult | null {
    return this.parts.decisionsUnit.decisionCreated(sessionId, req, waitMs)
  }

  /** Posts version +1 of an existing decision card, archiving the previous snapshot into `history`. */
  decisionUpdated(
    sessionId: string,
    entryId: string,
    req: DecisionUpdateRequest,
    waitMs?: number,
  ): DecisionUpdateResult | null {
    return this.parts.decisionsUnit.decisionUpdated(sessionId, entryId, req, waitMs)
  }

  /** Snapshot of session metadata for posting a non-blocking inbox item (`post_inbox` or auto-report). */
  inboxSessionMeta(sessionId: string): InboxSessionMeta | null {
    return this.parts.decisionsUnit.inboxSessionMeta(sessionId)
  }

  /** Stores preview image/HTML blobs on the session so `sessions.blob` serves them across restarts. */
  storeSessionBlobs(sessionId: string, blobs: readonly StoredBlob[]): boolean {
    return this.parts.decisionsUnit.storeSessionBlobs(sessionId, blobs)
  }

  /**
   * Injects a Kettu follow-up turn into `sessionId` for an answered inbox item (queued if a turn
   * is currently running). Returns false without throwing if the session is gone or archived.
   */
  deliverInboxAnswer(
    sessionId: string,
    prompt: string,
    event: FromKettuEvent,
    portId?: string,
    device?: FromDevice,
  ): Promise<boolean> {
    return this.parts.decisionsUnit.deliverInboxAnswer(sessionId, prompt, event, portId, device)
  }

  /** Marks a decision card withdrawn on behalf of the agent. */
  decisionWithdrawn(
    sessionId: string,
    entryId: string,
  ): { entryId: string; status: 'withdrawn' } | null {
    return this.parts.decisionsUnit.decisionWithdrawn(sessionId, entryId)
  }

  /**
   * Records the user's answer to a decision card (first answer wins) and schedules dispatch after
   * the undo grace window (`decisionUndoGraceMs`).
   */
  answerDecision(
    params: {
      sessionId: string
      entryId: string
      kind: DecisionAnswerKind
      optionId?: string
      note?: string
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<{ answeredAt: number; undoUntil: number }> {
    return this.parts.decisionsUnit.answerDecision(params, portId, device)
  }

  /**
   * Undoes the last decision answer: within the 1.2 s grace window nothing is sent and the card
   * returns to waiting; after dispatch, sends a hold-on undo notice to the session and reopens it.
   */
  undoDecision(
    sessionId: string,
    entryId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ dispatched: boolean }> {
    return this.parts.decisionsUnit.undoDecision(sessionId, entryId, portId, device)
  }

  /** Number of waiting requests on `live` excluding non-blocking decision cards. */
  nonDecisionWaitingCount(live: Live, now = this.core.now()): number {
    let nonBlockingDecisions = 0
    for (const [requestId, entryId] of live.origins) {
      if (!requestId.startsWith('decision:')) continue
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'decision' && !entry.blocking) nonBlockingDecisions++
    }
    return Math.max(0, this.parts.botAccess.waitingCountOf(live, now) - nonBlockingDecisions)
  }

  /**
   * Stopping or ending a turn cancels only blocking decisions; non-blocking decisions stay
   * waiting until answered, withdrawn by the agent, or the session is archived/deleted. False for
   * a card of another part.
   */
  endCard(live: Live, requestId: string, entryId: string): boolean {
    if (!requestId.startsWith('decision:')) return false
    const entry = live.thread.byId[entryId]
    const isBlocking =
      this.decisionWaits.has(live.id, entryId) || (entry?.kind === 'decision' && entry.blocking)
    if (isBlocking) this.parts.decisionsUnit.settleDecisionWait(live.id, entryId, { kind: 'ended' })
    return true
  }

  /** Ends every wait and answer on its way, as the host stops. */
  shutdown(): void {
    for (const pending of this.decisionDispatches.takeAll()) clearTimeout(pending.timer)
    for (const resolve of this.decisionWaits.takeAll()) resolve({ kind: 'ended' })
  }
}
