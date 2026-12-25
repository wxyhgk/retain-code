// What the owner's window asks of the host about what is shared, and what it is told. The window,
// main and the remote host all speak this, and main and the host each check what they are handed.

import {
  isShareId,
  isSharePassword,
  parseGuestRights,
  parseShareTarget,
  type GuestRights,
  type NewInvite,
  type Share,
  type ShareTarget,
} from './share'

export type ShareCall =
  | { do: 'list' }
  /**
   * A new invitation; what it is to is shared from now on, and who joins by it gets `rights`. The
   * password is never kept.
   */
  | { do: 'invite'; target: ShareTarget; password: string; rights: GuestRights }
  | { do: 'rights'; shareId: string; guestId: string; rights: GuestRights }
  | { do: 'remove'; shareId: string; guestId: string }
  | { do: 'stop'; shareId: string }

/** Everything shared from this computer, and whether anyone can reach it now. */
export interface ShareState {
  /** False while remote access is off or its port cannot be opened. */
  on: boolean
  shares: Share[]
}

export interface ShareAnswer extends ShareState {
  /** The answer to `invite`: its links, shown once. */
  invite?: NewInvite
  /** Why nothing changed: too much is shared already, it is gone, or the host is off. */
  problem?: 'full' | 'gone' | 'off'
}

export const SHARING_OFF: ShareAnswer = { on: false, shares: [], problem: 'off' }

/** The call with its own fields alone, or null when it is not one. */
export function parseShareCall(value: unknown): ShareCall | null {
  if (typeof value !== 'object' || value === null) return null
  const call = value as Record<string, unknown>
  const { shareId, guestId } = call
  switch (call.do) {
    case 'list':
      return { do: 'list' }
    case 'invite': {
      const target = parseShareTarget(call.target)
      const rights = parseGuestRights(call.rights)
      return target && rights && isSharePassword(call.password)
        ? { do: 'invite', target, password: call.password, rights }
        : null
    }
    case 'rights': {
      const rights = parseGuestRights(call.rights)
      return isShareId(shareId) && isShareId(guestId) && rights
        ? { do: 'rights', shareId, guestId, rights }
        : null
    }
    case 'remove':
      return isShareId(shareId) && isShareId(guestId) ? { do: 'remove', shareId, guestId } : null
    case 'stop':
      return isShareId(shareId) ? { do: 'stop', shareId } : null
    default:
      return null
  }
}
