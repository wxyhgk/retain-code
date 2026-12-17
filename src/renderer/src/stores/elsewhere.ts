import { create } from 'zustand'
import type { ShownElsewhere } from '@shared/agent-host'
import { hostAt } from '@renderer/lib/host'

// What the user's other clients have in front, as each connected host last said, so the sessions
// open there can be picked up here.

interface ElsewhereStore {
  /** By the host's id, '' for this computer; a host with nothing to tell is absent. */
  byHost: Record<string, ShownElsewhere[]>
}

export const useElsewhereStore = create<ElsewhereStore>()(() => ({ byHost: {} }))

export function receiveElsewhere(hostId: string | null, elsewhere: ShownElsewhere[]): void {
  useElsewhereStore.setState((s) => {
    const key = hostId ?? ''
    if (elsewhere.length === 0 && !(key in s.byHost)) return s
    const byHost = { ...s.byHost }
    if (elsewhere.length > 0) byHost[key] = elsewhere
    else delete byHost[key]
    return { byHost }
  })
}

/** Reads it after a connection to the host opened; an older host has no such call. */
export function elsewhereHostOpened(hostId: string | null): void {
  hostAt(hostId, 'sessions.elsewhere', undefined).then(
    (elsewhere) => receiveElsewhere(hostId, elsewhere),
    () => receiveElsewhere(hostId, []),
  )
}

export function elsewhereHostClosed(hostId: string | null): void {
  receiveElsewhere(hostId, [])
}
