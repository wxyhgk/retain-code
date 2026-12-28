// Keeps the value of a secret out of Kettu's own copy of a thread: threads.db, the patches sent to
// windows and paired devices, and replays. Two layers act on every patch before it is applied:
// the calls of the settings tools that carry a secret, known by their shape, which holds after a
// restart too; and every secret the host knows, found by its text wherever it shows up, as when an
// agent echoes one. The harness's own transcript of the session is out of Kettu's reach and keeps
// what the agent sent and was given.

import { kettuGatewayCallOf, mcpCallsOf } from '@shared/mcp-call'
import { maskParams, namesSecretParam } from '../settings/secret-params'
import type { Patch, ThreadEntry, ToolContent, ToolEntry } from '@shared/thread'

/** What stands for a secret's value; data, so it is not translated. */
export const SECRET_PLACEHOLDER = '[secret hidden]'
/** Shorter strings would hide ordinary words; no key is this short. */
const MIN_CHARS = 8
/** The values set or read through the tools that are kept, newest last. */
const MAX_SEEN = 256
/** The rows whose value is a secret, as change_settings names them. */
const SECRET_ROW = /^(?:agents\.api-key|plugins\.secret|providers\.key):/
const SECRET_ROW_ANYWHERE = /(?:agents\.api-key|plugins\.secret|providers\.key):/
/** A script that calls a settings tool, as OpenCode's Code Mode runs them, whatever its title. */
const CALLS_IN_SCRIPT = /\btools\b[\s\S]*\b(?:change_settings|run_settings_action)\b/
/** What read_secret's result says before the value it gives. */
const REVEALED = 'Its value:'

/** The secret strings the host knows: those its tools set or read, and those it holds by source. */
export class SecretValues {
  private readonly seen = new Set<string>()
  private readonly sources = new Map<string, ReadonlySet<string>>()
  private all: readonly string[] = []

  /** A value set or read through the settings tools. */
  add(value: string): void {
    if (value.length < MIN_CHARS) return
    this.seen.delete(value)
    this.seen.add(value)
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value!)
    this.rebuild()
  }

  /** Replaces what one source holds, such as the model providers' keys. */
  setSource(source: string, values: Iterable<string>): void {
    const kept = new Set([...values].filter((value) => value.length >= MIN_CHARS))
    const before = this.sources.get(source)
    if (before && before.size === kept.size && [...kept].every((value) => before.has(value))) {
      return
    }
    if (kept.size > 0) this.sources.set(source, kept)
    else this.sources.delete(source)
    this.rebuild()
  }

  /** Longest first, so a secret that holds another is hidden whole. */
  list(): readonly string[] {
    return this.all
  }

  private rebuild(): void {
    const every = new Set(this.seen)
    for (const values of this.sources.values()) for (const value of values) every.add(value)
    this.all = [...every].sort((a, b) => b.length - a.length)
  }
}

/** The secrets every session of this host hides. */
export const threadSecrets = new SecretValues()

/** What a tool call does with secrets: sends some in its input, or is given one in its result. */
interface SecretCall {
  change: boolean
  read: boolean
}

function callOf(title: string | undefined, rawInput: unknown): SecretCall | null {
  if (typeof title !== 'string') return null
  // Any server's spelling: hiding a value of another server's tool of the same name costs nothing.
  const tools = mcpCallsOf(title)?.map((call) => call.tool) ?? []
  const gateway = kettuGatewayCallOf(title, rawInput)
  if (gateway) tools.push(gateway.tool)
  const call = {
    change:
      tools.includes('change_settings') ||
      tools.includes('run_settings_action') ||
      (typeof rawInput === 'string' && !gateway && CALLS_IN_SCRIPT.test(rawInput)),
    read: tools.includes('read_secret'),
  }
  return call.change || call.read ? call : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A settings tool's arguments with each secret hidden; the same when none is there. */
function hideChanges(args: Record<string, unknown>): Record<string, unknown> {
  let out = args
  if (Array.isArray(args.changes)) {
    let changes: unknown[] | null = null
    args.changes.forEach((change, i) => {
      if (
        isRecord(change) &&
        typeof change.id === 'string' &&
        SECRET_ROW.test(change.id) &&
        change.value !== null &&
        change.value !== undefined &&
        change.value !== SECRET_PLACEHOLDER
      ) {
        changes ??= [...(args.changes as unknown[])]
        changes[i] = { ...change, value: SECRET_PLACEHOLDER }
      }
    })
    if (changes) out = { ...out, changes }
  }
  // run_settings_action's, such as a new provider's API key.
  if (typeof args.action === 'string' && isRecord(args.params)) {
    const params = maskParams(args.params, SECRET_PLACEHOLDER)
    if (params !== args.params) out = { ...out, params }
  }
  // The gateway, call_retaincode_tool, nests them, as an object or as JSON.
  const inner = args.arguments
  if (isRecord(inner)) {
    const hidden = hideChanges(inner)
    if (hidden !== inner) out = { ...out, arguments: hidden }
  } else if (typeof inner === 'string') {
    const hidden = hideInput(inner)
    if (hidden !== inner) out = { ...out, arguments: hidden }
  }
  return out
}

/** A call's input with every secret it sends hidden; the whole of it when it reads as no JSON. */
function hideInput(raw: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // A script that calls the tool, or input cut short: its parts cannot be told apart.
    return SECRET_ROW_ANYWHERE.test(raw) || namesSecretParam(raw) ? SECRET_PLACEHOLDER : raw
  }
  if (!isRecord(parsed)) return raw
  const hidden = hideChanges(parsed)
  return hidden === parsed ? raw : JSON.stringify(hidden, null, raw.includes('\n') ? 2 : undefined)
}

/** A tool entry's fields with the secrets its call carries hidden; the same when none is. */
function hideCall<T extends Partial<ToolEntry>>(fields: T, call: SecretCall): T {
  let out = fields
  if (call.change && typeof fields.rawInput === 'string') {
    const rawInput = hideInput(fields.rawInput)
    if (rawInput !== fields.rawInput) out = { ...out, rawInput }
  }
  if (call.read) {
    if (Array.isArray(fields.content)) {
      let content: ToolContent[] | null = null
      fields.content.forEach((item, i) => {
        if (item.type === 'markdown' && item.markdown.includes(REVEALED)) {
          content ??= [...fields.content!]
          content[i] = { ...item, markdown: SECRET_PLACEHOLDER }
        }
      })
      if (content) out = { ...out, content }
    }
    // The result's words go in its structured content too, as `message`.
    const given = fields.structured
    if (
      isRecord(given) &&
      ('value' in given ||
        Object.values(given).some((field) => typeof field === 'string' && field.includes(REVEALED)))
    ) {
      const structured: Record<string, unknown> = {}
      for (const [key, field] of Object.entries(given)) {
        if (key === 'value') continue
        structured[key] =
          typeof field === 'string' && field.includes(REVEALED) ? SECRET_PLACEHOLDER : field
      }
      out = { ...out, structured }
    }
  }
  return out
}

/** `value` with every secret in its strings hidden; the same object when none holds one. */
function hideValues<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === 'string') {
    let out: string = value
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join(SECRET_PLACEHOLDER)
    }
    return out as T
  }
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    for (let i = 0; i < value.length; i++) {
      const hidden = hideValues(value[i], secrets)
      if (hidden !== value[i]) {
        out ??= [...value]
        out[i] = hidden
      }
    }
    return (out ?? value) as T
  }
  if (typeof value === 'object' && value !== null) {
    let out: Record<string, unknown> | null = null
    for (const key in value) {
      const field = (value as Record<string, unknown>)[key]
      const hidden = hideValues(field, secrets)
      if (hidden !== field) {
        out ??= { ...(value as Record<string, unknown>) }
        out[key] = hidden
      }
    }
    return (out ?? value) as T
  }
  return value
}

/** Hides secrets in the patches of each session's thread, remembering its secret tools' calls. */
export class SecretScrub {
  /** The calls that carry secrets, by session and entry, for the patches that follow them. */
  private readonly calls = new WeakMap<object, Map<string, SecretCall>>()

  constructor(private readonly values: SecretValues = threadSecrets) {}

  /** `patch` with every secret hidden; the same object when it holds none. */
  scrub(scope: object, patch: Patch, entryOf: (id: string) => ThreadEntry | undefined): Patch {
    const shaped = this.byShape(scope, patch, entryOf)
    const secrets = this.values.list()
    return secrets.length === 0 ? shaped : hideValues(shaped, secrets)
  }

  private byShape(
    scope: object,
    patch: Patch,
    entryOf: (id: string) => ThreadEntry | undefined,
  ): Patch {
    switch (patch.op) {
      case 'thread.reset':
        // A replay adds its entries again, and they are known again by their shape.
        this.calls.delete(scope)
        return patch
      case 'entry.add': {
        if (patch.entry.kind !== 'tool') return patch
        const call = callOf(patch.entry.title, patch.entry.rawInput)
        this.mark(scope, patch.entry.id, call)
        if (!call) return patch
        const entry = hideCall(patch.entry, call)
        return entry === patch.entry ? patch : { ...patch, entry }
      }
      case 'entry.update': {
        const known = this.calls.get(scope)?.get(patch.id)
        const existing = entryOf(patch.id)
        if (!known && existing && existing.kind !== 'tool') return patch
        const changes = patch.changes as Partial<ToolEntry>
        const title = changes.title ?? (existing?.kind === 'tool' ? existing.title : undefined)
        const rawInput =
          changes.rawInput ?? (existing?.kind === 'tool' ? existing.rawInput : undefined)
        const found = callOf(title, rawInput)
        // Once known, a call stays known: its input, hidden, may no longer name the tool.
        const call =
          known && found
            ? { change: known.change || found.change, read: known.read || found.read }
            : (known ?? found)
        if (!call) return patch
        this.mark(scope, patch.id, call)
        const hidden = hideCall(changes, call)
        return hidden === changes ? patch : { ...patch, changes: hidden }
      }
      case 'entry.appendText':
      case 'entry.appendOutput':
        // read_secret's result is never streamed; any part of one that is could be the value.
        return this.calls.get(scope)?.get(patch.id)?.read && patch.text !== ''
          ? { ...patch, text: SECRET_PLACEHOLDER }
          : patch
      default:
        return patch
    }
  }

  private mark(scope: object, id: string, call: SecretCall | null): void {
    let calls = this.calls.get(scope)
    if (!call) {
      calls?.delete(id)
      return
    }
    if (!calls) this.calls.set(scope, (calls = new Map()))
    calls.set(id, call)
  }
}
