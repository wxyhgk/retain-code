// What people say to each other beside a shared session: the owner and the guests, never the agent.
// A note may point at lines of a file or a passage of a reply, which makes it a comment on it.

/** The most characters of a note, and of the passage it points at. */
export const NOTE_CHARS = 4000
export const NOTE_QUOTE_CHARS = 4000
/** The notes one session keeps; the oldest go first, settled comments before the rest. */
export const MAX_NOTES = 500
/**
 * The open notes agents may write in a row. Then a person has to say something or settle one, so
 * two agents never answer each other without end.
 */
export const MAX_AGENT_NOTES = 8

export type NoteAnchor =
  | {
      kind: 'file'
      /** The folder the path is relative to: the project's, or another its session works in. */
      projectPath: string
      path: string
      /** The first and last line, from 1; null for a file that shows none, as rendered text. */
      lines: [number, number] | null
      quote: string
    }
  | {
      kind: 'reply'
      entryId: string
      /** Where in the message's text the passage lies. */
      start: number
      end: number
      quote: string
    }

export interface NoteWriter {
  id: string
  name: string
  /** A guest's coding agent rather than a person. */
  agent?: true
}

export interface DiscussionNote {
  /** Made by who wrote it, so a note sent twice is one. */
  id: string
  sessionId: string
  /** Null for the owner, from any of their devices. */
  guest: NoteWriter | null
  text: string
  anchor: NoteAnchor | null
  /** A comment that is dealt with, which stays readable. */
  settled: boolean
  at: number
}
