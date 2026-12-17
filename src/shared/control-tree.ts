// The control tree: Kettu's own features as one tree of paths an agent lists, reads, writes and
// runs, so a new feature is a new path and not a new tool. The paths are no files on any disk.
// The idea and its rules come from RetainNote's control tree (MIT, Peng Yu Yan).

/** A value as it crosses to agents, clients and other computers. */
export type ControlJson =
  null | boolean | number | string | ControlJson[] | { [key: string]: ControlJson }

/** Where the parts of the tree hang. `/computers/<id>` holds another computer's whole tree. */
export const CONTROL_ROOTS = [
  'settings',
  'sessions',
  'computers',
  'ssh',
  'plugins',
  'artifacts',
  'apps',
] as const
export type ControlRoot = (typeof CONTROL_ROOTS)[number]

/** `allow` runs at once, `confirm` asks the user each time unless a grant with an end covers it. */
export type ControlPermission = 'allow' | 'confirm'

export type ControlErrorCode = 'unavailable' | 'denied' | 'invalid_input' | 'conflict' | 'failed'

/** One entry of a listing. */
export interface ControlNode {
  path: string
  kind: 'directory' | 'value' | 'action'
  description?: string
  /** A value's JSON Schema, or an action's input. */
  schema?: { [key: string]: ControlJson }
  readable?: boolean
  writable?: boolean
  /** What writing it or running it takes. */
  permission?: ControlPermission
  /** The user is asked each time, whatever they allowed for a while. */
  always?: boolean
}

export const CONTROL_PATH_CHARS = 512
const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,127}$/i

/** A path's segments, [] for `/`; null when it is no path of the tree. */
export function controlSegments(path: unknown): string[] | null {
  if (typeof path !== 'string' || path.length > CONTROL_PATH_CHARS) return null
  if (path === '/') return []
  if (!path.startsWith('/')) return null
  const segments = path.slice(1).split('/')
  return segments.every((segment) => SEGMENT.test(segment) && !segment.includes('..'))
    ? segments
    : null
}

/** How long the user may allow changes below a path without being asked, in minutes. */
export const CONTROL_GRANT_MINUTES = [15, 60, 240] as const
export type ControlGrantMinutes = (typeof CONTROL_GRANT_MINUTES)[number]

/**
 * What the user allowed for a while: changes at `prefix` and below, without a card. It is kept in
 * memory only, so a restart of the host ends it, and only the user's own client gives one.
 */
export interface ControlGrant {
  id: string
  prefix: string
  /**
   * The session it is for, or the paired computer whose agents it lets change this one; a
   * computer without one only reads here.
   */
  for: { session: string } | { computer: string }
  createdAt: number
  expiresAt: number
}

export type ControlAuditKind = 'read' | 'write' | 'run' | 'grant' | 'end'

/** One line of the record on disk; it never holds a value or an input. */
export interface ControlAuditRecord {
  at: number
  kind: ControlAuditKind
  path: string
  outcome: 'ok' | ControlErrorCode
  sessionId?: string
  /** The paired computer that asked, for a call from another one's tree. */
  computer?: string
  /** It changed something under a grant, without a card of its own. */
  granted?: true
}

/** The most records one `controlTree.audit` answers with. */
export const CONTROL_AUDIT_LIMIT = 200

export interface ControlTreeState {
  /** The roots this host has, with the ones the user switched off. */
  roots: { root: ControlRoot; enabled: boolean }[]
  /** The grants that have not ended, the next to end first. */
  grants: ControlGrant[]
}

/**
 * The requests clients make of the host, by name; the host sends `controlTree.changed` after a root
 * is switched or a grant starts or ends. No agent tool reaches any of them.
 */
export interface ControlTreeRequests {
  'controlTree.state': { params: void; result: ControlTreeState }
  /** A root switched off is gone for agents at once, and its grants end. */
  'controlTree.setRoot': {
    params: { root: ControlRoot; enabled: boolean }
    result: ControlTreeState
  }
  'controlTree.grant': {
    params: {
      prefix: string
      for: { session: string } | { computer: string }
      minutes: ControlGrantMinutes
    }
    result: ControlGrant
  }
  /** Ends one grant, or every one without an id. */
  'controlTree.endGrant': { params: { id?: string }; result: { ended: number } }
  /** The record, newest first; `before` is the time of the last one shown. */
  'controlTree.audit': {
    params: { before?: number; limit?: number }
    result: { records: ControlAuditRecord[]; more: boolean }
  }
  /** Another computer's agent in this computer's tree; only a paired computer's app asks it. */
  'controlTree.remote': { params: ControlRemoteCall; result: ControlRemoteAnswer }
}

export type ControlRemoteCall =
  | { kind: 'list' | 'read'; path: string }
  | { kind: 'write'; path: string; value: ControlJson }
  | { kind: 'run'; path: string; input: ControlJson }

export type ControlRemoteAnswer =
  | { ok: true; nodes: ControlNode[] }
  | { ok: true; value: ControlJson }
  | { ok: false; code: ControlErrorCode; message: string }

/**
 * Marks a `settings_change` card as a change through the control tree: its one item shows the path
 * and what is there now and after, or the input of an action.
 */
export interface ControlChange {
  kind: 'write' | 'run'
  path: string
  /** What the path is, in the words of the part it belongs to. */
  description?: string
  /** A grant for the session would let the next one like it through, so the card offers one. */
  grantable?: true
}
