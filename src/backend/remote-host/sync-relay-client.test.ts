// Finding and reaching computers through the relay of the user's own account service, while this
// computer is signed in to another account, or to none: which account each host is met by, and that
// neither relay sees the other's token.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import { generateKeyPair } from '@shared/remote/noise'
import { hostProfile, importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts } from './testing/memory'

const MAIN = 'https://relay.test'
const SYNC = 'https://own.test'
/** A relay the user runs apart, which takes a key and knows no accounts. */
const KEYED = 'https://keyed.test'
const POLL = { timeout: 15_000 }
const key = (fill: number): Uint8Array => new Uint8Array(32).fill(fill)

const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-sync-relay-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The two relays, and every token a listing or a connection sent to each. */
function network() {
  const relays = new FakeRelays()
  relays.accounts.set('kettu-token', 'kettu account')
  relays.accounts.set('sync-token', 'sync account')
  relays.relay(KEYED).useAccessKey('relay key')
  const listed: { origin: string; token: string | null }[] = []
  return {
    relays,
    fetchJson: async (url: string, token?: string, pin?: string) => {
      if (url.endsWith('/v1/hosts')) {
        listed.push({ origin: new URL(url).origin, token: token ?? null })
      }
      return relays.fetchJson(url, token, pin)
    },
    /** What the relay at `origin` was sent, a listing's and a connection's alike. */
    sentTo: (origin: string): (string | null)[] => [
      ...listed.filter((entry) => entry.origin === origin).map((entry) => entry.token),
      ...relays.relay(origin).deviceTokens,
    ],
  }
}

/** A computer on the user's own relay, and with `kettu` signed in to the Kettu account as well. */
async function startHost(
  relays: FakeRelays,
  name: string,
  options: { kettu?: true; keyed?: true } = {},
) {
  const dir = tempDir()
  const staticKey = await generateKeyPair()
  const relayKey = await importRelayKey(await newRelaySeed())
  const relayId = await relayHostId(relayKey.publicKey)
  const discovery = new DiscoveryRequests({ send: () => {} })
  const account = options.kettu ? 'kettu account' : null
  const server: RemoteServer = new RemoteServer({
    staticKey,
    devices: await DeviceStore.load(dir, log),
    activity: await ActivityLog.load(dir, log),
    pairing: new PairingCodes({
      hostKey: staticKey.publicKey,
      addresses: () => [],
      send: () => {},
    }),
    discovery,
    host: { name, platform: 'linux', version: '0.0.0-test' },
    uploads: path.join(dir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    account: () => account,
    accountKey: () => (options.kettu ? key(1) : null),
    syncRelay: () => ({
      account: 'sync account',
      key: key(2),
      relay: { id: relayId, urls: [SYNC] },
    }),
    relay: () => (options.kettu ? { id: relayId, urls: [MAIN] } : null),
    relayId: () => relayId,
    reverseHosts: () => false,
    changed: () => {},
    log,
  })
  discovery.setEnabled(true)
  const legs = [
    { main: SYNC, token: 'sync-token' },
    ...(options.kettu ? [{ main: MAIN, token: 'kettu-token' }] : []),
    ...(options.keyed ? [{ main: KEYED, token: 'relay key' }] : []),
  ].map(({ main, token }) => {
    const relay = new RelayHost({
      main,
      id: relayId,
      key: relayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: (socket) =>
        void webSocketTransport(socket, true).then((transport) =>
          server.accept(transport, 'official-relay'),
        ),
      profile: () => hostProfile(staticKey.publicKey, name, 'linux'),
      changed: () => {},
      log,
    })
    relay.start()
    relay.setToken(token)
    relay.profileChanged()
    return { main, relay }
  })
  cleanups.push(async () => {
    for (const { relay } of legs) relay.stop()
    await server.stop('stopping')
  })
  for (const { main } of legs) {
    await expect.poll(() => relays.relay(main).hosts.get(relayId)?.profile, POLL).toBeTruthy()
  }
  return {
    relayId,
    server,
    stopRelay: (main: string) => legs.find((l) => l.main === main)?.relay.stop(),
  }
}

/** This computer; `dir` keeps its hosts, for one started again. */
async function startClient(
  net: ReturnType<typeof network>,
  state: { kettu: boolean; sync: boolean; keyed?: true },
  options: { dir?: string; staticKey?: Awaited<ReturnType<typeof generateKeyPair>> } = {},
) {
  const dir = options.dir ?? tempDir()
  const staticKey = options.staticKey ?? (await generateKeyPair())
  const refused: string[] = []
  const client = new HostClient({
    key: staticKey,
    hosts: await HostStore.load(dir, log),
    client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
    name: () => 'Laptop',
    changed: () => {},
    pairing: () => {},
    log,
    account: () => (state.kettu ? 'kettu account' : null),
    accountKey: () => (state.kettu ? key(1) : null),
    relay: {
      main: MAIN,
      token: () => (state.kettu ? 'kettu-token' : null),
      openSocket: net.relays.openSocket,
      fetchJson: net.fetchJson,
      unauthorized: (token) => refused.push(token),
      ownRelays: () => (state.keyed ? [{ url: KEYED, pin: null, key: 'relay key' }] : []),
      syncRelay: () =>
        state.sync
          ? { url: SYNC, account: 'sync account', key: key(2), token: 'sync-token' }
          : null,
    },
    timeoutMs: 15_000,
    retryDelay: () => 20,
    compareAfterMs: 0,
    failbackCooldownMs: 0,
  })
  cleanups.push(() => client.stop())
  const states = () =>
    Object.fromEntries(
      client.list().map((host) => {
        const { connection } = host
        return [
          host.name,
          connection.state === 'online' && 'relay' in connection
            ? connection.relay
            : connection.state,
        ]
      }),
    )
  return { client, dir, staticKey, states, refused }
}

describe("the relay of sync's own account", { timeout: 60_000 }, () => {
  it('finds a computer signed in there alone, adds it unasked and connects', async () => {
    const net = network()
    const nas = await startHost(net.relays, 'NAS')
    const mac = await startClient(net, { kettu: true, sync: true })
    await mac.client.pairAccount()
    await expect.poll(mac.states, POLL).toEqual({ NAS: SYNC })
    expect(mac.client.list()).toMatchObject([
      { account: 'sync account', syncRelay: SYNC, connection: { own: true } },
    ])
    expect(nas.server.options.devices.list()).toMatchObject([{ name: 'Laptop' }])
  })

  it("adds one that a relay with a key lists too, and gives that relay no account's token", async () => {
    const net = network()
    await startHost(net.relays, 'NAS', { keyed: true })
    const mac = await startClient(net, { kettu: true, sync: true, keyed: true })
    await mac.client.pairAccount()
    await expect.poll(() => mac.client.list()[0]?.connection.state, POLL).toBe('online')
    expect(mac.client.list()).toMatchObject([{ account: 'sync account', syncRelay: SYNC }])
    expect(net.sentTo(KEYED).filter((token) => token !== 'relay key' && token !== null)).toEqual([])
    expect(net.sentTo(SYNC)).not.toContain('relay key')
  })

  it('does the same while signed out of the Kettu account', async () => {
    const net = network()
    await startHost(net.relays, 'NAS')
    const mac = await startClient(net, { kettu: false, sync: true })
    await mac.client.pairAccount()
    await expect.poll(mac.states, POLL).toEqual({ NAS: SYNC })
    expect(net.sentTo(MAIN)).toEqual([])
  })

  it('sends each relay its own token and never the other', async () => {
    const net = network()
    await startHost(net.relays, 'NAS')
    await startHost(net.relays, 'Office', { kettu: true })
    const mac = await startClient(net, { kettu: true, sync: true })
    await mac.client.pairAccount()
    await expect.poll(() => Object.keys(mac.states()).sort(), POLL).toEqual(['NAS', 'Office'])
    await mac.client.pairAccount()
    expect(new Set(net.sentTo(SYNC))).toEqual(new Set(['sync-token']))
    expect(new Set(net.sentTo(MAIN))).toEqual(new Set(['kettu-token']))
  })

  it('keeps a computer on both accounts by the first, and goes through the own relay', async () => {
    const net = network()
    await startHost(net.relays, 'Office', { kettu: true })
    // Paired before sync had an account of its own.
    const state = { kettu: true, sync: false }
    const first = await startClient(net, state)
    await first.client.pairAccount()
    await expect.poll(first.states, POLL).toEqual({ Office: MAIN })
    await first.client.stop()

    const mac = await startClient(net, { kettu: true, sync: true }, first)
    // A listing notes that the own relay has it too; the next start goes there at once.
    await mac.client.discover(null)
    await mac.client.stop()
    const again = await startClient(net, { kettu: true, sync: true }, first)
    again.client.start()
    await expect.poll(again.states, POLL).toEqual({ Office: SYNC })
    expect(again.client.list()).toMatchObject([{ account: 'kettu account', syncRelay: SYNC }])
  })

  it('moves a computer already connected through the Kettu relay once the own one lists it', async () => {
    const net = network()
    await startHost(net.relays, 'Office', { kettu: true })
    const state = { kettu: true, sync: false }
    const mac = await startClient(net, state)
    await mac.client.pairAccount()
    await expect.poll(mac.states, POLL).toEqual({ Office: MAIN })
    state.sync = true
    await mac.client.pairAccount()
    await expect.poll(mac.states, POLL).toEqual({ Office: SYNC })
  })

  it('reaches a computer on both accounts when the Kettu relay lost it', async () => {
    const net = network()
    const office = await startHost(net.relays, 'Office', { kettu: true })
    const state = { kettu: true, sync: false }
    const mac = await startClient(net, state)
    await mac.client.pairAccount()
    await expect.poll(mac.states, POLL).toEqual({ Office: MAIN })
    state.sync = true
    office.stopRelay(MAIN)
    await mac.client.discover(null)
    await mac.client.stop()
    const again = await startClient(net, state, mac)
    again.client.start()
    await expect.poll(again.states, POLL).toEqual({ Office: SYNC })
  })

  it('reaches it again after a restart, and folds it once sync signs out', async () => {
    const net = network()
    await startHost(net.relays, 'NAS')
    const state = { kettu: true, sync: true }
    const first = await startClient(net, state)
    await first.client.pairAccount()
    await expect.poll(first.states, POLL).toEqual({ NAS: SYNC })
    await first.client.stop()

    const mac = await startClient(net, state, first)
    mac.client.start()
    await expect.poll(mac.states, POLL).toEqual({ NAS: SYNC })
    state.sync = false
    mac.client.accountChanged()
    await expect.poll(mac.states, POLL).toEqual({ NAS: 'stopped' })
    state.sync = true
    mac.client.accountChanged()
    await expect.poll(mac.states, POLL).toEqual({ NAS: SYNC })
  })

  it('asks for a fresh token when the own relay refuses it, and only for that one', async () => {
    const net = network()
    net.relays.accounts.delete('sync-token')
    const mac = await startClient(net, { kettu: true, sync: true })
    await mac.client.discover(null)
    expect(mac.refused).toEqual(['sync-token'])
  })
})
