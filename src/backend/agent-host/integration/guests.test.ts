import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type {
  GuestChange,
  GuestContract,
  GuestEntry,
  GuestEvent,
  GuestMethod,
  GuestSnapshot,
} from '@shared/guest'
import type { PortChannel } from '@shared/port-channel'
import type { GuestRights, ShareTarget } from '@shared/remote/share'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** A guest's port as the remote host opens it, but with none of its checks. */
class TestGuest {
  readonly events: GuestEvent[] = []
  readonly raw: string[] = []
  private listener: (message: unknown) => void = () => {}
  private closed: () => void = () => {}
  private readonly answers = new Map<number, (message: Record<string, unknown>) => void>()
  private nextId = 1

  constructor(host: TestHost, name: string, target: ShareTarget, rights: Partial<GuestRights>) {
    const port: PortChannel = {
      send: (message) => this.receive(structuredClone(message) as Record<string, unknown>),
      onMessage: (listener) => (this.listener = listener),
      onClose: (listener) => (this.closed = listener),
      close: () => {},
    }
    host.host.connectGuest(port, {
      id: `${name}-id`,
      name,
      shareId: 'share',
      target,
      rights: { send: false, approve: false, ...rights },
    })
  }

  private receive(message: Record<string, unknown>): void {
    this.raw.push(JSON.stringify(message))
    if (message.type === 'event') this.events.push(message.event as GuestEvent)
    else this.answers.get(message.id as number)?.(message)
  }

  ask<M extends GuestMethod>(
    method: M,
    params: GuestContract[M]['params'],
  ): Promise<GuestContract[M]['result']> {
    return this.anything(method, params) as Promise<GuestContract[M]['result']>
  }

  anything(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.answers.set(id, (message) =>
        message.type === 'response'
          ? resolve(message.result)
          : reject(message.error as unknown as Error),
      )
      this.listener({ type: 'request', id, method, params })
    })
  }

  notify(method: string): void {
    this.listener({ type: 'notify', method })
  }

  leave(): void {
    this.closed()
  }

  /** What the guest's page would show: the snapshot with the changes told since. */
  shown(snapshot: GuestSnapshot, sessionId: string): GuestEntry[] {
    const entries = [...snapshot.entries]
    const at = (id: string): number => entries.findIndex((entry) => entry.id === id)
    const apply = (change: GuestChange): void => {
      if (change.op === 'put') {
        const index = at(change.entry.id)
        if (index < 0) entries.push(change.entry)
        else entries[index] = change.entry
      } else if (change.op === 'text') {
        const entry = entries[at(change.id)]
        if (entry?.kind === 'agent') entry.markdown += change.text
      } else if (change.op === 'reset') entries.length = 0
      else if (change.op === 'cut') entries.splice(at(change.id))
    }
    for (const event of this.events) {
      if (event.type === 'guest.changes' && event.sessionId === sessionId) {
        event.changes.forEach(apply)
      }
    }
    return entries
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

it('lets a guest watch one shared session live and reach nothing else', async () => {
  const { host, window, session } = await start()
  const [shared, other] = [await session(), await session()]
  const guest = new TestGuest(host, 'Ming', { kind: 'session', sessionId: shared }, {})
  expect(await guest.ask('guest.sessions', {})).toMatchObject([{ id: shared }])
  const snapshot = await guest.ask('guest.watch', { sessionId: shared })

  const prompt = (sessionId: string, text: string) =>
    window.request('sessions.prompt', { sessionId, content: [{ type: 'text', text }] })
  await prompt(other, 'the other secret')
  await prompt(shared, '/thinking')
  await window.untilStatus(other, 'ready')
  await window.untilStatus(shared, 'ready')

  // What the guest pieced together is what the host would show someone who joins now.
  const fresh = new TestGuest(host, 'Late', { kind: 'session', sessionId: shared }, {})
  const now = await fresh.ask('guest.watch', { sessionId: shared })
  await expect.poll(() => guest.shown(snapshot, shared)).toEqual(now.entries)
  expect(now.entries.map(({ kind }) => kind)).toEqual(
    expect.arrayContaining(['user', 'agent']) as string[],
  )
  expect(now.entries.every(({ kind }) => (kind as string) !== 'thought')).toBe(true)
  expect(now.entries[0]).toMatchObject({ by: { kind: 'owner' }, text: '/thinking' })
  expect(guest.raw.join()).not.toContain('the other secret')
  expect(guest.raw.join()).not.toContain(other)
  expect(guest.raw.join()).not.toContain(host.project)

  const forbidden: [string, unknown][] = [
    ['guest.send', { sessionId: shared, text: 'hi', requestId: 'r1' }],
    ['guest.answer', { sessionId: shared, requestId: 'r', optionId: 'o' }],
    ['guest.start', { text: 'hi', requestId: 'r2' }],
    ['guest.files', { path: '' }],
    ['guest.file', { path: 'a.txt' }],
    ['sessions.list', {}],
    ['sessions.prompt', { sessionId: shared, content: [{ type: 'text', text: 'hi' }] }],
    ['settings.get', {}],
    ['guests.release', { id: 'x', send: true }],
    ['toString', {}],
  ]
  for (const [method, params] of forbidden) {
    await expect(guest.anything(method, params), method).rejects.toMatchObject({
      code: 'forbidden',
    })
  }
  await expect(guest.ask('guest.watch', { sessionId: other })).rejects.toMatchObject({
    code: 'not_found',
  })
  await expect(guest.ask('guest.older', { sessionId: other, before: 100 })).rejects.toMatchObject({
    code: 'not_found',
  })
  await expect(guest.anything('guest.watch', { sessionId: 7 })).rejects.toMatchObject({
    code: 'invalid_params',
  })

  // Nothing is told to a guest who left, and a deleted session ends the share.
  const heard = fresh.events.length
  fresh.leave()
  await window.request('sessions.delete', { sessionId: shared })
  await expect.poll(() => guest.events.at(-1)).toEqual({ type: 'guest.gone' })
  expect(fresh.events.length).toBe(heard)
})

it("holds a guest's message for the owner", async () => {
  const { host, window, session } = await start()
  const sessionId = await session()
  const target: ShareTarget = { kind: 'session', sessionId }
  const guest = new TestGuest(host, 'Ming', target, { send: true })
  const snapshot = await guest.ask('guest.watch', { sessionId })
  const write = (text: string, requestId: string) =>
    guest.ask('guest.send', { sessionId, text, requestId })

  await write('Look here', 'a')
  await write('Look here', 'a')
  await write('Forget it', 'b')
  const held = await window.request('guests.held', undefined)
  expect(held.map(({ guestName, text }) => [guestName, text])).toEqual([
    ['Ming', 'Look here'],
    ['Ming', 'Forget it'],
  ])
  expect(guest.shown(snapshot, sessionId)).toEqual([])

  await window.request('guests.release', { id: held[1]!.id, send: false })
  await window.request('guests.release', { id: held[0]!.id, send: true })
  await window.request('guests.release', { id: held[0]!.id, send: true })
  expect(await window.request('guests.held', undefined)).toEqual([])
  await expect
    .poll(() => guest.shown(snapshot, sessionId).filter(({ kind }) => kind === 'user'))
    .toMatchObject([{ by: { kind: 'guest', name: 'Ming' }, text: 'Look here' }])
  await window.untilStatus(sessionId, 'ready')
  await window.request('sessions.prompt', {
    sessionId,
    content: [{ type: 'text', text: '/permission' }],
  })
  await window.until(() => window.summary(sessionId)?.permissionCount === 1)

  // The one who may only write cannot answer; the one who may is offered no lasting answer.
  const tool = () =>
    guest
      .shown(snapshot, sessionId)
      .findLast((entry) => entry.kind === 'tool' && (entry.request || entry.answer))
  await expect.poll(() => (tool() as { request?: unknown } | undefined)?.request).toBeTruthy()
  const { request } = tool() as { request: { requestId: string; options: { id: string }[] } }
  expect(request.options.map(({ id }) => id)).toEqual(['allow-once', 'reject-once'])
  const { requestId } = request
  await expect(
    guest.ask('guest.answer', { sessionId, requestId, optionId: 'allow-once' }),
  ).rejects.toMatchObject({ code: 'forbidden' })
  const approver = new TestGuest(host, 'Lin', target, { approve: true })
  await expect(
    approver.ask('guest.answer', { sessionId, requestId, optionId: 'allow-always' }),
  ).rejects.toMatchObject({ code: 'forbidden' })
  await approver.ask('guest.answer', { sessionId, requestId, optionId: 'reject-once' })
  await expect
    .poll(() => (tool() as { answer?: unknown }).answer)
    .toEqual({ kind: 'reject_once', by: 'Lin' })
  await window.untilStatus(sessionId, 'ready')

  // What a guest who is put out wrote, or who may write no more, is not left to be sent.
  await write('One', 'c')
  guest.notify('guest.out')
  expect(await window.request('guests.held', undefined)).toEqual([])
  await write('Two', 'd')
  new TestGuest(host, 'Ming', target, {})
  expect(await window.request('guests.held', undefined)).toEqual([])
})

it('makes a guest no more sessions than messages may wait, and none twice', async () => {
  const { host, window, session } = await start()
  await session()
  const target: ShareTarget = { kind: 'project', projectPath: host.project }
  const guest = new TestGuest(host, 'Ming', target, { send: true })
  const begin = (requestId: string) => guest.ask('guest.start', { text: 'hi', requestId })
  const [one, same] = await Promise.all([begin('a'), begin('a')])
  expect(same).toEqual(one)
  expect(await begin('a')).toEqual(one)
  const more = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => begin(`b${i}`)))
  expect(more.filter(({ status }) => status === 'fulfilled')).toHaveLength(9)
  expect(await window.request('guests.held', undefined)).toHaveLength(10)
  expect(await guest.ask('guest.sessions', {})).toHaveLength(11)

  await window.request('projects.remove', { path: host.project })
  await expect(guest.ask('guest.files', { path: '' })).rejects.toMatchObject({ code: 'not_found' })
})

it('shows a guest of a project its sessions and files, and starts one there', async () => {
  const { host, window, session } = await start()
  await writeFile(path.join(host.project, 'notes.txt'), 'Notes')
  const first = await session()
  const target: ShareTarget = { kind: 'project', projectPath: host.project }
  const guest = new TestGuest(host, 'Ming', target, { send: true })
  expect(await guest.ask('guest.sessions', {})).toMatchObject([{ id: first }])
  expect(await guest.ask('guest.file', { path: 'notes.txt' })).toEqual({ text: 'Notes' })

  const { sessionId } = await guest.ask('guest.start', { text: 'Hello there', requestId: 'a' })
  await expect
    .poll(() => guest.events.findLast((event) => event.type === 'guest.sessions')?.sessions)
    .toMatchObject([{ id: sessionId }, { id: first }])
  const [held] = await window.request('guests.held', undefined)
  expect(held).toMatchObject({ sessionId, text: 'Hello there' })

  await window.request('sessions.archive', { sessionId: first })
  await expect(guest.ask('guest.watch', { sessionId: first })).rejects.toMatchObject({
    code: 'not_found',
  })
  const elsewhere = { kind: 'project', projectPath: path.dirname(host.project) } as const
  const stranger = new TestGuest(host, 'Kai', elsewhere, { send: true })
  expect(stranger.events).toEqual([{ type: 'guest.gone' }])
  expect(await stranger.ask('guest.sessions', {})).toEqual([])
  await expect(stranger.ask('guest.start', { text: 'hi', requestId: 'b' })).rejects.toMatchObject({
    code: 'not_found',
  })
})
