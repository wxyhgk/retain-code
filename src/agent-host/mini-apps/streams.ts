// What an app's page gets in pieces: a long answer, a WebSocket's messages, the changes of an app.
// The client pulls them over its own connection, which alone can: a stream belongs to the port
// that opened it and ends with it, or once nobody pulls.

import { randomBytes } from 'node:crypto'
import {
  APP_NEXT_WAIT_MS,
  APP_PAGE_LIMITS,
  APP_STREAM_IDLE_MS,
  type AppPart,
} from '@shared/app-pages'
import { HostError } from '../errors'

export interface FeedSource {
  /** The client went, or the stream was closed: what feeds it ends. */
  close(): void
  /** Too much waits to be pulled; `resume` follows once it has been. */
  pause?(): void
  resume?(): void
}

/** What waits for one stream's client, at most about `APP_PAGE_LIMITS.message` of it. */
export class Feed {
  private readonly chunks: Buffer[] = []
  private readonly items: { part: AppPart; size: number }[] = []
  private size = 0
  private paused = false
  private end: AppPart | null = null
  private wake: (() => void) | null = null
  source: FeedSource | null = null

  get ended(): boolean {
    return this.end !== null && this.chunks.length === 0 && this.items.length === 0
  }

  bytes(chunk: Buffer): void {
    if (this.end || chunk.length === 0) return
    this.chunks.push(chunk)
    this.added(chunk.length, APP_PAGE_LIMITS.part)
  }

  item(part: AppPart, size = 0): void {
    if (this.end) return
    this.items.push({ part, size })
    this.added(size, APP_PAGE_LIMITS.message)
  }

  finish(end: AppPart = {}): void {
    if (this.end) return
    this.end = { ...end, done: true }
    this.woken()
  }

  /** What has come, once something has or after `waitMs`, up to one part's size. */
  async take(waitMs: number, lingerMs = 0): Promise<AppPart> {
    if (!this.has()) await this.wait(waitMs)
    // A short answer often ends just after its first bytes, which saves the client a round trip.
    if (lingerMs > 0 && !this.end && this.size < APP_PAGE_LIMITS.part) {
      const until = Date.now() + lingerMs
      while (!this.end && this.size < APP_PAGE_LIMITS.part && Date.now() < until) {
        await this.wait(until - Date.now())
      }
    }
    const part: AppPart = {}
    if (this.chunks.length > 0) {
      let taken = 0
      const chunks: Buffer[] = []
      while (this.chunks.length > 0 && taken < APP_PAGE_LIMITS.part) {
        const chunk = this.chunks.shift()!
        const room = APP_PAGE_LIMITS.part - taken
        if (chunk.length > room) this.chunks.unshift(chunk.subarray(room))
        chunks.push(chunk.subarray(0, room))
        taken += Math.min(chunk.length, room)
      }
      this.size -= taken
      part.bytes = arrayBuffer(Buffer.concat(chunks))
    }
    let taken = 0
    while (this.items.length > 0 && taken < APP_PAGE_LIMITS.message) {
      const { part: item, size } = this.items.shift()!
      taken += size
      if (item.messages) (part.messages ??= []).push(...item.messages)
      if (item.changes) (part.changes ??= []).push(...item.changes)
    }
    this.size -= taken
    if (this.paused && this.size < APP_PAGE_LIMITS.part) {
      this.paused = false
      this.source?.resume?.()
    }
    return this.ended ? { ...part, ...this.end } : part
  }

  private has(): boolean {
    return this.chunks.length > 0 || this.items.length > 0 || this.end !== null
  }

  private added(size: number, limit: number): void {
    this.size += size
    if (!this.paused && this.size >= limit) {
      this.paused = true
      this.source?.pause?.()
    }
    this.woken()
  }

  private woken(): void {
    this.wake?.()
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.wake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.wake = done
    })
  }
}

export function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

interface Open {
  portId: string
  appId: string
  feed: Feed
  taking: boolean
  idle: ReturnType<typeof setTimeout> | null
}

export class AppStreams {
  private readonly open = new Map<string, Open>()

  constructor(
    private readonly waitMs = APP_NEXT_WAIT_MS,
    private readonly idleMs = APP_STREAM_IDLE_MS,
  ) {}

  add(portId: string, appId: string, feed: Feed): string {
    let held = 0
    for (const stream of this.open.values()) if (stream.portId === portId) held++
    if (held >= APP_PAGE_LIMITS.streams) {
      feed.source?.close()
      throw new HostError('busy', 'Too many streams of apps are open')
    }
    const id = randomBytes(16).toString('hex')
    const stream: Open = { portId, appId, feed, taking: false, idle: null }
    this.open.set(id, stream)
    this.rest(id, stream)
    return id
  }

  feed(portId: string, id: string): Feed {
    return this.find(portId, id).feed
  }

  async next(portId: string, id: string): Promise<AppPart> {
    const stream = this.find(portId, id)
    if (stream.taking) throw new HostError('invalid_params', 'The stream is being read already')
    stream.taking = true
    if (stream.idle) clearTimeout(stream.idle)
    const part = await stream.feed.take(this.waitMs)
    stream.taking = false
    if (part.done) this.open.delete(id)
    else if (this.open.get(id) === stream) this.rest(id, stream)
    return part
  }

  close(portId: string, id: string): void {
    const stream = this.open.get(id)
    if (stream?.portId === portId) this.drop(id, stream)
  }

  portClosed(portId: string): void {
    for (const [id, stream] of [...this.open]) if (stream.portId === portId) this.drop(id, stream)
  }

  /** Ends every stream of an app, or of all. */
  endApp(appId: string | null): void {
    for (const [id, stream] of [...this.open]) {
      if (appId === null || stream.appId === appId) this.drop(id, stream)
    }
  }

  private find(portId: string, id: string): Open {
    const stream = this.open.get(id)
    if (!stream || stream.portId !== portId) throw new HostError('not_found', 'The stream ended')
    return stream
  }

  private rest(id: string, stream: Open): void {
    stream.idle = setTimeout(() => this.drop(id, stream), this.idleMs)
    stream.idle.unref?.()
  }

  private drop(id: string, stream: Open): void {
    if (stream.idle) clearTimeout(stream.idle)
    this.open.delete(id)
    stream.feed.source?.close()
    stream.feed.finish({ failed: true })
  }
}
