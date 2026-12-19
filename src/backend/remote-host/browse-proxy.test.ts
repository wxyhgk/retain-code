import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { PortRequestError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { MuxStream } from '@shared/remote/stream-mux'
import { BrowseProxies, parseSocks, parseUpstream, SOCKS_REPLY } from './browse-proxy'

const greeting = [5, 1, 0]
const connectTo = (host: string, port: number): number[] => {
  const name = [...Buffer.from(host)]
  return [5, 1, 0, 3, name.length, ...name, port >> 8, port & 0xff]
}

describe('parseSocks', () => {
  it('waits for a whole greeting and request', () => {
    expect(parseSocks(new Uint8Array([5]))).toEqual({ state: 'more' })
    expect(parseSocks(new Uint8Array(greeting))).toEqual({ state: 'more', greeted: true })
    expect(parseSocks(new Uint8Array([...greeting, 5, 1, 0, 1, 10]))).toEqual({
      state: 'more',
      greeted: true,
    })
  })

  it('reads a CONNECT to a name, an IPv4 and an IPv6 address', () => {
    const named = parseSocks(new Uint8Array([...greeting, ...connectTo('nas.lan', 5000), 9]))
    expect(named).toMatchObject({ state: 'done', host: 'nas.lan', port: 5000 })
    expect(named.state === 'done' && [...named.rest]).toEqual([9])
    expect(
      parseSocks(new Uint8Array([...greeting, 5, 1, 0, 1, 192, 168, 2, 1, 0, 80])),
    ).toMatchObject({ state: 'done', host: '192.168.2.1', port: 80 })
    const v6 = [5, 1, 0, 4, ...new Array<number>(15).fill(0), 1, 0x1f, 0x90]
    expect(parseSocks(new Uint8Array([...greeting, ...v6]))).toMatchObject({
      state: 'done',
      host: '0:0:0:0:0:0:0:1',
      port: 8080,
    })
  })

  it('refuses sign-in methods, other commands, unknown addresses and port 0', () => {
    expect(parseSocks(new Uint8Array([5, 1, 2]))).toEqual({ state: 'bad', reply: null })
    expect(parseSocks(new Uint8Array([4, 1, 0]))).toEqual({ state: 'bad', reply: null })
    expect(parseSocks(new Uint8Array([...greeting, 5, 2, 0, 1, 1, 2, 3, 4, 0, 80]))).toEqual({
      state: 'bad',
      reply: SOCKS_REPLY.commandUnsupported,
    })
    expect(parseSocks(new Uint8Array([...greeting, 5, 1, 0, 9, 1]))).toEqual({
      state: 'bad',
      reply: SOCKS_REPLY.addressUnsupported,
    })
    expect(parseSocks(new Uint8Array([...greeting, ...connectTo('nas', 0)]))).toEqual({
      state: 'bad',
      reply: SOCKS_REPLY.failure,
    })
  })
})

describe('parseUpstream', () => {
  it('takes the first route of a Chromium proxy list', () => {
    expect(parseUpstream('DIRECT')).toEqual({ kind: 'direct' })
    expect(parseUpstream('PROXY 127.0.0.1:7890; DIRECT')).toEqual({
      kind: 'http',
      host: '127.0.0.1',
      port: 7890,
      tls: false,
    })
    expect(parseUpstream('HTTPS proxy.example.com:443')).toMatchObject({ kind: 'http', tls: true })
    expect(parseUpstream('SOCKS5 [::1]:1080')).toEqual({ kind: 'socks', host: '::1', port: 1080 })
    expect(parseUpstream('PROXY host:99999')).toEqual({ kind: 'direct' })
    expect(parseUpstream('garbage')).toEqual({ kind: 'direct' })
  })
})

/** A port tunnel stream that sends back what it is sent. */
function echoStream(): MuxStream {
  let onData: (chunk: Uint8Array) => void = () => {}
  const stream = {
    closed: false,
    localEnded: false,
    sendCredit: 1 << 20,
    onData: (listener: (chunk: Uint8Array) => void) => (onData = listener),
    onEnd: () => {},
    onClose: () => {},
    consume: () => {},
    write: async (chunk: Uint8Array) => onData(chunk),
    end: async () => {},
    cancel: async () => {},
  }
  return stream as unknown as MuxStream
}

interface Opened {
  hostId: string
  target: LaneTarget
  meta: Record<string, unknown> | undefined
}

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

function proxies(open: (opened: Opened) => Promise<MuxStream>): {
  proxies: BrowseProxies
  opened: Opened[]
} {
  const opened: Opened[] = []
  const made = new BrowseProxies({
    openDataStream: (hostId, target, meta) => {
      const call = { hostId, target, meta }
      opened.push(call)
      return open(call)
    },
    nameOf: () => 'NAS',
    log: () => {},
  })
  closers.push(() => made.closeAll())
  return { proxies: made, opened }
}

/** Connects through the proxy at `port` and returns its reply code and the connection. */
async function socks(
  port: number,
  host: string,
  target: number,
): Promise<{ reply: number; socket: net.Socket }> {
  const socket = net.connect({ host: '127.0.0.1', port })
  closers.push(() => socket.destroy())
  await new Promise((resolve) => socket.once('connect', resolve))
  const replies: Buffer[] = []
  socket.write(Buffer.from(greeting))
  socket.write(Buffer.from(connectTo(host, target)))
  return new Promise((resolve) => {
    const onData = (chunk: Buffer): void => {
      replies.push(chunk)
      const all = Buffer.concat(replies)
      // The method reply, then a reply of 10 bytes, or the end of the connection.
      if (all.length >= 12) {
        socket.off('data', onData)
        const rest = all.subarray(12)
        if (rest.length > 0) socket.unshift(rest)
        resolve({ reply: all[3]!, socket })
      }
    }
    socket.on('data', onData)
    socket.once('end', () => resolve({ reply: Buffer.concat(replies)[3] ?? -1, socket }))
  })
}

function readAll(socket: net.Socket): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

describe('BrowseProxies', () => {
  it("sends the host's loopback and LAN addresses through its port tunnel", async () => {
    const { proxies: made, opened } = proxies(async () => echoStream())
    const port = (await made.port('host-1'))!
    const local = await socks(port, 'localhost', 3000)
    expect(local.reply).toBe(SOCKS_REPLY.ok)
    local.socket.write('ping')
    const echoed = await new Promise<string>((resolve) =>
      local.socket.once('data', (chunk: Buffer) => resolve(chunk.toString())),
    )
    expect(echoed).toBe('ping')
    expect((await socks(port, 'nas.lan', 5000)).reply).toBe(SOCKS_REPLY.ok)
    expect(opened).toEqual([
      {
        hostId: 'host-1',
        target: { kind: 'core', service: 'forward' },
        meta: { host: '127.0.0.1', port: 3000 },
      },
      {
        hostId: 'host-1',
        target: { kind: 'core', service: 'forward' },
        meta: { host: 'nas.lan', port: 5000 },
      },
    ])
  })

  it('sends public sites out from this computer through its own proxy, never to the host', async () => {
    const asked: string[] = []
    const upstream = net.createServer((socket) => {
      socket.once('data', (chunk: Buffer) => {
        asked.push(chunk.toString('latin1').split('\r\n')[0]!)
        socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
        socket.pipe(socket)
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    closers.push(() => upstream.close())
    const { proxies: made, opened } = proxies(async () => echoStream())
    made.setUpstream(`PROXY 127.0.0.1:${(upstream.address() as net.AddressInfo).port}; DIRECT`)
    const port = (await made.port('host-1'))!
    const out = await socks(port, 'example.com', 80)
    expect(out.reply).toBe(SOCKS_REPLY.ok)
    expect(asked).toEqual(['CONNECT example.com:80 HTTP/1.1'])
    expect(opened).toEqual([])
  })

  it('says over plain HTTP why the host refused, and refuses over TLS', async () => {
    const { proxies: made } = proxies(async () => {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'LAN port forwarding is disabled on this host',
      })
    })
    const port = (await made.port('host-1'))!
    const plain = await socks(port, '192.168.2.1', 80)
    expect(plain.reply).toBe(SOCKS_REPLY.ok)
    const page = readAll(plain.socket)
    plain.socket.write('GET / HTTP/1.1\r\nHost: 192.168.2.1\r\n\r\n')
    const text = await page
    expect(text).toMatch(/^HTTP\/1\.1 502 /)
    expect(text).toContain('NAS')
    expect(text).toContain('Allow forwarding LAN addresses')
    expect((await socks(port, '192.168.2.1', 443)).reply).toBe(SOCKS_REPLY.notAllowed)
  })

  it('refuses addresses no page should reach without asking the host', async () => {
    const { proxies: made, opened } = proxies(async () => echoStream())
    const port = (await made.port('host-1'))!
    expect((await socks(port, '0.0.0.0', 80)).reply).toBe(SOCKS_REPLY.notAllowed)
    expect(opened).toEqual([])
  })
})
