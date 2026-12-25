// What the people of a shared session say to each other beside it, kept on the session's host.

import { useEffect } from 'react'
import { create } from 'zustand'
import type { DiscussionNote, NoteAnchor } from '@shared/discussion'
import { randomId } from '@shared/random-id'
import { guestSeat, isGuest } from '@renderer/lib/guest'
import { errorMessage, host } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useShareOf } from './guest-shares'
import { useSessionsStore } from './sessions'
import { toggleSidePane, useViewStore } from './view'

interface Discussion {
  /** Oldest first; null until they are read. */
  notes: DiscussionNote[] | null
  error: string | null
  /** What is being written, and what it is about. */
  text: string
  anchor: NoteAnchor | null
}

interface DiscussionStore {
  bySession: Record<string, Discussion>
  /** When the newest note was written that this client showed, by session. */
  seen: Record<string, number>
}

const NONE: Discussion = { notes: null, error: null, text: '', anchor: null }
const NO_NOTES: DiscussionNote[] = []
const SEEN_KEY = 'discussion-seen'
/** How many sessions' marks this client keeps. */
const MAX_SEEN = 200

const useStore = create<DiscussionStore>()(() => ({
  bySession: {},
  seen: readJson<Record<string, number>>(SEEN_KEY, {}),
}))

function patch(sessionId: string, change: Partial<Discussion>): void {
  useStore.setState((s) => ({
    bySession: {
      ...s.bySession,
      [sessionId]: { ...(s.bySession[sessionId] ?? NONE), ...change },
    },
  }))
}

export function useDiscussion(sessionId: string): Discussion {
  return useStore((s) => s.bySession[sessionId] ?? NONE)
}

const reading = new Set<string>()

/** Reads a session's notes, unless they are here or on their way. */
export function loadDiscussion(sessionId: string): void {
  if (reading.has(sessionId) || useStore.getState().bySession[sessionId]?.notes) return
  reading.add(sessionId)
  patch(sessionId, { error: null })
  void host('discussion.list', { sessionId })
    .then(
      (notes) => patch(sessionId, { notes }),
      (error: unknown) => patch(sessionId, { error: errorMessage(error) }),
    )
    .finally(() => reading.delete(sessionId))
}

/** What came while a host was away is not known, so each discussion is read again. */
export function discussionsHostChanged(): void {
  const open = Object.entries(useStore.getState().bySession)
  for (const [sessionId, { notes, error }] of open) {
    if (!notes && error === null) continue
    void host('discussion.list', { sessionId }).then(
      (read) => patch(sessionId, { notes: read, error: null }),
      () => {},
    )
  }
}

/** Whether this client's reader wrote it. */
export function isOwnNote(note: DiscussionNote): boolean {
  return (note.guest?.id ?? null) === (guestSeat()?.id ?? null)
}

export function receiveNote(note: DiscussionNote): void {
  const notes = useStore.getState().bySession[note.sessionId]?.notes
  if (!notes) return
  const known = notes.some(({ id }) => id === note.id)
  patch(note.sessionId, {
    notes: known ? notes.map((item) => (item.id === note.id ? note : item)) : [...notes, note],
  })
}

export function receiveNoteRemoved(sessionId: string, id: string): void {
  const notes = useStore.getState().bySession[sessionId]?.notes
  if (notes) patch(sessionId, { notes: notes.filter((note) => note.id !== id) })
}

export function forgetDiscussion(sessionId: string): void {
  useStore.setState((s) => {
    const bySession = { ...s.bySession }
    delete bySession[sessionId]
    return { bySession }
  })
}

/** Whether a session has people to talk to, or something they said: only then it is offered. */
export function useDiscussable(sessionId: string | null): boolean {
  const id = sessionId ?? ''
  const projectPath = useSessionsStore((s) => {
    const summary = s.byId[id]
    return summary ? (summary.projectOwner ?? summary.projectPath) : ''
  })
  const own = useShareOf({ kind: 'session', sessionId: id })
  const whole = useShareOf({ kind: 'project', projectPath })
  const said = useStore((s) => (s.bySession[id]?.notes?.length ?? 0) > 0)
  const listed = projectPath !== ''
  useEffect(() => {
    if (id && listed) loadDiscussion(id)
  }, [id, listed])
  return listed && (isGuest() || own !== null || whole !== null || said)
}

/** Whether someone else wrote since the discussion was last shown here. */
export function useDiscussionNews(sessionId: string | null): boolean {
  const id = sessionId ?? ''
  const open = useViewStore((s) => s.sidePane[id] === 'discussion')
  const news = useStore((s) => {
    const latest = (s.bySession[id]?.notes ?? NO_NOTES).findLast((note) => !isOwnNote(note))
    return !!latest && latest.at > (s.seen[id] ?? 0)
  })
  return news && !open
}

export function markDiscussionSeen(sessionId: string): void {
  const at = useStore.getState().bySession[sessionId]?.notes?.at(-1)?.at
  const { seen } = useStore.getState()
  if (at === undefined || seen[sessionId] === at) return
  const others = Object.entries(seen).filter(([id]) => id !== sessionId)
  const next = Object.fromEntries([...others, [sessionId, at]].slice(-MAX_SEEN))
  useStore.setState({ seen: next })
  writeJson(SEEN_KEY, next)
}

export function writeNoteText(sessionId: string, text: string): void {
  patch(sessionId, { text })
}

export function setNoteAnchor(sessionId: string, anchor: NoteAnchor | null): void {
  patch(sessionId, { anchor })
}

/** Opens the discussion to write about a passage. */
export function discussPassage(sessionId: string, anchor: NoteAnchor): void {
  setNoteAnchor(sessionId, anchor)
  toggleSidePane(sessionId, 'discussion', true)
}

// The id of a note that did not arrive for sure, so sending it again makes no second one.
const unsure = new Map<string, { id: string; what: string }>()

export async function postNote(
  sessionId: string,
  text: string,
  anchor: NoteAnchor | null,
): Promise<void> {
  const what = JSON.stringify([text, anchor])
  const before = unsure.get(sessionId)
  const id = before?.what === what ? before.id : randomId()
  unsure.set(sessionId, { id, what })
  const note = await host('discussion.post', { sessionId, id, text, anchor })
  unsure.delete(sessionId)
  receiveNote(note)
}

export function settleNote({ sessionId, id }: DiscussionNote, settled: boolean): Promise<void> {
  return host('discussion.settle', { sessionId, id, settled })
}

export function removeNote({ sessionId, id }: DiscussionNote): Promise<void> {
  return host('discussion.remove', { sessionId, id })
}
