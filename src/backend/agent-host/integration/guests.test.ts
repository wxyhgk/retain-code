import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { HostMethod } from '@shared/agent-host'
import { LEAST_RIGHTS, type GuestRights, type ShareTarget } from '@shared/remote/share'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** A guest's port as the remote host opens it, but with none of its checks. */
class TestGuest extends TestPort {
  constructor(
    host: TestHost,
    name: string,
    target: ShareTarget,
    rights: Partial<GuestRights>,
    agent = false,
  ) {
    super()
    host.host.connectGuest(this, {
      id: `${name}-id`,
      name,
      shareId: 'share',
      target,
      rights: { ...LEAST_RIGHTS, ...rights },
      agent,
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
  // An allow for good reaches past the session.
  for (const [method, decision] of [
    ['browser.answerOrigin', 'project'],
    ['computer.answerApp', 'always'],
    ['devices.answerAccess', 'always'],
  ] as const) {
    await expect(
      approver.anything(method, { sessionId, entryId: 'e', decision }),
    ).rejects.toMatchObject({ code: 'forbidden' })
  }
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

it("sends a trusted guest's messages at once, and in a session of their own too", async () => {
  const { host, window, session } = await start()
  const sessionId = await session()
  const target: ShareTarget = { kind: 'project', projectPath: host.project }
  const guest = new TestGuest(host, 'Ming', target, { send: true, direct: true })
  await guest.see(sessionId)
  await guest.write(sessionId, 'Go on', 'a')
  await guest.write(sessionId, 'Go on', 'a')
  const said = (id: string) => window.entries(id).filter(({ kind }) => kind === 'user')
  await window.untilStatus(sessionId, 'ready')
  await expect
    .poll(() => said(sessionId))
    .toMatchObject([{ channel: { senderLabel: 'Ming', role: 'guest' } }])
  const { id } = await guest.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
    prompt: [{ type: 'text', text: 'Start here' }],
  })
  await window.open(id)
  await expect.poll(() => JSON.stringify(said(id))).toContain('Start here')
  expect(await window.request('guests.held', undefined)).toEqual([])
})

it('takes from a guest only files they send, and lets each reach only their own', async () => {
  const { host, window, session } = await start()
  const sessionId = await session()
  const secret = path.join(host.project, 'secret.txt')
  await writeFile(secret, 'Secret')
  const target: ShareTarget = { kind: 'session', sessionId }
  const guest = new TestGuest(host, 'Ming', target, { send: true })
  const other = new TestGuest(host, 'Kai', target, { send: true })
  await guest.see(sessionId)
  for (const source of [
    { filePath: secret },
    { folderPath: host.project },
    { projectPath: host.project, path: 'secret.txt' },
    { grantId: 'g' },
  ]) {
    await expect(guest.anything('attachments.add', { source, thumb: null })).rejects.toMatchObject({
      code: 'invalid_params',
    })
  }
  const add = (from: TestGuest, text: string, extra = {}) =>
    from.request('attachments.add', {
      source: {
        bytes: new TextEncoder().encode(text).buffer as ArrayBuffer,
        mimeType: 'text/plain',
        name: 'notes.txt',
        ...extra,
      },
      thumb: null,
    })
  // The bytes alone count, whatever else the request names.
  const file = await add(guest, 'Read me', { filePath: secret })
  const read = await guest.request('attachments.read', { id: file.id })
  expect(new TextDecoder().decode(read.bytes)).toBe('Read me')

  const mine = await add(other, 'Mine')
  const owners = await window.request('attachments.add', {
    source: { bytes: new ArrayBuffer(3), mimeType: 'text/plain', name: 'o.txt' },
    thumb: null,
  })
  const sent = (id: string) => ({
    sessionId,
    content: [{ type: 'ref', ref: { kind: 'attachment', attachment: { ...file, id } } }],
  })
  for (const { id } of [mine, owners]) {
    for (const [method, params] of [
      ['attachments.read', { id }],
      ['attachments.remove', { id }],
      ['attachments.update', { id, thumb: null, scaled: null }],
      ['sessions.queue', sent(id)],
    ] as const) {
      await expect(guest.anything(method, params), method).rejects.toMatchObject({
        code: 'not_found',
      })
    }
  }
  expect(await guest.request('attachments.held', { ids: [file.id, mine.id] })).toEqual([file.id])

  await guest.anything('sessions.queue', sent(file.id))
  const [held] = await window.request('guests.held', undefined)
  expect(held).toMatchObject({ text: '', attachments: [{ id: file.id, name: 'notes.txt' }] })
  await window.request('guests.release', { id: held!.id, send: true })
  await expect
    .poll(() => JSON.stringify(window.entries(sessionId).filter(({ kind }) => kind === 'user')))
    .toContain('notes.txt')

  // What was written and dropped, or belongs to a guest put out, leaves no file behind.
  const dropped = await add(guest, 'Drop')
  await guest.anything('sessions.queue', sent(dropped.id))
  other.post({ type: 'notify', method: 'guest.out' })
  guest.post({ type: 'notify', method: 'guest.out' })
  await expect
    .poll(() => window.request('attachments.held', { ids: [dropped.id, mine.id] }))
    .toEqual([])
})

it('lets the people of a session talk beside it, out of sight of the agent', async () => {
  const { host, window, session } = await start()
  const [shared, other] = [await session(), await session()]
  const target: ShareTarget = { kind: 'session', sessionId: shared }
  const guest = new TestGuest(host, 'Ming', target, {})
  const second = new TestGuest(host, 'Kai', target, {})
  const anchor = {
    kind: 'file' as const,
    projectPath: host.project,
    path: 'a.ts',
    lines: [3, 5] as [number, number],
    quote: 'const a = 1',
  }
  const post = (from: TestPort, id: string, sessionId = shared) =>
    from.request('discussion.post', { sessionId, id, text: `Note ${id}`, anchor })
  await post(window, 'one')
  await post(guest, 'two')
  await post(guest, 'two')
  const notes = await second.request('discussion.list', { sessionId: shared })
  expect(notes).toMatchObject([
    { id: 'one', guest: null, anchor, settled: false },
    { id: 'two', guest: { id: 'Ming-id', name: 'Ming' } },
  ])
  await expect
    .poll(() => second.events.filter(({ type }) => type === 'discussion.note'))
    .toHaveLength(2)

  // A comment points at nothing the guest cannot open.
  await expect(
    guest.request('discussion.post', {
      sessionId: shared,
      id: 'far',
      text: 'Look',
      anchor: { ...anchor, projectPath: path.dirname(host.project) },
    }),
  ).rejects.toMatchObject({ code: 'not_found' })

  // Nobody speaks for another, and no guest changes what another said.
  await expect(post(guest, 'one')).rejects.toMatchObject({ code: 'invalid_params' })
  for (const [from, id] of [
    [guest, 'one'],
    [second, 'two'],
  ] as const) {
    await expect(
      from.request('discussion.remove', { sessionId: shared, id }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      from.request('discussion.settle', { sessionId: shared, id, settled: true }),
    ).rejects.toMatchObject({ code: 'forbidden' })
  }
  await window.request('discussion.settle', { sessionId: shared, id: 'two', settled: true })
  await window.request('discussion.remove', { sessionId: shared, id: 'one' })
  expect(await guest.request('discussion.list', { sessionId: shared })).toMatchObject([
    { id: 'two', settled: true },
  ])

  // Another session's discussion is as far away as the session.
  await post(window, 'three', other)
  await expect(guest.request('discussion.list', { sessionId: other })).rejects.toMatchObject({
    code: 'not_found',
  })
  expect(JSON.stringify(guest.events)).not.toContain('Note three')
  expect(window.entries(shared)).toEqual([])

  const flood = Array.from({ length: 40 }, (_, i) => post(second, `f${i}`))
  const kept = (await Promise.allSettled(flood)).filter(({ status }) => status === 'fulfilled')
  expect(kept).toHaveLength(30)
})

it("lets a guest's agent read, talk and suggest, marked as one and never without end", async () => {
  const { host, window, session } = await start()
  const sessionId = await session()
  const target: ShareTarget = { kind: 'session', sessionId }
  const all: GuestRights = { send: true, direct: false, approve: true, take: true }
  const agent = new TestGuest(host, 'Codex', target, all, true)
  const person = new TestGuest(host, 'Ming', target, all)
  const post = (from: TestGuest, id: string) =>
    from.anything('discussion.post', {
      sessionId,
      id,
      text: `Note ${id}`,
      anchor: null,
      // Nobody says who they are in what they send.
      guest: { id: 'Codex-id', name: 'Codex', agent: from === person },
      agent: from === person,
    })

  await post(agent, 'a1')
  await post(person, 'p1')
  expect(
    (await person.request('discussion.list', { sessionId })).map(({ guest }) => guest),
  ).toEqual([
    { id: 'Codex-id', name: 'Codex', agent: true },
    { id: 'Ming-id', name: 'Ming' },
  ])
  for (const [method, params] of [
    ['sessions.cancel', { sessionId }],
    ['permissions.respond', { sessionId, requestId: 'r', optionId: 'o' }],
    ['sessions.create', { agentId: 'fake-agent', projectPath: host.project }],
    ['discussion.settle', { sessionId, id: 'a1', settled: true }],
    ['discussion.remove', { sessionId, id: 'a1' }],
  ] as const) {
    await expect(agent.anything(method, params), method).rejects.toMatchObject({
      code: 'forbidden',
    })
  }

  // Two agents answer each other until a person has to say something.
  const second = new TestGuest(host, 'Claude', target, all, true)
  for (let i = 0; i < 4; i++) {
    await post(agent, `x${i}`)
    await post(second, `y${i}`)
  }
  await expect(post(second, 'more')).rejects.toMatchObject({ code: 'busy' })
  await window.request('discussion.settle', { sessionId, id: 'x0', settled: true })
  await post(second, 'after')
  // One agent says six things in a minute, whoever speaks in between.
  await post(person, 'p2')
  await expect(post(agent, 'late')).resolves.toBeDefined()
  await expect(post(agent, 'late2')).rejects.toMatchObject({ code: 'busy' })

  for (const id of ['1', '2', '3']) await agent.write(sessionId, `Suggest ${id}`, id)
  await expect(agent.write(sessionId, 'Suggest 4', '4')).rejects.toMatchObject({ code: 'busy' })
  await person.write(sessionId, 'Mine', 'm')
  const held = await window.request('guests.held', undefined)
  expect(held.map((message) => message.agent)).toEqual([true, true, true, undefined])
  for (const { id } of held) {
    await window.request('guests.release', { id, send: id === held[0]!.id })
  }
  await expect
    .poll(() => window.entries(sessionId).filter(({ kind }) => kind === 'user'))
    .toMatchObject([{ channel: { senderLabel: 'Codex', role: 'guest-agent' } }])
  // Free places do not let it write without end.
  for (const id of ['5', '6', '7']) await agent.write(sessionId, `Suggest ${id}`, id)
  for (const { id } of await window.request('guests.held', undefined)) {
    await window.request('guests.release', { id, send: false })
  }
  await expect(agent.write(sessionId, 'Suggest 8', '8')).rejects.toMatchObject({ code: 'busy' })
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
