// Who else is in what the owner shares, and where each of them is reading: the owner on any of
// their devices, and the guests. The host keeps it in memory alone, and tells each person only of
// people and places within what is shared with them.

import type { ShareTarget } from './remote/share'

/** The owner's id among the people; a guest has their own, which is never this. */
export const OWNER_ID = 'owner'

/** How often a client says where its reader is, at most, and how many of these a host takes. */
export const PRESENCE_REPORT_MS = 250
export const PRESENCE_REPORTS_PER_SECOND = 10

/**
 * The part of a reply at the top of the view: which of its blocks, and how much of that is above
 * the edge. Counted rather than measured, since every window has a width of its own.
 */
export interface ThreadPlace {
  entryId: string
  /** Null where the message has no blocks, as a run of tools: `part` is of the whole then. */
  block: number | null
  part: number
}

/** Where in a session someone reads. */
export type PresenceSpot =
  /** The thread; `at` is null at its end, which it follows. */
  | { kind: 'thread'; at: ThreadPlace | null }
  | {
      kind: 'file'
      /** The folder the path is relative to: the session's, or another it was opened from. */
      projectPath: string
      path: string
      /** The first line in view, from 1; null where the file has no lines, as a picture. */
      top: number | null
      /** The line they are on: the cursor's while it is in view, else the first. */
      line: number | null
    }
  | {
      kind: 'diff'
      projectPath: string
      /** Whether that is a repository of its own, inside or beside the session's folder. */
      ownRepo: boolean
      path: string
      oldPath: string | null
      ref: string | null
      /** The same file as the Files pane names it; null for one outside the project. */
      file: string | null
    }
  | {
      kind: 'changes'
      projectPath: string
      /** The changed file they opened last in the list, as git names it. */
      path: string | null
    }
  | { kind: 'discussion' }

export interface PresencePlace {
  sessionId: string
  /** Null where only the session may be told, as for a file in a folder the reader has not. */
  spot: PresenceSpot | null
}

/** What a client says of its own reader. */
export interface PresenceReport {
  /** Null on a page of no session, and for a reader who hides where they are. */
  place: PresencePlace | null
  /** Their window is in the background; the place is where they left it. */
  away: boolean
  /** Whom their window follows now, by id. */
  following: string | null
}

/** Someone else who is here now, as one person is told of them. */
export interface PresencePerson extends PresenceReport {
  id: string
  role: 'owner' | 'guest'
  /** Empty for the owner, whose name a guest is not told. */
  name: string
  /** A coding agent of someone's. */
  agent: boolean
  /** What was shared with this guest; only the owner is told. */
  target?: ShareTarget
}
