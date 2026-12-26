// The control tree as agents and the user's clients meet it: the four tools, the card every change
// waits for, what the user allowed for a while, the record on disk, and the calls of another
// computer's agents. Whatever a path leads to, it passes here, so no part asks by itself.

import { PRODUCT_NAME } from '@shared/product'
import { randomUUID } from 'node:crypto'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { CONTROL_WAIT_MS } from '@shared/control'
import {
  CONTROL_ROOTS,
  controlSegments,
  type ControlAuditKind,
  type ControlAuditRecord,
  type ControlChange,
  type ControlGrant,
  type ControlGrantMinutes,
  type ControlJson,
  type ControlNode,
  type ControlRemoteAnswer,
  type ControlRemoteCall,
  type ControlRoot,
  type ControlTreeState,
} from '@shared/control-tree'
import type { SettingChangeItem, SettingsChangeOutcome } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import type { SettingsAnswer, SettingsAsk } from '../settings/tools'
import type { JsonFile, LogFn } from '../storage'
import { ControlAudit } from './audit'
import { ControlGrants } from './grants'
import {
  ControlError,
  controlError,
  ControlTree,
  type ControlContext,
  type ControlRequest,
} from './registry'
import { controlTreeFile, type ControlTreeFile } from './state'
import { CONTROL_LIST, CONTROL_READ, CONTROL_RUN, CONTROL_WRITE } from './tools'

/** How long a card waits before nothing changes. */
export const CONTROL_CARD_MS = 10 * 60_000
/** The changes of one session that wait for the user at once. */
const MAX_WAITING = 5
/** The nodes and the characters one listing answers with. */
const PAGE_NODES = 100
const PAGE_CHARS = 24 * 1024
/** A schema longer than this shows only when its own path is listed. */
const INLINE_SCHEMA_CHARS = 400
const SCHEMA_CHARS = 8 * 1024
/** The characters of a value one answer carries. */
const READ_CHARS = 24 * 1024
/** A change the card cannot show whole is refused; the old value may be cut. */
const ASK_CHARS = 16 * 1024
const ASK_BEFORE_CHARS = 4 * 1024
/** The long results of actions kept for their rest. */
const RESULTS_KEPT = 20
const RESULT_PATH = /^result:[0-9a-f-]{36}$/

/**
 * What another computer's agents reach here. Not its computers, so a call never hops on, nor the
 * artifacts, which belong to the project of a session here.
 */
const REMOTE_ROOTS: ReadonlySet<ControlRoot> = new Set([
  'settings',
  'sessions',
  'ssh',
  'plugins',
  'apps',
])

/**
 * What a session's agent may do through the tree: nothing, for a Bot that works on others' words;
 * change things with a card each time; or also under a grant, as a session that may change Kettu's
 * configuration without a card does.
 */
export type ControlAccess = 'none' | 'ask' | 'direct'

export interface ControlTreeDeps {
  userDataPath: string
  log: LogFn
  /** Whether the user left the tools on. */
  enabled(): boolean
  /** The session a subagent runs under, or the session itself; null for one Kettu does not have. */
  owner(sessionId: string): string | null
  access(sessionId: string): ControlAccess
  ask(
    sessionId: string,
    ask: SettingsAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<SettingsAnswer> } | null
  /** Leaves the line of a change made under a grant. */
  recorded(sessionId: string, items: SettingChangeItem[], control: ControlChange): void
  settle(sessionId: string, entryId: string, outcome: SettingsChangeOutcome): void
  /** Says it in the user's language. */
  words(key: 'controlTree.place' | 'controlTree.run' | 'controlTree.unread'): string
  /** A root was switched or a grant started or ended. */
  changed(): void
  waitMs?: number
  cardMs?: number
  file?: Pick<JsonFile<ControlTreeFile>, 'load' | 'save'>
}

interface Job {
  key: string
  confirmed: boolean
  result: Promise<CallToolResult>
}

function answer(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] }
}

function refused(error: ControlError): CallToolResult {
  return {
    content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
    structuredContent: { code: error.code, message: error.message },
    isError: true,
  }
}

function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  const o = input ?? {}
  if (typeof o !== 'object' || Array.isArray(o)) {
    throw new ControlError('invalid_input', 'The arguments must be an object.')
  }
  const unknown = Object.keys(o).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw new ControlError('invalid_input', `Unknown argument ${unknown}.`)
  return o as Record<string, unknown>
}

function pathOf(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ControlError('invalid_input', 'path must be a path such as /settings.')
  }
  return value
}

// Characters that show nothing or turn the text around them could make a card read otherwise.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** JSON as a card shows it, with every character that would not be seen written out. */
export function shownJson(value: ControlJson): string {
  return JSON.stringify(value).replace(HIDDEN, (found) =>
    [...found].map((char) => `\\u{${char.codePointAt(0)!.toString(16)}}`).join(''),
  )
}

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  )
}

/** One line for a node, and its schema when it is short or the node was asked for itself. */
function nodeText(node: ControlNode, whole: boolean): string {
  const marks = [
    node.kind === 'value'
      ? [node.readable === false ? null : 'read', node.writable ? 'write' : null]
          .filter(Boolean)
          .join('/') || 'value'
      : node.kind,
    (node.kind === 'action' || node.writable) && node.permission !== 'allow' ? 'asks' : null,
  ].filter(Boolean)
  const line = `${node.path}${node.kind === 'directory' ? '/' : ''} [${marks.join(', ')}]${
    node.description ? ` ${node.description.replace(/\s+/g, ' ')}` : ''
  }`
  if (!node.schema || (node.kind === 'value' && !node.writable && !whole)) return line
  const schema = JSON.stringify(node.schema)
  if (whole) return `${line}\n  schema: ${schema.slice(0, SCHEMA_CHARS)}`
  return schema.length <= INLINE_SCHEMA_CHARS
    ? `${line}\n  schema: ${schema}`
    : `${line}\n  schema: list this path to see it`
}

export class ControlTreeService {
  readonly tree = new ControlTree()
  private readonly grants: ControlGrants
  private readonly audit: ControlAudit
  private readonly file: Pick<JsonFile<ControlTreeFile>, 'load' | 'save'>
  private readonly ready: Promise<void>
  private off = new Set<ControlRoot>()
  /** The changes calls started, by session; the same call again picks one up. */
  private readonly jobs = new Map<string, Job[]>()
  private readonly results = new Map<string, { sessionId: string; text: string }>()

  constructor(private readonly deps: ControlTreeDeps) {
    this.audit = new ControlAudit(deps.userDataPath, deps.log)
    this.grants = new ControlGrants({
      changed: (event, grant) => {
        this.note(event, grant.prefix, 'ok', grant.for)
        deps.changed()
      },
    })
    this.file = deps.file ?? controlTreeFile(deps.userDataPath, deps.log)
    this.ready = this.file.load().then(
      (data) => {
        this.off = new Set(data.off)
        this.tree.switchOff(this.off)
      },
      (error: unknown) => {
        // What the user switched off is unknown, so nothing is on until they say so again.
        deps.log('error', `Could not read the control tree's state: ${(error as Error).message}`)
        this.off = new Set(CONTROL_ROOTS)
        this.tree.switchOff(this.off)
      },
    )
  }

  // The user's clients.

  async state(): Promise<ControlTreeState> {
    await this.ready
    return {
      roots: this.tree.roots().map(({ root, enabled }) => ({ root, enabled })),
      grants: this.grants.list(),
    }
  }

  async setRoot(root: ControlRoot, enabled: boolean): Promise<ControlTreeState> {
    await this.ready
    if (enabled === this.off.has(root)) {
      if (enabled) this.off.delete(root)
      else this.off.add(root)
      this.tree.switchOff(this.off)
      this.file.save({ version: 1, off: [...this.off] })
      if (!enabled) this.grants.end((grant) => controlSegments(grant.prefix)?.[0] === root)
      this.deps.changed()
    }
    return this.state()
  }

  async grant(
    prefix: string,
    holder: ControlGrant['for'],
    minutes: ControlGrantMinutes,
  ): Promise<ControlGrant> {
    await this.ready
    const root = controlSegments(prefix)?.[0] as ControlRoot | undefined
    if (!root || !this.tree.roots().some((each) => each.root === root && each.enabled)) {
      throw new HostError('invalid_params', `${prefix} is no path of the control tree now.`)
    }
    if ('session' in holder) {
      // A subagent changes things as its session, so that is the one a grant counts for.
      const owner = this.deps.owner(holder.session)
      if (owner === null) throw new HostError('not_found', 'There is no such session.')
      if (this.deps.access(owner) === 'none') {
        throw new HostError('forbidden', 'This session may not use the control tree.')
      }
      return this.grants.give({ session: owner }, prefix, minutes)
    }
    if (!REMOTE_ROOTS.has(root)) {
      throw new HostError('invalid_params', `Other computers do not reach /${root} here.`)
    }
    return this.grants.give(holder, prefix, minutes)
  }

  endGrant(id?: string): { ended: number } {
    return { ended: this.grants.end((grant) => id === undefined || grant.id === id) }
  }

  records(options: {
    before?: number
    limit?: number
  }): Promise<{ records: ControlAuditRecord[]; more: boolean }> {
    return this.audit.list(options)
  }

  // The host's own events.

  /** A later turn's call with the same change asks again. */
  turnEnded(sessionId: string): void {
    this.jobs.delete(sessionId)
  }

  sessionsEnded(sessionIds: readonly string[]): void {
    const ended = new Set(sessionIds)
    for (const id of ended) this.jobs.delete(id)
    for (const [id, kept] of this.results) if (ended.has(kept.sessionId)) this.results.delete(id)
    this.grants.end((grant) => 'session' in grant.for && ended.has(grant.for.session))
  }

  async stop(): Promise<void> {
    this.grants.end(() => true)
    await this.audit.flush()
  }

  // The agents' tools.

  /** Serves a call; a refusal becomes a tool error with its code. */
  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    const deadline = Date.now() + (this.deps.waitMs ?? CONTROL_WAIT_MS)
    try {
      await this.ready
      const owner = this.deps.owner(caller.sessionId) ?? caller.sessionId
      if (caller.external || this.deps.access(owner) === 'none') {
        throw new ControlError(
          'denied',
          `This session may not use ${PRODUCT_NAME}'s control tree, since it acts on what others wrote.`,
        )
      }
      switch (name) {
        case CONTROL_LIST:
          return await this.list(caller, fields(input, ['path', 'after']))
        case CONTROL_READ:
          return await this.read(caller, fields(input, ['path', 'offset']))
        case CONTROL_WRITE: {
          const o = fields(input, ['path', 'value'])
          if (!('value' in o)) throw new ControlError('invalid_input', 'value is missing.')
          return await this.change(caller, owner, 'write', pathOf(o.path), o.value, deadline)
        }
        case CONTROL_RUN: {
          const o = fields(input, ['path', 'input'])
          return await this.change(caller, owner, 'run', pathOf(o.path), o.input ?? {}, deadline)
        }
        default:
          throw new Error(`Unknown tool ${name}`)
      }
    } catch (error) {
      return refused(controlError(error))
    }
  }

  private async list(caller: Caller, o: Record<string, unknown>): Promise<CallToolResult> {
    const path = o.path === undefined ? '/' : pathOf(o.path)
    const after = o.after === undefined || o.after === null ? null : String(o.after)
    const all = await this.tree.list(path, { caller })
    const itself = all.length === 1 && all[0]!.path === path
    const start = after === null ? 0 : all.findIndex((node) => last(node.path) === after) + 1
    if (after !== null && start === 0) {
      throw new ControlError('invalid_input', `${path} has no ${after} now: list it again.`)
    }
    const lines: string[] = []
    let chars = 0
    for (const node of all.slice(start, start + PAGE_NODES)) {
      const line = nodeText(node, itself)
      if (lines.length > 0 && chars + line.length > PAGE_CHARS) break
      lines.push(line)
      chars += line.length + 1
    }
    const shown = start + lines.length
    const rest =
      shown < all.length
        ? `\n${all.length - shown} more: list again with after ${JSON.stringify(last(all[shown - 1]!.path))}.`
        : ''
    if (all.length === 0) return answer(`${path} is empty.`)
    return answer(`${lines.join('\n')}${rest}`)
  }

  private async read(caller: Caller, o: Record<string, unknown>): Promise<CallToolResult> {
    const path = pathOf(o.path)
    const offset = o.offset ?? 0
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new ControlError('invalid_input', 'offset must be a whole number from 0.')
    }
    if (RESULT_PATH.test(path)) {
      const kept = this.results.get(path)
      if (!kept || kept.sessionId !== caller.sessionId) {
        throw new ControlError('unavailable', 'That result is no longer kept.')
      }
      return answer(slice(kept.text, offset, path))
    }
    return this.noted('read', path, { caller }, async () => {
      const text = JSON.stringify(await this.tree.read(path, { caller }))
      return answer(slice(text, offset, path))
    })
  }

  private change(
    caller: Caller,
    owner: string,
    kind: ControlChange['kind'],
    path: string,
    value: unknown,
    deadline: number,
  ): Promise<CallToolResult> {
    const key = `${kind} ${path} ${stable(value)}`
    const jobs = this.jobs.get(caller.sessionId) ?? []
    const waiting = jobs.find((job) => job.key === key)
    if (waiting) return this.follow(caller.sessionId, waiting, deadline)
    if (jobs.length >= MAX_WAITING) {
      throw new ControlError(
        'conflict',
        'Too many changes of this session wait for the user. Repeat one of them to follow it.',
      )
    }
    const job: Job = { key, confirmed: false, result: null! }
    job.result = this.changed(caller, owner, kind, path, value, job)
    this.jobs.set(caller.sessionId, [...jobs, job])
    return this.follow(caller.sessionId, job, deadline)
  }

  /** Makes a change from its checks to its line in the thread; never rejects. */
  private async changed(
    caller: Caller,
    owner: string,
    kind: ControlChange['kind'],
    path: string,
    value: unknown,
    job: Job,
  ): Promise<CallToolResult> {
    const context: ControlContext = { caller }
    const asked: { entryId?: string; granted?: SettingChangeItem; control?: ControlChange } = {}
    const authorize = async (request: ControlRequest): Promise<void> => {
      const direct = this.deps.access(owner) === 'direct' && !request.always
      if (direct && request.permission === 'allow') return
      const { item, control } = this.item(request)
      if (direct && this.grants.covers({ session: owner }, request.path)) {
        asked.granted = item
        asked.control = control
        return
      }
      const card = this.deps.ask(
        owner,
        { items: [item], control: direct ? { ...control, grantable: true } : control },
        this.deps.cardMs ?? CONTROL_CARD_MS,
      )
      if (!card) throw new ControlError('denied', 'This session is not open, so it shows no card.')
      const given = await card.answer
      if (given.decision !== 'change') {
        throw new ControlError(
          'denied',
          given.decision === 'keep'
            ? 'The user said no, so nothing was done. Do not ask again unless they want it.'
            : given.decision === 'expired'
              ? 'The user did not answer in time, so nothing was done.'
              : 'The turn ended before the user answered, so nothing was done.',
        )
      }
      asked.entryId = card.entryId
      job.confirmed = true
      // The session may have become one that acts on others' words while the card waited.
      if (this.deps.access(owner) === 'none' || !this.deps.enabled()) {
        throw new ControlError('denied', 'This session may no longer use the control tree.')
      }
    }
    try {
      const result = await this.noted(
        kind,
        path,
        context,
        async () => {
          if (kind === 'run') {
            const ran = await this.tree.run(path, value, authorize, context)
            return ran === null ? `Ran ${path}.` : this.kept(caller.sessionId, path, ran)
          }
          const wrote = await this.tree.write(path, value, authorize, context)
          return wrote.changed
            ? `${path} is now ${JSON.stringify(wrote.value).slice(0, 500)}.`
            : `${path} already holds that, so nothing changed.`
        },
        () => asked.granted !== undefined,
      )
      if (asked.entryId) this.deps.settle(owner, asked.entryId, { kind: 'changed' })
      else if (asked.granted) this.deps.recorded(owner, [asked.granted], asked.control!)
      return answer(`${job.confirmed ? 'The user allowed it. ' : ''}${result}`)
    } catch (error) {
      const failure = controlError(error)
      if (asked.entryId) {
        this.deps.settle(owner, asked.entryId, { kind: 'failed', message: failure.message })
      }
      return refused(failure)
    }
  }

  /** What the card shows; refuses a change too large to be shown whole. */
  private item(request: ControlRequest): { item: SettingChangeItem; control: ControlChange } {
    const { words } = this.deps
    const to = shownJson(request.value)
    if (to.length > ASK_CHARS) {
      throw new ControlError(
        'invalid_input',
        `That is too long to show the user, who must see all of it: at most ${ASK_CHARS} characters of JSON.`,
      )
    }
    const before = request.before === undefined ? null : shownJson(request.before)
    const from =
      request.kind === 'run'
        ? words('controlTree.run')
        : before === null
          ? words('controlTree.unread')
          : before.length > ASK_BEFORE_CHARS
            ? `${before.slice(0, ASK_BEFORE_CHARS)}…`
            : before
    return {
      item: {
        id: request.path,
        place: words('controlTree.place'),
        name: request.path,
        from: { value: null, text: from },
        to: { value: null, text: to },
        section: 'general',
        item: null,
        row: '',
      },
      control: {
        kind: request.kind,
        path: request.path,
        ...(request.description ? { description: request.description.replace(HIDDEN, ' ') } : {}),
      },
    }
  }

  /** The job's outcome once it has one, or by the deadline that the user has not answered yet. */
  private async follow(sessionId: string, job: Job, deadline: number): Promise<CallToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))
    })
    const result = await Promise.race([job.result, late])
    clearTimeout(timer)
    if (result === null) {
      return answer(
        job.confirmed
          ? 'The user allowed it and it is still running. Call again with the same arguments for the outcome.'
          : 'The user has not answered the card yet and nothing was done. Call again with the same arguments to keep waiting; it shows no second card.',
      )
    }
    const left = (this.jobs.get(sessionId) ?? []).filter((other) => other !== job)
    if (left.length > 0) this.jobs.set(sessionId, left)
    else this.jobs.delete(sessionId)
    return result
  }

  /** An action's result; a long one is kept, since running it again for the rest would act again. */
  private kept(sessionId: string, path: string, value: ControlJson): string {
    const text = JSON.stringify(value)
    if (text.length <= READ_CHARS) return `${path} answered:\n${text}`
    const id = `result:${randomUUID()}`
    this.results.set(id, { sessionId, text })
    if (this.results.size > RESULTS_KEPT) this.results.delete(this.results.keys().next().value!)
    return `${path} answered:\n${slice(text, 0, id)}`
  }

  // Another computer's agents.

  /** They read; they change only what the user allowed that computer here for a while. */
  async remote(computer: string, call: ControlRemoteCall): Promise<ControlRemoteAnswer> {
    const context: ControlContext = { computer }
    try {
      await this.ready
      if (!this.deps.enabled()) {
        throw new ControlError('unavailable', 'The control tree is switched off on that computer.')
      }
      const { path } = call
      const segments = controlSegments(path)
      if (segments?.length && !REMOTE_ROOTS.has(segments[0] as ControlRoot)) {
        throw new ControlError('unavailable', `${path} is not open to other computers.`)
      }
      const covered = (target: string): boolean => this.grants.covers({ computer }, target)
      if (call.kind === 'list') {
        const listed = await this.tree.list(path, context)
        const nodes = listed
          .filter(
            (node) =>
              segments?.length !== 0 ||
              REMOTE_ROOTS.has(controlSegments(node.path)?.[0] as ControlRoot),
          )
          .map((node) =>
            node.writable && (node.always || !covered(node.path))
              ? { ...node, writable: false }
              : node,
          )
        return { ok: true, nodes }
      }
      const authorize = (request: ControlRequest): Promise<void> => {
        if (!request.always && covered(request.path)) return Promise.resolve()
        throw new ControlError(
          'denied',
          'That computer lets others only read here. Its user can allow more for a while in ' +
            'Settings there.',
        )
      }
      const value = await this.noted(
        call.kind,
        path,
        context,
        async (): Promise<ControlJson> => {
          if (call.kind === 'run') return this.tree.run(path, call.input, authorize, context)
          if (call.kind !== 'write') return this.tree.read(path, context)
          return (await this.tree.write(path, call.value, authorize, context)).value
        },
        () => call.kind !== 'read',
      )
      return { ok: true, value }
    } catch (error) {
      const failure = controlError(error)
      return { ok: false, code: failure.code, message: failure.message }
    }
  }

  /** Runs a call and records how it ended. */
  private async noted<T>(
    kind: ControlAuditKind,
    path: string,
    context: ControlContext,
    run: () => Promise<T>,
    granted: () => boolean = () => false,
  ): Promise<T> {
    const who = context.computer
      ? { computer: context.computer }
      : { session: context.caller?.sessionId ?? '' }
    // What is no path may hold anything, so it is not written down.
    const shown = controlSegments(path) ? path : '/'
    try {
      const result = await run()
      this.note(kind, shown, 'ok', who, granted())
      return result
    } catch (error) {
      this.note(kind, shown, controlError(error).code, who)
      throw error
    }
  }

  private note(
    kind: ControlAuditKind,
    path: string,
    outcome: ControlAuditRecord['outcome'],
    who: ControlGrant['for'],
    granted = false,
  ): void {
    this.audit.add({
      at: Date.now(),
      kind,
      path,
      outcome,
      ...('session' in who ? { sessionId: who.session } : { computer: who.computer }),
      ...(granted ? { granted: true } : {}),
    })
  }
}

function last(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** A part of a long text, and how to get the next. */
function slice(text: string, offset: number, path: string): string {
  const end = Math.min(text.length, offset + READ_CHARS)
  const part = text.slice(offset, end)
  if (offset === 0 && end === text.length) return part
  const head = `Characters ${offset} to ${end} of ${text.length}`
  return end < text.length
    ? `${head}; go on with ${CONTROL_READ} path ${JSON.stringify(path)} and offset ${end}:\n${part}`
    : `${head}, the end:\n${part}`
}
