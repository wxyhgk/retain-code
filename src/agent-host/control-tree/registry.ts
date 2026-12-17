// The control tree's registry: which part of Kettu answers for which root, and the checks every
// path passes whoever asks. It knows no tools, cards or sessions; a caller hands `authorize`, which
// every write and action waits for. Unmounting a part makes its paths vanish at once, also for a
// call that was waiting. After RetainNote's capability registry (MIT, Peng Yu Yan).

import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import {
  CONTROL_ROOTS,
  controlSegments,
  type ControlErrorCode,
  type ControlJson,
  type ControlNode,
  type ControlPermission,
  type ControlRoot,
} from '@shared/control-tree'
import type { Caller } from '../artifacts/tools'

/** A refusal with a code an agent can act on. Any other error of a provider reads as `failed`. */
export class ControlError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ControlError'
  }
}

/** For whom a provider answers; a provider that does not care leaves the parameter out. */
export interface ControlContext {
  /** The session whose agent asked, with its project; none for another computer's call. */
  caller?: Caller
  /** The paired computer whose agent asked. */
  computer?: string
  signal?: AbortSignal
}

/**
 * One part of the tree. `segments` are those below its root, [] for the root itself. `list` answers
 * a directory's direct children with full paths, and [] or `unavailable` for a path it lacks. The
 * tree itself looks a node up in its parent's listing, checks the value against the node's schema
 * and asks the user before it calls `write` or `run`.
 */
export interface ControlProvider {
  list(segments: string[], context?: ControlContext): Promise<ControlNode[]>
  read?(segments: string[], context?: ControlContext): Promise<ControlJson>
  write?(segments: string[], value: ControlJson, context?: ControlContext): Promise<unknown>
  run?(segments: string[], input: ControlJson, context?: ControlContext): Promise<unknown>
}

/** A checked write or action, as the user is asked for it. */
export interface ControlRequest {
  kind: 'write' | 'run'
  path: string
  root: ControlRoot
  description?: string
  permission: ControlPermission
  /** Nothing the user allowed for a while covers it. */
  always?: boolean
  /** The value now; missing when it cannot be read. */
  before?: ControlJson
  /** The new value, or the action's input. */
  value: ControlJson
}

/** Resolves when the request may go on and throws a ControlError when not. */
export type ControlAuthorize = (request: ControlRequest) => Promise<void>

interface Mount {
  owner: string
  root: ControlRoot
  provider: ControlProvider
}

/** The most one written value, action input or result takes as JSON. */
export const CONTROL_VALUE_CHARS = 256 * 1024
const DESCRIPTION_CHARS = 500
const SCHEMA_CHARS = 32 * 1024
const SCHEMAS_KEPT = 200

type Check = (value: ControlJson) => string | null

/** Compiled schemas by their text, the latest used last. */
const checks = new Map<string, Check>()

function checkOf(schema: NonNullable<ControlNode['schema']>): Check {
  const key = JSON.stringify(schema)
  if (key.length > SCHEMA_CHARS) throw new ControlError('failed', 'The schema is too large.')
  let check = checks.get(key)
  if (check) checks.delete(key)
  else {
    // A validator of its own for each schema, so that dropping it here frees it, and two schemas
    // with one $id do not meet.
    const validate = new AjvJsonSchemaValidator().getValidator(schema)
    check = (value) => {
      const result = validate(value)
      return result.valid ? null : (result.errorMessage ?? 'it does not match')
    }
  }
  checks.set(key, check)
  if (checks.size > SCHEMAS_KEPT) checks.delete(checks.keys().next().value!)
  return check
}

/** The value as plain JSON of a bounded size, detached from the caller's object. */
function plainJson(value: unknown, code: ControlErrorCode, what: string): ControlJson {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    text = undefined
  }
  if (text === undefined) throw new ControlError(code, `${what} is not JSON.`)
  if (text.length > CONTROL_VALUE_CHARS) {
    throw new ControlError(code, `${what} is over ${CONTROL_VALUE_CHARS} characters of JSON.`)
  }
  return JSON.parse(text) as ControlJson
}

/** The value the node takes, or a refusal that shows what it does take. */
function checked(node: ControlNode, raw: unknown): ControlJson {
  const value = plainJson(raw, 'invalid_input', 'The value')
  if (!node.schema) {
    if (node.kind === 'value') {
      throw new ControlError('failed', `${node.path} declares no schema, so it takes no value.`)
    }
    if (typeof value === 'object' && value && !Array.isArray(value) && !Object.keys(value).length) {
      return value
    }
    throw new ControlError('invalid_input', `${node.path} takes no input.`)
  }
  let check: Check
  try {
    check = checkOf(node.schema)
  } catch (error) {
    if (error instanceof ControlError) throw error
    throw new ControlError('failed', `The schema of ${node.path} cannot be used.`)
  }
  const problem = check(value)
  if (problem === null) return value
  // Some models send a value as its JSON text; a text the node takes as it is stays one.
  if (typeof value === 'string') {
    try {
      const decoded = JSON.parse(value) as ControlJson
      if (check(decoded) === null) return decoded
    } catch {
      // Not JSON either: the first problem is what counts.
    }
  }
  throw new ControlError(
    'invalid_input',
    `${node.path} does not take that: ${problem.slice(0, 500)}. ` +
      `It takes (JSON Schema): ${JSON.stringify(node.schema).slice(0, 1000)}`,
  )
}

/** A listed node with its defaults filled in: whatever changes something asks unless it says not. */
function normal(node: ControlNode): ControlNode {
  const base = {
    path: node.path,
    kind: node.kind,
    ...(node.description ? { description: node.description.slice(0, DESCRIPTION_CHARS) } : {}),
  }
  if (node.kind === 'directory') return base
  const schema = node.schema ? { schema: node.schema } : {}
  const permission: ControlPermission = node.permission === 'allow' ? 'allow' : 'confirm'
  const always = node.always ? { always: true } : {}
  if (node.kind === 'action') return { ...base, ...schema, permission, ...always }
  return {
    ...base,
    ...schema,
    readable: node.readable !== false,
    writable: node.writable === true,
    ...(node.writable === true ? { permission, ...always } : {}),
  }
}

function same(a: ControlJson | undefined, b: ControlJson | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

const gone = (path: string): ControlError =>
  new ControlError('unavailable', `There is no ${path} now. List its parent for what there is.`)

/** A provider's failure as a ControlError, with its own words. */
export function controlError(error: unknown): ControlError {
  if (error instanceof ControlError) return error
  return new ControlError('failed', error instanceof Error ? error.message : String(error))
}

export class ControlTree {
  private readonly mounts = new Map<ControlRoot, Mount>()
  private off: ReadonlySet<ControlRoot> = new Set()

  /** Hangs a part below its root; throws `conflict` when another holds the root. */
  mount(owner: string, root: ControlRoot, provider: ControlProvider): () => void {
    if (!owner)
      throw new ControlError('invalid_input', 'A part of the control tree needs an owner.')
    if (!CONTROL_ROOTS.includes(root)) {
      throw new ControlError('invalid_input', `The control tree has no root ${String(root)}.`)
    }
    const held = this.mounts.get(root)
    if (held) throw new ControlError('conflict', `/${root} already belongs to ${held.owner}.`)
    const mount: Mount = { owner, root, provider }
    this.mounts.set(root, mount)
    return () => {
      if (this.mounts.get(root) === mount) this.mounts.delete(root)
    }
  }

  /** Hides the roots the user switched off. */
  switchOff(roots: Iterable<ControlRoot>): void {
    this.off = new Set(roots)
  }

  roots(): { root: ControlRoot; owner: string; enabled: boolean }[] {
    return CONTROL_ROOTS.flatMap((root) => {
      const mount = this.mounts.get(root)
      return mount ? [{ root, owner: mount.owner, enabled: !this.off.has(root) }] : []
    })
  }

  /** A directory's children, or the node itself for a value or an action. */
  async list(path: string, context?: ControlContext): Promise<ControlNode[]> {
    if (this.segments(path).length === 0) {
      return this.roots()
        .filter(({ enabled }) => enabled)
        .map(({ root }) => ({ path: `/${root}`, kind: 'directory' }))
    }
    const { mount, below } = this.find(path)
    let listed: ControlNode[]
    try {
      listed = await this.children(mount, path, below, context)
    } catch (error) {
      if (!(error instanceof ControlError) || error.code !== 'unavailable') throw error
      if (below.length === 0) throw error
      listed = []
    }
    if (listed.length > 0 || below.length === 0) return listed
    const { node } = await this.node(path, context)
    return node.kind === 'directory' ? [] : [node]
  }

  async read(path: string, context?: ControlContext): Promise<ControlJson> {
    const { mount, below, node } = await this.node(path, context)
    if (node.kind === 'directory') {
      throw new ControlError('invalid_input', `${path} is a directory: list it instead.`)
    }
    if (node.kind === 'action') {
      throw new ControlError('invalid_input', `${path} is an action: run it instead.`)
    }
    if (!node.readable || !mount.provider.read) {
      throw new ControlError('denied', `${path} cannot be read.`)
    }
    return this.valueOf(mount, path, below, context)
  }

  /** Sets a value once `authorize` lets it; answers what it was and is. */
  async write(
    path: string,
    value: unknown,
    authorize: ControlAuthorize,
    context?: ControlContext,
  ): Promise<{ before?: ControlJson; value: ControlJson; changed: boolean }> {
    const found = await this.node(path, context)
    const { mount, below, node } = found
    if (node.kind !== 'value') {
      throw new ControlError('invalid_input', `${path} is no value that can be written.`)
    }
    if (!node.writable || !mount.provider.write) {
      throw new ControlError('denied', `${path} is read only.`)
    }
    const next = checked(node, value)
    const readable = node.readable === true && mount.provider.read !== undefined
    const before = readable ? await this.valueOf(mount, path, below, context) : undefined
    if (readable && same(before, next)) return { before, value: next, changed: false }
    await authorize(this.request('write', mount, node, next, before))
    await this.unchanged(found, path, context)
    if (readable && !same(before, await this.valueOf(mount, path, below, context))) {
      throw new ControlError(
        'conflict',
        `${path} changed while this waited, so nothing was written. Read it again.`,
      )
    }
    await this.calling(context, () => mount.provider.write!(below, next, context))
    return { ...(readable ? { before } : {}), value: next, changed: true }
  }

  /** Runs an action once `authorize` lets it; answers its result. */
  async run(
    path: string,
    input: unknown,
    authorize: ControlAuthorize,
    context?: ControlContext,
  ): Promise<ControlJson> {
    const found = await this.node(path, context)
    const { mount, below, node } = found
    if (node.kind !== 'action' || !mount.provider.run) {
      throw new ControlError('invalid_input', `${path} is no action.`)
    }
    const value = checked(node, input ?? {})
    await authorize(this.request('run', mount, node, value))
    await this.unchanged(found, path, context)
    const result = await this.calling(context, () => mount.provider.run!(below, value, context))
    return plainJson(result ?? null, 'failed', 'The result')
  }

  private request(
    kind: ControlRequest['kind'],
    mount: Mount,
    node: ControlNode,
    value: ControlJson,
    before?: ControlJson,
  ): ControlRequest {
    return {
      kind,
      path: node.path,
      root: mount.root,
      ...(node.description ? { description: node.description } : {}),
      permission: node.permission ?? 'confirm',
      ...(node.always ? { always: true } : {}),
      ...(before !== undefined ? { before } : {}),
      value,
    }
  }

  private segments(path: string): string[] {
    const segments = controlSegments(path)
    if (!segments) {
      throw new ControlError(
        'invalid_input',
        'That is no path of the control tree. Paths look like /settings; list / for the parts.',
      )
    }
    return segments
  }

  private find(path: string): { mount: Mount; below: string[] } {
    const [root, ...below] = this.segments(path)
    const mount = this.mounts.get(root as ControlRoot)
    if (!mount || this.off.has(mount.root)) throw gone(path)
    return { mount, below }
  }

  /** Throws when the mount is no longer the one that answers, whatever it just said. */
  private held(mount: Mount, path: string): void {
    if (this.mounts.get(mount.root) !== mount || this.off.has(mount.root)) throw gone(path)
  }

  private async children(
    mount: Mount,
    path: string,
    below: string[],
    context?: ControlContext,
  ): Promise<ControlNode[]> {
    const listed = await this.calling(context, () => mount.provider.list(below, context))
    this.held(mount, path)
    const seen = new Set<string>()
    const prefix = `${path}/`
    return listed
      .filter((node) => {
        const ours =
          controlSegments(node.path) !== null &&
          node.path.startsWith(prefix) &&
          !node.path.slice(prefix.length).includes('/') &&
          !seen.has(node.path)
        if (ours) seen.add(node.path)
        return ours
      })
      .map(normal)
  }

  private async node(
    path: string,
    context?: ControlContext,
  ): Promise<{ mount: Mount; below: string[]; node: ControlNode }> {
    if (path === '/') {
      throw new ControlError('invalid_input', '/ is a directory: list it instead.')
    }
    const { mount, below } = this.find(path)
    if (below.length === 0) return { mount, below, node: { path, kind: 'directory' } }
    const parent = path.slice(0, path.lastIndexOf('/'))
    const listed = await this.children(mount, parent, below.slice(0, -1), context)
    const node = listed.find((entry) => entry.path === path)
    if (!node) throw gone(path)
    return { mount, below, node }
  }

  /** Whether what the user agreed to is still there as it was; the wait for them may be long. */
  private async unchanged(
    found: { mount: Mount; node: ControlNode },
    path: string,
    context?: ControlContext,
  ): Promise<void> {
    this.held(found.mount, path)
    const now = await this.node(path, context)
    if (now.mount !== found.mount) throw gone(path)
    if (JSON.stringify(now.node) !== JSON.stringify(found.node)) {
      throw new ControlError(
        'conflict',
        `${path} is not what it was when this was asked, so nothing was done. List it again.`,
      )
    }
  }

  private async valueOf(
    mount: Mount,
    path: string,
    below: string[],
    context?: ControlContext,
  ): Promise<ControlJson> {
    const value = await this.calling(context, () => mount.provider.read!(below, context))
    this.held(mount, path)
    return plainJson(value, 'failed', `The value of ${path}`)
  }

  private async calling<T>(
    context: ControlContext | undefined,
    call: () => Promise<T>,
  ): Promise<T> {
    if (context?.signal?.aborted) throw new ControlError('unavailable', 'The call was cancelled.')
    try {
      return await call()
    } catch (error) {
      throw controlError(error)
    }
  }
}
