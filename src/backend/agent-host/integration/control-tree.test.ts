import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { SettingsChangeEntry } from '@shared/thread'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeTarget } from '@shared/host-dispatch'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface Answer {
  text: string
  isError: boolean
}

async function rpc(
  host: TestHost,
  sessionId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const [server] = host.host.artifactService.servers(sessionId, host.project)
  if (!server || server.type !== 'http') throw new Error('Expected Kettu HTTP MCP server')
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const payload = (await response.json()) as {
    result?: Record<string, unknown>
    error?: { message: string }
  }
  if (!payload.result) throw new Error(payload.error?.message ?? `${method} failed`)
  return payload.result
}

async function call(
  host: TestHost,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> {
  const result = await rpc(host, sessionId, 'tools/call', { name, arguments: args })
  const content = result.content as { text: string }[]
  return { text: content.map(({ text }) => text).join('\n'), isError: result.isError === true }
}

async function newSession(host: TestHost, window: TestPort): Promise<string> {
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return id
}

function waiting(window: TestPort, sessionId: string): SettingsChangeEntry | undefined {
  return Object.values(window.replicas.get(sessionId)!.thread.byId).find(
    (entry): entry is SettingsChangeEntry =>
      entry?.kind === 'settings_change' && entry.outcome === null,
  )
}

async function answerNext(
  window: TestPort,
  sessionId: string,
  decision: 'change' | 'keep',
): Promise<SettingsChangeEntry> {
  await expect.poll(() => waiting(window, sessionId), { timeout: 10_000 }).toBeTruthy()
  const entry = waiting(window, sessionId)!
  await window.request('settings.answerChange', { sessionId, entryId: entry.id, decision })
  return entry
}

it('lets a session find, read and change Kettu through the tree, by the user’s cards', async () => {
  const userDataPath = await tempFolder('kettu-control-tree-')
  const host = await startTestHost({ userDataPath })
  hosts.push(host)
  const window = host.connect()
  const id = await newSession(host, window)

  const listed = (await rpc(host, id, 'tools/list', {})).tools as { name: string }[]
  const names = listed.map(({ name }) => name)
  expect(names).toEqual(expect.arrayContaining(['control_list', 'control_read', 'control_write']))
  const guide = await call(host, id, 'read_kettu_guide', { topic: 'control' })
  expect(guide.text).toContain('control_list')

  const roots = (await call(host, id, 'control_list', {})).text
  for (const root of ['settings', 'sessions', 'computers', 'ssh', 'plugins', 'artifacts']) {
    expect(roots).toContain(`/${root}/`)
  }
  expect((await call(host, id, 'control_list', { path: '/settings' })).text).toContain(
    '/settings/general/',
  )
  // What guards the user is not in the tree.
  for (const path of [
    '/settings/general/strict-permissions',
    '/settings/remote',
    '/settings/agents',
  ]) {
    expect((await call(host, id, 'control_read', { path })).isError).toBe(true)
  }

  const title = { path: `/sessions/${id}/title` }
  const before = JSON.parse((await call(host, id, 'control_read', title)).text) as string
  const refused = call(host, id, 'control_write', { ...title, value: 'Refused' })
  expect(await answerNext(window, id, 'keep')).toMatchObject({
    asked: true,
    control: { kind: 'write', path: title.path },
    items: [{ from: { text: JSON.stringify(before) }, to: { text: '"Refused"' } }],
  })
  expect(await refused).toMatchObject({ isError: true })
  expect(JSON.parse((await call(host, id, 'control_read', title)).text)).toBe(before)

  const allowed = call(host, id, 'control_write', { ...title, value: 'Named by the tree' })
  const card = await answerNext(window, id, 'change')
  expect(await allowed).toMatchObject({ isError: false })
  expect((await call(host, id, 'control_read', title)).text).toBe('"Named by the tree"')
  // It is no row of Settings, so nothing puts it back.
  await expect(
    window.request('settings.undoChange', { sessionId: id, entryId: card.id }),
  ).rejects.toMatchObject({ code: 'conflict' })

  await window.request('controlTree.grant', {
    prefix: `/sessions/${id}`,
    for: { session: id },
    minutes: 15,
  })
  expect(await call(host, id, 'control_write', { ...title, value: 'Under a grant' })).toMatchObject(
    { isError: false },
  )
  const { records } = await window.request('controlTree.audit', {})
  expect(records[0]).toMatchObject({ kind: 'write', path: title.path, granted: true })
  await window.request('controlTree.endGrant', {})

  const bad = { path: '/settings/general/session-titles', value: { x: 1 } }
  expect((await call(host, id, 'control_write', bad)).text).toContain('invalid_input')

  expect((await call(host, id, 'control_list', { path: '/computers' })).text).toContain(
    '/computers/this/',
  )
  for (const path of ['/ssh', '/plugins', '/artifacts']) {
    expect(await call(host, id, 'control_list', { path })).toMatchObject({ isError: false })
  }

  const page = [{ path: 'index.html', content: '<!doctype html><title>Plan</title><p>Plan</p>' }]
  const made = await rpc(host, id, 'tools/call', {
    name: 'create_artifact',
    arguments: { title: 'Plan', files: page },
  })
  const artifact = (made.structuredContent as { id?: string } | undefined)?.id
  expect(artifact, JSON.stringify(made)).toBeTruthy()
  expect((await call(host, id, 'control_list', { path: '/artifacts' })).text).toContain(artifact)
  const info = await call(host, id, 'control_read', { path: `/artifacts/${artifact}/info` })
  expect(info.text).toContain('Plan')

  // A session this one did not start offers no actions; one it started does, by a card.
  const other = await newSession(host, window)
  expect((await call(host, id, 'control_list', { path: `/sessions/${other}` })).text).not.toMatch(
    /\[action|write/,
  )
  const child = await rpc(host, id, 'tools/call', {
    name: 'start_session',
    arguments: { prompt: '/status', agent: 'fake-agent' },
  })
  const childId = (child.structuredContent as { id?: string } | undefined)?.id
  expect(childId, JSON.stringify(child)).toBeTruthy()
  // Its end is told to the session that started it, in a turn whose end would close a waiting card.
  const reported = (): boolean =>
    Object.values(window.replicas.get(id)!.thread.byId).some(
      (entry) => entry?.kind === 'user' && JSON.stringify(entry).includes(childId!),
    )
  await expect.poll(reported, { timeout: 10_000 }).toBe(true)
  await window.untilStatus(id, 'ready')
  const send = `/sessions/${childId}/send`
  expect((await call(host, id, 'control_list', { path: `/sessions/${childId}` })).text).toContain(
    `${send} [action, asks]`,
  )
  const sending = call(host, id, 'control_run', { path: send, input: { text: '/status' } })
  expect(await answerNext(window, id, 'change')).toMatchObject({
    control: { kind: 'run', path: send },
    items: [{ to: { text: '{"text":"/status"}' } }],
  })
  expect(await sending).toMatchObject({ isError: false })

  await window.request('controlTree.setRoot', { root: 'sessions', enabled: false })
  expect((await call(host, id, 'control_list', {})).text).not.toContain('/sessions')
  expect((await call(host, id, 'control_read', title)).text).toContain('unavailable')

  const log = await readFile(path.join(userDataPath, 'state', 'control-audit.jsonl'), 'utf8')
  expect(log).toContain(title.path)
  expect(log).not.toMatch(/Named by the tree|Under a grant|Refused/)
}, 60_000)

it('reaches another computer, which lets it read and change only what its user allows there', async () => {
  const far = await startTestHost()
  hosts.push(far)
  const farWindow = far.connect()
  const device = { id: 'near', name: 'Near' }
  const farPort = far.connect(device)
  const target: HostBridgeTarget = {
    hostId: 'far',
    name: 'Far',
    platform: 'darwin',
    online: true,
    self: false,
    projects: [],
    agents: [],
    load: null,
  }
  const hostBridge = async (asked: HostBridgeCall): Promise<HostBridgeAnswer> => {
    if (asked.kind === 'list_targets') return { ok: true, data: [target] }
    if (asked.kind !== 'control_tree') return { ok: false, code: 'failed', message: 'not here' }
    return { ok: true, data: await farPort.request('controlTree.remote', asked.call) }
  }
  const near = await startTestHost({ hostBridge })
  hosts.push(near)
  const window = near.connect()
  const id = await newSession(near, window)

  const roots = (await call(near, id, 'control_list', { path: '/computers/far' })).text
  expect(roots).toContain('/computers/far/state')
  expect(roots).toContain('/computers/far/settings/')
  expect(roots).not.toMatch(/far\/(computers|artifacts)/)

  const titles = { path: '/computers/far/settings/general/session-titles' }
  const node = (await call(near, id, 'control_list', titles)).text
  expect(node).toContain('[read]')
  const before = JSON.parse((await call(near, id, 'control_read', titles)).text) as boolean
  const write = { ...titles, value: !before }
  expect((await call(near, id, 'control_write', write)).text).toContain('denied')

  // Only that computer's own window lets it, never the computer that asks.
  const grant = {
    prefix: '/settings/general',
    for: { computer: 'near' },
    minutes: 15,
  } as const
  await expect(farPort.request('controlTree.grant', grant)).rejects.toMatchObject({
    code: 'forbidden',
  })
  await farWindow.request('controlTree.grant', grant)
  await expect(
    farWindow.request('controlTree.remote', { kind: 'read', path: '/settings' }),
  ).rejects.toMatchObject({ code: 'forbidden' })

  const changed = call(near, id, 'control_write', write)
  await answerNext(window, id, 'change')
  expect(await changed).toMatchObject({ isError: false })
  const { records } = await farWindow.request('controlTree.audit', {})
  expect(records.find(({ kind }) => kind === 'write')).toMatchObject({
    computer: 'near',
    outcome: 'ok',
    path: '/settings/general/session-titles',
  })
}, 60_000)

it('reads and changes what the web page showing the session keeps in its browser', async () => {
  const host = await startTestHost({ userDataPath: await tempFolder('kettu-page-settings-') })
  hosts.push(host)
  const page = host.connect({ id: 'page', name: 'Browser', pageSettings: true })
  const other = host.connect({ id: 'other', name: 'Browser', pageSettings: true })
  const id = await newSession(host, page)
  let codeSize = 'default'
  let seen = 0
  const answering = setInterval(() => {
    for (const event of page.events.slice(seen)) {
      if (event.type !== 'settings.page') continue
      codeSize = event.patch?.appearance?.codeSize ?? codeSize
      const settings = { appearance: { codeSize }, proxy: { mode: 'off' } } as never
      void page.request('settings.pageAnswer', { callId: event.callId, settings })
    }
    seen = page.events.length
  }, 5)
  try {
    const found = await call(host, id, 'find_settings', { query: 'code size' })
    expect(found.text).toContain('appearance.code-size')
    const changes = [{ id: 'appearance.code-size', value: 'large' }]
    expect(await call(host, id, 'change_settings', { changes })).toMatchObject({ isError: false })
    expect(codeSize).toBe('large')
    expect(other.events.some((event) => event.type === 'settings.page')).toBe(false)
    await page.untilEntry(id, (entry) => entry.kind === 'settings_change')
    const entryId = page.entries(id).find((entry) => entry.kind === 'settings_change')!.id
    await page.request('settings.undoChange', { sessionId: id, entryId })
    expect(codeSize).toBe('default')
  } finally {
    clearInterval(answering)
  }
  // Without a page the rows are no one's to change.
  page.disconnect()
  expect((await call(host, id, 'find_settings', { query: 'code size' })).text).not.toContain(
    'appearance.code-size',
  )
})
