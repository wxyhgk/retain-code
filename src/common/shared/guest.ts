// What a guest of a shared session or project may ask of the agent host, and what it is told: a
// contract of its own, apart from the one windows and paired devices use, so nothing of theirs is
// ever a guest's by omission. The host makes each value here field by field from its own.

import type { GuestRights, GuestRefusal } from './remote/share'
import type { PermissionKind, ToolKind } from './thread'

/** The version of the messages below; both sides are of one app, which serves the page itself. */
export const GUEST_PROTOCOL = 1

/** The most characters of a message a guest writes. */
export const MAX_GUEST_TEXT = 20_000

export interface GuestSession {
  id: string
  title: string
  status: GuestStatus
  updatedAt: number
}

/** What the session is doing, as far as a guest needs to know. */
export type GuestStatus = 'idle' | 'working' | 'asking' | 'failed'

/** Who wrote a message: the owner, a guest by name, or something that is no person. */
export type GuestAuthor = { kind: 'owner' } | { kind: 'guest'; name: string } | { kind: 'other' }

export interface GuestOption {
  id: string
  name: string
  allows: boolean
}

export interface GuestDiff {
  path: string
  added: number
  removed: number
  /** The changed lines, each with its sign; absent when they are too many. */
  lines?: string
}

/** A request the agent waits on. */
export interface GuestRequest {
  requestId: string
  /** The answers a guest with the right may give; empty for one only the owner answers. */
  options: GuestOption[]
}

export type GuestEntry =
  | {
      kind: 'user'
      id: string
      by: GuestAuthor
      text: string
      /** How many files or images went with it, which guests do not get. */
      attachments: number
      at?: number
    }
  | { kind: 'agent'; id: string; markdown: string; streaming: boolean }
  | {
      kind: 'tool'
      id: string
      title: string
      toolKind: ToolKind
      status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
      input?: string
      output?: string
      diffs?: GuestDiff[]
      request?: GuestRequest
      /** How its request was answered, and by whom when it was another person. */
      answer?: { kind: PermissionKind | 'cancelled'; by?: string }
    }
  | { kind: 'plan'; id: string; items: { text: string; done: boolean }[] }
  | {
      kind: 'notice'
      id: string
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
    }

/** A guest's own message that waits for the owner to let it go to the agent. */
export interface GuestHeld {
  id: string
  text: string
}

export interface GuestState {
  title: string
  status: GuestStatus
  /** Messages in line behind the running turn. */
  queued: { by: GuestAuthor; text: string }[]
  held: GuestHeld[]
}

export type GuestChange =
  /** The entry as it is now: in its place, or at the end when it is new. */
  | { op: 'put'; entry: GuestEntry }
  /** More of an agent's reply. */
  | { op: 'text'; id: string; text: string }
  /** The entry and all after it are gone. */
  | { op: 'cut'; id: string }
  | { op: 'reset' }
  | { op: 'state'; state: GuestState }

export interface GuestSnapshot {
  state: GuestState
  entries: GuestEntry[]
  /** The cursor of the page before, or null at the start. */
  older: number | null
}

export interface GuestFile {
  name: string
  folder: boolean
}

export interface GuestContract {
  'guest.sessions': { params: Record<string, never>; result: GuestSession[] }
  'guest.watch': { params: { sessionId: string }; result: GuestSnapshot }
  'guest.unwatch': { params: { sessionId: string }; result: null }
  'guest.older': {
    params: { sessionId: string; before: number }
    result: { entries: GuestEntry[]; older: number | null }
  }
  /** The message waits for the owner, who sends it on or drops it. */
  'guest.send': {
    params: { sessionId: string; text: string; requestId: string }
    result: null
  }
  'guest.answer': {
    params: { sessionId: string; requestId: string; optionId: string }
    result: null
  }
  'guest.start': { params: { text: string; requestId: string }; result: { sessionId: string } }
  'guest.files': { params: { path: string }; result: GuestFile[] }
  /** Null for a file that is not text, or too long to show. */
  'guest.file': { params: { path: string }; result: { text: string | null } }
}

export type GuestMethod = keyof GuestContract
export type GuestParams<M extends GuestMethod> = GuestContract[M]['params']
export type GuestResult<M extends GuestMethod> = GuestContract[M]['result']

export type GuestEvent =
  | { type: 'guest.sessions'; sessions: GuestSession[] }
  | { type: 'guest.changes'; sessionId: string; changes: GuestChange[] }
  /** What was shared is gone, as its session was deleted: the share ends. */
  | { type: 'guest.gone' }

/** What each request takes: a right of the guest, and whether only a shared project has it. */
const METHODS: Readonly<Record<GuestMethod, { right: keyof GuestRights | null; project?: true }>> =
  {
    'guest.sessions': { right: null },
    'guest.watch': { right: null },
    'guest.unwatch': { right: null },
    'guest.older': { right: null },
    'guest.send': { right: 'send' },
    'guest.answer': { right: 'approve' },
    'guest.start': { right: 'send', project: true },
    'guest.files': { right: null, project: true },
    'guest.file': { right: null, project: true },
  }

/**
 * Whether a guest may make this request at all. Everything a guest may ask is listed above, so a
 * method added for windows or devices is refused here until someone decides otherwise. Both the
 * remote host and the agent host ask this for every request.
 */
export function guestMayAsk(
  method: unknown,
  guest: { rights: GuestRights; target: { kind: 'session' | 'project' } },
): method is GuestMethod {
  if (typeof method !== 'string' || !Object.hasOwn(METHODS, method)) return false
  const { right, project } = METHODS[method as GuestMethod]
  if (project && guest.target.kind !== 'project') return false
  return right === null || guest.rights[right] === true
}

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value !== '' && value.length <= max

/** The params as the contract has them and nothing more, or null when they are not that. */
export function parseGuestParams(method: GuestMethod, value: unknown): unknown {
  const params = (typeof value === 'object' && value !== null ? value : {}) as Record<
    string,
    unknown
  >
  const { sessionId, before, requestId, optionId, path } = params
  switch (method) {
    case 'guest.sessions':
      return {}
    case 'guest.watch':
    case 'guest.unwatch':
      return text(sessionId, 200) ? { sessionId } : null
    case 'guest.older':
      return text(sessionId, 200) && Number.isSafeInteger(before) && (before as number) >= 0
        ? { sessionId, before }
        : null
    case 'guest.send':
      return text(sessionId, 200) && text(requestId, 100) && isGuestText(params.text)
        ? { sessionId, requestId, text: params.text }
        : null
    case 'guest.answer':
      return text(sessionId, 200) && text(requestId, 400) && text(optionId, 400)
        ? { sessionId, requestId, optionId }
        : null
    case 'guest.start':
      return text(requestId, 100) && isGuestText(params.text)
        ? { requestId, text: params.text }
        : null
    case 'guest.files':
    case 'guest.file':
      return typeof path === 'string' && path.length <= 4096 && !path.includes('\0')
        ? { path }
        : null
  }
}

export function isGuestText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_GUEST_TEXT
}

/** A guest's first message once the channel is up. */
export interface GuestJoin {
  type: 'join'
  protocol: number
  name: string
}

export interface GuestWelcome {
  type: 'welcome'
  /** The guest's name as the owner sees it, which may differ when it was taken. */
  name: string
  rights: GuestRights
  kind: 'session' | 'project'
}

/** Why the host ends a guest's connection; after `rights` and `restart` the page comes back. */
export type GuestEnd = 'removed' | 'ended' | 'rights' | 'restart'

export interface GuestClosing {
  type: 'closing'
  reason: GuestEnd
}

/** Why the guest's page shows no session: the host's refusal or end, or no way to reach it. */
export type GuestProblem = GuestRefusal | 'unreachable'

const ENDS: readonly string[] = ['removed', 'ended', 'rights', 'restart']

export function parseGuestClosing(value: unknown): GuestClosing | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, reason } = value as Record<string, unknown>
  return type === 'closing' && ENDS.includes(reason as string)
    ? { type, reason: reason as GuestEnd }
    : null
}
