// What a kept agent wrote since it last had nothing to do, so a host that comes back can go through
// its work again from there. Running through it twice gives the same thread, since entries are named
// after the agent's own messages.

export interface SpoolLine {
  line: string
  at: number
  /** A host has had it. */
  seen: boolean
}

type Json = Record<string, unknown>

interface Stored {
  line: string | null
  at: number
  seen: boolean
  bytes: number
  /** What it says is needed for as long as background work runs. */
  task: boolean
  /** A streamed piece of a block, which later pieces of the same block join. */
  delta: { message: Json; key: string; field: string; parts: string[] } | null
}

const DELTA_FIELDS: Record<string, string> = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  input_json_delta: 'partial_json',
}

function record(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null
}

/** The block a streamed piece belongs to and where its text is; null when it is no such piece. */
function deltaOf(message: Json): { key: string; field: string; text: string } | null {
  if (message.type !== 'stream_event') return null
  const event = record(message.event)
  if (event?.type !== 'content_block_delta') return null
  const delta = record(event.delta)
  const field = typeof delta?.type === 'string' ? DELTA_FIELDS[delta.type] : undefined
  const text = field ? delta?.[field] : undefined
  if (!field || typeof text !== 'string') return null
  const lane = message.agent_id ?? message.parent_tool_use_id ?? ''
  return { key: `${String(lane)}:${String(event.index)}:${field}`, field, text }
}

export class Spool {
  private items: Stored[] = []
  private size = 0
  /** How much there was when the agent last had nothing to do, and when that was. */
  private quiet: { count: number; at: number } | null = null

  get bytes(): number {
    return this.size
  }

  get empty(): boolean {
    return this.items.length === 0
  }

  push(line: string, message: Json, at: number, seen: boolean): void {
    const delta = deltaOf(message)
    const last = this.quiet?.count === this.items.length ? undefined : this.items.at(-1)
    if (delta && last?.delta?.key === delta.key && last.seen === seen) {
      last.delta.parts.push(delta.text)
      last.line = null
      last.bytes += delta.text.length
      this.size += delta.text.length
      return
    }
    this.items.push({
      line,
      at,
      seen,
      bytes: line.length,
      task:
        (message.type === 'system' && /^(?:background_)?task/.test(String(message.subtype))) ||
        typeof message.parent_tool_use_id === 'string' ||
        typeof message.agent_id === 'string',
      delta: delta ? { message, key: delta.key, field: delta.field, parts: [delta.text] } : null,
    })
    this.size += line.length
  }

  lines(): SpoolLine[] {
    return this.items.map((item) => ({ line: textOf(item), at: item.at, seen: item.seen }))
  }

  markSeen(): void {
    for (const item of this.items) item.seen = true
  }

  /** The agent has nothing to do for now. */
  rest(at: number): void {
    this.quiet = { count: this.items.length, at }
  }

  /**
   * Drops what came before the agent last had nothing to do, once that was `before`; with
   * background work left, all but what tells of that work.
   */
  settle(tasksLeft: boolean, before: number): void {
    const { quiet } = this
    if (!quiet || quiet.at > before) return
    this.quiet = null
    this.items = this.items.filter(
      (item, index) => index >= quiet.count || !item.seen || (tasksLeft && item.task),
    )
    this.size = this.items.reduce((sum, item) => sum + item.bytes, 0)
  }

  /** Drops the oldest lines a host has had until at most `max` bytes are left. */
  trim(max: number): void {
    let from = 0
    while (this.size > max && from < this.items.length && this.items[from]!.seen) {
      this.size -= this.items[from]!.bytes
      from++
    }
    if (from === 0) return
    this.items = this.items.slice(from)
    if (this.quiet) this.quiet.count = Math.max(0, this.quiet.count - from)
  }
}

function textOf(item: Stored): string {
  if (item.line !== null || !item.delta) return item.line ?? ''
  const { message, field, parts } = item.delta
  const event = message.event as Json
  const delta = { ...(event.delta as Json), [field]: parts.join('') }
  item.line = JSON.stringify({ ...message, event: { ...event, delta } })
  return item.line
}
