// A session handed to someone else as one file: its conversation and, unless left out, its code.
// What the file may hold and what the host says about it, for the owner, a guest and the receiver.

import type { SessionSummary } from './agent-host'
import type { AgentId } from './thread'

export const HANDOFF_EXTENSION = 'rchandoff'
/** A build, an opened file or a guest's copy, named by whoever asked for it. */
export const HANDOFF_ID = /^[a-z0-9-]{8,64}$/

export const HANDOFF_LIMITS = {
  file: 2 * 1024 ** 3,
  /** Of the file read at once by a page that downloads it. */
  chunk: 1024 * 1024,
  title: 500,
  name: 80,
  entries: 100_000,
  /** One entry as JSON. */
  entry: 8 * 1024 ** 2,
  thread: 256 * 1024 ** 2,
  pictures: 2_000,
  picture: 20 * 1024 ** 2,
  allPictures: 256 * 1024 ** 2,
  notes: 2_000,
  pack: 1024 ** 3,
  /** Files of one state of the code, and what they are once unpacked. */
  files: 200_000,
  unpacked: 4 * 1024 ** 3,
  /** A project that is no repository: more is no project folder but a disk. */
  looseFiles: 20_000,
  looseBytes: 512 * 1024 ** 2,
  /** One new file, not yet committed. */
  newFile: 100 * 1024 ** 2,
} as const

/** Why a file of the project stays behind. */
export type HandoffLeftReason = 'secret' | 'ignored' | 'name' | 'link' | 'repository' | 'size'

export interface HandoffLeftOut {
  path: string
  reason: HandoffLeftReason
}

/** Why the commits stay behind and only the files as they are go: nothing, or what makes them unfit. */
export type HandoffHistory = 'whole' | 'secret' | 'shallow' | 'size'

export interface HandoffCodeSummary {
  /** `files` for a project that is no git repository. */
  kind: 'git' | 'files'
  branch: string | null
  commits: number
  /** Files that differ from the last commit, new ones too. */
  changed: number
  history: HandoffHistory
}

/** What would leave, before anything is written. */
export interface HandoffPreview {
  title: string
  /** The name git signs the project's commits with, to say who it is from; '' without one. */
  from: string
  turns: number
  /** Secrets hidden in the conversation. */
  hidden: number
  notes: number
  /** The conversation's size and, with the code, about how much that adds. */
  bytes: number
  /** Null when the project has no code to give, with `noCode` saying why. */
  code: (HandoffCodeSummary & { bytes: number }) | null
  noCode: string | null
  /** The files left out, at most 200 of them, and how many there are. */
  leftOut: HandoffLeftOut[]
  leftOutCount: number
  /** Files that go although something in them reads like a key, at most 200. */
  suspicious: string[]
  /** Files past commits hold that name secrets, at most 200: why `history` is `secret`. */
  secretHistory: string[]
}

/** What the maker of a file chooses. */
export interface HandoffChoice {
  code: boolean
  /** The commits too, although they hold files that name secrets. */
  secretHistory: boolean
  /** What people wrote beside the session. */
  notes: boolean
}

export interface HandoffBuilt {
  id: string
  name: string
  bytes: number
}

export type HandoffStage = 'conversation' | 'code' | 'write' | 'read' | 'check' | 'place'

/** How far a build or an opening is; `total` is null where nobody can say. */
export interface HandoffProgress {
  id: string
  stage: HandoffStage
  done: number
  total: number | null
}

/** A project here the code fits, since it has commits of it. */
export interface HandoffMatch {
  path: string
  name: string
}

/** What an opened file holds, as its maker says: everything in it is checked, nothing is proven. */
export interface HandoffOffer {
  title: string
  /** Whom it says it is from. */
  from: string
  agentId: AgentId
  turns: number
  madeAt: number
  bytes: number
  code: HandoffCodeSummary | null
  matches: HandoffMatch[]
  /** A new folder the code could go to. */
  folder: string
  leftOut: HandoffLeftOut[]
}

/** A file asks for its password, once more when the last one was wrong. */
export type HandoffInspection =
  { locked: true; wrong: boolean } | { locked: false; offer: HandoffOffer }

/** Where the code goes: beside a project that has the repository, or to a new folder. */
export type HandoffPlace = { kind: 'project'; path: string } | { kind: 'folder'; path: string }

/** The host's requests for it. */
export interface HandoffContract {
  // A session handed to someone else as a file. `id` is the asker's own name for the work, which
  // `handoff.progress` and `handoff.drop` go by.
  'handoff.preview': {
    params: { id: string; sessionId: string; secretHistory: boolean }
    result: HandoffPreview
  }
  // Writes the file to `target`, or without one keeps it for `handoff.read`, as for a guest.
  'handoff.make': {
    params: {
      id: string
      sessionId: string
      choice: HandoffChoice
      from: string | null
      password: string | null
      target: string | null
    }
    result: HandoffBuilt
  }
  // A part of a kept file in base64, at most HANDOFF_LIMITS.chunk at once.
  'handoff.read': {
    params: { id: string; offset: number; length: number }
    result: { data: string; size: number }
  }
  // Stops the work, and forgets the kept or opened file.
  'handoff.drop': { params: { id: string }; result: void }
  // Checks a file and says what it holds; it stays open until it is taken or dropped.
  'handoff.inspect': {
    params: { id: string; path: string; password: string | null }
    result: HandoffInspection
  }
  // Writes an opened file's code where it is to go and makes a session of its conversation.
  'handoff.take': {
    params: {
      id: string
      place: HandoffPlace | null
      agentId: AgentId
      model: string | null
      effort: string | null
    }
    result: SessionSummary
  }
}

export const HANDOFF_METHODS = [
  'handoff.preview',
  'handoff.make',
  'handoff.read',
  'handoff.drop',
  'handoff.inspect',
  'handoff.take',
] as const satisfies readonly (keyof HandoffContract)[]

/** A file's name for a session, which says what it is without the app. */
export function handoffFileName(title: string): string {
  const safe = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '')
  return `${safe || 'session'}.${HANDOFF_EXTENSION}`
}
