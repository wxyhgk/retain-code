import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import {
  GuestRefused,
  GuestLink,
  openGuestChannel,
  type GuestLinkState,
} from '@shared/remote/guest-link'
import { generateKeyPair } from '@shared/remote/noise'
import { DIRECT_PAIRING_VERSION } from '@shared/remote/pairing'
import {
  END_AFTER,
  INVITE_TTL_MS,
  LEAST_RIGHTS,
  LOCK_AFTER,
  LOCK_MS,
  guestFrame,
  guestPass,
  guestPassHash,
  type GuestRights,
  type PortGuest,
  type ShareTarget,
} from '@shared/remote/share'
import { GuestDesk } from './guests'
import { ShareStore } from './shares'
import { clearUploads } from './uploads'
import { memoryPorts, memoryTransports } from './testing/memory'

const target: ShareTarget = { kind: 'session', sessionId: 's1' }
const storeKey = new Uint8Array(32).fill(9)
const right = new Uint8Array(32).fill(1)
const wrong = new Uint8Array(32).fill(2)
const relayPass = guestPassHash(guestPass(new Uint8Array(16), new Uint8Array(32)))
const dirs: string[] = []
const links: GuestLink[] = []
afterEach(async () => {
  for (const link of links.splice(0)) link.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function setUp(
  rights: GuestRights = LEAST_RIGHTS,
  result: (method: string, params: { path?: string }) => unknown = () => 'done',
) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-shares-')))
  dirs.push(dir)
  let now = 1_000_000
  const load = (): Promise<ShareStore> =>
    ShareStore.load(dir, { storeKey, log: () => {}, now: () => now })
  const shares = await load()
  const staticKey = await generateKeyPair()
  const uploads = path.join(dir, 'uploads')
  await clearUploads(uploads)
  const opened: { guest: PortGuest; port: PortChannel; asked: unknown[] }[] = []
  const desk = new GuestDesk({
    staticKey,
    shares,
    openAgentPort: (guest) => {
      const [port, agent] = memoryPorts()
      const asked: unknown[] = []
      agent.onMessage((message) => {
        asked.push(message)
        const { id, method, params } = message as { id: number; method: string; params: never }
        agent.send({ type: 'response', id, result: result(method, params) })
      })
      opened.push({ guest, port: agent, asked })
      return Promise.resolve(port)
    },
    uploads,
    look: (_guest, method) => Promise.resolve({ result: method }),
    host: { platform: 'darwin', version: '1.0.0' },
    changed: () => {},
    log: () => {},
  })
  const invited = (await shares.invite(target, rights, () =>
    Promise.resolve({ key: right, pass: relayPass }),
  ))!
  const payload = {
    inviteId: invited.inviteId,
    host: {
      version: DIRECT_PAIRING_VERSION,
      hostKey: staticKey.publicKey,
      secret: new Uint8Array(32),
      addresses: [],
    },
  }
  const dial = () => {
    const [guest, host] = memoryTransports()
    host.onMessage((message) => desk.accept(host, message))
    return Promise.resolve(guest)
  }
  /** Why the host refuses a try, or null when it lets it in. */
  const attempt = async (psk: Uint8Array, key?: Awaited<ReturnType<typeof generateKeyPair>>) => {
    try {
      const channel = await openGuestChannel({
        transport: await dial(),
        payload,
        psk,
        key: key ?? (await generateKeyPair()),
        name: 'Ada',
      })
      channel.close()
      return null
    } catch (error) {
      return error instanceof GuestRefused ? error.reason : String(error)
    }
  }
  const join = async (
    name = 'Ada',
    key?: Awaited<ReturnType<typeof generateKeyPair>>,
    openWithinMs?: number,
  ) => {
    const states: GuestLinkState[] = []
    const link = new GuestLink({
      dial,
      payload,
      psk: right,
      key: key ?? (await generateKeyPair()),
      name,
      changed: (state) => states.push(state),
      event: () => {},
      delays: [5],
      ...(openWithinMs === undefined ? {} : { openWithinMs }),
    })
    links.push(link)
    const last = (): GuestLinkState => states.at(-1)!
    await vi.waitFor(() => expect(['open', 'ended']).toContain(last().state))
    return { link, states, last }
  }
  return {
    dir,
    load,
    shares,
    desk,
    opened,
    invited,
    attempt,
    join,
    pass: (ms: number) => (now += ms),
  }
}

describe('a guest', () => {
  it('comes in with the password, only watches, and reaches only what was shared', async () => {
    const { desk, shares, opened, join, invited } = await setUp()
    const { link, last } = await join()
    expect(last()).toMatchObject({
      state: 'open',
      welcome: { name: 'Ada', rights: LEAST_RIGHTS, kind: 'session' },
    })
    expect(opened[0]!.guest).toMatchObject({ shareId: invited.shareId, target })
    await expect(link.request('sessions.list', {})).resolves.toBe('done')
    await expect(link.request('guests.look', undefined)).resolves.toBe('guests.look')
    for (const method of ['sessions.prompt', 'sessions.delete', 'settings.get', 'host.info']) {
      await expect(link.request(method, {})).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(opened[0]!.asked).toHaveLength(1)
    const [share] = shares.list((id, shareId) => desk.online(id, shareId))
    expect(share!.guests).toMatchObject([{ name: 'Ada', online: true }])
  })

  it('may do what the invitation says, until the owner changes it for them alone', async () => {
    const given = { send: true, direct: true, approve: false, take: true }
    const { desk, load, shares, opened, join, invited } = await setUp(given)
    const key = await generateKeyPair()
    const { link, last } = await join('Ada', key)
    expect(last()).toMatchObject({ welcome: { rights: given } })
    const answer = { sessionId: 's1', requestId: 'r', optionId: 'o' }
    await expect(link.request('permissions.respond', answer)).rejects.toMatchObject({
      code: 'forbidden',
    })
    const none = LEAST_RIGHTS
    desk.setRights(invited.shareId, opened[0]!.guest.id, none)
    await vi.waitFor(() => expect(last()).toMatchObject({ welcome: { rights: none } }))
    // Coming back by the invitation gives nothing back; someone new gets what it says.
    link.close()
    expect((await join('Ada', key)).last()).toMatchObject({ welcome: { rights: none } })
    await shares.flush()
    const again = await load()
    const attempt = again.find(invited.inviteId)!
    const other = await generateKeyPair()
    expect(again.mayTry(attempt, other.publicKey)).toBeNull()
    expect(again.admit(attempt, other.publicKey, 'Lin')).toMatchObject({ rights: given })
  })

  it('is given less as an agent, whatever the invitation or the owner says', async () => {
    const all = { send: true, direct: true, approve: true, take: true }
    const { load, shares, invited } = await setUp(all)
    const attempt = shares.find(invited.inviteId)!
    const { publicKey } = await generateKeyPair()
    expect(shares.mayTry(attempt, publicKey)).toBeNull()
    const waits = { send: true, direct: false, approve: false, take: false }
    const admitted = shares.admit(attempt, publicKey, 'Codex', true)!
    expect(admitted).toMatchObject({ agent: true, rights: waits })
    shares.setRights(invited.shareId, admitted.id, all)
    await shares.flush()
    // It stays an agent, also when it comes back without saying so.
    expect((await load()).admit(attempt, publicKey, 'Codex')).toMatchObject({
      agent: true,
      rights: { ...waits, direct: true },
    })
  })

  it('stays an agent once it said so, and loses what only people have', async () => {
    const all = { send: true, direct: true, approve: true, take: true }
    const { shares, invited } = await setUp(all)
    const attempt = shares.find(invited.inviteId)!
    const { publicKey } = await generateKeyPair()
    expect(shares.admit(attempt, publicKey, 'Lin')).toMatchObject({ agent: false, rights: all })
    const less = { agent: true, rights: { send: true, direct: false, approve: false, take: false } }
    expect(shares.admit(attempt, publicKey, 'Lin', true)).toMatchObject(less)
    expect(shares.admit(attempt, publicKey, 'Lin')).toMatchObject(less)
  })

  it('stays on the connection it was welcomed on', async () => {
    const { join } = await setUp()
    const { states } = await join('Ada', undefined, 400)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(states.map(({ state }) => state)).toEqual(['connecting', 'open'])
  })

  it('gets a name of its own when another has it', async () => {
    const { join, shares } = await setUp()
    await join('Ada')
    await join('ada')
    expect(shares.list(() => false)[0]!.guests.map((guest) => guest.name)).toEqual([
      'Ada',
      'ada (2)',
    ])
  })

  it('comes back at once with the rights the owner gives', async () => {
    const { desk, opened, join, invited } = await setUp()
    const { link, last } = await join()
    const rights = { ...LEAST_RIGHTS, send: true }
    expect(desk.setRights(invited.shareId, opened[0]!.guest.id, rights)).toBe(true)
    await vi.waitFor(() => expect(last()).toMatchObject({ state: 'open', welcome: { rights } }))
    expect(opened).toHaveLength(2)
    expect(opened[1]!.guest).toMatchObject({ id: opened[0]!.guest.id, rights })
    const send = { sessionId: 's1', content: [{ type: 'text', text: 'hi' }] }
    await expect(link.request('sessions.prompt', send)).resolves.toBe('done')
  })

  it('reads bytes whole, and of files only those the agent host grants', async () => {
    const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251)
    const { join, dir } = await setUp(LEAST_RIGHTS, (method, params) => {
      if (method === 'sessions.blob') return { mimeType: 'image/png', bytes: bytes.buffer }
      if (params.path !== 'a.png') return { kind: 'not_granted' }
      const file = { path: path.join(dir, 'a.png'), name: 'a.png', mimeType: 'image/png' }
      return { kind: 'granted', file }
    })
    await writeFile(path.join(dir, 'a.png'), bytes)
    const { link } = await join()
    const whole = (await link.request('sessions.blob', { sessionId: 's1', hash: 'h' })) as {
      bytes: ArrayBuffer
    }
    expect(Buffer.from(whole.bytes).equals(Buffer.from(bytes))).toBe(true)
    const read = (name: string) =>
      link.request('media.read', { projectPath: '/p', path: name, offset: 5, length: 200_000 })
    const part = (await read('a.png')) as { media: object; bytes: ArrayBuffer }
    expect(Buffer.from(part.bytes).equals(Buffer.from(bytes.slice(5, 200_005)))).toBe(true)
    expect(JSON.stringify(part.media)).not.toContain(dir)
    expect(await read('b.png')).toEqual({ kind: 'not_granted' })
  })

  it('hands over files only when they may write', async () => {
    const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251)
    const add = { source: { bytes, mimeType: 'image/png', name: 'a.png' }, thumb: null }
    const { desk, dir, invited, opened, join } = await setUp({ ...LEAST_RIGHTS, send: true })
    const { link, last } = await join()
    const all = Array.from({ length: 12 }, () => link.request('attachments.add', add))
    await expect(Promise.all(all)).resolves.toHaveLength(12)
    const [first] = opened[0]!.asked as { params: { source: { bytes: ArrayBuffer } } }[]
    expect(Buffer.from(first!.params.source.bytes).equals(Buffer.from(bytes))).toBe(true)
    await vi.waitFor(async () => expect(await readdir(path.join(dir, 'uploads'))).toEqual([]))

    desk.setRights(invited.shareId, opened[0]!.guest.id, LEAST_RIGHTS)
    await vi.waitFor(() => expect(last()).toMatchObject({ welcome: { rights: LEAST_RIGHTS } }))
    await expect(link.request('attachments.add', add)).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(opened.slice(1).flatMap(({ asked }) => asked)).toEqual([])
  })

  it('is out for good once removed, with a new key too', async () => {
    const { desk, shares, opened, join, attempt, invited } = await setUp()
    const key = await generateKeyPair()
    const { last } = await join('Ada', key)
    const other = await join('Bob')
    expect(desk.remove(invited.shareId, opened[0]!.guest.id)).toBe(true)
    await vi.waitFor(() => expect(last()).toEqual({ state: 'ended', problem: 'removed' }))
    expect(await attempt(right, key)).toBe('removed')
    expect(await attempt(right)).toBe('ended')
    expect(other.last().state).toBe('open')
    // The one still in comes back by the same pass, and once they are out as well nobody does.
    expect(shares.passes).toEqual([relayPass])
    desk.remove(invited.shareId, opened[1]!.guest.id)
    expect(shares.passes).toEqual([])
  })

  it('is out when sharing stops', async () => {
    const { desk, join, attempt, invited } = await setUp()
    const { last } = await join()
    expect(desk.stopShare(invited.shareId)).toBe(true)
    await vi.waitFor(() => expect(last()).toEqual({ state: 'ended', problem: 'ended' }))
    expect(await attempt(right)).toBe('ended')
  })

  it('is not kept out by strangers who name no invitation', async () => {
    const { desk, join } = await setUp()
    for (let id = 0; id < 40; id++) {
      const [, host] = memoryTransports()
      desk.accept(host, guestFrame(new Uint8Array(16).fill(id + 100), Uint8Array.of(1)))
    }
    const { last } = await join()
    expect(last().state).toBe('open')
  })

  it('is told before the connection goes when remote access ends', async () => {
    const { desk, join } = await setUp()
    const { last } = await join()
    await desk.stop('ended')
    await vi.waitFor(() => expect(last()).toEqual({ state: 'ended', problem: 'ended' }))
  })
})

describe('an invitation', () => {
  it('locks after wrong passwords, which a guest already in can still use', async () => {
    const { attempt, join, pass, shares } = await setUp()
    const key = await generateKeyPair()
    const guest = await join('Ada', key)
    guest.link.close()
    for (let i = 0; i < LOCK_AFTER; i++) expect(await attempt(wrong)).toBe('password')
    expect(await attempt(wrong)).toBe('locked')
    expect(await attempt(right)).toBe('locked')
    expect(shares.list(() => false)[0]!.invites[0]!.lockedUntil).not.toBeNull()
    expect(await attempt(right, key)).toBeNull()
    pass(LOCK_MS + 1)
    expect(await attempt(right)).toBeNull()
  })

  it('counts tries sent at once', async () => {
    const { attempt } = await setUp()
    const answers = await Promise.all(Array.from({ length: 12 }, () => attempt(wrong)))
    expect(answers.filter((answer) => answer === 'password')).toHaveLength(LOCK_AFTER)
  })

  it('ends after too many wrong passwords in all', async () => {
    const { attempt, pass } = await setUp()
    for (let i = 0; i < END_AFTER; i++) {
      if (i % LOCK_AFTER === 0) pass(LOCK_MS + 1)
      expect(await attempt(wrong)).toBe('password')
    }
    pass(LOCK_MS + 1)
    expect(await attempt(right)).toBe('ended')
  })

  it('takes nobody new once it expired', async () => {
    const { attempt, join, pass } = await setUp()
    const key = await generateKeyPair()
    await join('Ada', key)
    pass(INVITE_TTL_MS + 1)
    expect(await attempt(right)).toBe('ended')
    expect(await attempt(right, key)).toBeNull()
  })

  it('is kept over a restart without its password or its key', async () => {
    const { dir, load, shares, invited } = await setUp()
    await shares.flush()
    const text = await readFile(path.join(dir, 'remote', 'shares.json'), 'utf8')
    expect(text).not.toContain(Buffer.from(right).toString('base64'))
    const again = await load()
    expect(again.find(invited.inviteId)?.key).toEqual(right)
    again.stop(invited.shareId)
    await again.flush()
    expect((await load()).find(invited.inviteId)).toBeNull()
  })

  it('opens nothing when it was made while a guest saw less', async () => {
    const { dir, load, shares, invited } = await setUp()
    await shares.flush()
    const file = path.join(dir, 'remote', 'shares.json')
    const kept = JSON.parse(await readFile(file, 'utf8')) as { version: number }
    await writeFile(file, JSON.stringify({ ...kept, version: 1 }))
    const again = await load()
    expect(again.find(invited.inviteId)).toBeNull()
    expect(again.empty).toBe(true)
  })
})
