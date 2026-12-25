// The discussion beside a session: what its owner and guests say to each other. Nothing here goes
// to the agent; the owner puts a comment into the composer, and sends it as their own message.

import { MAX_AGENT_NOTES, type DiscussionNote } from '@shared/discussion'
import type { PortGuest } from '@shared/remote/share'
import { HostError, notFound } from '../errors'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

/** What one guest may write in a minute, and what an agent may. */
const MAX_PER_MINUTE = 30
const MAX_AGENT_PER_MINUTE = 6
const MINUTE_MS = 60_000

export class HostDiscussion {
  /** When each guest wrote their latest notes. */
  private readonly written = new Map<string, number[]>()

  constructor(
    _options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'guests' | 'stores'>,
  ) {}

  /** A guest changes only what they wrote; the owner changes everything. */
  private async mine(
    guest: PortGuest | null,
    sessionId: string,
    id: string,
  ): Promise<DiscussionNote> {
    const notes = await this.parts.stores.discussions.list(sessionId)
    const note = notes.find((item) => item.id === id)
    if (!note) throw notFound('There is no such note')
    if (guest && note.guest?.id !== guest.id) {
      throw new HostError('forbidden', 'Only who wrote a note and the owner change it')
    }
    return note
  }

  /** Agents say so many things in a row, all of them together, before a person has a say. */
  private leaveRoom(before: readonly DiscussionNote[]): void {
    const person = before.findLastIndex(({ guest }) => !guest?.agent)
    const open = before.slice(person + 1).filter(({ settled }) => !settled)
    if (open.length < MAX_AGENT_NOTES) return
    throw new HostError(
      'busy',
      `Agents wrote the last ${open.length} notes. Wait until a person writes or settles one`,
    )
  }

  private countIn({ id, agent }: PortGuest): void {
    const now = Date.now()
    const recent = (this.written.get(id) ?? []).filter((at) => now - at < MINUTE_MS)
    if (recent.length >= (agent ? MAX_AGENT_PER_MINUTE : MAX_PER_MINUTE)) {
      throw new HostError('busy', 'Too many notes at once')
    }
    this.written.set(id, [...recent, now])
  }

  private removed({ sessionId, id }: DiscussionNote): void {
    this.core.hub.broadcast({ type: 'discussion.removed', sessionId, id })
  }

  handlers(): HandlersOf<`discussion.${string}`> {
    const { discussions } = this.parts.stores
    return {
      'discussion.list': ({ sessionId }) => discussions.list(sessionId),
      'discussion.post': async ({ sessionId, id, text, anchor }, { portId }) => {
        if (!this.core.sessions.has(sessionId)) throw notFound('There is no such session')
        const guest = this.parts.guests.at(portId)
        if (guest) {
          if (
            anchor?.kind === 'file' &&
            !(await this.parts.guests.reachesFolder(guest, anchor.projectPath))
          ) {
            throw notFound('There is no such project')
          }
          this.countIn(guest)
        }
        const by = guest && {
          id: guest.id,
          name: guest.name,
          ...(guest.agent ? { agent: true as const } : {}),
        }
        const { note, added, dropped } = await discussions.add(
          { id, sessionId, guest: by, text, anchor },
          guest?.agent ? (before) => this.leaveRoom(before) : undefined,
        )
        if ((note.guest?.id ?? null) !== (guest?.id ?? null)) {
          throw new HostError('invalid_params', 'Another note has this id')
        }
        if (added) this.core.hub.broadcast({ type: 'discussion.note', note })
        for (const old of dropped) this.removed(old)
        return note
      },
      'discussion.settle': async ({ sessionId, id, settled }, { portId }) => {
        await this.mine(this.parts.guests.at(portId), sessionId, id)
        const note = await discussions.settle(sessionId, id, settled)
        if (note) this.core.hub.broadcast({ type: 'discussion.note', note })
      },
      'discussion.remove': async ({ sessionId, id }, { portId }) => {
        const note = await this.mine(this.parts.guests.at(portId), sessionId, id)
        if (await discussions.remove(sessionId, id)) this.removed(note)
      },
    }
  }
}
