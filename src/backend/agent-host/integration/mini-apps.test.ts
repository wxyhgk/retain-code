import { appendFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { AppSummary } from '@shared/mini-apps'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function tool(host: TestHost, sessionId: string, name: string, args: unknown) {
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
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[] }
  }
  if (result.isError) throw new Error(result.content[0]!.text)
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

it('makes an app by an agent, which clients see, run the calls of and go back with', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const port = host.connect()
  const phone = host.connect({ id: 'phone', name: 'Phone' } as never)
  const { id: sessionId } = await port.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  const made = await tool(host, sessionId, 'create_app', { name: 'To do', template: 'page' })
  expect(made).toMatchObject({ id: 'to-do', kind: 'page' })
  await phone.until(() => phone.events.some((event) => event.type === 'apps.changed'))
  const [app] = (await phone.request('apps.list', {})) as AppSummary[]
  expect(app).toMatchObject({ id: 'to-do', run: 'not-required', errors: 0 })

  const call = (op: string, args: unknown, kind = 'call') => ({
    id: 'to-do',
    message: { v: 1, id: 'm1', kind, cap: 'data', op, args },
    ...(kind === 'stream' ? { stream: 's1' } : {}),
  })
  void phone.request('apps.runtime', call('watch', {}, 'stream')).catch(() => {})
  await port.request('apps.runtime', call('set', { name: 'counter', value: { count: 1 }, base: 0 }))
  await phone.until(() => phone.events.some((event) => event.type === 'apps.runtime'))
  expect(await phone.request('apps.runtime', call('get', { name: 'counter' }))).toMatchObject({
    ok: true,
    value: { value: { count: 1 } },
  })

  // Its source is kept before an agent changes it, once per session and look.
  await tool(host, sessionId, 'app_status', { id: 'to-do' })
  expect(await port.request('apps.checkpoints', { id: 'to-do' })).toHaveLength(1)
  await appendFile(path.join(app!.folder, 'index.html'), '<!-- changed -->')
  const inside = await port.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: app!.folder,
  })
  expect(inside.id).toBeTruthy()
  expect(await port.request('apps.checkpoints', { id: 'to-do' })).toHaveLength(2)

  await expect(port.request('apps.remove', { id: '../project' })).rejects.toMatchObject({
    code: 'invalid_params',
  })
  await port.request('apps.remove', { id: 'to-do' })
  expect(await port.request('apps.list', {})).toEqual([])
})
