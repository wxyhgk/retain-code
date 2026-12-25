// The relay inside the account service, for a server that runs no relay program beside it or leaves
// that one the synced items and the webhooks alone, as it takes no guests: the part
// of the relay protocol one account's computers and browsers need, as `@shared/remote/relay` speaks
// it. It joins a device's socket to a host's and passes the channel's encrypted messages between
// them unread, and only for devices signed in to the host's account, or for guests with a pass the
// host gave out, who reach nothing but its door for guests. It knows the sign-ins, so one
// that ended is cut off at once instead of when its token lapses.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import {
  ACCEPT_TIMEOUT_MS,
  CONNECT_TIMEOUT_MS,
  decodeRelayBytes,
  GUESTS_FEATURE,
  HOSTS_FEATURE,
  hostsPath,
  MAX_DEVICE_CONNECTIONS,
  MAX_GUEST_CONNECTIONS,
  MAX_LISTED_HOSTS,
  MAX_RELAY_MESSAGE,
  newRelayToken,
  parseDeviceToRelay,
  parseHostToRelay,
  PING,
  pingPath,
  PONG,
  RELAY_CLOSE,
  RELAY_PROTOCOL,
  RELAY_TOKENS_FEATURE,
  relayHostId,
  relayInfoPath,
  SIGN_IN_TIMEOUT_MS,
  signInText,
  SYNC_FEATURE,
  TOKEN_GRACE_MS,
  verifyRelaySignature,
  type RelayCloseCode,
  type RelayHostProfile,
  type RelayListedHost,
} from '@shared/remote/relay'
import { guestPassHash, parseGuestFrame } from '@shared/remote/share'
import { bearer, sendJson } from './http'

/** The sign-in a relay or access token belongs to, and when the token lapses. */
export interface RelayCaller {
  accountId: string
  familyId: string
  expiresAt: number
}

export interface RelayHubOptions {
  /** Whose token this is; null for one that is not valid. */
  verify(token: string): RelayCaller | null
  /** Whether the sign-in has not ended. */
  alive(familyId: string): boolean
  now?: () => number
  /** What the server offers beside this relay under the same address, such as webhooks. */
  features?: readonly string[]
  /** How often sockets are pinged and the sign-ins behind them looked at. */
  sweepMs?: number
}

const SOCKET_PATH =
  /^\/v1\/hosts\/([a-z2-7]{26})(?:\/(connect)|\/accept\/([A-Za-z0-9_-]{16,128}))?$/
const SWEEP_MS = 30_000
/** Sockets that have not said who they are, so strangers cannot hold any number of them. */
const MAX_STRANGERS = 256
/** Bytes waiting for a slow reader before the other side is held back, and when it goes on. */
const HIGH_WATER = 4 * 1024 * 1024
const LOW_WATER = 1024 * 1024

interface Host {
  id: string
  socket: WebSocket
  caller: RelayCaller
  profile: RelayHostProfile | null
  /** The hashes of the passes its guests connect with. */
  guests: ReadonlySet<string>
}

interface Waiting {
  device: WebSocket
  hostId: string
  timer: NodeJS.Timeout
}

/** What the sweep knows of an open socket. */
interface Seen {
  answered: boolean
  /** The device's sign-in once it connected, or the host's for a guest; a host's is in `hosts`. */
  familyId: string | null
}

export class RelayHub {
  private readonly server = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_RELAY_MESSAGE,
    // The channel's messages are encrypted, so nothing is gained by deflating them.
    perMessageDeflate: false,
  })
  private readonly hosts = new Map<string, Host>()
  private readonly waiting = new Map<string, Waiting>()
  /** Both ends of every joined pair, each naming the other. */
  private readonly joined = new Map<WebSocket, WebSocket>()
  /** Devices waiting for or joined to each host. */
  private readonly devices = new Map<string, Set<WebSocket>>()
  /** The same for guests. */
  private readonly guests = new Map<string, Set<WebSocket>>()
  private readonly sockets = new Map<WebSocket, Seen>()
  private readonly strangers = new Set<WebSocket>()
  private readonly listeners = new Set<() => void>()
  private readonly now: () => number
  private readonly timer: NodeJS.Timeout

  constructor(private readonly options: RelayHubOptions) {
    this.now = options.now ?? Date.now
    this.timer = setInterval(() => this.ping(), options.sweepMs ?? SWEEP_MS)
    this.timer.unref()
  }

  /** Answers a request under `/v1` that is no socket. */
  answer(request: IncomingMessage, response: ServerResponse, pathname: string): void {
    if (request.method !== 'GET') return sendJson(response, 404, { error: 'not_found' })
    switch (pathname) {
      case relayInfoPath():
        return sendJson(response, 200, {
          relay: 'kettu',
          protocol: RELAY_PROTOCOL,
          regions: [],
          features: [
            HOSTS_FEATURE,
            RELAY_TOKENS_FEATURE,
            SYNC_FEATURE,
            GUESTS_FEATURE,
            ...(this.options.features ?? []),
          ],
        })
      case pingPath():
        response.writeHead(204, { 'cache-control': 'no-store' }).end()
        return
      case hostsPath(): {
        const caller = this.caller(bearer(request))
        if (!caller) return sendJson(response, 401, { error: 'unauthorized' })
        return sendJson(response, 200, { hosts: this.listed(caller.accountId) })
      }
      default:
        return sendJson(response, 404, { error: 'not_found' })
    }
  }

  /** Takes a WebSocket under `/v1`. */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const match = SOCKET_PATH.exec((request.url ?? '').split('?')[0]!)
    if (!match) return void socket.destroy()
    const [, id, connect, token] = match as unknown as [string, string, string?, string?]
    this.server.handleUpgrade(request, socket, head, (opened) => {
      this.sockets.set(opened, { answered: true, familyId: null })
      opened.on(
        'pong',
        () => this.sockets.get(opened) && (this.sockets.get(opened)!.answered = true),
      )
      // `close` follows, which is what cleans up.
      opened.on('error', () => {})
      opened.on('close', (code) => this.closed(opened, code))
      if (token) return this.accept(opened, id, token)
      if (this.strangers.size >= MAX_STRANGERS) return refuse(opened, RELAY_CLOSE.tooMany)
      this.strangers.add(opened)
      if (connect) return this.device(opened, id)
      this.host(opened, id, request.headers.host ?? '')
    })
  }

  /** Cuts off every socket whose sign-in ended, as one signed out from the account page. */
  sweep(): void {
    const { alive } = this.options
    for (const host of [...this.hosts.values()]) {
      const lapsed = host.caller.expiresAt + TOKEN_GRACE_MS < this.now()
      if (lapsed || !alive(host.caller.familyId)) refuse(host.socket, RELAY_CLOSE.unauthorized)
    }
    for (const [socket, { familyId }] of [...this.sockets]) {
      if (familyId !== null && !alive(familyId)) refuse(socket, RELAY_CLOSE.forbidden)
    }
  }

  /** Resolves true once a host of this sign-in is listed, or false after `ms`. */
  listedSoon(familyId: string, ms: number): Promise<boolean> {
    const isListed = (): boolean =>
      [...this.hosts.values()].some((host) => host.profile && host.caller.familyId === familyId)
    if (isListed()) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = (listed: boolean): void => {
        clearTimeout(timer)
        this.listeners.delete(look)
        resolve(listed)
      }
      const look = (): void => void (isListed() && done(true))
      const timer = setTimeout(() => done(false), ms)
      timer.unref()
      this.listeners.add(look)
    })
  }

  close(): void {
    clearInterval(this.timer)
    for (const { timer } of this.waiting.values()) clearTimeout(timer)
    for (const socket of this.sockets.keys()) socket.terminate()
    this.server.close()
  }

  /** Whose token this is, while the sign-in lasts. */
  caller(token: string | undefined): RelayCaller | null {
    const caller = token ? this.options.verify(token) : null
    return caller && this.options.alive(caller.familyId) ? caller : null
  }

  private listed(accountId: string): RelayListedHost[] {
    const listed: RelayListedHost[] = []
    for (const { id, caller, profile } of this.hosts.values()) {
      if (caller.accountId !== accountId || !profile) continue
      listed.push({ id, ...profile, clientId: caller.familyId })
    }
    return listed.slice(0, MAX_LISTED_HOSTS)
  }

  private host(socket: WebSocket, id: string, address: string): void {
    const nonce = newRelayToken()
    let host: Host | null = null
    let checking = false
    const timer = setTimeout(() => refuse(socket, RELAY_CLOSE.timeout), SIGN_IN_TIMEOUT_MS)
    socket.on('close', () => clearTimeout(timer))
    socket.on('message', (data, binary) => {
      const text = binary ? null : String(data)
      if (text === PING) return socket.send(PONG)
      const message = parseHostToRelay(text)
      if (!message) return refuse(socket, RELAY_CLOSE.malformed)
      if (message.type === 'profile') {
        if (!host) return refuse(socket, RELAY_CLOSE.malformed)
        host.profile = message.profile
        for (const listener of [...this.listeners]) listener()
        return
      }
      if (message.type === 'guests') {
        if (!host) return refuse(socket, RELAY_CLOSE.malformed)
        host.guests = new Set(message.passes)
        return
      }
      if (message.type === 'token') {
        if (!host) return refuse(socket, RELAY_CLOSE.malformed)
        const caller = this.caller(message.token)
        if (caller?.accountId !== host.caller.accountId) {
          return refuse(socket, RELAY_CLOSE.unauthorized)
        }
        host.caller = caller
        return
      }
      if (host || checking) return refuse(socket, RELAY_CLOSE.malformed)
      checking = true
      void this.signedIn(message, id, address, nonce).then((caller) => {
        if (socket.readyState !== socket.OPEN) return
        if (!caller) return refuse(socket, RELAY_CLOSE.unauthorized)
        clearTimeout(timer)
        this.strangers.delete(socket)
        const before = this.hosts.get(id)
        host = { id, socket, caller, profile: null, guests: new Set() }
        this.hosts.set(id, host)
        if (before) {
          before.socket.send(JSON.stringify({ type: 'replaced' }))
          refuse(before.socket, RELAY_CLOSE.replaced)
        }
        socket.send(JSON.stringify({ type: 'ready' }))
      })
    })
    socket.send(JSON.stringify({ type: 'challenge', nonce }))
  }

  /** Whose host signs in, or null when the key, the signature or the token is not right. */
  private async signedIn(
    message: { publicKey: string; signature: string; token: string },
    id: string,
    address: string,
    nonce: string,
  ): Promise<RelayCaller | null> {
    const publicKey = decodeRelayBytes(message.publicKey)!
    const signature = decodeRelayBytes(message.signature)!
    if ((await relayHostId(publicKey)) !== id) return null
    // The server has many addresses and knows none of them, so the host signs for the one it
    // dialed, which the request names; a proxy in front may have taken the TLS off.
    for (const scheme of ['http', 'https']) {
      const origin = URL.parse(`${scheme}://${address}`)?.origin
      if (!origin) continue
      if (await verifyRelaySignature(publicKey, signature, signInText(origin, id, nonce))) {
        return this.caller(message.token)
      }
    }
    return null
  }

  private device(socket: WebSocket, id: string): void {
    const timer = setTimeout(() => refuse(socket, RELAY_CLOSE.timeout), CONNECT_TIMEOUT_MS)
    /** Whether this is a guest that has not said anything to the host yet. */
    let unmarked = false
    socket.on('close', () => clearTimeout(timer))
    socket.on('message', (data, binary) => {
      const text = binary ? null : String(data)
      if (text === PING) return socket.send(PONG)
      const peer = this.joined.get(socket)
      if (peer) {
        // What a guest says first must be for the host's door for guests, never a device's sign-in.
        if (!binary || (unmarked && !parseGuestFrame(data as Buffer))) {
          return refuse(socket, RELAY_CLOSE.malformed)
        }
        unmarked = false
        return this.pass(socket, peer, data)
      }
      const message = parseDeviceToRelay(text)
      if (!message || !this.strangers.has(socket)) return refuse(socket, RELAY_CLOSE.malformed)
      clearTimeout(timer)
      this.strangers.delete(socket)
      const host = this.hosts.get(id)
      if (message.guest !== undefined) {
        // One refusal for a wrong pass and a host that is away, which says nothing of either.
        if (!host?.guests.has(guestPassHash(message.guest))) {
          return refuse(socket, RELAY_CLOSE.offline)
        }
        unmarked = true
        const { familyId } = host.caller
        return this.incoming(socket, host, this.guests, MAX_GUEST_CONNECTIONS, familyId)
      }
      const caller = this.caller(message.token)
      // Without a valid sign-in, nothing is said of which hosts there are.
      if (!caller) return refuse(socket, RELAY_CLOSE.forbidden)
      if (!host) return refuse(socket, RELAY_CLOSE.offline)
      if (caller.accountId !== host.caller.accountId) return refuse(socket, RELAY_CLOSE.forbidden)
      this.incoming(socket, host, this.devices, MAX_DEVICE_CONNECTIONS, caller.familyId)
    })
  }

  /** Asks the host to take a device or a guest, unless `max` of `kind` are with it already. */
  private incoming(
    socket: WebSocket,
    host: Host,
    kind: Map<string, Set<WebSocket>>,
    max: number,
    familyId: string,
  ): void {
    const { id } = host
    const others = kind.get(id) ?? new Set()
    if (others.size >= max) return refuse(socket, RELAY_CLOSE.tooMany)
    others.add(socket)
    kind.set(id, others)
    this.sockets.get(socket)!.familyId = familyId
    const token = newRelayToken()
    this.waiting.set(token, {
      device: socket,
      hostId: id,
      timer: setTimeout(() => {
        this.waiting.delete(token)
        refuse(socket, RELAY_CLOSE.offline)
      }, ACCEPT_TIMEOUT_MS),
    })
    host.socket.send(JSON.stringify({ type: 'incoming', token }))
  }

  /** The host's socket for one device, which the one-time token names. */
  private accept(socket: WebSocket, id: string, token: string): void {
    const waiting = this.waiting.get(token)
    if (!waiting || waiting.hostId !== id) return refuse(socket, RELAY_CLOSE.offline)
    this.waiting.delete(token)
    clearTimeout(waiting.timer)
    const { device } = waiting
    if (device.readyState !== device.OPEN) return refuse(socket, RELAY_CLOSE.offline)
    this.joined.set(device, socket)
    this.joined.set(socket, device)
    socket.on('message', (data, binary) => {
      if (binary) return this.pass(socket, device, data)
      if (String(data) === PING) return socket.send(PONG)
      refuse(socket, RELAY_CLOSE.malformed)
    })
    device.send(JSON.stringify({ type: 'joined' }))
  }

  /** Passes a message on unread, holding the sender back while the other side reads slowly. */
  private pass(from: WebSocket, to: WebSocket, data: RawData): void {
    if (to.readyState !== to.OPEN) return
    to.send(data as Buffer, { binary: true }, () => {
      if (from.isPaused && to.bufferedAmount < LOW_WATER) from.resume()
    })
    if (to.bufferedAmount > HIGH_WATER) from.pause()
  }

  /** Either end closing closes the other; a host going leaves its waiting devices offline. */
  private closed(socket: WebSocket, code: number): void {
    this.sockets.delete(socket)
    this.strangers.delete(socket)
    const peer = this.joined.get(socket)
    if (peer) {
      this.joined.delete(socket)
      this.joined.delete(peer)
      // A paused socket would not read the answer to the close.
      peer.resume()
      peer.close(code === RELAY_CLOSE.tooBig || (code >= 4000 && code < 5000) ? code : 1000)
    }
    for (const kind of [this.devices, this.guests]) {
      for (const [id, sockets] of kind) {
        if (sockets.delete(socket) && sockets.size === 0) kind.delete(id)
      }
    }
    const gone = [...this.hosts.values()].find((host) => host.socket === socket)
    if (gone) this.hosts.delete(gone.id)
    for (const [token, waiting] of this.waiting) {
      if (waiting.device !== socket && waiting.hostId !== gone?.id) continue
      clearTimeout(waiting.timer)
      this.waiting.delete(token)
      if (waiting.device !== socket) refuse(waiting.device, RELAY_CLOSE.offline)
    }
  }

  /** Ends the sockets whose other side went without saying so, then looks at the sign-ins. */
  private ping(): void {
    for (const [socket, seen] of [...this.sockets]) {
      // A socket held back for a slow reader reads no pong either.
      if (!seen.answered && !socket.isPaused) {
        socket.terminate()
        continue
      }
      seen.answered = false
      if (socket.readyState === socket.OPEN) socket.ping()
    }
    this.sweep()
  }
}

function refuse(socket: WebSocket, code: RelayCloseCode): void {
  if (socket.isPaused) socket.resume()
  socket.close(code)
}
