import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ControlJson, ControlNode } from '@shared/control-tree'
import type { SettingsAnswer, SettingsAsk } from '../settings/tools'
import { tempFolder } from '../testing/temp'
import { ControlAudit } from './audit'
import { ControlGrants } from './grants'
import { ControlTreeService, shownJson, type ControlAccess } from './service'

async function setup(options: { waitMs?: number } = {}) {
  const userDataPath = await tempFolder('kettu-control-tree-')
  const values: Record<string, ControlJson> = { size: 3, risky: false, secretish: 'hunter2' }
  const access: Record<string, ControlAccess> = { s: 'direct', plan: 'ask', bot: 'none' }
  const cards: { sessionId: string; ask: SettingsAsk; answer(a: SettingsAnswer): void }[] = []
  const recorded = vi.fn()
  const settle = vi.fn()
  const runs = vi.fn(async (): Promise<ControlJson> => null)
  const service = new ControlTreeService({
    userDataPath,
    log: () => {},
    enabled: () => true,
    owner: (id) => (id === 'sub' ? 's' : id in access ? id : null),
    access: (id) => access[id] ?? 'none',
    ask: (sessionId, ask) => {
      let answer!: (a: SettingsAnswer) => void
      const answered = new Promise<SettingsAnswer>((resolve) => (answer = resolve))
      cards.push({ sessionId, ask, answer })
      return { entryId: `e${cards.length}`, answer: answered }
    },
    recorded,
    settle,
    words: (key) => key,
    changed: () => {},
    waitMs: options.waitMs ?? 5_000,
  })
  const nodes: ControlNode[] = [
    { path: '/settings/size', kind: 'value', schema: { type: 'integer' }, writable: true },
    {
      path: '/settings/risky',
      kind: 'value',
      schema: { type: 'boolean' },
      writable: true,
      always: true,
    },
    { path: '/settings/secretish', kind: 'value', schema: { type: 'string' }, writable: true },
    { path: '/settings/go', kind: 'action' },
  ]
  service.tree.mount('test', 'settings', {
    list: async (segments) => (segments.length === 0 ? nodes : []),
    read: async ([name]) => values[name!]!,
    write: async ([name], value) => {
      values[name!] = value
    },
    run: runs,
  })
  const call = (sessionId: string, name: string, input: unknown) =>
    service.call({ sessionId, project: '' }, name, input)
  const write = (sessionId: string, name: string, value: unknown) =>
    call(sessionId, 'control_write', { path: `/settings/${name}`, value })
  return { service, values, access, cards, recorded, settle, runs, call, write, userDataPath }
}

const text = (result: { content: unknown }): string => JSON.stringify(result.content)

it('asks in a card that shows the path and both values, and writes only on yes', async () => {
  const { values, cards, settle, write } = await setup()
  const no = write('s', 'size', 5)
  await expect.poll(() => cards.length).toBe(1)
  expect(cards[0]!.ask).toMatchObject({
    items: [{ name: '/settings/size', from: { text: '3' }, to: { text: '5' } }],
    control: { kind: 'write', path: '/settings/size' },
  })
  expect(values.size).toBe(3)
  cards[0]!.answer({ decision: 'keep' })
  expect(await no).toMatchObject({ isError: true, structuredContent: { code: 'denied' } })
  expect(values.size).toBe(3)

  const yes = write('sub', 'size', 5)
  await expect.poll(() => cards.length).toBe(2)
  expect(cards[1]!.sessionId).toBe('s')
  cards[1]!.answer({ decision: 'change' })
  expect((await yes).isError).toBeUndefined()
  expect(values.size).toBe(5)
  expect(settle).toHaveBeenLastCalledWith('s', 'e2', { kind: 'changed' })
})

it('keeps one card while the same call is repeated, and acts once', async () => {
  const { cards, runs, call } = await setup({ waitMs: 30 })
  const go = () => call('s', 'control_run', { path: '/settings/go' })
  expect(text(await go())).toContain('has not answered')
  expect(text(await go())).toContain('has not answered')
  expect(cards).toHaveLength(1)
  expect(runs).not.toHaveBeenCalled()
  cards[0]!.answer({ decision: 'change' })
  expect(text(await go())).toContain('Ran /settings/go')
  expect(runs).toHaveBeenCalledTimes(1)
})

it('refuses the sessions that act on others’ words, outside callers, and one that became such', async () => {
  const { service, values, access, cards, call, write } = await setup()
  for (const [name, input] of [
    ['control_list', {}],
    ['control_read', { path: '/settings/size' }],
    ['control_write', { path: '/settings/size', value: 9 }],
    ['control_run', { path: '/settings/go' }],
  ] as const) {
    for (const id of ['bot', 'nobody']) {
      expect((await call(id, name, input)).structuredContent).toMatchObject({ code: 'denied' })
    }
    const outside = { sessionId: 's', project: '', external: true } as never
    expect((await service.call(outside, name, input)).structuredContent).toMatchObject({
      code: 'denied',
    })
  }
  expect(cards).toHaveLength(0)
  const late = write('s', 'size', 9)
  await expect.poll(() => cards.length).toBe(1)
  access.s = 'none'
  cards[0]!.answer({ decision: 'change' })
  expect((await late).structuredContent).toMatchObject({ code: 'denied' })
  expect(values.size).toBe(3)
})

it('lets a grant through only for its session, its prefix, and what does not always ask', async () => {
  const { service, values, access, cards, recorded, write } = await setup()
  await expect(service.grant('/', { session: 's' }, 15)).rejects.toThrow()
  await expect(service.grant('/ssh', { session: 's' }, 15)).rejects.toThrow()
  await expect(service.grant('/settings', { session: 'bot' }, 15)).rejects.toThrow()
  await expect(service.grant('/settings', { session: 's' }, 999 as 15)).rejects.toThrow()
  await service.grant('/settings', { session: 's' }, 15)

  await write('s', 'size', 6)
  expect(values.size).toBe(6)
  expect(cards).toHaveLength(0)
  expect(recorded).toHaveBeenCalledTimes(1)

  // Asked whatever was granted: a row that opens something up, plan mode, and another session.
  void write('s', 'risky', true)
  await expect.poll(() => cards.length).toBe(1)
  access.s = 'ask'
  void write('s', 'size', 7)
  await expect.poll(() => cards.length).toBe(2)
  access.s = 'direct'
  void write('plan', 'size', 7)
  await expect.poll(() => cards.length).toBe(3)
  expect(values).toMatchObject({ size: 6, risky: false })

  service.sessionsEnded(['s'])
  expect((await service.state()).grants).toEqual([])
  await service.grant('/settings', { session: 's' }, 15)
  await service.setRoot('settings', false)
  expect((await service.state()).grants).toEqual([])
  expect((await write('s', 'size', 8)).structuredContent).toMatchObject({ code: 'unavailable' })
})

it('ends a grant on time and keeps its prefix to whole segments', () => {
  vi.useFakeTimers()
  try {
    const changed = vi.fn()
    const grants = new ControlGrants({ changed })
    grants.give({ session: 's' }, '/settings/app', 15)
    expect(grants.covers({ session: 's' }, '/settings/app/x')).toBe(true)
    expect(grants.covers({ session: 's' }, '/settings/appearance')).toBe(false)
    expect(grants.covers({ computer: 's' }, '/settings/app')).toBe(false)
    vi.advanceTimersByTime(15 * 60_000)
    expect(grants.covers({ session: 's' }, '/settings/app')).toBe(false)
    expect(changed).toHaveBeenLastCalledWith('end', expect.anything())
  } finally {
    vi.useRealTimers()
  }
})

it('lets another computer read, and change only under a grant given here', async () => {
  const { service, values, cards } = await setup()
  expect(await service.remote('mac', { kind: 'read', path: '/settings/size' })).toEqual({
    ok: true,
    value: 3,
  })
  const write = { kind: 'write', path: '/settings/size', value: 9 } as const
  expect(await service.remote('mac', write)).toMatchObject({ ok: false, code: 'denied' })
  for (const root of ['/computers', '/computers/x/settings', '/artifacts']) {
    expect(await service.remote('mac', { kind: 'list', path: root })).toMatchObject({
      ok: false,
      code: 'unavailable',
    })
  }
  expect(values.size).toBe(3)
  await service.grant('/settings', { computer: 'mac' }, 15)
  expect(await service.remote('other', write)).toMatchObject({ code: 'denied' })
  expect(
    await service.remote('mac', { kind: 'write', path: '/settings/risky', value: true }),
  ).toMatchObject({ code: 'denied' })
  expect(await service.remote('mac', write)).toEqual({ ok: true, value: 9 })
  expect(cards).toHaveLength(0)
})

it('records who did what on disk without any value, and stays off after a restart', async () => {
  const { service, cards, call, write, userDataPath } = await setup()
  await call('s', 'control_read', { path: '/settings/secretish' })
  await call('s', 'control_read', { path: 'token=abc123' })
  const refused = write('s', 'secretish', 'swordfish')
  await expect.poll(() => cards.length).toBe(1)
  cards[0]!.answer({ decision: 'keep' })
  await refused
  const { records } = await service.records({})
  expect(records.map(({ kind, outcome }) => `${kind} ${outcome}`)).toEqual([
    'write denied',
    'read invalid_input',
    'read ok',
  ])
  expect(records[0]).toMatchObject({ path: '/settings/secretish', sessionId: 's' })
  const file = path.join(userDataPath, 'state', 'control-audit.jsonl')
  expect(await readFile(file, 'utf8')).not.toMatch(/hunter2|swordfish|abc123/)
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
})

it('keeps the record within its size', async () => {
  const userDataPath = await tempFolder('kettu-control-audit-')
  const audit = new ControlAudit(userDataPath, () => {}, 2_000)
  for (let at = 1; at <= 200; at++)
    audit.add({ at, kind: 'read', path: '/settings', outcome: 'ok' })
  const { records } = await audit.list({ limit: 3 })
  expect(records.map(({ at }) => at)).toEqual([200, 199, 198])
  const file = path.join(userDataPath, 'state', 'control-audit.jsonl')
  expect((await stat(file)).size).toBeLessThanOrEqual(2_000)
  expect((await stat(`${file}.1`)).size).toBeLessThanOrEqual(2_000)
})

it('writes out what a card would not show, and refuses what it cannot show whole', async () => {
  expect(shownJson('a‮b​')).toBe('"a\\u{202e}b\\u{200b}"')
  const { cards, write } = await setup()
  const result = await write('s', 'secretish', 'x'.repeat(20_000))
  expect(result.structuredContent).toMatchObject({ code: 'invalid_input' })
  expect(cards).toHaveLength(0)
})
