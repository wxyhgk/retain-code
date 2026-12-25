// Sessions whose agent worked on in the keeper while no host was there. They were not interrupted:
// each is attached again once its agent can be, and shows what it did meanwhile.

import { harnessOf } from '@shared/agents'
import type { SessionRecord } from '../storage'
import type { SessionCore } from './core'
import type { SessionManagerDeps } from './deps'
import type { SessionParts } from './parts'
import type { RunningSessionsFile } from './running-file'

/** How many are attached at once. */
const TOGETHER = 3

export class KeptSessions {
  /** The sessions to attach again, by id. */
  private readonly waiting = new Set<string>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'keeper' | 'diagnostics'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'connection' | 'recovery' | 'release'>,
  ) {}

  /** Whether the session's agent runs apart from the app now, so quitting need not stop it. */
  holds(record: SessionRecord): boolean {
    return record.acpSessionId !== '' && this.deps.keeper?.holds(record.acpSessionId) === true
  }

  /** Whether the session's agent waits in the keeper to be taken over. */
  waits(record: SessionRecord): boolean {
    return record.acpSessionId !== '' && this.deps.keeper?.find(record.acpSessionId) != null
  }

  /** Finds the sessions whose agents worked on, and ends the agents that nothing needs. */
  find(): ReadonlySet<string> {
    const { keeper } = this.deps
    if (!keeper) return this.waiting
    const records = new Map<string, SessionRecord>()
    for (const record of this.core.records.values()) {
      if (harnessOf(record.agentId) !== 'claude-code' || record.origin !== 'user') continue
      if (record.acpSessionId !== '' && !this.core.isArchived(record)) {
        records.set(record.acpSessionId, record)
      }
    }
    for (const agent of keeper.waiting) {
      const record = records.get(agent.session)
      if (record && (agent.busy || agent.owes)) this.waiting.add(record.id)
      else keeper.drop(agent.id)
    }
    return this.waiting
  }

  /**
   * The last run's snapshot for putting messages back: one on its way to an agent that goes on
   * has reached it.
   */
  given(previous: RunningSessionsFile | null): RunningSessionsFile | null {
    if (!previous || this.waiting.size === 0) return previous
    return {
      ...previous,
      sessions: previous.sessions.map((item) => {
        if (!this.waiting.has(item.sessionId) || !item.message?.giving) return item
        const rest = { ...item }
        delete rest.message
        return rest
      }),
    }
  }

  async attachAll(): Promise<void> {
    const ids = [...this.waiting]
    const next = async (): Promise<void> => {
      for (let id = ids.shift(); id !== undefined && !this.core.stopped; id = ids.shift()) {
        await this.attach(id)
      }
    }
    await Promise.all(Array.from({ length: TOGETHER }, next))
  }

  private async attach(sessionId: string): Promise<void> {
    const record = this.core.records.get(sessionId)
    this.waiting.delete(sessionId)
    if (!record) return
    const { acpSessionId } = record
    try {
      const live = await this.parts.release.revive(sessionId)
      if (!live.connection) await this.parts.connection.attachClosed(live)
      if (this.deps.keeper?.adopted(acpSessionId)) return
    } catch (error) {
      if (this.core.stopped) return
      this.deps.diagnostics.log(
        'warn',
        `Could not take up session ${sessionId} again: ${(error as Error).message}`,
      )
    }
    const left = this.deps.keeper?.find(acpSessionId)
    if (left) this.deps.keeper?.drop(left.id)
    // Its work ended with the agent, so it is the user's to go on with after all.
    this.parts.recovery.markInterrupted(sessionId, { at: this.core.now(), reason: 'restart' })
  }
}
