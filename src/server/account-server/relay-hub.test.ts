import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  connectMessage,
  hostsPath,
  importRelayKey,
  RELAY_CLOSE,
  relayHostId,
  signInMessage,
  TOKEN_GRACE_MS,
  type RelayKey,
} from '@shared/remote/relay'
import { guestFrame, guestPass, guestPassHash } from '@shared/remote/share'
import { RelayHub, type RelayCaller } from './relay-hub'

/** A socket with its messages in order, each taken once. */
class Peer {
  readonly socket: WebSocket
  readonly closed: Promise<number>
  private readonly messages: (Buffer | string)[] = []
  private wake = (): void => {}

  constructor(url: string) {
    this.socket = new WebSocket(url)
    this.socket.on('message', (data: Buffer, binary) => {
      this.messages.push(binary ? data : String(data))
      this.wake()
    })
    this.closed = new Promise((resolve) => this.socket.on('close', resolve))
    this.socket.on('error', () => {})
  }

  async next(): Promise<Buffer | string> {
    while (this.messages.length === 0) await new Promise<void>((resolve) => (this.wake = resolve))
    return this.messages.shift()!
  }

  async json(): Promise<Record<string, string>> {
    return JSON.parse(String(await this.next())) as Record<string, string>
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message))
  }
}

describe('the relay inside the account service', () => {
  let http: Server
  let hub: RelayHub
  let address: string
  let key: RelayKey
  let id: string
  let now: number
  let ended: Set<string>
  let peers: Peer[]
  // A token is `<account>/<sign-in>`.
  const verify = (token: string): RelayCaller | null => {
    const [accountId, familyId] = token.split('/')
    return accountId && familyId ? { accountId, familyId, expiresAt: 1000 } : null
  }
  const peer = (path: string): Peer => {
    const one = new Peer(`ws://${address}${path}`)
    peers.push(one)
    return one
  }
  const signIn = async (token: string, origin = `http://${address}`): Promise<Peer> => {
    const host = peer(`/v1/hosts/${id}`)
    const { nonce } = await host.json()
    host.send(await signInMessage(key, origin, id, nonce!, token))
    return host
  }
  const signedIn = async (token: string): Promise<Peer> => {
    const host = await signIn(token)
    expect(await host.json()).toEqual({ type: 'ready' })
    return host
  }
  const device = (token: string): Peer => {
    const one = peer(`/v1/hosts/${id}/connect`)
    one.socket.on('open', () => one.send(connectMessage(token)))
    return one
  }
  const join = async (host: Peer, token: string): Promise<[Peer, Peer]> => {
    const from = device(token)
    const { token: once } = await host.json()
    const to = peer(`/v1/hosts/${id}/accept/${once}`)
    expect(await from.json()).toEqual({ type: 'joined' })
    return [from, to]
  }

  beforeEach(async () => {
    now = 0
    ended = new Set()
    peers = []
    hub = new RelayHub({ verify, alive: (familyId) => !ended.has(familyId), now: () => now })
    http = createServer((request, response) => hub.answer(request, response, request.url!))
    http.on('upgrade', (request, socket, head) => hub.upgrade(request, socket, head))
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    address = `127.0.0.1:${(http.address() as AddressInfo).port}`
    key = await importRelayKey(new Uint8Array(32).fill(7))
    id = await relayHostId(key.publicKey)
  })
  afterEach(async () => {
    hub.close()
    http.closeAllConnections()
    await new Promise((resolve) => http.close(resolve))
  })

  it('joins a device to a host of its account and passes messages on as they are', async () => {
    const [from, to] = await join(await signedIn('a/host'), 'a/phone')
    from.socket.send(Buffer.from([1, 2, 3]))
    expect(await to.next()).toEqual(Buffer.from([1, 2, 3]))
    to.socket.send(Buffer.from([4]))
    expect(await from.next()).toEqual(Buffer.from([4]))
    to.socket.close()
    expect(await from.closed).toBe(1000)
  })

  it('tells a device of another account, or of none, nothing of the host', async () => {
    const host = await signedIn('a/host')
    for (const token of ['b/phone', 'nobody']) {
      expect(await device(token).closed).toBe(RELAY_CLOSE.forbidden)
    }
    // Had either been announced, it would come before this one.
    await join(host, 'a/phone')
  })

  it('takes a host only with the key its id names, signed for this address', async () => {
    const other = await signIn('a/host', 'http://relay.example.com')
    expect(await other.closed).toBe(RELAY_CLOSE.unauthorized)
    const host = peer(`/v1/hosts/${id}`)
    const { nonce } = await host.json()
    const stranger = await importRelayKey(new Uint8Array(32).fill(8))
    host.send(await signInMessage(stranger, `http://${address}`, id, nonce!, 'a/host'))
    expect(await host.closed).toBe(RELAY_CLOSE.unauthorized)
    expect(await (await signIn('nobody')).closed).toBe(RELAY_CLOSE.unauthorized)
  })

  it('takes a one-time token once, and for its own host alone', async () => {
    const host = await signedIn('a/host')
    device('a/phone')
    const { token } = await host.json()
    const elsewhere = peer(`/v1/hosts/${'a'.repeat(26)}/accept/${token}`)
    expect(await elsewhere.closed).toBe(RELAY_CLOSE.offline)
    peer(`/v1/hosts/${id}/accept/${token}`)
    expect(await peer(`/v1/hosts/${id}/accept/${token}`).closed).toBe(RELAY_CLOSE.offline)
  })

  it('cuts a device off once its sign-in ended, and leaves the others', async () => {
    const host = await signedIn('a/host')
    const [gone] = await join(host, 'a/phone')
    const [from, to] = await join(host, 'a/tablet')
    ended.add('phone')
    hub.sweep()
    expect(await gone.closed).toBe(RELAY_CLOSE.forbidden)
    from.socket.send(Buffer.from([9]))
    expect(await to.next()).toEqual(Buffer.from([9]))
  })

  it('drops a host whose sign-in ended or whose token lapsed', async () => {
    const lapsed = await signedIn('a/host')
    now = 1000 + TOKEN_GRACE_MS + 1
    hub.sweep()
    expect(await lapsed.closed).toBe(RELAY_CLOSE.unauthorized)
    now = 0
    const signedOut = await signedIn('a/host')
    ended.add('host')
    hub.sweep()
    expect(await signedOut.closed).toBe(RELAY_CLOSE.unauthorized)
    expect(await device('a/phone').closed).toBe(RELAY_CLOSE.offline)
  })

  it('lists the hosts of the account alone', async () => {
    const host = await signedIn('a/host')
    host.send({
      type: 'profile',
      profile: { key: Buffer.alloc(32, 1).toString('base64url'), name: 'NAS', platform: 'linux' },
    })
    expect(await hub.listedSoon('host', 5000)).toBe(true)
    const hosts = async (token: string): Promise<Response> =>
      fetch(`http://${address}${hostsPath()}`, { headers: { authorization: `Bearer ${token}` } })
    expect(await (await hosts('a/phone')).json()).toMatchObject({ hosts: [{ id, name: 'NAS' }] })
    expect(await (await hosts('b/phone')).json()).toEqual({ hosts: [] })
    expect((await hosts('nobody')).status).toBe(401)
  })

  describe('a guest', () => {
    const inviteId = new Uint8Array(16).fill(1)
    const pass = guestPass(inviteId, new Uint8Array(32).fill(2))
    const guest = (own = pass): Peer => {
      const one = peer(`/v1/hosts/${id}/connect`)
      one.socket.on('open', () => one.send(connectMessage(null, own)))
      return one
    }
    const joinGuest = async (host: Peer): Promise<[Peer, Peer]> => {
      const from = guest()
      const { token: once } = await host.json()
      const to = peer(`/v1/hosts/${id}/accept/${once}`)
      expect(await from.json()).toEqual({ type: 'joined' })
      return [from, to]
    }

    it('gets in by a pass the host gave out, and by no other', async () => {
      expect(await guest().closed).toBe(RELAY_CLOSE.offline)
      const host = await signedIn('a/host')
      expect(await guest().closed).toBe(RELAY_CLOSE.offline)
      host.send({ type: 'guests', passes: [guestPassHash(pass)] })
      const [from, to] = await joinGuest(host)
      const first = Buffer.from(guestFrame(inviteId, Uint8Array.of(1, 2, 3)))
      from.socket.send(first)
      expect(await to.next()).toEqual(first)
      from.socket.send(Buffer.from('more'))
      expect(await to.next()).toEqual(Buffer.from('more'))
      // What the relay keeps of a pass is no pass, and one taken back lets nobody new in.
      expect(await guest(guestPassHash(pass)).closed).toBe(RELAY_CLOSE.offline)
      host.send({ type: 'guests', passes: [] })
      host.socket.send('ping')
      expect(await host.next()).toBe('pong')
      expect(await guest().closed).toBe(RELAY_CLOSE.offline)
    })

    it('says nothing to the host but as a guest', async () => {
      const host = await signedIn('a/host')
      host.send({ type: 'guests', passes: [guestPassHash(pass)] })
      const [from, to] = await joinGuest(host)
      from.socket.send(Buffer.alloc(96, 5))
      expect(await from.closed).toBe(RELAY_CLOSE.malformed)
      expect(await to.closed).toBe(RELAY_CLOSE.malformed)
    })

    it("goes with the host's sign-in", async () => {
      const host = await signedIn('a/host')
      host.send({ type: 'guests', passes: [guestPassHash(pass)] })
      const [from] = await joinGuest(host)
      ended.add('host')
      hub.sweep()
      expect(await from.closed).toBe(RELAY_CLOSE.forbidden)
    })

    it('is told of by a signed-in host alone', async () => {
      const host = peer(`/v1/hosts/${id}`)
      await host.json()
      host.send({ type: 'guests', passes: [] })
      expect(await host.closed).toBe(RELAY_CLOSE.malformed)
    })
  })
})
