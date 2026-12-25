import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { HostMethod } from '@shared/agent-host'
import type { GuestRights, ShareTarget } from '@shared/remote/share'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** A guest's port as the remote host opens it, but with none of its checks. */
class TestGuest extends TestPort {
  constructor(host: TestHost, name: string, target: ShareTarget, rights: Partial<GuestRights>) {
    super()
    host.host.connectGuest(this, {
      id: `${name}-id`,
      name,
      shareId: 'share',
      target,
      rights: { send: false, approve: false, ...rights },
    })
  }

  anything(method: string, params: unknown): Promise<unknown> {
    return this.request(method as HostMethod, params as never)
  }

  /** Watches and opens a session as the app does. */
  async see(sessionId: string): Promise<void> {
    await this.request('sessions.watch', { sessionId })
    this.track(await this.request('sessions.open', { sessionId }))
  }

  write(sessionId: string, text: string, requestId: string): Promise<unknown> {
    const content = [{ type: 'text' as const, text }]
    return this.request('sessions.queue', { sessionId, content, requestId })
  }
}

async function start(): Promise<{
  host: TestHost
  window: ReturnType<TestHost['connect']>
  session(): Promise<string>
}> {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  return {
    host,
    window,
    session: async () => {
      const { id } = await window.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host.project,
      })
      await window.open(id)
      await window.untilStatus(id, 'ready')
      return id
    },
  }
}

it('shows a guest one shared session as the owner sees it, and nothing else', async () => {
  const { host, window, session } = await start()
  const [shared, other] = [await session(), await session()]
  const guest = new TestGuest(host, 'Ming', { kind: 'session', sessionId: shared }, {})
  expect(await guest.request('sessions.list', {})).toMatchObject([{ id: shared }])
  expect(await guest.request('projects.list', undefined)).toMatchObject([{ path: host.project }])
  await guest.see(shared)

  const prompt = (sessionId: string, text: string) =>
    window.request('sessions.prompt', { sessionId, content: [{ type: 'text', text }] })
  await prompt(other, 'the other secret')
  await prompt(shared, '/thinking')
  await window.untilStatus(other, 'ready')
  await window.untilStatus(shared, 'ready')
  await expect.poll(() => guest.entries(shared)).toEqual(window.entries(shared))
  expect(guest.entries(shared).map(({ kind }) => kind)).toContain('thought')
  const heard = (): string => JSON.stringify(guest.events)
  expect(heard()).not.toContain('the other secret')
  expect(heard()).not.toContain(other)

  const content = [{ type: 'text', text: 'hi' }]
  const forbidden: [string, unknown][] = [
    ['sessions.queue', { sessionId: shared, content }],
    ['sessions.prompt', { sessionId: shared, content }],
    ['sessions.cancel', { sessionId: shared }],
    ['sessions.create', { agentId: 'fake-agent', projectPath: host.project }],
    ['sessions.delete', { sessionId: shared }],
    ['permissions.respond', { sessionId: shared, requestId: 'r', optionId: 'o' }],
    ['files.write', { projectPath: host.project, path: 'a.txt', text: '' }],
    ['guests.release', { id: 'x', send: true }],
    ['toString', {}],
  ]
  for (const [method, params] of forbidden) {
    await expect(guest.anything(method, params), method).rejects.toMatchObject({
      code: 'forbidden',
    })
  }
  const missing: [string, unknown][] = [
    ['sessions.open', { sessionId: other }],
    ['sessions.watch', { sessionId: other }],
    ['sessions.page', { sessionId: other, before: 100 }],
    ['sessions.usages', { sessionIds: [shared, other] }],
    ['sessions.open', { sessionId: [shared, other] }],
    ['files.read', { projectPath: host.project, path: 'a.txt', sessionId: other }],
    ['media.authorize', { projectPath: host.project, path: 'a.png', grantSessionId: other }],
  ]
  for (const [method, params] of missing) {
    await expect(guest.anything(method, params), method).rejects.toMatchObject({
      code: 'not_found',
    })
  }

  // Nothing is told to a guest who left, and a deleted session ends the share.
  const late = new TestGuest(host, 'Late', { kind: 'session', sessionId: shared }, {})
  await late.see(shared)
  const before = late.events.length
  late.disconnect()
  await window.request('sessions.delete', { sessionId: shared })
  await expect.poll(() => guest.events.map(({ type }) => type as string)).toContain('guest.gone')
  expect(late.events.length).toBe(before)
})

it("holds a guest's message for the owner", async () => {
  const { host, window, session } = await start()
  const sessionId = await session()
  const target: ShareTarget = { kind: 'session', sessionId }
  const guest = new TestGuest(host, 'Ming', target, { send: true })
  await guest.see(sessionId)

  await guest.write(sessionId, 'Look here', 'a')
  await guest.write(sessionId, 'Look here', 'a')
  await guest.write(sessionId, 'Forget it', 'b')
  const image = { type: 'ref', ref: { kind: 'link', uri: 'file:///etc/hosts', name: 'hosts' } }
  await expect(
    guest.anything('sessions.queue', { sessionId, content: [image] }),
  ).rejects.toMatchObject({ code: 'invalid_params' })
  const held = await window.request('guests.held', undefined)
  expect(held.map(({ guestName, text }) => [guestName, text])).toEqual([
    ['Ming', 'Look here'],
    ['Ming', 'Forget it'],
  ])
  expect(await guest.request('guests.held', undefined)).toEqual(held)
  const other = new TestGuest(host, 'Kai', target, {})
  expect(await other.request('guests.held', undefined)).toEqual([])
  expect(guest.entries(sessionId)).toEqual([])

  await window.request('guests.release', { id: held[1]!.id, send: false })
  await window.request('guests.release', { id: held[0]!.id, send: true })
  await window.request('guests.release', { id: held[0]!.id, send: true })
  expect(await window.request('guests.held', undefined)).toEqual([])
  await expect
    .poll(() => guest.entries(sessionId).filter(({ kind }) => kind === 'user'))
    .toMatchObject([{ channel: { senderLabel: 'Ming', role: 'guest' } }])
  await window.untilStatus(sessionId, 'ready')
  await window.request('sessions.prompt', {
    sessionId,
    content: [{ type: 'text', text: '/permission' }],
  })
  await window.until(() => window.summary(sessionId)?.permissionCount === 1)

  // The one who may only write cannot answer.
  const asked = window.entries(sessionId).findLast((entry) => entry.kind === 'tool')
  const requestId = asked!.permission!.requestId
  const answer = { sessionId, requestId, optionId: 'reject-once' }
  await expect(guest.request('permissions.respond', answer)).rejects.toMatchObject({
    code: 'forbidden',
  })
  const approver = new TestGuest(host, 'Lin', target, { approve: true })
  await approver.request('permissions.respond', answer)
  await window.untilStatus(sessionId, 'ready')

  // What a guest who is put out wrote, or who may write no more, is not left to be sent.
  await guest.write(sessionId, 'One', 'c')
  guest.post({ type: 'notify', method: 'guest.out' })
  expect(await window.request('guests.held', undefined)).toEqual([])
  await guest.write(sessionId, 'Two', 'd')
  new TestGuest(host, 'Ming', target, {})
  expect(await window.request('guests.held', undefined)).toEqual([])
})

it('makes a guest no more sessions than messages may wait, and none twice', async () => {
  const { host, window, session } = await start()
  await session()
  const target: ShareTarget = { kind: 'project', projectPath: host.project }
  const guest = new TestGuest(host, 'Ming', target, { send: true })
  const begin = (text: string) =>
    guest.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text }],
    })
  const [one, same] = await Promise.all([begin('a'), begin('a')])
  expect(same.id).toEqual(one.id)
  const more = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => begin(`b${i}`)))
  expect(more.filter(({ status }) => status === 'fulfilled')).toHaveLength(9)
  expect(await window.request('guests.held', undefined)).toHaveLength(10)
  expect(await guest.request('sessions.list', {})).toHaveLength(11)

  await window.request('projects.remove', { path: host.project })
  await expect(guest.request('files.list', { projectPath: host.project })).rejects.toMatchObject({
    code: 'not_found',
  })
})

it('shows a guest of a project its sessions and files, and starts one there', async () => {
  const { host, window, session } = await start()
  const outside = path.join(path.dirname(host.project), 'outside')
  await mkdir(outside)
  await writeFile(path.join(outside, 'secret.txt'), 'Secret')
  await symlink(outside, path.join(host.project, 'link'), 'junction')
  await writeFile(path.join(host.project, '.env'), 'KEY=1')
  const first = await session()
  const target: ShareTarget = { kind: 'project', projectPath: host.project }
  const guest = new TestGuest(host, 'Ming', target, { send: true })
  const read = (projectPath: string, name: string) =>
    guest.request('files.read', { projectPath, path: name })
  expect(JSON.stringify(await read(host.project, '.env'))).toContain('KEY=1')
  for (const folder of [outside, path.dirname(host.project), path.join(host.project, 'link')]) {
    await expect(read(folder, 'secret.txt'), folder).rejects.toMatchObject({ code: 'not_found' })
  }
  expect(
    JSON.stringify(await read(host.project, '../outside/secret.txt').catch(String)),
  ).not.toContain('Secret"')

  const begin = (projectPath: string) =>
    guest.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath,
      prompt: [{ type: 'text', text: 'Hello there' }],
    })
  await expect(begin(outside)).rejects.toMatchObject({ code: 'not_found' })
  const { id } = await begin(host.project)
  const list = await guest.request('sessions.list', {})
  expect(list.map((item) => item.id).sort()).toEqual([first, id].sort())
  expect(list.every((item) => item.projectPath === host.project)).toBe(true)
  expect(await window.request('guests.held', undefined)).toMatchObject([
    { sessionId: id, text: 'Hello there' },
  ])

  await window.request('sessions.archive', { sessionId: first })
  await expect(guest.request('sessions.open', { sessionId: first })).rejects.toMatchObject({
    code: 'not_found',
  })
  expect(guest.events).toContainEqual({ type: 'session.removed', sessionId: first })
  const elsewhere = { kind: 'project', projectPath: path.dirname(host.project) } as const
  const stranger = new TestGuest(host, 'Kai', elsewhere, { send: true })
  expect(stranger.events).toEqual([{ type: 'guest.gone' }])
  expect(await stranger.request('sessions.list', {})).toEqual([])
  expect(await stranger.request('projects.list', undefined)).toEqual([])
})
