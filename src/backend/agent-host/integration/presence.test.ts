import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { HostMethod } from '@shared/agent-host'
import type { PresencePerson, PresencePlace, PresenceSpot } from '@shared/presence'
import { LEAST_RIGHTS, type ShareTarget } from '@shared/remote/share'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const THREAD: PresenceSpot = { kind: 'thread', at: null }

/** A client that says where its reader is and hears who else is there. */
class Reader extends TestPort {
  anything(method: string, params: unknown): Promise<unknown> {
    return this.request(method as HostMethod, params as never)
  }

  go(place: PresencePlace | null, away = false, following: string | null = null): Promise<void> {
    return this.request('presence.report', { place, away, following })
  }

  in(sessionId: string, spot: PresenceSpot = THREAD): Promise<void> {
    return this.go({ sessionId, spot })
  }

  /** The people as last told; the list a client asks for says the same. */
  get people(): PresencePerson[] {
    for (const event of [...this.events].reverse()) {
      if (event.type === 'presence.changed') return event.people
    }
    return []
  }

  get seen(): Record<string, PresencePlace | null> {
    return Object.fromEntries(this.people.map(({ id, place }) => [id, place]))
  }
}

async function start(): Promise<{
  host: TestHost
  owner: Reader
  session(): Promise<string>
  device(id: string): Reader
  guest(name: string, target: ShareTarget, shareId: string, agent?: boolean): Reader
}> {
  const host = await startTestHost()
  hosts.push(host)
  const setup = host.connect()
  const owner = new Reader()
  host.host.connect(owner)
  return {
    host,
    owner,
    session: async () => {
      const { id } = await setup.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host.project,
      })
      return id
    },
    device: (id) => {
      const port = new Reader()
      host.host.connect(port, { id, name: id } as never)
      return port
    },
    guest: (name, target, shareId, agent = false) => {
      const port = new Reader()
      host.host.connectGuest(port, {
        id: `${name}-id`,
        name,
        shareId,
        target,
        rights: LEAST_RIGHTS,
        agent,
      })
      return port
    },
  }
}

it('tells each person only of people and places within what is shared with them', async () => {
  const { host, owner, session, guest } = await start()
  const [shared, secret] = [await session(), await session()]
  const target: ShareTarget = { kind: 'session', sessionId: shared }
  const ming = guest('Ming', target, 'a')
  const kai = guest('Kai', target, 'a')
  const other = guest('Other', { kind: 'session', sessionId: secret }, 'b')
  const whole = guest('Whole', { kind: 'project', projectPath: host.project }, 'c')
  await owner.in(shared)
  await ming.in(shared, { kind: 'discussion' })
  await other.in(secret)
  await whole.in(secret)

  await expect
    .poll(() => kai.seen)
    .toEqual({
      owner: { sessionId: shared, spot: THREAD },
      'Ming-id': { sessionId: shared, spot: { kind: 'discussion' } },
    })
  await expect.poll(() => whole.seen).toEqual({ owner: { sessionId: shared, spot: THREAD } })
  await expect
    .poll(() => owner.seen)
    .toEqual({
      'Ming-id': { sessionId: shared, spot: { kind: 'discussion' } },
      'Kai-id': null,
      'Other-id': { sessionId: secret, spot: THREAD },
      'Whole-id': { sessionId: secret, spot: THREAD },
    })
  expect(owner.people.map(({ id, target: of }) => [id, of?.kind])).toContainEqual([
    'Whole-id',
    'project',
  ])

  // The owner goes where the guest may not look: they are around, and nothing says where.
  await owner.go({ sessionId: secret, spot: THREAD }, false, 'Other-id')
  await expect.poll(() => kai.seen.owner).toBeNull()
  await expect
    .poll(() => whole.seen)
    .toEqual({
      owner: { sessionId: secret, spot: THREAD },
    })
  for (const port of [ming, kai]) {
    const heard = JSON.stringify([
      port.events.filter(({ type }) => type === 'presence.changed'),
      await port.request('presence.list', undefined),
    ])
    for (const word of [secret, 'Other', 'Whole', 'project']) expect(heard).not.toContain(word)
  }
  expect(await kai.request('presence.list', undefined)).toEqual(kai.people)
  expect(kai.people.every((person) => !('target' in person))).toBe(true)
})

it('takes from a guest only places they reach, and hides folders from those who do not', async () => {
  const { host, owner, session, guest } = await start()
  const [shared, secret] = [await session(), await session()]
  const outside = path.join(host.project, '..', 'outside')
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(outside, 'a.txt'), 'a')
  const target: ShareTarget = { kind: 'session', sessionId: shared }
  const ming = guest('Ming', target, 'a')
  const kai = guest('Kai', target, 'a')
  const file = (projectPath: string, name = 'src/a.ts'): PresenceSpot => ({
    kind: 'file',
    projectPath,
    path: name,
    top: 10,
    line: 12,
  })
  await expect(ming.in(secret)).rejects.toMatchObject({ code: 'not_found' })
  await expect(ming.in(shared, file(outside))).rejects.toMatchObject({ code: 'not_found' })
  await expect(
    ming.in(shared, { kind: 'changes', projectPath: outside, path: null }),
  ).rejects.toMatchObject({ code: 'not_found' })
  const invalid: unknown[] = [
    { kind: 'changes', projectPath: host.project, path: '../a.txt' },
    file(host.project, '../outside/a.txt'),
    file(host.project, '/etc/hosts'),
    file('relative'),
    { ...file(host.project), top: 0 },
    { kind: 'desk' },
    { kind: 'thread', at: { entryId: 'e', block: -1, part: 0 } },
    { kind: 'thread', at: { entryId: 'e', block: null, part: 2 } },
  ]
  for (const spot of invalid) {
    const report = { place: { sessionId: shared, spot }, away: false, following: null }
    await expect(
      ming.anything('presence.report', report),
      JSON.stringify(spot),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  }
  await kai.in(shared)
  await expect.poll(() => kai.seen['Ming-id']).toBeNull()

  await ming.in(shared, file(host.project))
  await expect
    .poll(() => kai.seen['Ming-id'])
    .toEqual({
      sessionId: shared,
      spot: file(host.project),
    })
  await owner.in(shared, file(outside))
  await expect.poll(() => kai.seen.owner).toEqual({ sessionId: shared, spot: null })
  expect(JSON.stringify(kai.events)).not.toContain('outside')
})

it('counts one person once, where they were last active, until every window of theirs closes', async () => {
  const { owner, session, guest, device } = await start()
  const [first, second] = [await session(), await session()]
  const target: ShareTarget = { kind: 'session', sessionId: first }
  const ming = guest('Ming', target, 'a')
  const again = guest('Ming', target, 'a')
  const bot = guest('Bot', target, 'a', true)
  const phone = device('phone')
  // Nobody is told of a window that has said nothing, and the owner is no company of their own.
  expect(await ming.request('presence.list', undefined)).toMatchObject([
    { id: 'Bot-id', agent: true, place: null },
  ])
  await owner.in(first)
  await phone.in(first, { kind: 'discussion' })
  await expect
    .poll(() => ming.seen.owner)
    .toEqual({ sessionId: first, spot: { kind: 'discussion' } })
  expect(owner.people.map(({ id }) => id).sort()).toEqual(['Bot-id', 'Ming-id'])
  expect(ming.people.map(({ id }) => id).sort()).toEqual(['Bot-id', 'owner'])

  // A window in the background gives way to one in front, and its place stays while it is alone.
  await phone.go({ sessionId: first, spot: { kind: 'discussion' } }, true)
  await expect.poll(() => ming.seen.owner).toEqual({ sessionId: first, spot: THREAD })
  await owner.go({ sessionId: first, spot: THREAD }, true)
  await expect.poll(() => ming.people.find(({ id }) => id === 'owner')?.away).toBe(true)

  await ming.in(first)
  await again.in(first, { kind: 'discussion' })
  await expect
    .poll(() => bot.seen['Ming-id'])
    .toEqual({ sessionId: first, spot: { kind: 'discussion' } })
  again.disconnect()
  await expect.poll(() => bot.seen['Ming-id']).toEqual({ sessionId: first, spot: THREAD })
  ming.disconnect()
  await expect.poll(() => Object.keys(bot.seen)).toEqual(['owner'])
  phone.disconnect()
  owner.disconnect()
  await expect.poll(() => bot.people).toEqual([])
  expect(second).not.toBe(first)
})

it('tells whom someone follows only to who knows that person, and takes few reports a second', async () => {
  const { host, owner, session, guest } = await start()
  const shared = await session()
  const ming = guest('Ming', { kind: 'session', sessionId: shared }, 'a')
  const whole = guest('Whole', { kind: 'project', projectPath: host.project }, 'c')
  const place = { sessionId: shared, spot: THREAD }
  await owner.go(place, false, 'Ming-id')
  const following = (port: Reader): string | null | undefined =>
    port.people.find(({ id }) => id === 'owner')?.following
  await expect.poll(() => following(ming)).toBe('Ming-id')
  await expect.poll(() => following(whole)).toBeNull()
  expect(JSON.stringify(whole.events)).not.toContain('Ming-id')

  const many = await Promise.allSettled(Array.from({ length: 40 }, () => ming.in(shared)))
  const refused = many.filter((one) => one.status === 'rejected')
  expect(refused.length).toBeGreaterThan(20)
  expect(refused[0]).toMatchObject({ reason: { code: 'busy' } })
})
