// The control tree: Kettu's own features as one tree of paths an agent lists, reads, writes and
// runs, so a new feature is a new path and not a new tool. The paths are no files on any disk.
// The idea and its rules come from RetainNote's control tree (MIT, Peng Yu Yan).

/** A value as it crosses to agents, clients and other computers. */
export type ControlJson =
  | null
  | boolean
  | number
  | string
  | ControlJson[]
  | { [key: string]: ControlJson }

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
