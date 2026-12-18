import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppPart, AppResponse } from '@shared/app-pages'
import type { AppPermission } from '@shared/mini-apps'
import type { Platform } from '@shared/platform'
import { processControl } from '../system/process-tree'
import { AppPages, type PageApp } from './pages'
import { appEnvironment, AppRunner, type RunnableApp } from './runner'

// Real small servers in a temporary folder, with this Node.js.
const platform = process.platform as Platform
const PORT = 'port-of-the-test'

const SERVER = `
const http = require('node:http'), { spawn } = require('node:child_process'), fs = require('node:fs')
const port = Number(process.argv[2])
fs.writeFileSync('env.json', JSON.stringify(process.env))
if (process.argv[3] === 'stubborn') {
  process.on('SIGTERM', () => {})
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1e3)'], { detached: true, stdio: 'ignore' })
  fs.writeFileSync('child.pid', String(child.pid))
}
console.log('\\u001b[32mready\\u001b[0m soon')
const server = http.createServer((req, res) => {
  if (req.url === '/crash') { res.end('bye'); console.error('it broke'); setTimeout(() => process.exit(3), 20); return }
  if (req.url === '/away') { res.writeHead(302, { location: 'http://127.0.0.1:1/secret' }).end(); return }
  if (req.url === '/near') { res.writeHead(302, { location: '/landed' }).end(); return }
  if (req.url === '/large') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('x'.repeat(3 * 1024 * 1024)); return }
  if (req.url === '/slow') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\\n\\n'); setTimeout(() => res.end('data: 2\\n\\n'), 600); return }
  if (req.method === 'POST') { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res.end(req.url + ' ' + b)); return }
  res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'a=b', 'content-security-policy': 'x' })
  res.end(JSON.stringify({ url: req.url, headers: req.headers }))
})
server.listen(port, process.argv[3] === 'open' ? '0.0.0.0' : '127.0.0.1')
`

let folder: string
let allowed: Set<AppPermission>
let runner: AppRunner
let changes: string[]

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(test: () => boolean | Promise<boolean>, ms = 8_000): Promise<void> {
  const end = Date.now() + ms
  while (!(await test())) {
    if (Date.now() > end) throw new Error('It did not happen in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function app(...args: string[]): RunnableApp {
  return {
    id: 'demo',
    folder,
    dev: { command: [process.execPath, 'server.cjs', '{port}', ...args] },
  }
}

beforeEach(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-app-')))
  await writeFile(path.join(folder, 'server.cjs'), SERVER)
  allowed = new Set(['run'])
  changes = []
  runner = new AppRunner({
    platform,
    env: () => ({ ...process.env, KETTU_TOKEN: 'k', ANTHROPIC_API_KEY: 'a', GH_TOKEN: 'g' }),
    allowed: () => allowed.has('run'),
    control: processControl(platform),
    changed: (id) => changes.push(runner.state(id).run),
    log: () => {},
    timings: { graceMs: 400, quitGraceMs: 300, readyMs: 5_000, pollMs: 20 },
  })
})

afterEach(async () => {
  await runner.stopAll()
  await rm(folder, { recursive: true, force: true })
})

describe('an app’s programs', () => {
  it('run on a loopback port, without Kettu’s and the agents’ secrets', async () => {
    expect(await runner.start(app())).toMatchObject({ run: 'running' })
    const { host, port } = runner.address('demo')!
    expect(host).toBe('127.0.0.1')
    expect((await fetch(`http://${host}:${port}/`)).status).toBe(200)
    expect(runner.logs('demo')).toContain('ready soon')
    const env = JSON.parse(await readFile(path.join(folder, 'env.json'), 'utf8')) as object
    expect(env).toMatchObject({ PORT: String(port), HOST: '127.0.0.1' })
    for (const name of ['KETTU_TOKEN', 'ANTHROPIC_API_KEY', 'GH_TOKEN', 'NODE_OPTIONS']) {
      expect(env).not.toHaveProperty(name)
    }
  })

  it('run only once the user allowed it', async () => {
    allowed.clear()
    expect(await runner.start(app())).toMatchObject({ run: 'failed', problem: /allowed/ })
    await expect(readFile(path.join(folder, 'env.json'))).rejects.toThrow()
  })

  it('start from the app’s folder or PATH alone, with no shell', async () => {
    const outside = { ...app(), dev: { command: ['../../bin/sh', '-c', 'true'] } }
    expect(await runner.start(outside)).toMatchObject({ run: 'failed' })
    const text = 'a; touch owned $(touch owned)'
    const literal = { ...app(), dev: { command: [process.execPath, 'server.cjs', '{port}', text] } }
    expect(await runner.start(literal)).toMatchObject({ run: 'running' })
    await expect(readFile(path.join(folder, 'owned'))).rejects.toThrow()
  })

  it('that crash leave a state and their last words, and start again', async () => {
    await runner.start(app())
    const { port } = runner.address('demo')!
    await fetch(`http://127.0.0.1:${port}/crash`)
    await until(() => runner.state('demo').run === 'failed')
    expect(runner.state('demo').problem).toContain('3')
    expect(runner.address('demo')).toBeNull()
    expect(runner.logs('demo')).toContain('it broke')
    expect(await runner.start(app())).toMatchObject({ run: 'running' })
    expect(changes).toEqual(['starting', 'running', 'failed', 'starting', 'running'])
  })

  it('that never answer, or answer other computers, fail', async () => {
    const quiet = {
      ...app(),
      dev: { command: [process.execPath, '-e', 'setInterval(()=>{},1e3)'] },
    }
    const impatient = new AppRunner({
      platform,
      env: () => process.env,
      allowed: () => true,
      control: processControl(platform),
      changed: () => {},
      log: () => {},
      timings: { readyMs: 300, graceMs: 300 },
    })
    expect(await impatient.start(quiet)).toMatchObject({ run: 'failed' })
    await impatient.stopAll()
    const reachable = Object.values(os.networkInterfaces())
      .flat()
      .some((address) => address && !address.internal && address.family === 'IPv4')
    if (reachable) {
      expect(await runner.start(app('open'))).toMatchObject({
        run: 'failed',
        problem: expect.stringContaining('127.0.0.1') as string,
      })
    }
  })

  it.skipIf(platform === 'win32')(
    'stop whole, a child in a group of its own too, when they ignore SIGTERM',
    async () => {
      await runner.start(app('stubborn'))
      const child = Number(await readFile(path.join(folder, 'child.pid'), 'utf8'))
      expect(alive(child)).toBe(true)
      const { port } = runner.address('demo')!
      await runner.stop('demo')
      await until(() => !alive(child), 2_000)
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow()
      expect(runner.state('demo')).toEqual({ run: 'stopped', backend: 'stopped' })
    },
  )

  it('stopped while starting do not come up later, and start again after', async () => {
    const first = runner.start(app())
    await new Promise((resolve) => setTimeout(resolve, 30))
    await runner.stop('demo')
    await first
    expect(runner.state('demo').run).toBe('stopped')
    expect(await runner.start(app())).toMatchObject({ run: 'running' })
  })

  it.skipIf(platform === 'win32')(
    'end when the host is killed',
    async () => {
      // A host of its own, in this folder, that runs one app and is then killed outright.
      const { build } = await import('vite')
      const here = path.dirname(fileURLToPath(import.meta.url))
      const out = path.join(folder, 'host')
      await build({
        configFile: false,
        logLevel: 'error',
        resolve: { alias: { '@shared': path.resolve(here, '../../../common/shared') } },
        build: {
          ssr: path.join(here, '../testing/app-host.ts'),
          outDir: out,
          target: 'node22',
          rolldownOptions: { output: { entryFileNames: 'host.mjs' } },
        },
        ssr: { noExternal: true },
      })
      const host = spawn(process.execPath, [path.join(out, 'host.mjs'), folder], {
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      const port = await new Promise<string>((resolve) =>
        host.stdout.once('data', (data: Buffer) => resolve(data.toString().trim())),
      )
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)
      host.kill('SIGKILL')
      await until(() =>
        fetch(`http://127.0.0.1:${port}/`).then(
          () => false,
          () => true,
        ),
      )
    },
    60_000,
  )

  it('leave out what looks like a secret by name or by value', () => {
    const env = appEnvironment(
      {
        PATH: '/bin',
        LANG: 'en',
        KEYBOARD: 'us',
        NPM_TOKEN: '1',
        DB_PASSWORD: '2',
        OPENAI_BASE_URL: '3',
        ELECTRON_RUN_AS_NODE: '1',
        HTTPS_PROXY: 'http://me:pw@proxy:1',
        HTTP_PROXY: 'http://proxy:1',
        SSH_AUTH_SOCK: '/s',
      },
      platform,
    )
    expect(env).toEqual({ PATH: '/bin', LANG: 'en', KEYBOARD: 'us', HTTP_PROXY: 'http://proxy:1' })
  })
})

describe('an app’s pages', () => {
  let pages: AppPages
  let current: PageApp
  let written: string[] = []

  const get = (url: string, over: object = {}): Promise<AppResponse> =>
    pages.fetch(PORT, {
      id: 'demo',
      url,
      method: 'GET',
      headers: { accept: 'text/html', cookie: 'secret=1', origin: 'https://x', host: 'evil' },
      built: false,
      ...over,
    })
  const textOf = (answer: AppResponse): string => Buffer.from(answer.bytes).toString()

  beforeEach(() => {
    current = {
      id: 'demo',
      kind: 'project',
      folder,
      manifest: { name: 'Demo', dev: app().dev },
      allowed: ['run'],
    }
    pages = new AppPages({
      app: (id) => Promise.resolve(id === 'demo' ? current : null),
      runner,
      log: () => {},
      pollMs: 50,
      written: () => written,
    })
    written = []
  })

  it('come from the app’s own server alone', async () => {
    expect(await pages.open({ id: 'demo', built: false })).toEqual({ entry: '/', network: false })
    const page = await get('/a?b=1')
    const seen = JSON.parse(textOf(page)) as { url: string; headers: Record<string, string> }
    const { port } = runner.address('demo')!
    expect(seen.url).toBe('/a?b=1')
    expect(seen.headers.host).toBe(`127.0.0.1:${port}`)
    expect(seen.headers).not.toHaveProperty('cookie')
    expect(seen.headers).not.toHaveProperty('origin')
    expect(page.headers).toEqual({ 'content-type': 'text/html' })
    expect(textOf(await get('/near'))).toContain('/landed')
    expect((await get('/away')).status).toBe(502)
    for (const url of [
      'http://127.0.0.1:1/',
      '/../x',
      '/%2e%2e/x',
      '/a\r\nb: c',
      'x',
      '/a\\..\\b',
    ]) {
      expect((await get(url)).status).toBe(400)
    }
    // Two slashes are a path here, never another computer.
    expect(textOf(await get('//example.com/x'))).toContain('"url":"//example.com/x"')
  })

  it('come in parts when long, to the connection that asked alone', async () => {
    await pages.open({ id: 'demo', built: false })
    const large = await get('/large')
    expect(large.stream).not.toBeNull()
    await expect(pages.next('another port', { stream: large.stream! })).rejects.toThrow()
    let size = large.bytes.byteLength
    for (let part: AppPart = {}; !part.done;) {
      part = await pages.next(PORT, { stream: large.stream! })
      size += part.bytes?.byteLength ?? 0
    }
    expect(size).toBe(3 * 1024 * 1024)
    const slow = await get('/slow')
    expect(textOf(slow)).toBe('data: 1\n\n')
    const rest = await pages.next(PORT, { stream: slow.stream! })
    expect(Buffer.from(rest.bytes!).toString()).toBe('data: 2\n\n')
    const left = await get('/slow')
    pages.streams.portClosed(PORT)
    await expect(pages.next(PORT, { stream: left.stream! })).rejects.toThrow()
  })

  it('say readably that the app is down, and refuse one the user did not allow', async () => {
    const page = await get('/')
    expect(page.status).toBe(503)
    expect(textOf(page)).toContain('not running')
    current = { ...current, allowed: [] }
    expect(await pages.open({ id: 'demo', built: false })).toMatchObject({
      failed: { reason: 'not_allowed' },
    })
    await expect(get('/')).rejects.toThrow(/allowed/)
    await expect(get('/', { id: 'other' })).rejects.toThrow()
  })

  it('reach the backend under /api/, and only that', async () => {
    const command = [process.execPath, 'server.cjs', '{port}']
    current.manifest.dev = { command, backend: { command, health: '/health' } }
    await pages.open({ id: 'demo', built: false })
    const sent = await get('/api/items?x=1', {
      method: 'POST',
      body: Buffer.from('hello').toString('base64'),
    })
    expect(textOf(sent)).toBe('/items?x=1 hello')
    await runner.stop('demo')
    expect((await get('/api/items')).status).toBe(503)
  })

  it('tell those who show them when the server ends', async () => {
    await pages.open({ id: 'demo', built: false })
    runner['options'].changed = (id) => pages.runChanged(id)
    const { stream } = await pages.follow(PORT, { id: 'demo', built: false })
    await get('/crash')
    const part = await pages.next(PORT, { stream })
    expect(part.changes).toMatchObject([{ kind: 'failed' }])
  })

  it('load again for a change of the source, not for what the pages wrote', async () => {
    current = { ...current, kind: 'page', manifest: { name: 'Demo', entry: 'index.html' } }
    await writeFile(path.join(folder, 'index.html'), 'one')
    const { stream } = await pages.follow(PORT, { id: 'demo', built: false })
    await new Promise((resolve) => setTimeout(resolve, 200))
    let told = false
    const next = pages.next(PORT, { stream }).then((part) => {
      told = true
      return part
    })
    written = ['note.txt']
    await writeFile(path.join(folder, 'note.txt'), 'a')
    await mkdir(path.join(folder, 'files'))
    await writeFile(path.join(folder, 'files', 'b.txt'), 'b')
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(told).toBe(false)
    await writeFile(path.join(folder, 'index.html'), 'three')
    expect((await next).changes).toMatchObject([{ kind: 'files' }])
  })

  it('of a page app are its files, with nothing hidden or outside among them', async () => {
    current = {
      ...current,
      kind: 'page',
      manifest: { name: 'Demo', entry: 'ui/a b.html' },
      allowed: [],
    }
    const outside = await mkdtemp(path.join(os.tmpdir(), 'kettu-out-'))
    await mkdir(path.join(folder, 'ui'))
    await mkdir(path.join(folder, '.git'))
    await writeFile(path.join(folder, 'ui', 'a b.html'), 'page')
    await writeFile(path.join(folder, '.git', 'config'), 'git')
    await writeFile(path.join(outside, 'secret'), 'secret')
    if (platform !== 'win32') {
      const { symlink } = await import('node:fs/promises')
      await symlink(outside, path.join(folder, 'link'))
      await symlink(path.join(folder, '.git', 'config'), path.join(folder, 'config'))
    }
    expect(await pages.open({ id: 'demo', built: true })).toEqual({
      entry: '/ui/a%20b.html',
      network: false,
    })
    expect(textOf(await get('/ui/a%20b.html'))).toBe('page')
    for (const url of ['/.git/config', '/config', '/link/secret', '/no.html']) {
      expect((await get(url)).status).toBe(404)
    }
    expect((await get('/ui/a%20b.html', { method: 'POST' })).status).toBe(405)
    const { stream } = await pages.follow(PORT, { id: 'demo', built: true })
    await new Promise((resolve) => setTimeout(resolve, 150))
    await writeFile(path.join(folder, 'ui', 'a b.html'), 'another page')
    expect((await pages.next(PORT, { stream })).changes).toEqual([{ kind: 'files' }])
    await rm(outside, { recursive: true, force: true })
  })

  it('in the web client are the app’s build, made again when its files change', async () => {
    const build = `const fs = require('node:fs')
fs.mkdirSync('web', { recursive: true })
const text = fs.readFileSync('source.txt', 'utf8')
if (text === 'bad') { console.error('cannot build that'); process.exit(1) }
fs.writeFileSync('web/index.html', 'built ' + text)`
    await writeFile(path.join(folder, 'build.cjs'), build)
    await writeFile(path.join(folder, 'source.txt'), 'one')
    current.manifest.dev = {
      ...app().dev,
      build: { command: [process.execPath, 'build.cjs'], output: 'web' },
    }
    expect(await pages.open({ id: 'demo', built: true })).toMatchObject({ entry: '/' })
    expect(runner.state('demo').run).toBe('stopped')
    const built = { built: true }
    expect(textOf(await get('/', built))).toBe('built one')
    expect(textOf(await get('/some/route', built))).toBe('built one')
    const { stream } = await pages.follow(PORT, { id: 'demo', built: true })
    await writeFile(path.join(folder, 'source.txt'), 'bad')
    expect((await pages.next(PORT, { stream })).changes).toMatchObject([{ kind: 'build-failed' }])
    expect(runner.logs('demo')).toContain('[build] cannot build that')
    expect(textOf(await get('/', built))).toBe('built one')
    await writeFile(path.join(folder, 'source.txt'), 'three')
    expect((await pages.next(PORT, { stream })).changes).toEqual([{ kind: 'files' }])
    expect(textOf(await get('/', built))).toBe('built three')
    current.manifest.dev = app().dev
    current.id = 'demo'
    pages.forget('demo')
    expect(await pages.open({ id: 'demo', built: true })).toMatchObject({
      failed: { reason: 'no_build' },
    })
  })
})
