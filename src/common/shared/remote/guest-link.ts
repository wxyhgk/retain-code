// A guest's side of a share: the handshake with an invitation's link and password, the requests
// the host answers, and coming back after the connection drops for as long as the share lasts.

import { GUEST_PROTOCOL, parseGuestClosing, type GuestProblem, type GuestWelcome } from '../guest'
import { PortRequestError, isPortError } from '../port-rpc'
import { startDeviceChannel, type DeviceChannel } from './device-channel'
import { DEVICE_KEEPALIVE, Keepalive, keepaliveMessage } from './keepalive'
import { BYTES_PER_FRAME } from './channel'
import { findPlaces, isBinary, withoutBinary } from './places'
import type { KeyPair } from './primitives'
import {
  guestFrame,
  parseGuestRights,
  parseRefusal,
  sharePrologue,
  type GuestRefusal,
  type SharePayload,
} from './share'
import type { Transport } from './transport'

/** The host turned the guest away, before or after the handshake. */
export class GuestRefused extends Error {
  constructor(readonly reason: GuestRefusal) {
    super(`The host refused the guest: ${reason}`)
  }
}

/** Marks the guest's first message, and reads a refusal in place of the host's first answer. */
function markedTransport(
  transport: Transport,
  inviteId: Uint8Array,
  refused: (reason: GuestRefusal) => void,
): Transport {
  let sent = false
  let answered = false
  return {
    ...transport,
    send: (message) => {
      transport.send(sent ? message : guestFrame(inviteId, message))
      sent = true
    },
    onMessage: (listener) =>
      transport.onMessage((message) => {
        const reason = answered ? null : parseRefusal(message)
        answered = true
        if (reason === null) return listener(message)
        refused(reason)
        transport.close()
      }),
  }
}

/** The channel of one connection; rejects with GuestRefused when the host says why not. */
export async function openGuestChannel(options: {
  transport: Transport
  payload: SharePayload
  psk: Uint8Array
  key: KeyPair
  name: string
  agent?: boolean
}): Promise<DeviceChannel> {
  const { transport, payload, psk, key, name, agent } = options
  let reason: GuestRefusal | null = null
  const { opened } = await startDeviceChannel({
    transport: markedTransport(transport, payload.inviteId, (why) => (reason = why)),
    hostKey: payload.host.hostKey,
    key,
    psk,
    prologue: sharePrologue(payload.inviteId),
    hello: { type: 'join', protocol: GUEST_PROTOCOL, name, ...(agent ? { agent: true } : {}) },
  })
  try {
    return await opened
  } catch (error) {
    throw reason ? new GuestRefused(reason) : error
  }
}

export type GuestLinkState =
  | { state: 'connecting' }
  | { state: 'open'; welcome: GuestWelcome }
  /** It was open and is not now; it tries again on its own. */
  | { state: 'reconnecting' }
  /** For good: the page goes back to the invitation. */
  | { state: 'ended'; problem: GuestProblem }

export interface GuestLinkOptions {
  dial(): Promise<Transport>
  payload: SharePayload
  psk: Uint8Array
  key: KeyPair
  name: string
  /** Joins as a coding agent, which the owner sees and which gets fewer rights. */
  agent?: boolean
  changed(state: GuestLinkState): void
  event(event: unknown): void
  /** Milliseconds before each try after a drop, the last one repeated. */
  delays?: readonly number[]
  /** Milliseconds the host has to let the guest in, when not the usual ones. */
  openWithinMs?: number
}

const RETRY_DELAYS_MS = [300, 1000, 2000, 5000, 10_000] as const
/** Tries of the first connection before the page says the computer cannot be reached. */
const FIRST_TRIES = 2
/** How long the host has to answer the handshake and to welcome the guest. */
const OPEN_TIMEOUT_MS = 20_000

/** Bytes that may wait to leave before an upload waits for them. */
const HIGH_WATER = 256 * 1024

/** Requests on their way at once, below what the host takes; the rest wait their turn. */
const MAX_RUNNING = 48

interface Waiting {
  resolve(value: unknown): void
  reject(error: unknown): void
}

/** The bytes a result names by their stream, as they come. */
interface Download extends Waiting {
  chunks: Uint8Array[]
  size: number
}

export class GuestLink {
  private channel: DeviceChannel | null = null
  private keepalive: Keepalive | null = null
  private readonly waiting = new Map<number, Waiting>()
  private readonly downloads = new Map<number, Download>()
  /** Requests that wait until fewer are on their way. */
  private readonly queued: (() => void)[] = []
  private nextId = 1
  private nextUpload = 1
  /** The uploads so far: one goes after another, since the host takes few at once. */
  private uploading: Promise<unknown> = Promise.resolve()
  private wasOpen = false
  private failures = 0
  private closed = false
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Gives a connection up that brings no welcome. */
  private opening: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: GuestLinkOptions) {
    options.changed({ state: 'connecting' })
    void this.connect()
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.waiting.size >= MAX_RUNNING) {
      await new Promise<void>((resolve) => this.queued.push(resolve))
    }
    const { channel } = this
    if (!channel || !this.keepalive) {
      throw new PortRequestError({ code: 'unavailable', message: 'Not connected' })
    }
    const bytes = findPlaces({ params }, 'params', isBinary).length > 0
    const sent = bytes ? await this.withUploads(channel, params) : params
    signal?.throwIfAborted()
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
      channel.send({ type: 'request', id, method, params: sent }).catch(reject)
    })
  }

  /** A copy of `params` with each binary value sent ahead and named in its place. */
  private withUploads(channel: DeviceChannel, params: unknown): Promise<unknown> {
    const sent = this.uploading.then(() =>
      withoutBinary(params, async (bytes) => ({ $stream: await this.upload(channel, bytes) })),
    )
    this.uploading = sent.catch(() => {})
    return sent
  }

  private async upload(channel: DeviceChannel, bytes: Uint8Array): Promise<number> {
    const stream = this.nextUpload
    this.nextUpload += 2
    const check = (): void => {
      if (this.channel === channel) return
      throw new PortRequestError({ code: 'unavailable', message: 'The connection dropped' })
    }
    check()
    await channel.send({ type: 'stream.open', stream, size: bytes.length })
    for (let offset = 0; offset < bytes.length; offset += BYTES_PER_FRAME) {
      await channel.sendBytes(stream, bytes.subarray(offset, offset + BYTES_PER_FRAME))
      if (channel.buffered() > HIGH_WATER) await channel.drained()
      check()
    }
    await channel.send({ type: 'stream.end', stream })
    return stream
  }

  /** Reads now whether the connection still answers, as when the page comes to the front. */
  wake(): void {
    if (this.closed) return
    if (this.channel) this.keepalive?.pingNow()
    else if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
      void this.connect()
    }
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    this.drop()
  }

  private async connect(): Promise<void> {
    let transport: Transport | null = null
    clearTimeout(this.opening)
    const { openWithinMs = OPEN_TIMEOUT_MS } = this.options
    this.opening = setTimeout(() => transport?.close(), openWithinMs)
    try {
      transport = await this.options.dial()
      if (this.closed) return transport.close()
      const channel = await openGuestChannel({ ...this.options, transport })
      if (this.closed) return channel.close()
      this.channel = channel
      channel.onBytes((stream, data) => this.receiveBytes(channel, stream, data))
      channel.onMessage((value) => this.receive(channel, value))
      void channel.closed.then(() => {
        if (this.channel === channel) this.retry()
      })
    } catch (error) {
      transport?.close()
      if (error instanceof GuestRefused && error.reason !== 'invalid') this.end(error.reason)
      else this.retry()
    }
  }

  private receive(channel: DeviceChannel, value: unknown): void {
    if (this.channel !== channel) return
    this.keepalive?.heard()
    const keepalive = keepaliveMessage(value)
    if (keepalive === 'ping') return void channel.send({ type: 'pong' }).catch(() => {})
    if (keepalive) return
    const closing = parseGuestClosing(value)
    if (closing) {
      if (closing.reason === 'removed' || closing.reason === 'ended') this.end(closing.reason)
      else this.retry()
      return
    }
    const message = (value ?? {}) as Record<string, unknown>
    switch (message.type) {
      case 'welcome': {
        const rights = parseGuestRights(message.rights)
        const { id, name, host } = message as Partial<GuestWelcome>
        if (!rights || typeof name !== 'string' || !id || !host) return this.end('invalid')
        clearTimeout(this.opening)
        this.wasOpen = true
        this.failures = 0
        this.keepalive = new Keepalive({
          ...DEVICE_KEEPALIVE,
          ping: () => void channel.send({ type: 'ping' }).catch(() => {}),
          silent: () => channel.close(),
        })
        const kind = message.kind === 'project' ? 'project' : 'session'
        this.options.changed({
          state: 'open',
          welcome: { type: 'welcome', id, name, rights, kind, host },
        })
        return
      }
      case 'event':
        return this.options.event(message.event)
      case 'response':
      case 'error': {
        const asked = this.waiting.get(message.id as number)
        if (!asked) return
        this.waiting.delete(message.id as number)
        this.queued.shift()?.()
        if (message.type === 'response') {
          this.withBytes(message.result).then(asked.resolve, asked.reject)
        } else {
          const { error } = message
          asked.reject(
            new PortRequestError(
              isPortError(error) ? error : { code: 'internal', message: 'The host failed' },
            ),
          )
        }
        return
      }
      case 'stream.end':
        return this.takeDownload(message.stream)?.resolve(null)
      case 'stream.cancel':
        this.takeDownload(message.stream)?.reject(
          new PortRequestError({ code: 'internal', message: 'The host gave up a download' }),
        )
    }
  }

  private receiveBytes(channel: DeviceChannel, stream: number, data: Uint8Array): void {
    if (this.channel !== channel) return
    this.keepalive?.heard()
    const download = this.downloads.get(stream)
    if (!download) return
    download.chunks.push(data.slice())
    download.size += data.length
  }

  private takeDownload(stream: unknown): Download | undefined {
    const download = this.downloads.get(stream as number)
    this.downloads.delete(stream as number)
    return download
  }

  /** The result with each stream it names replaced by that stream's bytes, once they all came. */
  private async withBytes(result: unknown): Promise<unknown> {
    const holder = { result }
    await Promise.all(
      findPlaces(holder, 'result', isStreamRef).map(async ({ holder: at, key }) => {
        const { $stream } = at[key] as { $stream: number }
        at[key] = await new Promise((resolve, reject) => {
          const download: Download = {
            chunks: [],
            size: 0,
            resolve: () => resolve(joined(download)),
            reject,
          }
          this.downloads.set($stream, download)
        })
      }),
    )
    return holder.result
  }

  private retry(): void {
    this.drop()
    if (this.closed) return
    this.failures++
    if (!this.wasOpen && this.failures > FIRST_TRIES) return this.end('unreachable')
    if (this.wasOpen) this.options.changed({ state: 'reconnecting' })
    const delays = this.options.delays ?? RETRY_DELAYS_MS
    clearTimeout(this.timer)
    this.timer = setTimeout(
      () => void this.connect(),
      delays[Math.min(this.failures, delays.length) - 1],
    )
  }

  private end(problem: GuestProblem): void {
    if (this.closed) return
    this.close()
    this.options.changed({ state: 'ended', problem })
  }

  private drop(): void {
    const { channel } = this
    clearTimeout(this.opening)
    this.channel = null
    this.keepalive?.stop()
    this.keepalive = null
    channel?.close()
    const lost = new PortRequestError({ code: 'unavailable', message: 'The connection dropped' })
    for (const asked of [...this.waiting.values(), ...this.downloads.values()]) asked.reject(lost)
    this.waiting.clear()
    this.downloads.clear()
    for (const go of this.queued.splice(0)) go()
  }
}

function isStreamRef(value: unknown): boolean {
  return typeof (value as { $stream?: unknown } | null)?.$stream === 'number'
}

function joined({ chunks, size }: Download): ArrayBuffer {
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out.buffer
}
