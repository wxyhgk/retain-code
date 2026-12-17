import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { HostSessionChange } from '@shared/host-sessions'
import type { RelayProblem } from '@shared/remote/hosts'
import type { HostLink, LinkState } from '@shared/remote/link'
import type { HostedHost } from './hosts'
import { OtherHosts } from './other-hosts'

beforeAll(() => {
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {} })
  vi.stubGlobal('window', { addEventListener: () => {} })
})
afterAll(() => vi.unstubAllGlobals())

const welcome = (name: string): LinkState =>
  ({
    kind: 'connected',
    welcome: {
      host: { name, platform: 'linux', version: '1.0.0' },
      device: { id: 'd', name: 'Browser' },
      features: [],
      terminal: true,
    },
  }) as unknown as LinkState

function fakeLink(missed: (problem: RelayProblem | null) => void) {
  let state: LinkState = { kind: 'connecting' }
  const states = new Set<(state: LinkState) => void>()
  const events = new Set<(event: unknown) => void>()
  const messages = new Set<(message: Record<string, unknown>) => void>()
  const request = vi.fn(async (method: string) => `${method} answered`)
  const stop = vi.fn()
  const none = () => () => {}
  return {
    missed,
    request,
    stop,
    set: (next: LinkState) => {
      state = next
      for (const listener of states) listener(next)
    },
    event: (event: unknown) => events.forEach((listener) => listener(event)),
    message: (message: Record<string, unknown>) =>
      messages.forEach((listener) => listener(message)),
    link: {
      get state() {
        return state
      },
      currentRoute: { key: 'relay wss://relay.example', relay: true },
      onState: (listener: (state: LinkState) => void) => {
        states.add(listener)
        listener(state)
        return () => states.delete(listener)
      },
      onHostEvent: (listener: (event: unknown) => void) => events.add(listener),
      onMessage: (listener: (message: Record<string, unknown>) => void) => messages.add(listener),
      onTerminalEvent: none,
      onDeviceEvent: none,
      onRemoteDesktopEvent: none,
      onAdminEvent: none,
      setPace: () => {},
      start: () => {},
      wake: () => {},
      stop,
      request,
    } as unknown as HostLink,
  }
}

const host = (name: string, key: number): HostedHost => ({
  hostKey: new Uint8Array(32).fill(key),
  relay: { id: `relay-${name}`, urls: [] },
  name,
  deviceName: 'Browser',
})

async function setup(...kept: HostedHost[]) {
  const links = new Map<string, ReturnType<typeof fakeLink>>()
  const changed = vi.fn()
  const turnedAway = vi.fn()
  const hosts = new OtherHosts({
    connect: (one, missed) => {
      const fake = fakeLink(missed)
      links.set(one.name, fake)
      return fake.link
    },
    self: () => ({ name: 'Main', platform: 'linux', version: '1.0.0', model: '' }),
    changed,
    turnedAway,
  })
  await hosts.update(kept, 0)
  const changes: [string, HostSessionChange][] = []
  hosts.api.onSession((id, change) => changes.push([id, change]))
  const ids = Object.fromEntries(
    (await hosts.api.status()).hosts!.map(({ id, name }) => [name, id]),
  )
  return { hosts, links, changed, turnedAway, changes, ids }
}

describe('OtherHosts', () => {
  it('lists every computer and asks each over its own link', async () => {
    const { hosts, links, ids } = await setup(host('nas', 1), host('mac', 2))
    links.get('nas')!.set(welcome('nas'))
    links.get('mac')!.set(welcome('mac'))
    const status = await hosts.api.status()
    expect(status.hosts!.map((h) => [h.name, h.connection.state])).toEqual([
      ['nas', 'online'],
      ['mac', 'online'],
    ])
    expect(await hosts.api.request(ids.mac!, 'sessions.list', undefined)).toBe(
      'sessions.list answered',
    )
    expect(links.get('mac')!.request).toHaveBeenCalledOnce()
    expect(links.get('nas')!.request).not.toHaveBeenCalled()
  })

  it('keeps a session open over a break the host resumes, and closes one it lost', async () => {
    const { links, changes, ids } = await setup(host('nas', 1))
    const nas = links.get('nas')!
    nas.set(welcome('nas'))
    nas.set({ kind: 'reconnecting', reason: null, kept: true })
    nas.set(welcome('nas'))
    expect(changes).toEqual([[ids.nas, { kind: 'open' }]])
    nas.set({ kind: 'reconnecting', reason: null, kept: false })
    nas.set(welcome('nas'))
    expect(changes.slice(1)).toEqual([
      [ids.nas, { kind: 'closed' }],
      [ids.nas, { kind: 'open' }],
    ])
  })

  it('refuses a request to a computer that is off at once, and waits for a first connection', async () => {
    const { hosts, links, ids } = await setup(host('nas', 1), host('mac', 2))
    links.get('nas')!.missed('host_offline')
    await expect(hosts.api.request(ids.nas!, 'sessions.list', undefined)).rejects.toMatchObject({
      code: 'host_offline',
    })
    const waiting = hosts.api.request(ids.mac!, 'sessions.list', undefined)
    links.get('mac')!.set(welcome('mac'))
    expect(await waiting).toBe('sessions.list answered')
    expect((await hosts.api.status()).hosts![0]!.connection).toEqual({
      state: 'offline',
      relay: 'host_offline',
    })
  })

  it('shows a computer that went off once a try to reach it again failed', async () => {
    const { hosts, links, changes } = await setup(host('nas', 1))
    const nas = links.get('nas')!
    const state = async () => (await hosts.api.status()).hosts![0]!.connection.state
    nas.set(welcome('nas'))
    nas.set({ kind: 'reconnecting', reason: null, kept: true })
    expect(await state()).toBe('online')
    nas.missed('host_offline')
    expect(await state()).toBe('offline')
    nas.set(welcome('nas'))
    expect(await state()).toBe('online')
    expect(changes).toHaveLength(1)
  })

  it('passes events on under the id of their computer', async () => {
    const { links, changes, ids } = await setup(host('nas', 1), host('mac', 2))
    links.get('mac')!.event({ type: 'sessions.changed' })
    links.get('nas')!.message({ type: 'resync' })
    expect(changes).toEqual([
      [ids.mac, { kind: 'event', event: { type: 'sessions.changed' } }],
      [ids.nas, { kind: 'resync' }],
    ])
  })

  it('tells the first listener of the sessions already open', async () => {
    const fake: ReturnType<typeof fakeLink>[] = []
    const hosts = new OtherHosts({
      connect: (_, missed) => (fake.push(fakeLink(missed)), fake[0]!.link),
      self: () => ({ name: 'Main', platform: 'linux', version: '', model: '' }),
      changed: () => {},
      turnedAway: () => {},
    })
    await hosts.update([host('nas', 1)], 0)
    fake[0]!.set(welcome('nas'))
    const first = vi.fn()
    hosts.api.onSession(first)
    expect(first).toHaveBeenCalledWith(expect.any(String), { kind: 'open' })
  })

  it('lets go of a computer taken off the list, and reports one that removed this browser', async () => {
    const { hosts, links, changes, turnedAway, ids } = await setup(host('nas', 1), host('mac', 2))
    links.get('nas')!.set(welcome('nas'))
    await hosts.update([host('mac', 2)], 0)
    expect(links.get('nas')!.stop).toHaveBeenCalled()
    expect(changes.at(-1)).toEqual([ids.nas, { kind: 'closed' }])
    links.get('mac')!.set({ kind: 'stopped', reason: 'removed' })
    expect(turnedAway).toHaveBeenCalledWith(expect.objectContaining({ name: 'mac' }), 'removed')
  })
})
