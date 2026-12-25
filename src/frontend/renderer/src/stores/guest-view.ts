// What the page of a shared session or project shows a guest: the invitation until they are in,
// then the sessions of the share and the one they watch, as the host's changes keep them.

import { create } from 'zustand'
import type {
  GuestChange,
  GuestProblem,
  GuestSession,
  GuestSnapshot,
  GuestWelcome,
} from '@shared/guest'

export interface GuestViewStore {
  phase: 'join' | 'joining' | 'in'
  /** Why the invitation shows again. */
  problem: GuestProblem | null
  /** Whether the host is reached now; what was shown stays while it is not. */
  connected: boolean
  welcome: GuestWelcome | null
  sessions: GuestSession[] | null
  /** The session that shows, and what of it has come. */
  sessionId: string | null
  view: GuestSnapshot | null
  /** The session or the list could not be read. */
  failed: boolean
}

export const useGuestViewStore = create<GuestViewStore>()(() => ({
  phase: 'join',
  problem: null,
  connected: false,
  welcome: null,
  sessions: null,
  sessionId: null,
  view: null,
  failed: false,
}))

/** The session after the host's changes; an entry that did not change keeps its identity. */
export function changedView(view: GuestSnapshot, changes: readonly GuestChange[]): GuestSnapshot {
  let { state, older } = view
  let entries = [...view.entries]
  // From the end, where nearly every change is.
  const at = (id: string): number => entries.findLastIndex((entry) => entry.id === id)
  for (const change of changes) {
    switch (change.op) {
      case 'put': {
        const index = at(change.entry.id)
        if (index < 0) entries.push(change.entry)
        else entries[index] = change.entry
        break
      }
      case 'text': {
        const index = at(change.id)
        const entry = entries[index]
        if (entry?.kind === 'agent') {
          entries[index] = { ...entry, markdown: entry.markdown + change.text }
        }
        break
      }
      case 'cut': {
        const index = at(change.id)
        if (index >= 0) entries = entries.slice(0, index)
        break
      }
      case 'reset':
        entries = []
        older = null
        break
      case 'state':
        state = change.state
    }
  }
  return { state, entries, older }
}
