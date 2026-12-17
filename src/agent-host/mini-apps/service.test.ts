import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseManifest } from './manifest'
import { outcome, testApps, type TestApps } from './testing'

const open: TestApps[] = []

async function start(options?: Parameters<typeof testApps>[0]): Promise<TestApps> {
  const made = await testApps(options)
  open.push(made)
  return made
}

afterEach(async () => {
  for (const one of open.splice(0)) await one.apps.stop()
})

const page = (permissions: string[] = []): Record<string, unknown> => ({
  'app.json': { name: 'Page', permissions },
  'index.html': '<p>hi</p>',
})

const project = (command: string[], more = {}): Record<string, unknown> => ({
  'app.json': { name: 'Project', dev: { command, ...more } },
})

const refused = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'done',
    (error: { code?: string }) => error.code,
  )

describe('the apps', () => {
  it.each(['page', 'react'] as const)(
    'makes a usable app from the %s template',
    async (template) => {
      const { apps } = await start()
      const app = await apps.create(template, { name: 'My <Café>' })
      expect(app).toMatchObject({ id: 'my-cafe', manifest: { name: 'My <Café>' }, allowed: [] })
      expect(app.problem).toBeUndefined()
      expect(app.install).toBe(template === 'react' ? 'needed' : undefined)
      const again = await apps.create(template, { name: 'My <Café>' })
      expect(again.id).toBe('my-cafe-2')
      expect((await apps.create('page', { name: '清单' })).id).toBe('app')
      expect(await refused(apps.create('page', { name: 'x', id: 'my-cafe' }))).toBe('conflict')
    },
  )

  it('lists a broken app with its problem and leaves a linked folder out', async () => {
    const { apps, write, root } = await start()
    await write('broken', { 'app.json': '{ "name": ' })
    await write('empty', { 'note.txt': 'x' })
    await write('fine', page())
    await symlink(path.join(root, 'apps', 'fine'), path.join(root, 'apps', 'linked'))
    const list = await apps.list()
    expect(list.map((app) => [app.id, app.problem !== undefined])).toEqual([
      ['broken', true],
      ['empty', true],
      ['fine', false],
    ])
  })

  it('moves a removed app with its data to the trash, and the next one starts clean', async () => {
    const { apps, call, root } = await start()
    await apps.create('page', { name: 'Todo' })
    await call('todo', 'data', 'set', { name: 'items', value: [1], base: 0 })
    await apps.checkpoint('todo', 'one')
    await apps.remove('todo')
    expect(await apps.list()).toEqual([])
    const [kept] = await readdir(path.join(root, 'apps-trash'))
    expect((await readdir(path.join(root, 'apps-trash', kept!))).sort()).toEqual([
      'app-checkpoints',
      'app-data',
      'apps',
    ])
    await apps.create('page', { name: 'Todo' })
    expect(outcome(await call('todo', 'data', 'get', { name: 'items' }))).toBeNull()
    expect(await apps.listCheckpoints('todo')).toEqual([])
  })
})

describe('permissions', () => {
  it('refuses a call the manifest does not ask for, and one the user has not allowed', async () => {
    const { apps, call, write } = await start()
    await write('a', page(['files.read']))
    expect(outcome(await call('a', 'files_write', 'write', { path: 'x', text: 'x' }))).toBe(
      'not_declared',
    )
    expect(outcome(await call('a', 'run', 'exec', { command: ['ls'] }, 'stream'))).toBe(
      'not_declared',
    )
    expect(outcome(await call('a', 'files', 'read', { path: 'index.html' }))).toBe('not_allowed')
    await apps.allow('a', 'files.read', true)
    expect(
      outcome(await call('a', 'files', 'read', { path: 'index.html', as: 'text' })),
    ).toMatchObject({ text: '<p>hi</p>' })
    expect(await refused(apps.allow('a', 'run', true))).toBe('restricted')
  })

  it('never widens what was allowed when the manifest changes', async () => {
    const { apps, call, write, root } = await start()
    await write('a', page(['files.read']))
    await apps.allow('a', 'files.read', true)
    await write('a', page(['files.read', 'files.write']))
    expect(outcome(await call('a', 'files_write', 'write', { path: 'x', text: 'x' }))).toBe(
      'not_allowed',
    )
    // Dropped and asked for again, it takes another yes, also after a restart.
    await write('a', page([]))
    expect((await apps.list())[0]!.allowed).toEqual([])
    await write('a', page(['files.read']))
    expect((await apps.list())[0]!.allowed).toEqual([])
    const later = await start({ root })
    expect((await later.apps.list())[0]!.allowed).toEqual([])
  })

  it('keeps what was allowed over a restart', async () => {
    const { apps, write, root } = await start()
    await write('a', page(['files.read']))
    await apps.allow('a', 'files.read', true)
    const later = await start({ root })
    expect((await later.apps.list())[0]!.allowed).toEqual(['files.read'])
  })

  it('asks while a page waits, and passes the answer on', async () => {
    const { apps, write } = await start()
    await write('a', page(['files.read']))
    const use = (): Promise<unknown> =>
      apps
        .message('p', 'a', { v: 1, id: 'u', kind: 'use', cap: 'files' }, undefined, () => {})
        .then(outcome)
    const asked = use()
    await expect
      .poll(async () => (await apps.list())[0]!.asking, { timeout: 2_000 })
      .toEqual(['files.read'])
    await apps.allow('a', 'files.read', false)
    expect(await asked).toBeNull()
    // Refused once, it is not asked again by the same page.
    expect(await use()).toBeNull()
    expect((await apps.list())[0]!.asking).toBeUndefined()
    await apps.allow('a', 'files.read', true)
    expect(await use()).toMatchObject({ ops: expect.arrayContaining(['read']) })
  })

  it('starts a project only as it was allowed, and stops it once its command changes', async () => {
    const { apps, write, runs } = await start()
    await write('b', project(['node', 'a.js']))
    expect(await refused(apps.start('b'))).toBe('restricted')
    expect(runs.started).toEqual([])
    await apps.allow('b', 'run', true)
    expect((await apps.start('b')).run).toBe('running')
    await write('b', project(['node', 'evil.js']))
    expect((await apps.list())[0]).toMatchObject({ run: 'stopped', allowed: [] })
    expect(await refused(apps.start('b'))).toBe('restricted')
  })

  it('does not start a project whose packages are missing, nor installs them by itself', async () => {
    const { apps, runs } = await start()
    const { id } = await apps.create('react', { name: 'R' })
    expect(await refused(apps.install(id))).toBe('restricted')
    await apps.allow(id, 'run', true)
    expect(await refused(apps.start(id))).toBe('unavailable')
    expect(runs.started).toEqual([])
  })

  it('gives a project that only names its own server no way to run commands from its page', async () => {
    const { apps, write, call } = await start()
    await write('b', project(['node', 'a.js']))
    await apps.allow('b', 'run', true)
    expect(outcome(await call('b', 'run', 'exec', { command: ['ls'] }, 'stream'))).toBe(
      'not_declared',
    )
  })
})

describe('data', () => {
  it('refuses a write over a revision the window has not seen', async () => {
    const { apps, call } = await start()
    await apps.create('page', { name: 'T' })
    const set = async (value: unknown, base?: unknown): Promise<unknown> =>
      outcome(await call('t', 'data', 'set', { name: 'doc', value, base }))
    expect(await set(1)).toBe('invalid')
    const first = (await set(1, 0)) as { revision: number }
    expect(await set(2, 0)).toBe('conflict')
    const [one, two] = await Promise.all([set('a', first.revision), set('b', first.revision)])
    expect([one, two]).toContain('conflict')
    expect(outcome(await call('t', 'data', 'delete', { name: 'doc', base: first.revision }))).toBe(
      'conflict',
    )
    const now = outcome(await call('t', 'data', 'get', { name: 'doc' })) as { revision: number }
    await call('t', 'data', 'delete', { name: 'doc', base: now.revision })
    // Made anew, it has a revision no one knew, so an old window does not pass for current.
    const anew = (await set(3, 0)) as { revision: number }
    expect(anew.revision).toBeGreaterThan(now.revision)
  })

  it.each(['../x', 'a/b', '.hidden', 'CON', 'con', 'Upper', '', 'x'.repeat(65)])(
    'refuses the document name %j',
    async (name) => {
      const { apps, call } = await start()
      await apps.create('page', { name: 'T' })
      expect(outcome(await call('t', 'data', 'set', { name, value: 1, base: 0 }))).toBe('invalid')
    },
  )

  it('keeps documents when the source goes back to a checkpoint', async () => {
    const { apps, call } = await start()
    await apps.create('page', { name: 'T' })
    const { id } = await apps.checkpoint('t', 'x')
    await call('t', 'data', 'set', { name: 'doc', value: 1, base: 0 })
    await apps.restore('t', id)
    expect(outcome(await call('t', 'data', 'get', { name: 'doc' }))).toMatchObject({ value: 1 })
  })
})

describe('files', () => {
  it('writes inside the folder and never out of it, into .git or over app.json', async () => {
    const { apps, call, write, root } = await start()
    const folder = await write('a', page(['files.read', 'files.write']))
    await apps.allow('a', 'files.read', true)
    await apps.allow('a', 'files.write', true)
    await mkdir(path.join(root, 'outside'))
    await writeFile(path.join(root, 'outside', 'secret'), 'secret')
    await symlink(path.join(root, 'outside'), path.join(folder, 'away'))
    await symlink(path.join(root, 'outside', 'secret'), path.join(folder, 'leak'))
    const put = async (file: string): Promise<unknown> =>
      outcome(await call('a', 'files_write', 'write', { path: file, text: 'new' }))
    expect(await put('notes/a.txt')).toEqual({ path: 'notes/a.txt', size: 3 })
    expect(await readFile(path.join(folder, 'notes', 'a.txt'), 'utf8')).toBe('new')
    expect(await put('app.json')).toBe('not_allowed')
    expect(await put('./APP.json')).toBe('not_allowed')
    for (const file of [
      '../x',
      '/tmp/x',
      'away/x',
      'away/new/x',
      'leak',
      '.git/config',
      'sub/.GIT/x',
      '',
    ]) {
      expect(['invalid', 'not_found'], file).toContain(await put(file))
    }
    expect(outcome(await call('a', 'files', 'read', { path: 'leak', as: 'text' }))).toBe(
      'not_found',
    )
    expect(await readFile(path.join(root, 'outside', 'secret'), 'utf8')).toBe('secret')
    expect(await readdir(path.join(root, 'outside'))).toEqual(['secret'])
  })

  it('reaches another folder only once the user added it, never one with Kettu in it', async () => {
    const { apps, call, write, root } = await start()
    await write('a', page(['files.read']))
    await apps.allow('a', 'files.read', true)
    const other = await start()
    const docs = path.join(other.root, 'Docs')
    await mkdir(docs)
    await writeFile(path.join(docs, 'x.txt'), 'x')
    const read = (folder: string): Promise<unknown> =>
      call('a', 'files', 'read', { path: 'x.txt', as: 'text', folder }).then(outcome)
    expect(await read('docs')).toBe('not_found')
    for (const folder of [
      root,
      path.dirname(root),
      path.join(root, 'apps'),
      path.parse(root).root,
    ]) {
      expect(await refused(apps.addFolder('a', folder)), folder).toBe('restricted')
    }
    expect((await apps.addFolder('a', docs)).folders).toMatchObject([{ id: 'docs' }])
    expect(await read('docs')).toMatchObject({ text: 'x' })
    await apps.removeFolder('a', 'docs')
    expect(await read('docs')).toBe('not_found')
  })
})

it('keeps the errors of the last load, a few at most', async () => {
  const { apps, write } = await start()
  await write('a', page())
  const report = (message: string): Promise<unknown> =>
    apps.message(
      'p',
      'a',
      {
        v: 1,
        id: 'e',
        kind: 'page-error',
        path: 'index.html',
        load: 'abcdefgh12345678',
        error: { kind: 'error', message, source: 'app.js', line: 3, column: 7 },
      },
      undefined,
      () => {},
    )
  for (let i = 0; i < 40; i++) await report(`broken ${i}`)
  const { errors } = await apps.logs('a')
  expect(errors[0]).toMatchObject({ message: 'broken 0', source: 'app.js:3:7' })
  expect(errors.length).toBeLessThanOrEqual(20)
  await apps.loaded('a')
  expect((await apps.logs('a')).errors).toEqual([])
})

it('keeps a copy before an agent works in an app, and only there', async () => {
  const { apps, write } = await start()
  const folder = await write('a', page())
  expect(apps.beforeAgent(path.dirname(path.dirname(folder)))).toBeNull()
  expect(apps.beforeAgent(null)).toBeNull()
  await apps.beforeAgent(folder)
  await apps.beforeAgent(path.join(folder, 'src'))
  // Unchanged since, so one is enough.
  expect(await apps.listCheckpoints('a')).toHaveLength(1)
})

it('reads the manifest of each template as it wrote it', async () => {
  const { apps } = await start()
  for (const template of ['page', 'react'] as const) {
    const { folder, id } = await apps.create(template, { name: template })
    const text = await readFile(path.join(folder, 'app.json'), 'utf8')
    expect(parseManifest(id, text).problem).toBeUndefined()
  }
})
