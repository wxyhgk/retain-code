import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { HostMethod } from '@shared/agent-host'
import { LEAST_RIGHTS, type GuestRights, type ShareTarget } from '@shared/remote/share'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Ann', '-c', 'user.email=a@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  })

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function start(): Promise<{ host: TestHost; window: ReturnType<TestHost['connect']> }> {
  const host = await startTestHost()
  hosts.push(host)
  return { host, window: host.connect() }
}

/** An owner's session with a turn in it, in a repository with uncommitted work. */
async function owner(): Promise<{
  host: TestHost
  window: ReturnType<TestHost['connect']>
  session(text: string): Promise<string>
}> {
  const { host, window } = await start()
  git(host.project, 'init', '-q', '-b', 'main')
  await writeFile(path.join(host.project, 'a.ts'), 'one\n')
  git(host.project, 'add', '-A')
  git(host.project, 'commit', '-q', '-m', 'first')
  await writeFile(path.join(host.project, 'a.ts'), 'two\n')
  await writeFile(path.join(host.project, '.env'), 'KEY=1\n')
  return {
    host,
    window,
    session: async (text) => {
      const { id } = await window.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host.project,
      })
      await window.open(id)
      await window.untilStatus(id, 'ready')
      await window.request('sessions.prompt', {
        sessionId: id,
        content: [{ type: 'text', text }],
      })
      await window.untilStatus(id, 'ready')
      return id
    },
  }
}

class TestGuest extends TestPort {
  constructor(host: TestHost, name: string, target: ShareTarget, rights: Partial<GuestRights>) {
    super()
    host.host.connectGuest(this, {
      id: `${name}-id`,
      name,
      shareId: 'share',
      target,
      rights: { ...LEAST_RIGHTS, ...rights },
      agent: false,
    })
  }

  anything(method: string, params: unknown): Promise<unknown> {
    return this.request(method as HostMethod, params as never)
  }

  make(id: string, sessionId: string, more: object = {}): Promise<unknown> {
    return this.anything('handoff.make', {
      id,
      sessionId,
      choice: { code: true, secretHistory: false, notes: false },
      from: null,
      password: null,
      target: null,
      ...more,
    })
  }
}

const make = {
  choice: { code: true, secretHistory: false, notes: true },
  from: 'Ann',
  password: 'a good password',
}

it('hands a session with its code to another computer, where it goes on', async () => {
  const { host, window, session } = await owner()
  const sessionId = await session(`Look at ${path.join(host.project, 'a.ts')} first`)
  await window.request('discussion.post', {
    sessionId,
    id: 'note-1',
    text: 'Mind this',
    anchor: null,
  })
  const preview = await window.request('handoff.preview', {
    id: 'preview-1',
    sessionId,
    secretHistory: false,
  })
  expect(preview).toMatchObject({
    turns: 1,
    notes: 1,
    code: { kind: 'git', branch: 'main', commits: 1, changed: 1, history: 'whole' },
    leftOut: [{ path: '.env', reason: 'secret' }],
  })
  const file = path.join(host.project, '..', 'x.rchandoff')
  await window.request('handoff.make', { ...make, id: 'make-0001', sessionId, target: file })

  const there = await start()
  const inspect = (password: string | null) =>
    there.window.request('handoff.inspect', { id: 'open-0001', path: file, password })
  expect(await inspect(null)).toEqual({ locked: true, wrong: false })
  expect(await inspect('not that one')).toEqual({ locked: true, wrong: true })
  const opened = await inspect(make.password)
  expect(opened).toMatchObject({
    locked: false,
    offer: { from: 'Ann', agentId: 'fake-agent', turns: 1, code: { changed: 1 }, matches: [] },
  })
  const target = path.join(await tempFolder('kettu-taken-'), 'fresh')
  // Not into the app's own data, by whichever name of it.
  await symlink(there.host.dir, path.join(path.dirname(target), 'link'), 'junction')
  for (const inside of [
    path.join(there.host.dir, 'inside'),
    path.join(path.dirname(target), 'link', 'inside'),
  ]) {
    await expect(
      there.window.request('handoff.take', {
        id: 'open-0001',
        place: { kind: 'folder', path: inside },
        agentId: 'fake-agent',
        model: null,
        effort: null,
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  }
  const taken = await there.window.request('handoff.take', {
    id: 'open-0001',
    place: { kind: 'folder', path: target },
    agentId: 'fake-agent',
    model: null,
    effort: null,
  })
  expect(taken.id).not.toBe(sessionId)
  expect(git(taken.projectPath, 'status', '--porcelain')).toBe(' M a.ts\n')
  expect(await readdir(taken.projectPath)).toEqual(['.git', 'a.ts'])
  expect(await there.window.request('discussion.list', { sessionId: taken.id })).toMatchObject([
    { text: 'Mind this', sessionId: taken.id },
  ])

  await there.window.open(taken.id)
  const texts = (): string => JSON.stringify(there.window.entries(taken.id))
  expect(texts()).toContain('Look at a.ts first')
  expect(texts()).not.toContain(host.project)
  expect(there.window.entries(taken.id).slice(-2)).toMatchObject([
    { kind: 'notice', title: expect.stringContaining('Ann') as string },
    { kind: 'takeover', agentId: 'fake-agent' },
  ])
  // The next message carries what was said before to this computer's agent.
  await there.window.request('sessions.prompt', {
    sessionId: taken.id,
    content: [{ type: 'text', text: 'Go on' }],
  })
  await expect
    .poll(() => there.window.entries(taken.id).find(({ kind }) => kind === 'takeover'))
    .toMatchObject({ turns: 1, carried: expect.stringContaining('Look at a.ts first') as string })
  await there.window.untilStatus(taken.id, 'ready')
  // The file is spent: it was taken once.
  await expect(
    there.window.request('handoff.take', {
      id: 'open-0001',
      place: { kind: 'folder', path: `${target}-2` },
      agentId: 'fake-agent',
      model: null,
      effort: null,
    }),
  ).rejects.toMatchObject({ code: 'not_found' })
})

it('puts the code beside a project of the same repository, and starts at the default mode', async () => {
  const { host, window, session } = await owner()
  const sessionId = await session('Hello')
  const file = path.join(host.project, '..', 'y.rchandoff')
  await window.request('handoff.make', {
    ...make,
    // Who hands it over may say nothing of who they are.
    from: '',
    password: null,
    id: 'make-0002',
    sessionId,
    target: file,
  })
  const there = await start()
  git(there.host.project, 'init', '-q', '-b', 'main')
  git(there.host.project, 'fetch', '-q', host.project, 'main')
  git(there.host.project, 'reset', '-q', '--hard', 'FETCH_HEAD')
  await writeFile(path.join(there.host.project, 'a.ts'), 'my own\n')
  await there.window.request('projects.add', { path: there.host.project })
  // The agent's options are known from a session it had here.
  await there.window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: there.host.project,
  })
  const opened = await there.window.request('handoff.inspect', {
    id: 'open-0002',
    path: file,
    password: null,
  })
  expect(opened).toMatchObject({ offer: { from: '', matches: [{ path: there.host.project }] } })
  const taken = await there.window.request('handoff.take', {
    id: 'open-0002',
    place: { kind: 'project', path: there.host.project },
    agentId: 'fake-agent',
    model: 'swift',
    effort: null,
  })
  expect(taken.projectPath).toBe(there.host.project)
  expect(await readFile(path.join(taken.worktree!.path, 'a.ts'), 'utf8')).toBe('two\n')
  expect(await readFile(path.join(there.host.project, 'a.ts'), 'utf8')).toBe('my own\n')
  await there.window.open(taken.id)
  const view = there.window.thread(taken.id).session
  expect(view.queue ?? []).toEqual([])
  expect(view.config.find(({ category }) => category === 'model')?.value).toBe('swift')
  expect(view.config.find(({ category }) => category === 'mode')?.value ?? null).not.toBe('bypass')
})

it('gives a guest a file only with the right to take, and only of what is shared', async () => {
  const { host, window, session } = await owner()
  const [shared, other] = [await session('Shared words'), await session('Other words')]
  const target: ShareTarget = { kind: 'session', sessionId: shared }

  const watcher = new TestGuest(host, 'Watcher', target, {
    send: true,
    direct: true,
    approve: true,
  })
  await expect(watcher.make('guest-0001', shared)).rejects.toMatchObject({ code: 'forbidden' })

  const guest = new TestGuest(host, 'Taker', target, { take: true })
  await expect(guest.make('guest-0002', other)).rejects.toMatchObject({ code: 'not_found' })
  const kept = path.join(host.project, '..', 'mine.rchandoff')
  for (const odd of [{ target: kept }, { password: 'a good password' }, { from: 'You' }]) {
    await expect(guest.make('guest-0002', shared, odd)).rejects.toMatchObject({
      code: 'invalid_params',
    })
  }
  expect(existsSync(kept)).toBe(false)
  for (const [method, params] of [
    ['handoff.preview', { id: 'guest-0002', sessionId: shared, secretHistory: true }],
    ['handoff.inspect', { id: 'guest-0002', path: kept, password: null }],
    [
      'handoff.take',
      { id: 'guest-0002', place: null, agentId: 'fake-agent', model: null, effort: null },
    ],
  ] as const) {
    await expect(guest.anything(method, params), method).rejects.toMatchObject({
      code: 'forbidden',
    })
  }

  const built = (await guest.make('guest-0002', shared)) as { bytes: number }
  expect(built).not.toHaveProperty('path')
  const read = (port: TestPort, id = 'guest-0002') =>
    port.request('handoff.read', { id, offset: 0, length: 1024 * 1024 })
  const part = await read(guest)
  expect(part.size).toBe(built.bytes)
  expect(Buffer.from(part.data, 'base64')).toHaveLength(built.bytes)

  // Neither another guest nor the owner's windows reach a guest's file, nor a guest the owner's.
  const second = new TestGuest(host, 'Second', target, { take: true })
  await expect(read(second)).rejects.toMatchObject({ code: 'not_found' })
  await expect(read(window)).rejects.toMatchObject({ code: 'not_found' })
  await window.request('handoff.make', {
    ...make,
    id: 'owner-0001',
    sessionId: other,
    target: null,
  })
  await expect(read(guest, 'owner-0001')).rejects.toMatchObject({ code: 'not_found' })
  await second.request('handoff.drop', { id: 'owner-0001' })
  expect((await read(window, 'owner-0001')).size).toBeGreaterThan(0)
  await window.request('handoff.drop', { id: 'owner-0001' })
})

it('ends what a guest takes when the right goes, the guest does, or the session is no more', async () => {
  const { host, window, session } = await owner()
  const shared = await session('Shared words')
  const target: ShareTarget = { kind: 'session', sessionId: shared }
  const read = (port: TestPort, id: string) =>
    port.request('handoff.read', { id, offset: 0, length: 10 })
  const folder = path.join(host.dir, 'handoff')

  // The remote host ends the connection when the owner changes a right, and it comes back without.
  const guest = new TestGuest(host, 'Taker', target, { take: true })
  await guest.make('guest-0003', shared)
  guest.disconnect()
  const back = new TestGuest(host, 'Taker', target, { take: true })
  expect((await read(back, 'guest-0003')).size).toBeGreaterThan(0)
  back.disconnect()
  const without = new TestGuest(host, 'Taker', target, {})
  await expect(read(without, 'guest-0003')).rejects.toMatchObject({ code: 'forbidden' })
  const again = new TestGuest(host, 'Taker', target, { take: true })
  await expect(read(again, 'guest-0003')).rejects.toMatchObject({ code: 'not_found' })
  await expect.poll(() => readdir(folder)).toEqual([])

  // While it is being made.
  void again.make('guest-0004', shared).catch(() => {})
  await expect.poll(async () => (await readdir(folder)).length).toBeGreaterThan(0)
  again.disconnect()
  await expect.poll(() => readdir(folder)).toEqual([])

  const last = new TestGuest(host, 'Last', target, { take: true })
  await last.make('guest-0005', shared)
  await window.request('sessions.delete', { sessionId: shared })
  await expect(read(last, 'guest-0005')).rejects.toMatchObject({ code: 'not_found' })
  await expect.poll(() => readdir(folder)).toEqual([])
})
