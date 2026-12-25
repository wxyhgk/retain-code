// Who else is in what is shared, as each connected host last said, and whom this window follows.

import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { OWNER_ID, type PresencePerson, type ThreadPlace } from '@shared/presence'
import { guestSeat } from '@renderer/lib/guest'
import { sessionHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { readJson, writeJson } from '@renderer/lib/storage'

const HIDDEN_KEY = 'presence.hidden'

/** Whom this window follows; `lost` while they are away for a moment, as over a reload. */
export interface Followed {
  hostId: string | null
  id: string
  name: string
  lost: boolean
}

interface PresenceStore {
  /** By the host's id, '' for this computer; a host with nobody else is absent. */
  byHost: Record<string, PresencePerson[]>
  /** The connected hosts that tell of people, by the same ids. */
  open: Record<string, true>
  /** Whether this browser or computer keeps its reader's place to itself. */
  hidden: boolean
  following: Followed | null
}

export const usePresenceStore = create<PresenceStore>()(() => ({
  byHost: {},
  open: {},
  hidden: readJson<unknown>(HIDDEN_KEY, false) === true,
  following: null,
}))

const NOBODY: PresencePerson[] = []

export const peopleOf = (state: PresenceStore, hostId: string | null): PresencePerson[] =>
  state.byHost[hostId ?? ''] ?? NOBODY

export function receivePeople(hostId: string | null, people: PresencePerson[]): void {
  giveColors(people)
  usePresenceStore.setState((s) => {
    const key = hostId ?? ''
    if (people.length === 0 && !(key in s.byHost)) return s
    const byHost = { ...s.byHost }
    if (people.length > 0) byHost[key] = people
    else delete byHost[key]
    return { byHost }
  })
}

/** The connection to a host opened, with who is there, or closed. */
export function setPeopleOpen(hostId: string | null, people: PresencePerson[] | null): void {
  receivePeople(hostId, people ?? [])
  usePresenceStore.setState((s) => {
    const open = { ...s.open }
    if (people) open[hostId ?? ''] = true
    else delete open[hostId ?? '']
    return { open }
  })
}

export function setPlaceHidden(hidden: boolean): void {
  writeJson(HIDDEN_KEY, hidden)
  usePresenceStore.setState({ hidden })
}

/** A person as the interface calls them: the owner's own name is not told to a guest. */
export const personName = ({ role, name }: Pick<PresencePerson, 'role' | 'name'>): string =>
  role === 'owner' ? i18n.t('share:discussion.owner') : name

/** This window's own reader, as the others know them. */
export const ownId = (): string => guestSeat()?.id ?? OWNER_ID

/**
 * The people of the session's share: a guest is told of no others, and the owner sees by what was
 * shared with each whether it is this session, itself or with its whole project.
 */
export function usePeopleOf(session: SessionSummary): PresencePerson[] {
  const { id, parentId } = session
  const projectPath = session.projectOwner ?? session.projectPath
  return usePresenceStore(
    useShallow((s) => {
      const people = peopleOf(s, sessionHost(id))
      return people.filter(({ target, place }) => {
        if (!target || place?.sessionId === id) return true
        return target.kind === 'project'
          ? target.projectPath === projectPath
          : target.sessionId === id || target.sessionId === parentId
      })
    }),
  )
}

/** Those who read the session's thread now, away from its end, as one string that compares. */
export function useThreadReaders(sessionId: string): string {
  return usePresenceStore((s) => {
    const here: ThreadReader[] = []
    for (const { id, role, name, place, following } of peopleOf(s, sessionHost(sessionId))) {
      // One who follows is where the followed is, and whom this window follows is where it is.
      if (following !== null || s.following?.id === id) continue
      if (place?.sessionId !== sessionId || place.spot?.kind !== 'thread') continue
      if (place.spot.at) here.push({ id, role, name, at: place.spot.at })
    }
    return here.length === 0 ? '' : JSON.stringify(here)
  })
}

export interface ThreadReader extends Pick<PresencePerson, 'id' | 'role' | 'name'> {
  at: ThreadPlace
}

/** The person this window follows, unless it is they who follow this window, by others or not. */
export function leader(state: PresenceStore): PresencePerson | null {
  const { following } = state
  if (!following || following.lost) return null
  const people = peopleOf(state, following.hostId)
  const person = people.find(({ id }) => id === following.id) ?? null
  const passed = new Set<string>()
  for (let next = person; next?.following && !passed.has(next.id);) {
    if (next.following === ownId()) return null
    passed.add(next.id)
    const { following: whom } = next
    next = people.find(({ id }) => id === whom) ?? null
  }
  return person
}

/** The room the bar that says whom the window follows takes over what they read. */
export const FOLLOW_BAR_PX = 48

/** Where in the session's thread the window is led, as a string that compares; '' for nowhere. */
export function useLedTo(sessionId: string): string {
  return usePresenceStore((s) => {
    if (!s.following) return ''
    const place = leader(s)?.place
    if (place?.sessionId !== sessionId || place.spot?.kind !== 'thread') return ''
    return JSON.stringify(place.spot.at)
  })
}

/** How many colors people have; `--person-1` and on. */
const COLORS = 6
const colors = new Map<string, number>()

/** Gives newcomers a color of their own while there are enough, and lets no one's change. */
function giveColors(people: readonly PresencePerson[]): void {
  const taken = new Set(people.flatMap(({ id }) => colors.get(id) ?? []))
  for (const { id } of people) {
    if (colors.has(id)) continue
    let sum = 0
    for (const char of id) sum = (sum * 31 + char.charCodeAt(0)) >>> 0
    let color = sum % COLORS
    for (let n = 1; n < COLORS && taken.has(color); n++) color = (sum + n) % COLORS
    colors.set(id, color)
    taken.add(color)
  }
}

export function personColor(id: string): string {
  return id === OWNER_ID ? 'var(--person-owner)' : `var(--person-${(colors.get(id) ?? 0) + 1})`
}
