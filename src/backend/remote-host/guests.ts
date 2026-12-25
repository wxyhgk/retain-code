// The connections of guests: people who opened an invitation link. None of them ever reaches the
// part of the host that serves paired devices. A guest's first frame names an invitation, its
// handshake proves the password, and then its requests go to a port of the agent host made for
// that guest alone, after a check here of what they may ask.

import type { AdminAnswer } from '@shared/host-control'
import {
  GUEST_PROTOCOL,
  guestMayAsk,
  isGuestLookMethod,
  type GuestClosing,
  type GuestEnd,
  type GuestWelcome,
} from '@shared/guest'
import type { MediaAuthorization } from '@shared/media'
import type { Platform } from '@shared/platform'
import type { PortChannel } from '@shared/port-channel'
import { isPortError, type PortError } from '@shared/port-rpc'
import { Channel, type ChannelMessage } from '@shared/remote/channel'
import { HOST_KEEPALIVE, Keepalive, keepaliveMessage } from '@shared/remote/keepalive'
import type { HostAdminMethod } from '@shared/remote/host-admin'
import { Handshake, type TransportCiphers } from '@shared/remote/noise'
import { bytesOf, findPlaces, isBinary } from '@shared/remote/places'
import type { KeyPair } from '@shared/remote/primitives'
import {
  normalizeGuestName,
  parseGuestFrame,
  refusalFrame,
  sameRights,
  sharePrologue,
  type GuestRefusal,
  type GuestRights,
  type PortGuest,
} from '@shared/remote/share'
import { isUploadRef, type MediaReadResult } from '@shared/remote/streams'
import type { Transport } from '@shared/remote/transport'
import type { LogFn } from '../agent-host/storage'
import { bytesSource, Downloads, fileSource } from './downloads'
import { mediaRange, openMedia } from './media-files'
import type { InviteTry, ShareStore } from './shares'
import { UploadCounts, UploadError, Uploads } from './uploads'

const HELLO_TIMEOUT_MS = 10_000
/** Connections one guest may have, as one for each tab they opened it in. */
const MAX_PER_GUEST = 4
/** How long a guest's last word has to leave. */
const CLOSING_MS = 1000
/** Connections still proving their password, over all invitations. */
const MAX_WAITING = 16
/** What may wait to leave for a guest before the connection is given up as too slow. */
const MAX_BUFFERED = 32 * 1024 * 1024
/** Requests a guest may have unanswered, of which their page keeps below. */
const MAX_RUNNING = 64

const CLOSED: PortError = { code: 'unavailable', message: 'The connection ended' }

export interface GuestDeskOptions {
  staticKey: KeyPair
  shares: ShareStore
  openAgentPort(guest: PortGuest): Promise<PortChannel | null>
  /** Answers what a guest may ask of the owner's app: how it looks. */
  look(guestId: string, method: HostAdminMethod, params: unknown): Promise<AdminAnswer>
  host: { platform: Platform; version: string }
  /** The folder what guests send is assembled in. */
  uploads: string
  /** Who is connected changed. */
  changed(): void
  log: LogFn
  helloTimeoutMs?: number
}

/** Every guest's connection, and what the owner does to them. */
export class GuestDesk {
  private readonly waiting = new Set<GuestConnection>()
  private readonly joined = new Set<GuestConnection>()
  /** Each guest's uploads on their way, over all their connections. */
  readonly uploads = new UploadCounts()
  private stopped = false

  constructor(readonly options: GuestDeskOptions) {}

  /** Whether a connection's first message is a guest's. */
  takes(message: Uint8Array): boolean {
    return parseGuestFrame(message) !== null
  }

  accept(transport: Transport, first: Uint8Array): void {
    if (this.stopped || this.waiting.size >= MAX_WAITING) return transport.close()
    const connection = new GuestConnection(this, transport)
    // Before its first message is read, which may end it at once.
    this.waiting.add(connection)
    void connection.answer(first)
  }

  online(guestId: string, shareId: string): boolean {
    return this.of(shareId, guestId).length > 0
  }

  /** Gives a guest other rights; they come back with them at once. */
  setRights(shareId: string, guestId: string, rights: GuestRights): boolean {
    if (!this.options.shares.setRights(shareId, guestId, rights)) return false
    for (const connection of this.of(shareId, guestId)) void connection.close('rights')
    return true
  }

  remove(shareId: string, guestId: string): boolean {
    if (!this.options.shares.remove(shareId, guestId)) return false
    for (const connection of this.of(shareId, guestId)) void connection.close('removed')
    return true
  }

  stopShare(shareId: string): boolean {
    if (!this.options.shares.stop(shareId)) return false
    for (const connection of this.of(shareId)) void connection.close('ended')
    return true
  }

  /**
   * Remote access ends, for guests as for devices; `ended` when what is shared ends with it.
   * Resolves once every guest was told.
   */
  async stop(reason: GuestEnd): Promise<void> {
    this.stopped = true
    const connections = [...this.waiting, ...this.joined]
    await Promise.all(connections.map((connection) => connection.close(reason)))
  }

  /** The connection may join: its guest is not on too many already. */
  join(connection: GuestConnection): boolean {
    const { guest } = connection
    if (!guest || this.stopped) return false
    if (this.of(guest.shareId, guest.id).length >= MAX_PER_GUEST) return false
    this.waiting.delete(connection)
    this.joined.add(connection)
    this.options.changed()
    return true
  }

  ended(connection: GuestConnection): void {
    this.waiting.delete(connection)
    if (this.joined.delete(connection)) this.options.changed()
  }

  private of(shareId: string, guestId?: string): GuestConnection[] {
    return [...this.joined].filter(
      ({ guest }) => guest?.shareId === shareId && (guestId === undefined || guest.id === guestId),
    )
  }
}

type GuestConnectionState = 'handshake' | 'join' | 'opening' | 'open' | 'closed'

class GuestConnection {
  guest: PortGuest | null = null
  private state: GuestConnectionState = 'handshake'
  private channel: Channel | null = null
  private port: PortChannel | null = null
  private attempt: InviteTry | null = null
  private publicKey: Uint8Array | null = null
  private keepalive: Keepalive | null = null
  private readonly running = new Set<number>()
  private downloads: Downloads | null = null
  /** Only of a guest who may write, for what goes with their messages. */
  private uploads: Uploads | null = null
  /** This host's own requests on the port, with negative ids, which no guest's may have. */
  private readonly asked = new Map<number, (answer: Record<string, unknown>) => void>()
  private lastAsked = 0
  private readonly timer: ReturnType<typeof setTimeout>

  constructor(
    private readonly desk: GuestDesk,
    private readonly transport: Transport,
  ) {
    this.timer = setTimeout(() => this.end(), desk.options.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
    transport.onClose(() => this.end())
    transport.onMessage((message) => {
      if (this.state === 'closed') return
      this.keepalive?.heard()
      // The guest writes nothing more until the host answered its first message.
      if (this.channel) void this.channel.receive(message)
      else this.end()
    })
  }

  /** Tells the guest why, then ends the connection. */
  async close(reason: GuestEnd): Promise<void> {
    if (this.state === 'closed') return
    const { channel } = this
    if (!channel) return this.end()
    // What they wrote and the owner has not let through goes with them.
    if (reason === 'removed' || reason === 'ended') {
      this.port?.send({ type: 'notify', method: 'guest.out' })
    }
    // Nothing they ask from now on counts, even while the word is on its way.
    this.leave()
    const closing: GuestClosing = { type: 'closing', reason }
    await channel.send({ kind: 'json', value: closing }).catch(() => {})
    // The process may end right after, so the word must have left, unless they read too slowly.
    let timer: NodeJS.Timeout | undefined
    const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSING_MS)))
    await Promise.race([this.transport.drained(), waited])
    clearTimeout(timer)
    this.transport.close()
  }

  private refuse(reason: GuestRefusal): void {
    if (this.state === 'closed') return
    this.transport.send(refusalFrame(reason))
    this.end()
  }

  async answer(first: Uint8Array): Promise<void> {
    const { shares, staticKey, log } = this.desk.options
    const frame = parseGuestFrame(first)
    const attempt = frame && shares.find(frame.inviteId)
    if (!frame || !attempt) return this.refuse('ended')
    let refused: GuestRefusal | null = null
    let publicKey: Uint8Array | null = null
    let reply: Uint8Array
    let ciphers: TransportCiphers
    try {
      const responder = await Handshake.create({
        pattern: 'IKpsk1',
        role: 'responder',
        staticKey,
        psk: attempt.key,
        prologue: sharePrologue(frame.inviteId),
        accept: (key) => {
          refused = shares.mayTry(attempt, key)
          if (refused) return false
          publicKey = key
          return true
        },
      })
      await responder.readMessage(frame.message)
      if (publicKey) shares.passed(attempt, publicKey)
      reply = await responder.writeMessage()
      ciphers = await responder.split()
    } catch {
      // A key read and no refusal: all that was wrong is the password.
      if (publicKey && !refused) log('info', 'A guest had the wrong password')
      return this.refuse(refused ?? (publicKey ? 'password' : 'invalid'))
    }
    if (this.isClosed()) return
    this.attempt = attempt
    this.publicKey = publicKey
    this.channel = new Channel(ciphers, {
      write: (data) => this.transport.send(data),
      message: (message) => this.receive(message),
      end: () => this.end(),
    })
    this.downloads = new Downloads({
      channel: this.channel,
      transport: this.transport,
      send: (message) => this.send(message),
      failed: (reason) => log('warn', `A download of a guest ended: ${reason}`),
    })
    this.state = 'join'
    this.transport.send(reply)
  }

  private receive(message: ChannelMessage): void {
    if (message.kind === 'bytes') {
      return this.uploads ? this.uploads.bytes(message.stream, message.data) : this.end()
    }
    if (this.state === 'join') return void this.join(message.value)
    if (this.state !== 'open') return this.end()
    const keepalive = keepaliveMessage(message.value)
    if (keepalive === 'ping') this.send({ type: 'pong' })
    if (keepalive === null) this.ask(message.value)
  }

  private async join(value: unknown): Promise<void> {
    const { type, protocol, name, agent } = (value ?? {}) as Record<string, unknown>
    const named = normalizeGuestName(name)
    if (type !== 'join' || protocol !== GUEST_PROTOCOL || !named) return this.end()
    this.state = 'opening'
    clearTimeout(this.timer)
    const { shares, openAgentPort } = this.desk.options
    const guest = shares.admit(this.attempt!, this.publicKey!, named, agent === true)
    if (!guest) return void this.close('ended')
    this.guest = guest
    if (!this.desk.join(this)) return void this.close('restart')
    const port = await openAgentPort(guest).catch(() => null)
    // Removed, or given other rights, while the port opened.
    const now = shares.current(guest.shareId, guest.id)
    const same = now !== null && sameRights(now.rights, guest.rights)
    if (this.isClosed() || !port || !same) {
      port?.close()
      return void this.close('restart')
    }
    this.port = port
    port.onMessage((message) => this.answered(message))
    port.onClose(() => void this.close('restart'))
    this.state = 'open'
    if (guest.rights.send) {
      this.uploads = new Uploads({
        folder: this.desk.options.uploads,
        deviceId: guest.id,
        counts: this.desk.uploads,
        transport: this.transport,
        cancelled: (stream, { code, message }) =>
          this.send({ type: 'stream.cancel', stream, error: { code, message } }),
      })
    }
    this.keepalive = new Keepalive({
      ...HOST_KEEPALIVE,
      ping: () => this.send({ type: 'ping' }),
      silent: () => this.end(),
    })
    const welcome: GuestWelcome = {
      type: 'welcome',
      id: guest.id,
      name: guest.name,
      rights: guest.rights,
      kind: guest.target.kind,
      host: this.desk.options.host,
    }
    this.send(welcome)
  }

  /** Passes a request on when it is one this guest may make; anything else is answered here. */
  private ask(value: unknown): void {
    const { type, id, method, params, stream, size } = (value ?? {}) as Record<string, unknown>
    if (type === 'stream.cancel') return this.downloads!.cancel(stream as number)
    if (type === 'stream.open') {
      if (!this.uploads?.open(stream, size)) this.end()
      return
    }
    if (type === 'stream.end') return this.uploads?.end(stream as number)
    if (type !== 'request' || !Number.isSafeInteger(id) || (id as number) < 0) return this.end()
    const refuse = (error: PortError): void => this.send({ type: 'error', id, error })
    const own = method === 'media.read' || isGuestLookMethod(method)
    if (!own && !guestMayAsk(method, this.guest!)) {
      return refuse({ code: 'forbidden', message: 'Not something this guest may ask' })
    }
    if (this.running.size >= MAX_RUNNING || this.running.has(id as number)) {
      return refuse({ code: 'busy', message: 'Too many requests at once' })
    }
    this.running.add(id as number)
    if (!own) return void this.pass(id as number, method as string, params)
    const answer = method === 'media.read' ? this.readMedia(params) : this.look(method, params)
    void answer
      .catch((error: unknown) => ({
        error: isPortError(error) ? error : { code: 'internal', message: 'The request failed' },
      }))
      .then((said) => {
        this.running.delete(id as number)
        const { start, ...answered } = said as { start?: number; error?: unknown }
        this.send({ type: answered.error ? 'error' : 'response', id, ...answered })
        if (start !== undefined) this.downloads?.start(start)
      })
  }

  /** Passes a request on, with the bytes of the uploads it names in their places. */
  private async pass(id: number, method: string, params: unknown): Promise<void> {
    const request = { type: 'request', id, method, params }
    const named = this.uploads ? findPlaces(request, 'params', isUploadRef) : []
    try {
      // Each is claimed at once, so one named twice fails here.
      const bytes = named.map(({ holder, key }) =>
        this.uploads!.claim((holder[key] as { $stream: unknown }).$stream),
      )
      const all = named.length > 0 ? await Promise.all(bytes) : []
      named.forEach(({ holder, key }, index) => (holder[key] = all[index]))
      this.port?.send(request)
    } catch (error) {
      this.running.delete(id)
      const { code, message } =
        error instanceof UploadError
          ? error.error
          : { code: 'internal', message: 'The request failed' }
      this.send({ type: 'error', id, error: { code, message } })
    }
  }

  private async look(method: HostAdminMethod, params: unknown): Promise<object> {
    const answer = await this.desk.options.look(this.guest!.id, method, params)
    if (!('error' in answer)) return answer
    const { code, message } = answer.error
    return { error: { code, message } }
  }

  /**
   * A part of a file the messages show or the guest opened, which the agent host checks as it
   * checks a device's; the guest never hears where it is.
   */
  private async readMedia(params: unknown): Promise<object> {
    const range = mediaRange(params)
    if (typeof range === 'string') return { error: { code: 'invalid_params', message: range } }
    const { projectPath, path, sessionId, grantSessionId } = (params ?? {}) as Record<
      string,
      unknown
    >
    const allowed = (await this.askPort('media.authorize', {
      projectPath,
      path,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(grantSessionId === undefined ? {} : { grantSessionId }),
    })) as MediaAuthorization
    if (allowed.kind !== 'granted') return { result: { kind: allowed.kind } }
    const { path: real, ...media } = allowed.file
    const opened = await openMedia(real)
    if (!opened) return { result: { kind: 'not_found' } }
    const { handle, size, mtimeMs } = opened
    if (this.isClosed() || range.offset > size) {
      await handle.close()
      return { error: { code: 'invalid_params', message: 'offset is past the end of the file' } }
    }
    const length = Math.min(range.length ?? size, size - range.offset)
    const { stream } = this.downloads!.open(fileSource(handle, range.offset, length))
    const result: MediaReadResult = {
      kind: 'granted',
      media: { ...media, size, mtimeMs },
      offset: range.offset,
      length,
      bytes: { $stream: stream, size: length },
    }
    return { result, start: stream }
  }

  private askPort(method: string, params: object): Promise<unknown> {
    const { port } = this
    if (!port) return Promise.reject(new Error('The connection ended'))
    const id = --this.lastAsked
    return new Promise((resolve, reject) => {
      this.asked.set(id, ({ type, result, error }) =>
        type === 'response' ? resolve(result) : reject(error as Error),
      )
      port.send({ type: 'request', id, method, params })
    })
  }

  /** What the agent host answers, or tells of what it shares. */
  private answered(value: unknown): void {
    if (this.state !== 'open') return
    const message = (value ?? {}) as Record<string, unknown>
    const { type, id, event } = message
    if (typeof id === 'number' && id < 0) {
      this.asked.get(id)?.(message)
      this.asked.delete(id)
      return
    }
    if (typeof id === 'number') this.running.delete(id)
    if (type === 'event' && (event as { type?: unknown } | null)?.type === 'guest.gone') {
      this.desk.stopShare(this.guest!.shareId)
      return
    }
    const streams: number[] = []
    if (type === 'response') {
      for (const { holder, key } of findPlaces(message, 'result', isBinary)) {
        const bytes = bytesOf(holder[key] as ArrayBuffer)
        const { stream } = this.downloads!.open(bytesSource(bytes))
        holder[key] = { $stream: stream, size: bytes.length }
        streams.push(stream)
      }
    }
    this.send(message)
    for (const stream of streams) this.downloads!.start(stream)
  }

  private send(value: unknown): void {
    if (this.state === 'closed' || !this.channel) return
    if (this.transport.buffered() > MAX_BUFFERED) return void this.close('restart')
    this.channel.send({ kind: 'json', value }).catch(() => this.end())
  }

  // The state changes while a handshake or a port is awaited, which TypeScript does not see.
  private isClosed(): boolean {
    return this.state === 'closed'
  }

  private end(): void {
    if (this.state === 'closed') return
    this.leave()
    this.transport.close()
  }

  private leave(): void {
    this.state = 'closed'
    clearTimeout(this.timer)
    this.keepalive?.stop()
    this.downloads?.closeAll()
    this.uploads?.closeAll()
    for (const answer of this.asked.values()) answer({ type: 'error', error: CLOSED })
    this.asked.clear()
    const { port } = this
    this.port = null
    port?.close()
    this.desk.ended(this)
  }
}
