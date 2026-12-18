// The text typed for a session and not sent yet, which the session's host keeps so that it shows in
// the same session's composer on each of the user's devices.

/** The longest text a host keeps; a longer one stays on the device it was typed on. */
export const SESSION_DRAFT_CHARS = 20_000

export interface SessionDraft {
  sessionId: string
  /** Empty once it was sent or cleared. */
  text: string
  /** When it was last edited, by the host's clock. */
  at: number
}
