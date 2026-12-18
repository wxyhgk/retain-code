import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { appControls } from './controls'
import { testApps, type TestApps } from './testing'

const stops: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function start(): Promise<TestApps> {
  const made = await testApps()
  stops.push(() => made.apps.stop())
  return made
}

const code = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'done',
    (error: { code?: string }) => error.code,
  )

const value = (path: string, document: string, writable?: boolean): Record<string, unknown> => ({
  path,
  description: path,
  kind: 'value',
  ...(writable === undefined ? {} : { writable }),
  schema: {},
  source: { type: 'data', document },
})

it('lists, reads and writes the documents an app offers while it is closed', async () => {
  const { apps, write } = await start()
  await write('todo', {
    'app.json': {
      name: 'To do',
      controls: [value('list/items', 'items', true), value('list/log', 'log')],
    },
    'index.html': '',
  })
  await write('broken', { 'app.json': '{' })
  const tree = appControls(apps)
  expect(await tree.list([])).toEqual([
    { path: '/apps/todo', kind: 'directory', description: 'To do' },
  ])
  expect(await tree.list(['todo'])).toEqual([{ path: '/apps/todo/list', kind: 'directory' }])
  expect(await tree.list(['todo', 'list'])).toMatchObject([
    { path: '/apps/todo/list/items', kind: 'value', writable: true },
    { path: '/apps/todo/list/log', kind: 'value', writable: false },
  ])
  expect(await tree.read(['todo', 'list', 'items'])).toBeNull()
  await tree.write(['todo', 'list', 'items'], [{ text: 'milk' }])
  expect(await tree.read(['todo', 'list', 'items'])).toEqual([{ text: 'milk' }])
  expect(await code(tree.write(['todo', 'list', 'log'], 1))).toBe('denied')
  expect(await code(tree.read(['todo', 'other']))).toBe('unavailable')
  expect(await code(tree.read(['broken', 'x']))).toBe('unavailable')
  expect(await code(tree.run(['todo', 'list', 'items'], null))).toBe('unavailable')
})

it('asks the backend, started only when the user allowed its commands', async () => {
  const asked: string[] = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += String(chunk)))
    request.on('end', () => {
      asked.push(`${request.method} ${request.url} ${body}`)
      if (request.url === '/api/moved') response.writeHead(302, { location: '/api/count' }).end()
      else response.end(JSON.stringify({ count: 2 }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  stops.push(() => new Promise((resolve) => server.close(resolve)))
  const { apps, write, runs } = await start()
  const at = (path: string, kind = 'value', writable = true): Record<string, unknown> => ({
    path,
    description: path,
    kind,
    ...(kind === 'value' ? { writable } : {}),
    schema: {},
    source: { type: 'backend', path: `/api/${path}` },
  })
  await write('b', {
    'app.json': {
      name: 'B',
      dev: { command: ['node', 'x'], backend: { command: ['node', 'y'] } },
      controls: [at('count'), at('add', 'action'), at('moved')],
    },
  })
  runs.backendAt = { host: '127.0.0.1', port: (server.address() as AddressInfo).port }
  const tree = appControls(apps)
  expect(await tree.list(['b'])).toHaveLength(3)
  expect(await code(tree.read(['b', 'count']))).toBe('denied')
  expect(runs.started).toEqual([])
  await apps.allow('b', 'run', true)
  expect(await tree.read(['b', 'count'])).toEqual({ count: 2 })
  await tree.write(['b', 'count'], 5)
  expect(await tree.run(['b', 'add'], { by: 1 })).toEqual({ count: 2 })
  expect(await code(tree.read(['b', 'moved']))).toBe('failed')
  expect(asked).toEqual([
    'GET /api/count ',
    'PUT /api/count 5',
    'POST /api/add {"by":1}',
    'GET /api/moved ',
  ])
})
