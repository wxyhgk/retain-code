// The desktop app's proxy for the pages of a host's sessions: a SOCKS5 listener on this computer's
// loopback for each host, which that host's browser partition sends every request to. Addresses
// on the host's own network (its loopback, private LAN addresses and local names) go to the host
// as `core:forward` streams, which its port tunnel settings decide on; the rest leave from this
// computer through the route the other pages take, so sign-ins to public sites never pass
// through the host.

import net from 'node:net'
import tls from 'node:tls'
import { browseRoute } from '@shared/browse-route'
import { t } from '@shared/hosts-text'
import { PortRequestError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { LogFn } from '../agent-host/storage'
import { bridgeLocalSocketToMux } from './plugin-forwards'

const LOOPBACK = '127.0.0.1'
const FORWARD: LaneTarget = { kind: 'core', service: 'forward' }

/** How long a connection may take to name its target, and a target to answer. */
const HANDSHAKE_MS = 15_000
/** The most bytes a SOCKS greeting and request take together. */
const MAX_HANDSHAKE_BYTES = 1 + 1 + 255 + 4 + 1 + 255 + 2
/** The most bytes an upstream HTTP proxy's answer to CONNECT may take. */
const MAX_PROXY_ANSWER_BYTES = 16 * 1024

/** SOCKS5 reply codes (RFC 1928). */
export const SOCKS_REPLY = {
  ok: 0,
  failure: 1,
  notAllowed: 2,
  hostUnreachable: 4,
  refused: 5,
  commandUnsupported: 7,
  addressUnsupported: 8,
} as const

/** What a SOCKS5 client sent before its target: the greeting, then a request. */
export type SocksParse =
  | { state: 'more' }
  | { state: 'bad'; reply: number | null }
  | { state: 'done'; host: string; port: number; rest: Uint8Array }

/**
 * Reads a SOCKS5 greeting and CONNECT request from the bytes received so far. Only the
 * no-authentication method and the CONNECT command are taken; the listener is on loopback alone.
 */
export function parseSocks(bytes: Uint8Array): SocksParse & { greeted?: boolean } {
  if (bytes.length < 2) return { state: 'more' }
  if (bytes[0] !== 5) return { state: 'bad', reply: null }
  const methods = bytes[1]!
  const greetingEnd = 2 + methods
  if (bytes.length < greetingEnd) return { state: 'more' }
  if (!bytes.subarray(2, greetingEnd).includes(0)) return { state: 'bad', reply: null }
  const request = bytes.subarray(greetingEnd)
  if (request.length < 5) return { state: 'more', greeted: true }
  if (request[0] !== 5 || request[2] !== 0) return { state: 'bad', reply: SOCKS_REPLY.failure }
  if (request[1] !== 1) return { state: 'bad', reply: SOCKS_REPLY.commandUnsupported }
  let host: string
  let at: number
  switch (request[3]) {
    case 1:
      if (request.length < 10) return { state: 'more', greeted: true }
      host = [...request.subarray(4, 8)].join('.')
      at = 8
      break
    case 3: {
      const length = request[4]!
      if (length === 0) return { state: 'bad', reply: SOCKS_REPLY.addressUnsupported }
      if (request.length < 5 + length + 2) return { state: 'more', greeted: true }
      host = new TextDecoder('utf-8', { fatal: false }).decode(request.subarray(5, 5 + length))
      at = 5 + length
      break
    }
    case 4: {
      if (request.length < 22) return { state: 'more', greeted: true }
      const groups: string[] = []
      for (let i = 0; i < 8; i++) {
        groups.push(((request[4 + i * 2]! << 8) | request[5 + i * 2]!).toString(16))
      }
      host = groups.join(':')
      at = 20
      break
    }
    default:
      return { state: 'bad', reply: SOCKS_REPLY.addressUnsupported }
  }
  const port = (request[at]! << 8) | request[at + 1]!
  if (port === 0) return { state: 'bad', reply: SOCKS_REPLY.failure }
  return { state: 'done', host, port, rest: request.subarray(at + 2) }
}

function socksReply(code: number): Buffer {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])
}

/** How the other pages' requests leave this computer, as Chromium's proxy resolution names it. */
export type Upstream =
  | { kind: 'direct' }
  | { kind: 'http'; host: string; port: number; tls: boolean }
  | { kind: 'socks'; host: string; port: number }

/** The first route of a Chromium proxy list such as `PROXY 127.0.0.1:7890; DIRECT`. */
export function parseUpstream(list: string): Upstream {
  const first = list.split(';')[0]?.trim() ?? ''
  const match = /^(PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+(\[[^\]]+\]|[^\s:]+):(\d{1,5})$/i.exec(first)
  if (!match) return { kind: 'direct' }
  const scheme = match[1]!.toUpperCase()
  const host = match[2]!.replace(/^\[|\]$/g, '')
  const port = Number(match[3])
  if (port < 1 || port > 65_535) return { kind: 'direct' }
  if (scheme === 'PROXY' || scheme === 'HTTPS') {
    return { kind: 'http', host, port, tls: scheme === 'HTTPS' }
  }
  return { kind: 'socks', host, port }
}

/** Reads from `socket` until `done` says it has enough, or the time or byte limit passes. */
function readUntil(
  socket: net.Socket,
  done: (bytes: Buffer) => number | null,
  limit: number,
): Promise<{ used: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0)
    const finish = (error: Error | null, value?: { used: Buffer; rest: Buffer }): void => {
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      if (error) reject(error)
      else resolve(value!)
    }
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk])
      const end = done(received)
      if (end !== null) {
        socket.pause()
        finish(null, { used: received.subarray(0, end), rest: received.subarray(end) })
      } else if (received.length > limit) finish(new Error('The proxy said too much'))
    }
    const onError = (error: Error): void => finish(error)
    const onClose = (): void => finish(new Error('The proxy closed the connection'))
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.resume()
  })
}

function connected(socket: net.Socket, event: 'connect' | 'secureConnect'): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once(event, () => {
      socket.off('error', reject)
      resolve()
    })
    socket.once('error', reject)
  })
}

/** A connection to `host:port` that leaves this computer through `upstream`. */
export async function connectUpstream(
  upstream: Upstream,
  host: string,
  port: number,
): Promise<{ socket: net.Socket; rest: Buffer }> {
  if (upstream.kind === 'direct') {
    const socket = net.connect({ host, port, allowHalfOpen: true, autoSelectFamily: true })
    await connected(socket, 'connect')
    return { socket, rest: Buffer.alloc(0) }
  }
  const socket =
    upstream.kind === 'http' && upstream.tls
      ? tls.connect({ host: upstream.host, port: upstream.port, servername: upstream.host })
      : net.connect({ host: upstream.host, port: upstream.port, allowHalfOpen: true })
  try {
    await connected(socket, upstream.kind === 'http' && upstream.tls ? 'secureConnect' : 'connect')
    if (upstream.kind === 'http') {
      const authority = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
      const { used, rest } = await readUntil(
        socket,
        (bytes) => {
          const end = bytes.indexOf('\r\n\r\n')
          return end === -1 ? null : end + 4
        },
        MAX_PROXY_ANSWER_BYTES,
      )
      if (!/^HTTP\/1\.[01] 2\d\d/.test(used.toString('latin1'))) {
        throw new Error('The proxy refused the connection')
      }
      return { socket, rest }
    }
    socket.write(Buffer.from([5, 1, 0]))
    await readUntil(socket, (bytes) => (bytes.length >= 2 ? 2 : null), 2).then(({ used }) => {
      if (used[0] !== 5 || used[1] !== 0) throw new Error('The proxy wants a sign-in')
    })
    const name = Buffer.from(host, 'utf8')
    if (name.length > 255) throw new Error('The name is too long for the proxy')
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, portBytes(port)]))
    const { used, rest } = await readUntil(
      socket,
      (bytes) => {
        if (bytes.length < 5) return null
        const kind = bytes[3]
        const length = kind === 1 ? 4 : kind === 4 ? 16 : kind === 3 ? 1 + bytes[4]! : -1
        if (length < 0) return 0
        return bytes.length >= 4 + length + 2 ? 4 + length + 2 : null
      },
      4 + 256 + 2,
    )
    if (used.length < 2 || used[1] !== 0) throw new Error('The proxy refused the connection')
    return { socket, rest }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

function portBytes(port: number): Buffer {
  return Buffer.from([port >> 8, port & 0xff])
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

/** What the page says when the host would not open an address for it. */
function refusalPage(title: string, text: string): Buffer {
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="color-scheme" content="light dark">' +
    `<title>${escapeHtml(title)}</title>` +
    '<style>body{font:15px/1.6 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1.5rem}' +
    'h1{font-size:1.25rem;font-weight:600}p{color:GrayText}</style></head>' +
    `<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body></html>`
  const body = Buffer.from(html, 'utf8')
  const head =
    'HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/html; charset=utf-8\r\n' +
    `Content-Length: ${body.length}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`
  return Buffer.concat([Buffer.from(head, 'latin1'), body])
}

/** The words for a host's refusal, from what its port tunnel answered. */
function refusalText(hostName: string, target: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof PortRequestError ? error.code : null
  if (code === 'forbidden' && /\bLAN\b|Only loopback/i.test(message)) {
    return t('remote.browseLanOff', { host: hostName })
  }
  if (code === 'forbidden' && /disabled on this host/i.test(message)) {
    return t('remote.browseTunnelsOff', { host: hostName })
  }
  return t('remote.browseFailed', { host: hostName, target, reason: message })
}

const HTTP_REQUEST = /^[A-Z]{3,10} \S+ HTTP\/1\.[01]\r?\n/

export interface BrowseProxiesOptions {
  openDataStream(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
  ): Promise<MuxStream>
  /** The host's name, for what a page says when the host refuses. */
  nameOf(hostId: string): string
  log: LogFn
}

interface Proxy {
  server: net.Server
  port: Promise<number | null>
  sockets: Set<net.Socket>
  closed: boolean
}

export class BrowseProxies {
  private readonly proxies = new Map<string, Proxy>()
  private upstream: Upstream = { kind: 'direct' }

  constructor(private readonly options: BrowseProxiesOptions) {}

  /** How public addresses leave this computer, as main resolves it for its own pages. */
  setUpstream(list: string): void {
    this.upstream = parseUpstream(list)
  }

  /** The port on 127.0.0.1 of the host's proxy, started on first use; null when none listens. */
  port(hostId: string): Promise<number | null> {
    const known = this.proxies.get(hostId)
    if (known && !known.closed) return known.port
    const sockets = new Set<net.Socket>()
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      void this.accept(hostId, socket)
    })
    const proxy: Proxy = { server, port: Promise.resolve(null), sockets, closed: false }
    proxy.port = new Promise((resolve) => {
      server.once('error', (error) => {
        this.options.log(
          'warn',
          `The browse proxy for ${hostId} could not listen: ${error.message}`,
        )
        if (this.proxies.get(hostId) === proxy) this.proxies.delete(hostId)
        resolve(null)
      })
      server.listen({ host: LOOPBACK, port: 0, exclusive: true }, () => {
        const address = server.address()
        resolve(typeof address === 'object' && address ? address.port : null)
      })
    })
    this.proxies.set(hostId, proxy)
    return proxy.port
  }

  /** The host is gone: its proxy and its connections close. */
  close(hostId: string): void {
    const proxy = this.proxies.get(hostId)
    if (!proxy) return
    this.proxies.delete(hostId)
    proxy.closed = true
    proxy.server.close()
    for (const socket of proxy.sockets) socket.destroy()
  }

  closeAll(): void {
    for (const hostId of [...this.proxies.keys()]) this.close(hostId)
  }

  private async accept(hostId: string, socket: net.Socket): Promise<void> {
    socket.on('error', () => {})
    socket.setTimeout(HANDSHAKE_MS, () => socket.destroy())
    let target: { host: string; port: number; rest: Uint8Array }
    try {
      target = await this.handshake(socket)
    } catch {
      socket.destroy()
      return
    }
    const route = browseRoute(target.host)
    if (route.via === 'none') {
      socket.end(socksReply(SOCKS_REPLY.notAllowed))
      return
    }
    if (route.via === 'here') return this.leaveHere(socket, target)
    return this.throughHost(hostId, socket, route.host, target)
  }

  private handshake(socket: net.Socket): Promise<{ host: string; port: number; rest: Uint8Array }> {
    return new Promise((resolve, reject) => {
      let received = Buffer.alloc(0)
      let greeted = false
      const stop = (
        error: Error | null,
        value?: { host: string; port: number; rest: Uint8Array },
      ) => {
        socket.off('data', onData)
        socket.off('close', onClose)
        if (error) reject(error)
        else resolve(value!)
      }
      const onData = (chunk: Buffer): void => {
        received = Buffer.concat([received, chunk])
        if (received.length > MAX_HANDSHAKE_BYTES) return stop(new Error('too long'))
        const parsed = parseSocks(received)
        if (parsed.state === 'more') {
          if (parsed.greeted && !greeted) {
            greeted = true
            socket.write(Buffer.from([5, 0]))
          }
          return
        }
        if (parsed.state === 'bad') {
          socket.write(parsed.reply === null ? Buffer.from([5, 0xff]) : socksReply(parsed.reply))
          return stop(new Error('refused'))
        }
        // A client that sent its request with its greeting still waits for the method reply.
        if (!greeted) socket.write(Buffer.from([5, 0]))
        socket.pause()
        stop(null, parsed)
      }
      const onClose = (): void => stop(new Error('closed'))
      socket.on('data', onData)
      socket.once('close', onClose)
    })
  }

  private async leaveHere(
    socket: net.Socket,
    target: { host: string; port: number; rest: Uint8Array },
  ): Promise<void> {
    let out: { socket: net.Socket; rest: Buffer }
    try {
      out = await withTimeout(connectUpstream(this.upstream, target.host, target.port), (late) =>
        late.socket.destroy(),
      )
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      socket.end(
        socksReply(code === 'ECONNREFUSED' ? SOCKS_REPLY.refused : SOCKS_REPLY.hostUnreachable),
      )
      return
    }
    if (socket.destroyed) {
      out.socket.destroy()
      return
    }
    socket.setTimeout(0)
    socket.write(socksReply(SOCKS_REPLY.ok))
    if (out.rest.length > 0) socket.write(out.rest)
    if (target.rest.length > 0) out.socket.write(target.rest)
    out.socket.on('error', () => socket.destroy())
    socket.on('close', () => out.socket.destroy())
    out.socket.on('close', () => socket.destroy())
    socket.pipe(out.socket)
    out.socket.pipe(socket)
    socket.resume()
    out.socket.resume()
  }

  private async throughHost(
    hostId: string,
    socket: net.Socket,
    host: string,
    target: { host: string; port: number; rest: Uint8Array },
  ): Promise<void> {
    let stream: MuxStream
    try {
      stream = await withTimeout(
        this.options.openDataStream(hostId, FORWARD, { host, port: target.port }),
        (late) => void late.cancel({ code: 'unavailable', message: 'Too late' }).catch(() => {}),
      )
    } catch (error) {
      this.options.log(
        'info',
        `A page could not reach ${host}:${target.port} on ${hostId}: ${(error as Error).message}`,
      )
      // Over TLS the page can only show that the connection failed; over plain HTTP it can read
      // why, and what to turn on.
      if (target.port === 443 || socket.destroyed) {
        socket.end(socksReply(SOCKS_REPLY.notAllowed))
        return
      }
      socket.write(socksReply(SOCKS_REPLY.ok))
      const name = this.options.nameOf(hostId)
      const shown = `${target.host}:${target.port}`
      const page = refusalPage(
        t('remote.browseTitle', { host: name }),
        refusalText(name, shown, error),
      )
      const answer = (first: Uint8Array): void => {
        if (HTTP_REQUEST.test(Buffer.from(first).toString('latin1'))) socket.end(page)
        else socket.destroy()
      }
      if (target.rest.length > 0) answer(target.rest)
      else {
        socket.once('data', answer)
        socket.resume()
      }
      return
    }
    if (socket.destroyed) {
      void stream.cancel({ code: 'unavailable', message: 'The page went away' }).catch(() => {})
      return
    }
    socket.setTimeout(0)
    socket.write(socksReply(SOCKS_REPLY.ok))
    if (target.rest.length > 0) socket.unshift(Buffer.from(target.rest))
    bridgeLocalSocketToMux(socket, stream, () => {})
  }
}

/** `promise`, or a failure once the handshake time passes; what it brings too late goes. */
function withTimeout<T>(promise: Promise<T>, late: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      reject(new Error('timed out'))
    }, HANDSHAKE_MS)
    promise.then(
      (value) => {
        clearTimeout(timer)
        if (expired) late(value)
        else resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
