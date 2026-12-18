import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { AgentTimersFile } from '../agent-timers/manager'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function callTool(
  host: TestHost,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean }> {
  const [server] = host.host.artifactService.servers(sessionId, host.project)
  if (!server || server.type !== 'http') throw new Error('Expected Kettu HTTP MCP server')
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const payload = (await response.json()) as {
    result?: { isError?: boolean }
    error?: { message: string }
  }
  if (!payload.result) throw new Error(payload.error?.message ?? 'MCP tool call failed')
  return payload.result
}

it('wakes the session that set a timer after a restart, and drops those of an archived one', async () => {
  const userDataPath = await tempFolder('kettu-agent-timers-')
  const first = await startTestHost({ userDataPath })
  hosts.push(first)
  const window = first.connect()
  const ids: string[] = []
  for (let i = 0; i < 2; i++) {
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: first.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/status' }],
    })
    await window.untilStatus(id, 'ready')
    ids.push(id)
  }
  const [kept, archived] = ids as [string, string]

  const set = await callTool(first, kept, 'set_timer', { in_minutes: 20, note: 'Check the build' })
  expect(set.isError).not.toBe(true)
  await callTool(first, kept, 'set_timer', { in_minutes: 30, note: 'Cancelled by the user' })
  await callTool(first, archived, 'set_timer', { in_minutes: 20, note: 'Never' })
  const timers = await window.request('timers.list', { sessionId: kept })
  expect(timers.map((timer) => timer.note)).toEqual(['Check the build', 'Cancelled by the user'])
  await expect(
    window.request('timers.cancel', { sessionId: kept, id: '../x' }),
  ).rejects.toMatchObject({ code: 'invalid_params' })
  expect(await window.request('timers.cancel', { sessionId: archived, id: timers[1]!.id })).toEqual(
    { cancelled: false },
  )
  expect(await window.request('timers.cancel', { sessionId: kept, id: timers[1]!.id })).toEqual({
    cancelled: true,
  })
  await window.request('sessions.archive', { sessionId: archived })
  expect(await window.request('timers.list', { sessionId: archived })).toEqual([])
  await first.stop()
  hosts.splice(hosts.indexOf(first), 1)

  // The time passes while Kettu is closed.
  const file = path.join(userDataPath, 'state', 'agent-timers.json')
  const stored = JSON.parse(await readFile(file, 'utf8')) as AgentTimersFile
  expect(stored.timers.map((timer) => timer.sessionId)).toEqual([kept])
  stored.timers[0]!.createdAt -= 60 * 60_000
  stored.timers[0]!.at -= 60 * 60_000
  await writeFile(file, JSON.stringify(stored))

  const second = await startTestHost({ userDataPath, projectDir: first.project })
  hosts.push(second)
  const after = second.connect()
  const left = (event: HostEvent): boolean =>
    event.type === 'timers.changed' && event.sessionId === kept && event.timers.length === 0
  await expect.poll(() => after.events.some(left), { timeout: 10_000 }).toBe(true)
  const { entries } = await after.open(kept)
  const wakes = entries.filter(
    (entry) =>
      entry.kind === 'user' && JSON.stringify(entry.content).includes('a timer you set yourself'),
  )
  expect(wakes).toHaveLength(1)
  expect(wakes[0]).toMatchObject({ kettu: true })
  expect(JSON.stringify(wakes[0])).toContain('Check the build')
})
