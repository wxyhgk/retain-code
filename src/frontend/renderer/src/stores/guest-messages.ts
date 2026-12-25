// The messages of guests that wait for the owner's word, as each connected host last said.

import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { HeldGuestMessage } from '@shared/agent-host'
import { hostAt } from '@renderer/lib/host'

const useStore = create<{ byHost: Record<string, HeldGuestMessage[]> }>()(() => ({ byHost: {} }))

export function useGuestMessages(hostId: string | null, sessionId: string): HeldGuestMessage[] {
  return useStore(
    useShallow((s) =>
      (s.byHost[hostId ?? ''] ?? []).filter((message) => message.sessionId === sessionId),
    ),
  )
}

/** Whether a guest's message waits in the session, on whichever host it is. */
export function useHasGuestMessage(sessionId: string): boolean {
  return useStore((s) =>
    Object.values(s.byHost).some((held) => held.some((item) => item.sessionId === sessionId)),
  )
}

/** Keeps what the host holds now; answers the messages that were not there before. */
export function receiveGuestMessages(
  hostId: string | null,
  held: HeldGuestMessage[],
): HeldGuestMessage[] {
  const key = hostId ?? ''
  const known = new Set(useStore.getState().byHost[key]?.map(({ id }) => id))
  useStore.setState((s) => ({ byHost: { ...s.byHost, [key]: held } }))
  return held.filter(({ id }) => !known.has(id))
}

/** Reads them after a connection to the host opened; an older host has no such call. */
export function guestMessagesHostOpened(hostId: string | null): void {
  hostAt(hostId, 'guests.held', undefined).then(
    (held) => void receiveGuestMessages(hostId, held),
    () => void receiveGuestMessages(hostId, []),
  )
}

export function guestMessagesHostClosed(hostId: string | null): void {
  receiveGuestMessages(hostId, [])
}
