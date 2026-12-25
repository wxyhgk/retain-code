// A guest's side of a share: the handshake with an invitation's link and password, the requests
// the host answers, and coming back after the connection drops for as long as the share lasts.

import {
  GUEST_PROTOCOL,
  parseGuestClosing,
  type GuestEvent,
  type GuestMethod,
  type GuestParams,
  type GuestProblem,
  type GuestResult,
  type GuestWelcome,
} from '../guest'
import { PortRequestError, isPortError } from '../port-rpc'
import { startDeviceChannel, type DeviceChannel } from './device-channel'
import { DEVICE_KEEPALIVE, Keepalive, keepaliveMessage } from './keepalive'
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
}): Promise<DeviceChannel> {
  const { transport, payload, psk, key, name } = options
  let reason: GuestRefusal | null = null
  const { opened } = await startDeviceChannel({
    transport: markedTransport(transport, payload.inviteId, (why) => (reason = why)),
    hostKey: payload.host.hostKey,
    key,
    psk,
    prologue: sharePrologue(payload.inviteId),
    hello: { type: 'join', protocol: GUEST_PROTOCOL, name },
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
  changed(state: GuestLinkState): void
  event(event: GuestEvent): void
  /** Milliseconds before each try after a drop, the last one repeated. */
  delays?: readonly number[]
}

const RETRY_DELAYS_MS = [300, 1000, 2000, 5000, 10_000] as const
/** Tries of the first connection before the page says the computer cannot be reached. */
const FIRST_TRIES = 2
/** How long the host has to answer the handshake and to welcome the guest. */
const OPEN_TIMEOUT_MS = 20_000

interface Waiting {
  resolve(value: unknown): void
  reject(error: unknown): void
}

export class GuestLink {
  private channel: DeviceChannel | null = null
  private keepalive: Keepalive | null = null
  private readonly waiting = new Map<number, Waiting>()
  private nextId = 1
  private wasOpen = false
  private failures = 0
  private closed = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: GuestLinkOptions) {
    options.changed({ state: 'connecting' })
    void this.connect()
  }

  request<M extends GuestMethod>(method: M, params: GuestParams<M>): Promise<GuestResult<M>> {
    const { channel } = this
    if (!channel || !this.keepalive) {
      return Promise.reject(new PortRequestError({ code: 'unavailable', message: 'Not connected' }))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      channel.send({ type: 'request', id, method, params }).catch(reject)
    }) as Promise<GuestResult<M>>
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    this.drop()
  }

  private async connect(): Promise<void> {
    let transport: Transport | null = null
    const timeout = setTimeout(() => transport?.close(), OPEN_TIMEOUT_MS)
    try {
      transport = await this.options.dial()
      if (this.closed) return transport.close()
      const channel = await openGuestChannel({ ...this.options, transport })
      if (this.closed) return channel.close()
      this.channel = channel
      channel.onMessage((value) => this.receive(channel, value))
      void channel.closed.then(() => {
        clearTimeout(timeout)
        if (this.channel === channel) this.retry()
      })
    } catch (error) {
      clearTimeout(timeout)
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
        if (!rights || typeof message.name !== 'string') return this.end('invalid')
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
          welcome: { type: 'welcome', name: message.name, rights, kind },
        })
        return
      }
      case 'event':
        return this.options.event(message.event as GuestEvent)
      case 'response':
      case 'error': {
        const asked = this.waiting.get(message.id as number)
        if (!asked) return
        this.waiting.delete(message.id as number)
        if (message.type === 'response') asked.resolve(message.result)
        else {
          const { error } = message
          asked.reject(
            new PortRequestError(
              isPortError(error) ? error : { code: 'internal', message: 'The host failed' },
            ),
          )
        }
      }
    }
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
    this.channel = null
    this.keepalive?.stop()
    this.keepalive = null
    channel?.close()
    const lost = new PortRequestError({ code: 'unavailable', message: 'The connection dropped' })
    for (const asked of this.waiting.values()) asked.reject(lost)
    this.waiting.clear()
  }
}
