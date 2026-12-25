// The program against a real host: joining, the tools, and how a share ends.

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import { DIRECT_PAIRING_VERSION } from '@shared/remote/pairing'
import {
  LEAST_RIGHTS,
  localShareLink,
  shareKey,
  type GuestRights,
  type ShareTarget,
} from '@shared/remote/share'
import { tempFolder } from '../../backend/agent-host/testing/temp'
import { startTestHost, type TestHost } from '../../backend/agent-host/testing/harness'
import { GuestDesk } from '../../backend/remote-host/guests'
import { ShareStore } from '../../backend/remote-host/shares'
import { memoryPorts, memoryTransports } from '../../backend/remote-host/testing/memory'
import type { Questions } from '../../common/node/questions'
import { join } from './join'
import { SeatFile } from './record'
import { toolsFor } from './tools'
import { Visit } from './visit'

const PASSWORD = 'trial-share-pass'
const DELAYS = [5, 20]
const hosts: TestHost[] = []
const visits: Visit[] = []
afterEach(async () => {
  for (const visit of visits.splice(0)) visit.close()
  for (const host of hosts.splice(0)) await host.stop()
})

async function setUp(rights: Partial<GuestRights> = {}, kind: ShareTarget['kind'] = 'session') {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  const session = async (): Promise<string> => {
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    return id
  }
  const sessionId = await session()
  await mkdir(path.join(host.project, 'src'))
  await writeFile(path.join(host.project, 'src', 'math.ts'), 'export const add = 1\n// wrong\n')
  await writeFile(path.join(host.project, '.env'), 'KEY=hush-hush\n')

  const dir = await tempFolder('kettu-shares-')
  const shares = await ShareStore.load(dir, { storeKey: new Uint8Array(32), log: () => {} })
  const staticKey = await generateKeyPair()
  const newDesk = (): GuestDesk =>
    new GuestDesk({
      staticKey,
      shares,
      openAgentPort: (guest) => {
        const [near, far] = memoryPorts()
        host.host.connectGuest(far, guest)
        return Promise.resolve(near)
      },
      uploads: path.join(dir, 'uploads'),
      look: () => Promise.reject(new Error('Not asked for')),
      host: { platform: 'darwin', version: '1.0.0' },
      changed: () => {},
      log: () => {},
    })
  const state = { desk: newDesk() as GuestDesk | null }
  const secret = new Uint8Array(32).fill(3)
  const target: ShareTarget =
    kind === 'session' ? { kind, sessionId } : { kind, projectPath: host.project }
  const invited = (await shares.invite(
    target,
    { ...LEAST_RIGHTS, ...rights },
    async (inviteId) => ({
      key: await shareKey(PASSWORD, inviteId, secret),
      pass: 'x',
    }),
  ))!
  const link = localShareLink(
    { host: '127.0.0.1', port: 1 },
    {
      inviteId: invited.inviteId,
      host: {
        version: DIRECT_PAIRING_VERSION,
        hostKey: staticKey.publicKey,
        secret,
        addresses: [],
      },
    },
  )!
  const dial = () => () => {
    const { desk } = state
    if (!desk) return Promise.reject(new Error('Nobody listens'))
    const [guest, far] = memoryTransports()
    far.onMessage((message) => desk.accept(far, message))
    return Promise.resolve(guest)
  }
  const folder = await tempFolder('kettu-seat-')
  const said: string[] = []
  const enter = async (as: string, passwords: (string | null)[], ...more: string[]) => {
    const asked = [...passwords]
    const questions: Questions = {
      ask: (_question, initial) => Promise.resolve(initial ?? ''),
      askHidden: () => Promise.resolve(asked.shift() ?? null),
      close: () => {},
    }
    const code = await join([link, '--as', as, ...more], {
      folder,
      program: path.join(folder, 'agent.mjs'),
      node: 'node',
      password: undefined,
      dial,
      questions,
      say: (line) => said.push(line),
      locale: 'en',
      delays: DELAYS,
    })
    return { code, left: asked.length }
  }
  const agent = (as: string) => {
    const file = new SeatFile(folder, as)
    const visit = new Visit({
      seat: () => file.read(),
      dial,
      ended: (why) => file.end(why),
      program: null,
      delays: DELAYS,
      comeBackMs: 3000,
    })
    visits.push(visit)
    const tools = toolsFor(visit)
    return (name: string, args: Record<string, unknown> = {}): Promise<string> =>
      tools.find((tool) => tool.name === name)!.run(args, new AbortController().signal)
  }
  const guests = () => shares.list(() => false).flatMap((share) => share.guests)
  return {
    host,
    window,
    session,
    sessionId,
    shares,
    invited,
    state,
    newDesk,
    folder,
    said,
    enter,
    agent,
    guests,
  }
}

it('joins with the password once, and keeps it nowhere', async () => {
  const { enter, folder, said, guests } = await setUp()
  expect((await enter('claude', ['not-the-one', PASSWORD])).code).toBe(0)
  const [name, ...rest] = await readdir(folder)
  expect([name, rest]).toEqual(['claude.json', []])
  const file = path.join(folder, name!)
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
  const kept = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>
  expect(JSON.stringify(kept)).not.toContain(PASSWORD)
  for (const secret of [PASSWORD, kept.key, kept.psk]) expect(said.join('\n')).not.toContain(secret)
  expect(guests()).toMatchObject([{ name: 'Claude Code', agent: true }])

  // Joining again is the same guest, asks for nothing, and another agent is another guest.
  expect(await enter('claude', ['unused'])).toEqual({ code: 0, left: 1 })
  await enter('other', [PASSWORD], '--name', 'Ming')
  expect(guests().map((guest) => guest.name)).toEqual(['Claude Code', 'Ming'])
  expect(said.join('\n')).toContain('"serve"')
  expect(await enter('codex', ['wrong-1', 'wrong-2', 'wrong-3', PASSWORD])).toEqual({
    code: 1,
    left: 1,
  })
  expect(await readdir(folder)).toHaveLength(2)
})

it('reads the session, talks beside it, and suggests what the owner sends on', async () => {
  const { window, sessionId, enter, agent } = await setUp({ send: true })
  await enter('codex', [PASSWORD])
  const use = agent('codex')
  await window.request('sessions.prompt', {
    sessionId,
    content: [{ type: 'text', text: 'Say hi' }],
  })
  await window.untilStatus(sessionId, 'ready')

  expect(await use('overview')).toMatch(/You are "Codex".*waits until the owner(.|\n)*1\. .*Say hi/)
  const turn = await use('read_turns')
  expect(turn).toMatch(/<shared-data id="\w+">(.|\n)*Message from the owner(.|\n)*Say hi/)
  const [, entry] = /The session's agent \(entry ([^)]+)\)/.exec(turn)!
  expect(await use('list_files')).toContain('src/math.ts')
  expect(await use('read_file', { path: 'src/math.ts' })).toContain('2\t// wrong')
  expect(await use('search_files', { query: 'wrong' })).toContain('src/math.ts:2: // wrong')
  // A model's provider gets no secrets by accident, though the guest could read them.
  await expect(use('read_file', { path: '.env' })).rejects.toThrow('holds secrets')
  expect(await use('search_files', { query: 'hush' })).toBe('No line matches.')
  await expect(use('read_file', { path: '../../etc/hosts' })).rejects.toThrow()

  await use('say', { text: 'This is wrong', file: 'src/math.ts', line: 2 })
  const reply = window.entries(sessionId).find((item) => item.id === entry)
  const quote = reply?.kind === 'agent' ? reply.markdown.slice(0, 12) : ''
  await use('say', { text: 'Really?', entry, quote })
  await expect(use('say', { text: 'x', entry, quote: 'never said' })).rejects.toThrow('not hold')
  expect(await window.request('discussion.list', { sessionId })).toMatchObject([
    { guest: { name: 'Codex', agent: true }, anchor: { lines: [2, 2], quote: '// wrong' } },
    { anchor: { kind: 'reply', entryId: entry, quote: quote.trim() } },
  ])

  expect(await use('whats_new')).toBe('Nothing new.')
  await use('suggest', { text: 'Fix the sign' })
  const [held] = await window.request('guests.held', undefined)
  expect(held).toMatchObject({ text: 'Fix the sign', agent: true })
  expect(window.entries(sessionId).filter(({ kind }) => kind === 'user')).toHaveLength(1)
  const waiting = use('whats_new', { wait_seconds: 20 })
  await window.request('guests.release', { id: held!.id, send: true })
  await window.untilStatus(sessionId, 'ready')
  let news = await waiting
  if (!/The session's agent \(entry/.test(news))
    news += await use('whats_new', { wait_seconds: 20 })
  expect(news).toContain('owner sent this one on')

  await use('suggest', { text: 'Forget it' })
  const [second] = await window.request('guests.held', undefined)
  await window.request('guests.release', { id: second!.id, send: false })
  await window.request('discussion.post', { sessionId, id: 'n', text: 'Thanks', anchor: null })
  const last = await use('whats_new')
  expect(last).toContain('was not sent on: "Forget it"')
  expect(last).toContain('Thanks')
})

it('says so when it may only read, and chooses among the sessions of a project', async () => {
  const { host, session, sessionId, enter, agent, guests } = await setUp({}, 'project')
  await enter('opencode', [PASSWORD])
  const use = agent('opencode')
  await expect(use('suggest', { text: 'Fix it' })).rejects.toThrow('has not allowed')
  expect(await use('overview')).toContain(sessionId)
  const second = await session()
  expect(await use('overview')).toContain('Call overview with the `session`')
  await expect(use('read_turns')).rejects.toThrow(second)
  await expect(use('overview', { session: 'nope' })).rejects.toThrow('No session')
  expect(await use('overview', { session: second })).toContain(`(${second})`)
  await use('say', { text: 'Hello' })
  expect(guests()).toMatchObject([{ name: 'OpenCode', agent: true }])
  const window = host.connect()
  expect(await window.request('discussion.list', { sessionId: second })).toHaveLength(1)
})

it('comes back after the host restarts, and stays out once it is removed', async () => {
  const { shares, invited, state, newDesk, folder, enter, agent, guests } = await setUp()
  await enter('claude', [PASSWORD])
  const use = agent('claude')
  await use('overview')
  const { desk } = state
  state.desk = null
  await desk!.stop('restart')
  const waits = use('read_discussion')
  setTimeout(() => (state.desk = newDesk()), 50)
  expect(await waits).toBe('There are no open notes.')

  const [guest] = guests()
  const long = use('whats_new', { wait_seconds: 30 })
  await vi.waitFor(() => expect(state.desk!.online(guest!.id, invited.shareId)).toBe(true))
  state.desk!.remove(invited.shareId, guest!.id)
  await expect(long).rejects.toThrow('removed you')
  await expect(use('overview')).rejects.toThrow('removed you')
  // The keys are gone with it.
  await vi.waitFor(async () =>
    expect(JSON.parse(await readFile(path.join(folder, 'claude.json'), 'utf8'))).toEqual({
      version: 1,
      ended: 'removed',
    }),
  )
  expect((await enter('claude', [PASSWORD])).code).toBe(1)
  expect(shares.list(() => false)[0]?.guests).toEqual([])
})

it('tells an ended share from a host that is only away', async () => {
  const { invited, state, enter, agent } = await setUp()
  await enter('claude', [PASSWORD])
  const { desk } = state
  state.desk = null
  await expect(agent('claude')('overview')).rejects.toThrow('cannot be reached now')
  state.desk = desk
  const use = agent('claude')
  await use('overview')
  desk!.stopShare(invited.shareId)
  await expect(use('whats_new', { wait_seconds: 10 })).rejects.toThrow('no longer shared')
})
