// Who is in what the owner shares, and where each of them reads. Kept in memory for as long as
// their ports are open, and told to each client by itself: a guest hears of the owner and of the
// guests of the same share, and of places within that share alone.

import type { HostEvent } from '@shared/agent-host'
import {
  OWNER_ID,
  PRESENCE_REPORTS_PER_SECOND,
  type PresencePerson,
  type PresencePlace,
  type PresenceReport,
} from '@shared/presence'
import type { PortGuest } from '@shared/remote/share'
import { HostError, notFound } from '../errors'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

/** Changes that come together are told together. */
const TELL_MS = 100
const SECOND_MS = 1000

interface Window extends PresenceReport {
  /** When its reader last did something, which tells which of a person's windows counts. */
  at: number
}

const SILENT: Window = { place: null, away: false, following: null, at: 0 }

/** One person with a window or more; `guest` is null for the owner. */
interface Person {
  guest: PortGuest | null
  window: Window
}

export class HostPresence {
  /** What each port said last. */
  private readonly windows = new Map<string, Window>()
  /** When each port's latest reports came. */
  private readonly reported = new Map<string, number[]>()
  /** What each port was told last, so it hears only of changes. */
  private readonly told = new Map<string, string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private telling = false
  private changes = 0

  constructor(
    _options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'guests'>,
  ) {}

  /** A guest came: those who were here before hear of them, also before they say where they are. */
  joined(): void {
    this.changed()
  }

  portClosed(portId: string): void {
    this.windows.delete(portId)
    this.reported.delete(portId)
    this.told.delete(portId)
    this.changed()
  }

  /** What may move a session into or out of a share, or end it. */
  saw(event: HostEvent): void {
    if (event.type === 'session.removed' || event.type === 'projects.changed') this.changed()
    if (event.type !== 'session.summary') return
    const { id } = event.summary
    for (const { place } of this.windows.values()) if (place?.sessionId === id) this.changed()
  }

  private changed(): void {
    this.changes++
    if (this.windows.size === 0 && this.told.size === 0) return
    if (this.timer || this.telling) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tell()
    }, TELL_MS)
    this.timer.unref?.()
  }

  private async tell(): Promise<void> {
    this.telling = true
    const { changes } = this
    try {
      const reach = this.reach()
      const guests = this.parts.guests.here()
      const ports = new Map<string, PortGuest | null>(
        [...this.windows.keys()].map((portId) => [portId, null]),
      )
      for (const { portId, guest } of guests) ports.set(portId, guest)
      for (const [portId, viewer] of ports) {
        const people = await this.peopleFor(viewer, reach)
        // The port may have closed, or its guest been put out, while the folders were looked up.
        if (viewer ? this.parts.guests.at(portId) !== viewer : !this.windows.has(portId)) continue
        const now = JSON.stringify(people)
        if (now === (this.told.get(portId) ?? '[]')) continue
        this.told.set(portId, now)
        this.core.hub.send([portId], { type: 'presence.changed', people })
      }
    } catch (error) {
      this.core.diagnostics.log('warn', `Could not tell who is here: ${(error as Error).message}`)
    } finally {
      this.telling = false
      if (this.changes !== changes) this.changed()
    }
  }

  /** Whether a guest reaches a place's folder, each looked up once in a round. */
  private reach(): (guest: PortGuest, folder: string) => Promise<boolean> {
    const known = new Map<string, Promise<boolean>>()
    return (guest, folder) => {
      const key = `${guest.shareId}\0${folder}`
      const found = known.get(key) ?? this.parts.guests.reachesFolder(guest, folder)
      known.set(key, found)
      return found
    }
  }

  private async peopleFor(
    viewer: PortGuest | null,
    reach = this.reach(),
  ): Promise<PresencePerson[]> {
    const people = new Map<string, Person>()
    const add = (id: string, guest: PortGuest | null, window: Window): void => {
      const known = people.get(id)
      if (!known || counts(window, known.window)) people.set(id, { guest, window })
    }
    const seated = this.parts.guests.here()
    const taken = new Set(seated.map(({ portId }) => portId))
    if (viewer) {
      for (const [portId, window] of this.windows) {
        if (!taken.has(portId)) add(OWNER_ID, null, window)
      }
    }
    for (const { portId, guest } of seated) {
      // A guest is not even told that there are other shares, or that anyone is in them.
      if (viewer && (guest.shareId !== viewer.shareId || guest.id === viewer.id)) continue
      add(guest.id, guest, this.windows.get(portId) ?? SILENT)
    }
    const known = new Set([...people.keys(), viewer?.id ?? OWNER_ID])
    const list = await Promise.all(
      [...people].map(async ([id, { guest, window }]): Promise<PresencePerson> => {
        const { place, away, following } = window
        // The guest themselves may have lost the place since, as when its session is archived.
        const own = guest ? await this.placeFor(guest, place, reach) : place
        return {
          id,
          role: guest ? 'guest' : 'owner',
          name: guest?.name ?? '',
          agent: guest?.agent ?? false,
          place: viewer ? await this.placeFor(viewer, own, reach) : own,
          away,
          following: following !== null && known.has(following) ? following : null,
          ...(guest && !viewer ? { target: guest.target } : {}),
        }
      }),
    )
    return list.sort(
      (a, b) => Number(b.id === OWNER_ID) - Number(a.id === OWNER_ID) || (a.id < b.id ? -1 : 1),
    )
  }

  /** As much of the place as lies within what is shared with the guest. */
  private async placeFor(
    guest: PortGuest,
    place: PresencePlace | null,
    reach: (guest: PortGuest, folder: string) => Promise<boolean>,
  ): Promise<PresencePlace | null> {
    if (!place || !this.parts.guests.reaches(guest, place.sessionId)) return null
    const { sessionId, spot } = place
    if (spot && 'projectPath' in spot && !(await reach(guest, spot.projectPath))) {
      return { sessionId, spot: null }
    }
    return place
  }

  private countIn(portId: string): void {
    const now = Date.now()
    const recent = (this.reported.get(portId) ?? []).filter((at) => now - at < SECOND_MS)
    if (recent.length >= PRESENCE_REPORTS_PER_SECOND) throw new HostError('busy', 'Too many places')
    this.reported.set(portId, [...recent, now])
  }

  handlers(): HandlersOf<`presence.${string}`> {
    return {
      'presence.list': (_params, { portId }) => this.peopleFor(this.parts.guests.at(portId)),
      'presence.report': async (report, { portId }) => {
        this.countIn(portId)
        const { place } = report
        const guest = this.parts.guests.at(portId)
        const at = Date.now()
        if (guest && place) {
          const own = await this.placeFor(guest, place, this.reach())
          if (own !== place) throw notFound('There is no such place')
          // Gone while its folder was looked up, or a later report was faster.
          if (this.parts.guests.at(portId) !== guest) return
          if ((this.windows.get(portId)?.at ?? 0) > at) return
        }
        this.windows.set(portId, { ...report, at })
        this.changed()
      },
    }
  }
}

/** Whether a person's window counts over another: one in front first, then the later used one. */
function counts(window: Window, other: Window): boolean {
  return window.away === other.away ? window.at >= other.at : !window.away
}
