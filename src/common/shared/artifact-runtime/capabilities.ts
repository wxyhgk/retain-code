// The page side of `kettu.use`: the frozen namespace a page gets for a capability, built from the
// ops the host answered. It runs inside the artifact's page, so it imports nothing at runtime.

import type { RuntimeError } from '../artifact-capabilities'
import { CONTENT_CAPABILITY, contentNamespace } from './content'

/**
 * How a namespace reaches the host. `call` resolves with the answer's value, or rejects with its
 * error (an object with `code` and `message`). `stream` passes each event to `onEvent`, then calls
 * `onEnd` once: with null when the host is done, with the error otherwise; it returns the cancel.
 */
export interface CapabilityTransport {
  call(cap: string, op: string, args: unknown): Promise<unknown>
  stream(
    cap: string,
    op: string,
    args: unknown,
    onEvent: (event: unknown) => void,
    onEnd?: (error: RuntimeError | null) => void,
  ): () => void
}

type Namespace = Readonly<Record<string, (...args: never[]) => unknown>>
type Builder = (ops: ReadonlySet<string>, transport: CapabilityTransport) => Namespace

const fail = (code: RuntimeError['code'], message: string): RuntimeError => ({ code, message })

const options = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

/** Only the ops the host answered, so a namespace offers nothing it would refuse. */
function only(ops: ReadonlySet<string>, all: Record<string, unknown>): Namespace {
  const kept: Record<string, unknown> = {}
  for (const [name, fn] of Object.entries(all)) if (ops.has(name)) kept[name] = fn
  return Object.freeze(kept) as Namespace
}

function db(ops: ReadonlySet<string>, transport: CapabilityTransport): Namespace {
  const call = (op: string, args: Record<string, unknown>) => transport.call('db', op, args)
  const base = (value: unknown) => {
    const baseVersion = options(value).baseVersion
    return baseVersion === undefined ? {} : { baseVersion }
  }
  return only(ops, {
    get: (collection: string, id: string) => call('get', { collection, id }),
    set: (collection: string, id: string, value: unknown, opts?: unknown) =>
      call('set', { collection, id, value, ...base(opts) }),
    update: (collection: string, id: string, patch: unknown, opts?: unknown) =>
      call('update', { collection, id, patch, ...base(opts) }),
    delete: (collection: string, id: string, opts?: unknown) =>
      call('delete', { collection, id, ...base(opts) }),
    list: (collection: string, opts?: unknown) => {
      const { after, limit } = options(opts)
      return call('list', { collection, after, limit })
    },
    query: (collection: string, opts?: unknown) => {
      const { where, orderBy, limit } = options(opts)
      return call('query', { collection, where, orderBy, limit })
    },
    collections: () => call('collections', {}),
    watch: (collection: unknown, onChange?: unknown) => {
      // watch(onChange) follows every collection, watch(name, onChange) one.
      const listener = typeof collection === 'function' ? collection : onChange
      if (typeof listener !== 'function') throw new TypeError('watch needs a function to call')
      const args = typeof collection === 'string' ? { collection } : {}
      return transport.stream('db', 'watch', args, (event) => listener(event))
    },
  })
}

function files(ops: ReadonlySet<string>, transport: CapabilityTransport): Namespace {
  return only(ops, {
    list: (path?: string, opts?: unknown) =>
      transport.call('files', 'list', { path: path ?? '', ...folder(opts) }),
    read: async (path: string, opts?: unknown) => {
      const bytes = options(opts).as === 'bytes'
      const value = (await transport.call('files', 'read', {
        path,
        as: bytes ? 'base64' : 'text',
        ...folder(opts),
      })) as { text?: string; base64?: string }
      return bytes ? fromBase64(value.base64) : value.text
    },
    // Only for the pages of an app, which may reach more folders than its own.
    folders: () => transport.call('files', 'folders', {}),
  })
}

function folder(opts: unknown): { folder?: unknown } {
  const { folder } = options(opts)
  return folder === undefined ? {} : { folder }
}

function fromBase64(base64: string | undefined): Uint8Array {
  const raw = atob(base64 ?? '')
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

function toBase64(bytes: Uint8Array): string {
  let raw = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(raw)
}

// The capabilities below are answered for the pages of apps (src/backend/agent-host/mini-apps) alone.

/** The revision of each document the page last read or wrote, which its next write is based on. */
const revisions = new WeakMap<CapabilityTransport, Map<string, number>>()

/** What the page still waits for of each document, so its own quick writes never conflict. */
const queues = new WeakMap<CapabilityTransport, Map<string, Promise<unknown>>>()

function data(ops: ReadonlySet<string>, transport: CapabilityTransport): Namespace {
  let known = revisions.get(transport)
  if (!known) revisions.set(transport, (known = new Map()))
  const seen = known
  let waiting = queues.get(transport)
  if (!waiting) queues.set(transport, (waiting = new Map()))
  const queue = waiting
  const inTurn = <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const turn = (queue.get(name) ?? Promise.resolve()).then(run, run)
    queue.set(name, turn)
    const done = (): void => {
      if (queue.get(name) === turn) queue.delete(name)
    }
    turn.then(done, done)
    return turn
  }
  type Doc = { value: unknown; revision: number; updatedAt: number }
  const read = async (name: string): Promise<Doc | null> => {
    const doc = (await transport.call('data', 'get', { name })) as Doc | null
    seen.set(name, doc?.revision ?? 0)
    return doc
  }
  const base = (name: string, opts: unknown): number => {
    const given = options(opts).base
    return typeof given === 'number' ? given : (seen.get(name) ?? 0)
  }
  return only(ops, {
    get: (name: string) => inTurn(name, async () => (await read(name))?.value ?? null),
    // Rejects with the code `conflict` when another window wrote the document since this page read it.
    set: (name: string, value: unknown, opts?: unknown) => {
      // As it is now: the page may go on changing it while the write waits its turn.
      const copy = value === undefined ? value : structuredClone(value)
      return inTurn(name, async () => {
        const saved = (await transport.call('data', 'set', {
          name,
          value: copy,
          base: base(name, opts),
        })) as { revision: number }
        seen.set(name, saved.revision)
        return saved
      })
    },
    delete: (name: string, opts?: unknown) =>
      inTurn(name, async () => {
        await transport.call('data', 'delete', { name, base: base(name, opts) })
        seen.set(name, 0)
      }),
    list: () => transport.call('data', 'list', {}),
    watch: (onChange: unknown) => {
      if (typeof onChange !== 'function') throw new TypeError('watch needs a function to call')
      return transport.stream('data', 'watch', {}, (event) => onChange(event))
    },
  })
}

function filesWrite(ops: ReadonlySet<string>, transport: CapabilityTransport): Namespace {
  return only(ops, {
    write: (path: string, content: unknown, opts?: unknown) =>
      transport.call('files_write', 'write', {
        path,
        ...(content instanceof Uint8Array ? { base64: toBase64(content) } : { text: content }),
        ...folder(opts),
      }),
  })
}

function network(ops: ReadonlySet<string>, transport: CapabilityTransport): Namespace {
  return only(ops, {
    fetch: async (url: string, opts?: unknown) => {
      const { method, headers, body, as, timeoutMs } = options(opts)
      const bytes = as === 'bytes'
      const answer = (await transport.call('network', 'fetch', {
        url,
        method,
        headers,
        body,
        as: bytes ? 'base64' : 'text',
        timeoutMs,
      })) as { base64?: string }
      if (!bytes) return answer
      const { base64, ...rest } = answer
      return { ...rest, bytes: fromBase64(base64) }
    },
  })
}

function run(ops: ReadonlySet<string>, transport: CapabilityTransport): Namespace {
  return only(ops, {
    // Resolves with {code, signal, stdout, stderr, stopped} once the program ended, whatever its code.
    exec: (command: unknown, opts?: unknown) => {
      const { cwd, input, timeoutMs, onOutput, signal } = options(opts)
      return new Promise((resolve, reject) => {
        const text = { stdout: '', stderr: '' }
        let ended: unknown = null
        const cancel = transport.stream(
          'run',
          'exec',
          { command, cwd, input, timeoutMs, ...folder(opts) },
          (event) => {
            const e = options(event)
            if ((e.type === 'stdout' || e.type === 'stderr') && typeof e.text === 'string') {
              text[e.type] += e.text
              if (typeof onOutput === 'function') onOutput(e.text, e.type)
            } else if (e.type === 'exit') {
              ended = { code: e.code, signal: e.signal, stopped: e.stopped, ...text }
            }
          },
          (error) => {
            if (error) reject(error)
            else if (ended) resolve(ended)
            else reject(fail('failed', 'The program was stopped.'))
          },
        )
        if (signal instanceof AbortSignal) {
          const stop = (): void => {
            cancel()
            reject(fail('failed', 'The program was cancelled.'))
          }
          if (signal.aborted) stop()
          else signal.addEventListener('abort', stop)
        }
      })
    },
  })
}

function sample(ops: ReadonlySet<string>, transport: CapabilityTransport): Namespace {
  return only(ops, {
    // Resolves with the whole answer, text or the parsed JSON; onText gets the text as it comes.
    ask: (prompt: string, opts?: unknown) => {
      const { format, images, onText, signal } = options(opts)
      return new Promise((resolve, reject) => {
        let answered = false
        let answer: unknown = null
        const cancel = transport.stream(
          'sample',
          'ask',
          { prompt, format, images },
          (event) => {
            const e = options(event)
            if (e.type === 'text' && typeof e.text === 'string' && typeof onText === 'function') {
              onText(e.text)
            } else if (e.type === 'answer') {
              answered = true
              answer = format === 'json' ? e.json : e.text
            }
          },
          (error) => {
            if (error) reject(error)
            else if (answered) resolve(answer)
            else reject(fail('failed', 'The agent gave no answer.'))
          },
        )
        if (signal instanceof AbortSignal) {
          const stop = (): void => {
            cancel()
            reject(fail('failed', 'The question was cancelled.'))
          }
          if (signal.aborted) stop()
          else signal.addEventListener('abort', stop)
        }
      })
    },
  })
}

const BUILDERS: Readonly<Record<string, Builder>> = {
  db,
  files,
  sample,
  data,
  files_write: filesWrite,
  network,
  run,
}

/** The namespace `kettu.use(cap)` gives the page, or null for a capability it does not know. */
export function capabilityNamespace(
  cap: string,
  ops: readonly string[],
  transport: CapabilityTransport,
): object | null {
  if (cap === CONTENT_CAPABILITY) return contentNamespace(ops, transport)
  const build = Object.hasOwn(BUILDERS, cap) ? BUILDERS[cap] : undefined
  return build ? build(new Set(ops), transport) : null
}
