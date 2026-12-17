import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { outcome, testApps, type TestApps } from './testing'

let made: TestApps

async function start(): Promise<string> {
  made = await testApps()
  const folder = await made.write('a', {
    'app.json': { name: 'A', permissions: ['run'] },
    'index.html': '',
  })
  await made.apps.allow('a', 'run', true)
  return folder
}

afterEach(() => made.apps.stop())

const node = (script: string, more = {}): Promise<unknown> =>
  made
    .call('a', 'run', 'exec', { command: [process.execPath, '-e', script], ...more }, 'stream')
    .then(outcome)

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const output = (): string =>
  made.events.map((event) => (event as { text?: string }).text ?? '').join('')

it('runs a program by its arguments, with no shell between', async () => {
  const folder = await start()
  await mkdir(path.join(folder, 'sub'))
  const script = 'console.log(process.argv[1], process.cwd()); process.exit(3)'
  const command = [process.execPath, '-e', script, '$(whoami); echo *']
  const end = await made.call('a', 'run', 'exec', { command, cwd: 'sub' }, 'stream')
  expect(outcome(end)).toBe('done')
  expect(output()).toContain('$(whoami); echo * ')
  expect(output()).toContain(`a${path.sep}sub`)
  expect(made.events.at(-1)).toMatchObject({ type: 'exit', code: 3, stopped: null })
})

it('refuses shell lines, folders outside the app and programs that are not there', async () => {
  const folder = await start()
  await symlink(made.root, path.join(folder, 'up'))
  const run = async (args: unknown): Promise<unknown> =>
    outcome(await made.call('a', 'run', 'exec', args, 'stream'))
  expect(await run({ command: 'ls -la' })).toBe('invalid')
  expect(await run({ command: [] })).toBe('invalid')
  expect(await run({ command: ['x'], timeoutMs: 1e9 })).toBe('invalid')
  for (const cwd of ['..', '/', 'up', 'missing']) {
    expect(['invalid', 'not_found'], cwd).toContain(await run({ command: ['node'], cwd }))
  }
  expect(await run({ command: ['no-such-program-here'] })).toBe('failed')
  expect(made.events).toEqual([])
})

it('ends a program at its time or output limit', async () => {
  await start()
  await node('setInterval(() => {}, 1000)', { timeoutMs: 300 })
  expect(made.events.at(-1)).toMatchObject({ type: 'exit', stopped: 'time' })
  made.events.length = 0
  await node('const s = "x".repeat(65536); setInterval(() => process.stdout.write(s), 1)')
  expect(made.events.at(-1)).toMatchObject({ type: 'exit', stopped: 'output' })
  expect(output().length).toBe(1024 * 1024)
}, 30_000)

it('ends a program and its children when the page goes or the permission does', async () => {
  const folder = await start()
  await writeFile(path.join(folder, 'child.js'), 'setInterval(() => {}, 1000)')
  const script =
    "const c = require('child_process').spawn(process.execPath, ['child.js']);" +
    "console.log(c.pid + ' ' + process.pid); setInterval(() => {}, 1000)"
  const stops = [
    () => Promise.resolve(made.apps.portClosed('port')),
    () => made.apps.allow('a', 'run', false),
  ]
  for (const stop of stops) {
    made.events.length = 0
    const running = node(script)
    await expect.poll(output, { timeout: 10_000 }).toMatch(/\d+ \d+\n/)
    const pids = output().trim().split(' ').map(Number)
    await stop()
    await running
    await expect.poll(() => pids.some(alive), { timeout: 10_000 }).toBe(false)
  }
  expect(await node('0')).toBe('not_allowed')
}, 30_000)

it('installs packages only by the command the user allowed, and says how it ended', async () => {
  await start()
  const install = (code: number): Record<string, unknown> => ({
    'package.json': {},
    'app.json': {
      name: 'P',
      dev: {
        command: ['node', 'x'],
        install: [
          process.execPath,
          '-e',
          `console.log('fetching'); if (${code} === 0) fs.mkdirSync('node_modules'); process.exit(${code})`,
        ],
      },
    },
  })
  const { apps, write } = made
  await write('p', install(1))
  await apps.allow('p', 'run', true)
  expect((await apps.install('p')).install).toBe('running')
  const state = async (): Promise<unknown> => (await apps.summary('p')).install
  await expect.poll(state, { timeout: 10_000 }).toBe('failed')
  expect((await apps.logs('p')).lines).toContain('fetching')
  await write('p', install(0))
  await expect(apps.install('p')).rejects.toMatchObject({ code: 'restricted' })
  await apps.allow('p', 'run', true)
  await apps.install('p')
  await expect.poll(state, { timeout: 10_000 }).toBeUndefined()
  expect((await apps.start('p')).run).toBe('running')
}, 30_000)
