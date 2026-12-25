// @ts-check
/* global window */
// Measures the memory of each process of a built Kettu in a throwaway profile, so that a change
// can be judged by its numbers: resident size (`ps`) and, on macOS, the physical footprint.
//
//   node tools/memory/measure.mjs --app <executable> [--arg <app argument>]...
//     [--scenario empty|idle|sessions|store|logs|hosts]
//     [--sessions 6] [--saved 400] [--settle 20] [--port 9332] [--runs 1] [--json <file>]
//     [--heap <folder>] [--regions <folder>] [--warm] [--keep]
//
// empty     an Electron app with one blank window and one empty host, which is the least there is
// idle      the app after its start
// sessions  scripted sessions of the fake agent that ran and were left idle
// store     a history of many saved sessions, none of them open, searched once
// logs      a home folder with many transcripts of Claude Code, whose usage the app reads
// hosts     a terminal in use and remote access on, with no relay and only this computer's address
//
// `--warm` starts the app once before, so it finds its compile cache as after the first launch.
// `--heap` also writes a heap snapshot of main and of each host, after the numbers were taken, and
// `--regions` what the memory of each process is made of (macOS only).
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { cp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { multiplyHistory } from './history.mjs'

const run = promisify(execFile)
const { values } = parseArgs({
  options: {
    app: { type: 'string' },
    arg: { type: 'string', multiple: true, default: [] },
    scenario: { type: 'string', default: 'idle' },
    sessions: { type: 'string', default: '6' },
    saved: { type: 'string', default: '400' },
    settle: { type: 'string', default: '20' },
    port: { type: 'string', default: '9332' },
    runs: { type: 'string', default: '1' },
    json: { type: 'string' },
    heap: { type: 'string' },
    regions: { type: 'string' },
    keep: { type: 'boolean', default: false },
    warm: { type: 'boolean', default: false },
  },
})
if (!values.app) {
  console.error('Usage: node tools/memory/measure.mjs --app <executable> [--scenario <name>]...')
  process.exit(2)
}

/** What each scripted session is sent: a long reply, many tool calls and short turns. */
const PROMPTS = [
  '/long-stream --rate 2000 --size 100k',
  '/tool-storm --count 150 --pace 1',
  'hello',
  '/tables',
]

/** @typedef {{ name: string, pid: number, rss: number, footprint: number | null, cpu: number }} Usage */

/** @param {number} ms */
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/**
 * @param {string} data the app's data folder
 * @param {string} home
 * @param {{ heap?: boolean }} [options]
 */
async function start(data, home, options = {}) {
  const child = spawn(
    /** @type {string} */ (values.app),
    [
      ...(values.scenario === 'empty' ? [emptyApp(home)] : values.arg),
      `--user-data-dir=${data}`,
      '--use-mock-keychain',
      `--remote-debugging-port=${values.port}`,
    ],
    {
      env: {
        ...process.env,
        HOME: home,
        KETTU_USER_DATA: data,
        // An installed app loads its hosts through their compile cache; without one Node.js keeps
        // a second copy of each host's script, which no user has.
        NODE_COMPILE_CACHE: join(home, 'compile-cache'),
        ...(options.heap ? { KETTU_DEBUG: '1' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  )
  // The app has a process group of its own, so ending this script by hand would leave it running.
  process.once('SIGINT', () => {
    if (child.pid && child.exitCode === null) process.kill(-child.pid, 'SIGKILL')
    process.exit(130)
  })
  const log = createWriteStream(join(home, 'app.log'), { flags: 'a' })
  let output = ''
  /** @type {Map<number, string>} */
  const hosts = new Map()
  /** @param {Buffer} chunk */
  const read = (chunk) => {
    log.write(chunk)
    output += chunk.toString()
    for (const match of output.matchAll(/([a-z]+-host)\S*\s.*?Ready \(pid (\d+)\)/g)) {
      hosts.set(Number(match[2]), /** @type {string} */ (match[1]))
    }
  }
  child.stdout.on('data', read)
  child.stderr.on('data', read)
  try {
    return { child, hosts, ...(await attach(child, () => output)) }
  } catch (error) {
    await quit(child)
    throw error
  }
}

/** Asks the app to quit, and ends all its processes when it does not. @param {import('node:child_process').ChildProcess} child */
async function quit(child) {
  if (child.exitCode !== null) return
  const gone = new Promise((done) => child.once('exit', done))
  child.kill('SIGTERM')
  const left = await Promise.race([gone.then(() => true), sleep(20_000).then(() => false)])
  if (!left && child.pid) process.kill(-child.pid, 'SIGKILL')
}

/**
 * Waits for the main window and gives what calls the agent host as the page does.
 * @param {import('node:child_process').ChildProcess} child
 * @param {() => string} said what the app printed so far
 */
async function attach(child, said) {
  const until = Date.now() + 90_000
  if (values.scenario === 'empty') {
    while (!said().includes('Ready (pid')) {
      if (Date.now() > until) throw new Error('the empty app never started')
      await sleep(100)
    }
    const host = () => Promise.reject(new Error('the empty app has no host'))
    return { host, terminal: host, stop: () => quit(child) }
  }
  while (!/DevTools listening on ws:/.test(said())) {
    if (child.exitCode !== null) throw new Error(`the app exited early:\n${said().slice(-2000)}`)
    if (Date.now() > until) throw new Error('the app opened no debugging port')
    await sleep(100)
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${values.port}`)
  let page = null
  while (!page) {
    page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((one) => /\/index\.html/.test(one.url()))
    if (Date.now() > until) throw new Error('the main window never opened')
    if (!page) await sleep(200)
  }
  await page.locator('[data-kettu-region="sidebar"]').waitFor({ timeout: 60_000 })
  const main = page
  /** @param {string} method @param {unknown} params @returns {Promise<any>} */
  const host = (method, params) =>
    main.evaluate(
      ([m, p]) => /** @type {any} */ (window).kettu.agents.request(m, p),
      /** @type {const} */ ([method, params]),
    )
  const stop = async () => {
    // Playwright only disconnects here; the app quits as from its menu.
    await browser.close().catch(() => {})
    await quit(child)
  }
  /** Opens a shell in the project. @param {string} project */
  const terminal = async (project) => {
    mkdirSync(project, { recursive: true })
    await host('projects.add', { path: project })
    await main.evaluate(
      (projectPath) =>
        /** @type {any} */ (window).kettu.terminals.request('terminals.create', {
          projectPath,
          cols: 80,
          rows: 24,
        }),
      project,
    )
  }
  return { host, terminal, stop }
}

/** Writes the empty app into `folder` and gives its path. @param {string} folder */
function emptyApp(folder) {
  const app = join(folder, 'empty-app')
  mkdirSync(app, { recursive: true })
  writeFileSync(join(app, 'package.json'), '{"name":"empty","main":"main.js"}')
  writeFileSync(join(app, 'host.js'), "process.parentPort.on('message', () => {})")
  writeFileSync(
    join(app, 'main.js'),
    `const { app, BrowserWindow, utilityProcess } = require('electron')
app.whenReady().then(() => {
  const host = utilityProcess.fork(require('node:path').join(__dirname, 'host.js'))
  host.on('spawn', () => console.log('empty-host Ready (pid ' + host.pid + ')'))
  new BrowserWindow({ width: 1280, height: 800 }).loadURL('data:text/html,empty')
})
`,
  )
  return app
}

/**
 * Writes transcripts as Claude Code keeps them: 60 sessions of 400 requests, 100 MB in all.
 * @param {string} home
 */
function transcripts(home) {
  const words = 'The function reads the file and returns what it holds. '.repeat(50)
  for (let session = 0; session < 60; session += 1) {
    const folder = join(home, '.claude', 'projects', `-work-project-${session % 6}`)
    mkdirSync(folder, { recursive: true })
    const sessionId = randomUUID()
    const lines = []
    for (let turn = 0; turn < 400; turn += 1) {
      const common = {
        sessionId,
        version: '2.1.0',
        cwd: `/work/project-${session % 6}`,
        timestamp: new Date(Date.now() - (session * 400 + turn) * 60_000).toISOString(),
      }
      lines.push(
        JSON.stringify({
          ...common,
          type: 'user',
          uuid: randomUUID(),
          message: { role: 'user', content: [{ type: 'text', text: words.slice(0, 1200) }] },
        }),
        JSON.stringify({
          ...common,
          type: 'assistant',
          uuid: randomUUID(),
          requestId: `req_${session}_${turn}`,
          message: {
            id: `msg_${session}_${turn}`,
            role: 'assistant',
            model: 'claude-sonnet-4-5-20250929',
            content: [{ type: 'text', text: words }],
            usage: { input_tokens: 12, output_tokens: 700, cache_read_input_tokens: 40_000 },
          },
        }),
      )
    }
    writeFileSync(join(folder, `${sessionId}.jsonl`), `${lines.join('\n')}\n`)
  }
}

/** Every process below `root`, with its command line. @param {number} root */
async function tree(root) {
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,rss=,time=,command='], {
    maxBuffer: 64 * 1024 * 1024,
  })
  const rows = stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.]+)\s+(.*)$/.exec(line)
    if (!match) return []
    const [, pid, ppid, rss, time, command] = match
    const cpu = (time ?? '').split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        rss: Number(rss) / 1024,
        cpu,
        command: command ?? '',
      },
    ]
  })
  const below = new Set([root])
  for (let grew = true; grew;) {
    grew = false
    for (const row of rows) {
      if (!below.has(row.pid) && below.has(row.ppid)) {
        below.add(row.pid)
        grew = true
      }
    }
  }
  return rows.filter((row) => below.has(row.pid))
}

/** @param {number} pid */
async function footprint(pid) {
  if (process.platform !== 'darwin') return null
  const { stdout } = await run('footprint', ['-p', String(pid), '-f', 'bytes'], {
    maxBuffer: 64 * 1024 * 1024,
  }).catch(() => ({ stdout: '' }))
  const match = /Footprint:\s*(\d+)\s*B/.exec(stdout)
  return match ? Number(match[1]) / 1024 / 1024 : null
}

/** @param {string} command @param {string | undefined} host */
function nameOf(command, host) {
  if (host) return host
  if (command.includes('--type=renderer')) return 'renderer'
  if (command.includes('--type=gpu-process')) return 'gpu'
  if (command.includes('NetworkService')) return 'network'
  if (command.includes('NodeService')) return 'host (unnamed)'
  if (command.includes('--type=')) return command.match(/--type=\S+/)?.[0] ?? 'helper'
  if (command.includes('fake-agent')) return 'fake agent'
  if (command.includes('--user-data-dir=')) return 'main'
  return `other: ${command.split(' ')[0]?.split('/').pop()}`
}

/** @param {number} root @param {Map<number, string>} hosts @returns {Promise<Usage[]>} */
async function measure(root, hosts) {
  const rows = await tree(root)
  const usage = []
  for (const row of rows) {
    usage.push({
      name: row.pid === root ? 'main' : nameOf(row.command, hosts.get(row.pid)),
      pid: row.pid,
      rss: row.rss,
      footprint: await footprint(row.pid),
      cpu: row.cpu,
    })
  }
  return usage.sort((a, b) => b.rss - a.rss)
}

/** Writes what each process's memory is made of, as macOS tells it. @param {Usage[]} usage @param {string} folder */
async function regions(usage, folder) {
  mkdirSync(folder, { recursive: true })
  for (const { name, pid } of usage) {
    const { stdout } = await run('vmmap', ['--summary', String(pid)], {
      maxBuffer: 64 * 1024 * 1024,
    }).catch(() => ({ stdout: '' }))
    await writeFile(join(folder, `${name.replaceAll(/\W+/g, '-')}.txt`), stdout)
  }
}

/** Writes a heap snapshot of each process whose inspector the debug run opened. @param {string} data @param {string} folder */
async function snapshots(data, folder) {
  const file = [join(data, 'logs', 'debug-ports.json')].find((one) => existsSync(one))
  if (!file) throw new Error('the app wrote no debug ports')
  mkdirSync(folder, { recursive: true })
  const { inspectors } = JSON.parse(readFileSync(file, 'utf8'))
  for (const [name, url] of Object.entries(inspectors)) {
    const socket = new WebSocket(/** @type {string} */ (url))
    await new Promise((done, fail) => {
      socket.onopen = done
      socket.onerror = fail
    })
    /** @type {string[]} */
    const chunks = []
    /** @type {Map<number, (value: any) => void>} */
    const waiting = new Map()
    socket.onmessage = ({ data: text }) => {
      const message = JSON.parse(String(text))
      if (message.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(message.params.chunk)
      else waiting.get(message.id)?.(message.result)
    }
    let next = 1
    /** @param {string} method @param {object} [params] */
    const send = (method, params = {}) =>
      new Promise((done) => {
        waiting.set(next, done)
        socket.send(JSON.stringify({ id: next++, method, params }))
      })
    const expression = 'JSON.stringify(process.memoryUsage())'
    const before = await send('Runtime.evaluate', { expression })
    await send('HeapProfiler.collectGarbage')
    const after = await send('Runtime.evaluate', { expression })
    // The threads a host runs have heaps of their own, which its snapshot leaves out.
    /** @type {string[]} */
    const workers = []
    const heard = socket.onmessage
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data))
      if (message.method === 'NodeWorker.attachedToWorker') {
        workers.push(message.params.sessionId)
        console.log(`  ${message.params.sessionId}: ${message.params.workerInfo.url}`)
      } else if (message.method === 'NodeWorker.receivedMessageFromWorker') {
        console.log(
          `  ${message.params.sessionId}: ${JSON.parse(message.params.message).result?.result?.value}`,
        )
      } else heard?.call(socket, event)
    }
    await send('NodeWorker.enable', { waitForDebuggerOnStart: false })
    for (const sessionId of workers) {
      const message = JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression } })
      await send('NodeWorker.sendMessageToWorker', { sessionId, message })
    }
    await sleep(500)
    await send('HeapProfiler.takeHeapSnapshot', { reportProgress: false })
    await writeFile(join(folder, `${name}.heapsnapshot`), chunks.join(''))
    console.log(`${name}: ${before.result.value}\n  after gc: ${after.result.value}`)
    socket.close()
  }
}

/** @param {string} folder */
function settings(folder) {
  mkdirSync(folder, { recursive: true })
  return writeFile(
    join(folder, 'settings.json'),
    JSON.stringify({
      version: 1,
      general: { language: 'en' },
      onboarding: { done: true, step: 'done' },
      updates: { automatic: 'off' },
      ...(values.scenario === 'hosts'
        ? {
            remote: {
              enabled: true,
              communityRelay: false,
              officialRelay: false,
              discoverable: false,
              direct: { enabled: true, listen: [{ address: '127.0.0.1' }] },
            },
          }
        : {}),
    }),
  )
}

/** Runs `count` scripted sessions and waits until each is idle. @param {(method: string, params: unknown) => Promise<any>} host @param {string} project @param {number} count */
async function runSessions(host, project, count) {
  mkdirSync(project, { recursive: true })
  await host('projects.add', { path: project })
  /** @type {string[]} */
  const ids = []
  for (let index = 0; index < count; index += 1) {
    const text = /** @type {string} */ (PROMPTS[index % PROMPTS.length])
    const session = await host('sessions.create', {
      agentId: 'fake-agent',
      projectPath: project,
      prompt: [{ type: 'text', text }],
    })
    ids.push(session.id)
  }
  const until = Date.now() + 120_000
  for (;;) {
    const list = await host('sessions.list', {})
    const mine = list.filter((/** @type {any} */ one) => ids.includes(one.id))
    if (mine.length === count && mine.every((/** @type {any} */ one) => one.status === 'ready'))
      break
    if (Date.now() > until) {
      throw new Error(`sessions never settled: ${mine.map((/** @type {any} */ one) => one.status)}`)
    }
    await sleep(500)
  }
  return ids
}

const root = mkdtempSync(join(tmpdir(), 'kettu-memory-'))
/** @type {Usage[][]} */
const runs = []
try {
  /** @type {string | null} */
  let history = null
  if (values.scenario === 'store') {
    // Made once by the app itself, so its files are always of the version under test.
    history = join(root, 'history')
    const home = join(root, 'history-home')
    mkdirSync(home, { recursive: true })
    await settings(history)
    const app = await start(history, home)
    try {
      await runSessions(app.host, join(root, 'project'), PROMPTS.length)
      await sleep(3000)
    } finally {
      await app.stop()
    }
    await multiplyHistory(history, Number(values.saved))
  }
  for (let index = 0; index < Number(values.runs); index += 1) {
    const data = join(root, `data-${index}`)
    const home = join(root, `home-${index}`)
    mkdirSync(home, { recursive: true })
    if (history) await cp(history, data, { recursive: true })
    else await settings(data)
    if (values.scenario === 'logs') transcripts(home)
    if (values.warm) {
      // The hosts write their compile cache 20 s after they started.
      const first = await start(data, home)
      await sleep(25_000)
      await first.stop()
    }
    const app = await start(data, home, { heap: values.heap !== undefined })
    try {
      if (values.scenario === 'sessions') {
        await runSessions(app.host, join(root, 'project'), Number(values.sessions))
      }
      if (values.scenario === 'store') await app.host('sessions.search', { query: 'hello' })
      if (values.scenario === 'hosts') await app.terminal(join(root, 'project'))
      await sleep(Number(values.settle) * 1000)
      const usage = await measure(/** @type {number} */ (app.child.pid), app.hosts)
      runs.push(usage)
      report(usage)
      if (values.regions) await regions(usage, resolve(values.regions))
      if (values.heap) await snapshots(data, resolve(values.heap))
    } finally {
      await app.stop()
    }
  }
  if (values.json) {
    await writeFile(
      values.json,
      `${JSON.stringify({ scenario: values.scenario, runs }, null, 2)}\n`,
    )
  }
} finally {
  if (values.keep) console.log(`Kept ${root}`)
  else rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}

/** @param {Usage[]} usage */
function report(usage) {
  console.log(`\n${values.scenario}`)
  for (const { name, pid, rss, footprint: own, cpu } of usage) {
    console.log(
      `${name.padEnd(28)} ${String(pid).padStart(6)}  rss ${rss.toFixed(0).padStart(5)} MB  footprint ${own === null ? '    -' : own.toFixed(0).padStart(5)} MB  cpu ${cpu.toFixed(1).padStart(5)} s`,
    )
  }
}
