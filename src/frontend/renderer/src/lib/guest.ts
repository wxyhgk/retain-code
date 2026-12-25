// Whether this page is a guest's: someone who opened an invitation to another person's session or
// project. They see the owner's app, without what only the owner can do.

import type { KettuApi } from '@shared/ipc'

/** What this page's guest may do; null in every other client. */
export function guestSeat(): NonNullable<KettuApi['guest']> | null {
  return window.kettu.guest ?? null
}

export function isGuest(): boolean {
  return guestSeat() !== null
}

/** Whether the reader may start sessions: a guest only in a project shared with them. */
export function mayStart(): boolean {
  const seat = guestSeat()
  return seat === null || (seat.rights.send && seat.kind === 'project')
}

/** Whether the reader may write into sessions: everyone but a guest who only watches. */
export function mayWrite(): boolean {
  return guestSeat()?.rights.send ?? true
}

/** Whether what the reader sends goes to the agent at once, without the owner's word. */
export function sendsDirectly(): boolean {
  return guestSeat()?.rights.direct ?? true
}

/** Whether the reader may answer what an agent asks. */
export function mayAnswer(): boolean {
  return guestSeat()?.rights.approve ?? true
}
