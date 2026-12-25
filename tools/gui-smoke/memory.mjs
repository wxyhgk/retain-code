// @ts-check
/* global document, window */
// Measures what each process of a built app holds in memory, in a throwaway profile: idle on New
// session, with a long session open, and after a walk through sessions, side panes, pages and
// Settings. macOS only, since it reads the physical footprint, which counts compressed pages too
// and so says more than the resident size on a busy computer.
//
//   node tools/gui-smoke/memory.mjs --app <executable> [--arg <app argument>]... --fixture <folder>
//     [--port 9331] [--json <file>] [--dump <folder>] [--snapshot <folder>] [--only idle,long,tour,rest]
//
// The first run fills the fixture with scripted sessions; later runs start from a copy of it.
// `rest`, left out by default and best run alone, walks through all that and then leaves the window
// untouched for minutes.
// `--dump` keeps Chromium's own account of the page's memory by part, `--snapshot` a heap snapshot.
import { execFileSync, spawn } from 'node:child_process'
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'

const { values } = parseArgs({
  options: {
    app: { type: 'string' },
    arg: { type: 'string', multiple: true, default: [] },
    fixture: { type: 'string' },
    port: { type: 'string', default: '9331' },
    json: { type: 'string' },
    dump: { type: 'string' },
    snapshot: { type: 'string' },
    shots: { type: 'string' },
    only: { type: 'string', default: 'idle,long,tour' },
    'settle-ms': { type: 'string', default: '8000' },
  },
})
if (!values.app || !values.fixture || process.platform !== 'darwin') {
  console.error('Usage (macOS): memory.mjs --app <executable> [--arg <arg>]... --fixture <folder>')
  process.exit(2)
}
const settleMs = Number(values['settle-ms'])
const only = values.only.split(',')
const fixture = resolve(values.fixture)
const project = join(fixture, 'project')
/** Longer than the page waits before it gives memory back, with the time between two of its looks. */
const REST_MS = 260_000
const LONG = 'The long session'
const SHORT = Array.from({ length: 6 }, (_, i) => `Session number ${i + 1}`)
/** The scripted turns of a session; `chinese` and `content` draw every kind of block. */
const TURNS = ['/content', 'Fix the clock', '/tables', '/chinese', '/svg', 'Check it again']
const LONG_TURNS = Array.from({ length: 60 }, (_, i) =>
  i % 10 === 4
    ? '/tool-storm --count 40 --pace 0'
    : i % 3 === 0
      ? `/long-stream --size ${4 + (i % 7)}k --rate 5000`
      : i % 3 === 1
        ? `Change file ${i}`
        : (TURNS[i % TURNS.length] ?? 'Go on'),
)

const root = mkdtempSync(join(tmpdir(), 'kettu-memory-'))
/** @type {import('node:child_process').ChildProcess | null} */
let child = null
process.on('exit', () => {
  stop()
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

if (!existsSync(join(fixture, 'ready'))) await makeFixture()
cpSync(join(fixture, 'profile'), join(root, 'profile'), { recursive: true })
const run = await launch(join(root, 'profile'))
/** @type {Record<string, unknown>} */
const result = {}
if (only.includes('idle')) {
  await sleep(settleMs)
  result.idle = await measure('idle')
}
if (only.includes('long')) {
  await openSession(LONG)
  await scrollThread()
  await sleep(settleMs)
  result.long = await measure('long')
}
if (only.includes('tour')) {
  await tour()
  await sleep(settleMs)
  result.tour = await measure('tour')
}
if (only.includes('rest')) {
  // On its own, since the numbers of the others collect the garbage that this one is about.
  await openSession(LONG)
  await scrollThread()
  await tour()
  await sleep(REST_MS)
  result.rest = await measure('rest')
}
if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`)
await run.browser.close().catch(() => {})
process.exit(0)

// ---- The scenarios

async function tour() {
  const { page } = run
  for (const title of SHORT) {
    await openSession(title)
    await sleep(700)
  }
  const panel = page.locator('[data-surface-tool]')
  if ((await panel.count()) === 0) await page.locator('button.kp-tool:visible').last().click()
  for (const pane of ['files', 'git', 'terminal']) {
    await page.locator(`[data-surface-tool="${pane}"]`).first().click({ timeout: 4000 }).catch(skip)
    await sleep(1200)
  }
  await page.locator('[data-ab-item="settings"], [data-kettu-slot="user-action"]').first().click()
  await page.locator('.kettu-settings__title, .kettu-settings__home').first().waitFor()
  const home = page.locator('.kettu-settings__home')
  const all = async () => {
    if (await home.isVisible()) await home.click()
    await page.locator('.kettu-settings__foot button').last().click()
    await home.waitFor()
  }
  await all()
  const ids = await page
    .locator('[data-settings-section]')
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-settings-section')))
  for (const id of ids) {
    await page.locator(`[data-settings-section="${id}"]`).first().click()
    await sleep(350)
    await all()
  }
  await page.locator('.kettu-settings__top > button').last().click()
  const pages = page.locator(
    '.ui-as-side__nav > .ui-as-side__group:first-child [data-kettu-slot="sidebar-item"]',
  )
  const count = await pages.count()
  for (let i = 0; i < count - 1; i++) {
    await pages.nth(i).click()
    await sleep(900)
  }
  await pages.nth(count - 1).click()
  await page.locator('[data-sidebar-hidden-page]').first().waitFor()
  const more = await page
    .locator('[data-sidebar-hidden-page]')
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-sidebar-hidden-page')))
  await page.keyboard.press('Escape')
  for (const id of more) {
    await pages.nth(count - 1).click()
    await page.locator(`[data-sidebar-hidden-page="${id}"]`).click()
    await sleep(900)
  }
  await pages.first().click()
}

/** @param {string} title */
async function openSession(title) {
  const row = run.page.locator('[data-session-id]', { hasText: title }).first()
  if ((await row.count()) === 0)
    await run.page
      .getByText(/^Show \d+ more$/)
      .first()
      .click()
  await row.click()
  await run.page.locator('[data-kettu-region="thread"]').first().waitFor()
}

/** Reads up through the thread and back down, as a person looking for something does. */
async function scrollThread() {
  const box = await run.page.locator('[data-kettu-region="thread"]').first().boundingBox()
  if (!box) return
  await run.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (const delta of [-1200, 1200]) {
    for (let i = 0; i < 30; i++) {
      await run.page.mouse.wheel(0, delta)
      await sleep(60)
    }
  }
}

// ---- The numbers

/** @param {string} name */
async function measure(name) {
  const { page, browser } = run
  const own = await page.context().newCDPSession(page)
  const app = await browser.newBrowserCDPSession()
  await own.send('Performance.enable')
  const processes = tree().map((it) => ({ ...it, ...footprint(it.pid, name, it.kind) }))
  const pageStats = async () => {
    const { metrics } = await own.send('Performance.getMetrics')
    const of = (/** @type {string} */ key) => metrics.find((m) => m.name === key)?.value ?? 0
    return {
      heapUsedMb: mb(of('JSHeapUsedSize')),
      heapTotalMb: mb(of('JSHeapTotalSize')),
      nodes: of('Nodes'),
      listeners: of('JSEventListeners'),
      documents: of('Documents'),
      elements: await page.evaluate(() => document.querySelectorAll('*').length),
    }
  }
  const inUse = await typing()
  const before = await pageStats()
  if (values.dump) await dump(app, name, values.dump)
  await own.send('HeapProfiler.enable')
  await own.send('HeapProfiler.collectGarbage')
  const after = await pageStats()
  if (values.snapshot) await snapshot(own, name, values.snapshot)
  if (values.shots) {
    mkdirSync(values.shots, { recursive: true })
    await page.screenshot({ path: join(values.shots, `${name}.png`) })
  }
  await own.detach()
  await app.detach()
  console.log(`\n${name}`)
  for (const { kind, rssMb, footprintMb } of processes) {
    console.log(
      `  ${kind.padEnd(34)} ${String(rssMb).padStart(6)} RSS ${String(footprintMb).padStart(6)} footprint`,
    )
  }
  console.log(`  while typing ${JSON.stringify(inUse)}`)
  console.log(`  page ${JSON.stringify(before)}\n  after a collection ${JSON.stringify(after)}`)
  return { processes, inUse, page: before, collected: after }
}

/** The footprint of what draws while text goes into the composer: it gives buffers back at rest. */
async function typing() {
  const { page } = run
  const field = page.locator('[data-kettu-region="composer"] .cm-content').first()
  await field.click({ timeout: 4000 }).catch(skip)
  /** @type {Record<string, number[]>} */
  const seen = {}
  const drawing = tree().filter((it) => it.kind === 'renderer' || it.kind === 'gpu-process')
  for (let i = 0; i < 5; i++) {
    for (let key = 0; key < 8; key++) await page.keyboard.type('a', { delay: 40 })
    for (const { pid, kind } of drawing)
      (seen[kind] ??= []).push(footprint(pid, '', '').footprintMb)
  }
  for (let key = 0; key < 40; key++) await page.keyboard.press('Backspace')
  return Object.fromEntries(Object.entries(seen).map(([kind, all]) => [kind, Math.max(...all)]))
}

/** The app's own processes, without the agents it runs. */
function tree() {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m) => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]), command: m[4] ?? '' }))
  const ids = new Set([child?.pid])
  for (let grew = true; grew;) {
    const size = ids.size
    for (const row of rows) if (ids.has(row.ppid)) ids.add(row.pid)
    grew = ids.size > size
  }
  return rows
    .filter((row) => ids.has(row.pid))
    .map(({ pid, rss, command }) => ({ pid, kind: kindOf(pid, command), rssMb: mb(rss * 1024) }))
    .sort((a, b) => a.kind.localeCompare(b.kind))
}

/** @param {number} pid @param {string} command */
function kindOf(pid, command) {
  if (pid === child?.pid) return 'main'
  const type = /--type=(\S+)/.exec(command)?.[1]
  const service = /--utility-sub-type=(\S+)/.exec(command)?.[1]
  if (type) return service ? `utility ${service.split('.').at(-3) ?? service}` : type
  return `other ${command.split(' ')[0]?.split('/').at(-1)}`
}

/** @param {number} pid @param {string} name @param {string} kind */
function footprint(pid, name, kind) {
  try {
    const text = execFileSync('footprint', ['-p', String(pid), '-f', 'bytes'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (values.dump && kind) {
      mkdirSync(values.dump, { recursive: true })
      writeFileSync(join(values.dump, `${name}-${kind}-${pid}.txt`), text)
    }
    return { footprintMb: mb(Number(/phys_footprint: (\d+)/.exec(text)?.[1])) }
  } catch {
    return { footprintMb: Number.NaN }
  }
}

/** @param {any} app @param {string} name @param {string} folder */
async function dump(app, name, folder) {
  mkdirSync(folder, { recursive: true })
  /** @type {any[]} */
  const events = []
  const collect = (/** @type {{ value: any[] }} */ { value }) => void events.push(...value)
  app.on('Tracing.dataCollected', collect)
  await app.send('Tracing.start', {
    transferMode: 'ReportEvents',
    traceConfig: {
      includedCategories: ['disabled-by-default-memory-infra'],
      excludedCategories: ['*'],
    },
  })
  await app.send('Tracing.requestMemoryDump', { levelOfDetail: 'detailed' })
  const complete = new Promise((done) => app.once('Tracing.tracingComplete', done))
  await app.send('Tracing.end')
  await complete
  app.off('Tracing.dataCollected', collect)
  writeFileSync(join(folder, `${name}.json`), JSON.stringify(events))
}

/** @param {any} own @param {string} name @param {string} folder */
async function snapshot(own, name, folder) {
  mkdirSync(folder, { recursive: true })
  const file = createWriteStream(join(folder, `${name}.heapsnapshot`))
  own.on('HeapProfiler.addHeapSnapshotChunk', (/** @type {any} */ { chunk }) => file.write(chunk))
  await own.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false })
  await new Promise((done) => file.end(done))
}

// ---- The app

async function makeFixture() {
  console.log('Filling the fixture with scripted sessions')
  rmSync(fixture, { recursive: true, force: true })
  const profile = join(fixture, 'profile')
  mkdirSync(join(profile, 'home'), { recursive: true })
  mkdirSync(join(profile, 'data'), { recursive: true })
  mkdirSync(join(project, 'src'), { recursive: true })
  for (let i = 0; i < 40; i++) {
    const lines = Array.from({ length: 200 }, (_, n) => `export const line${n} = 'file ${i}'\n`)
    writeFileSync(join(project, 'src', `part-${i}.ts`), lines.join(''))
  }
  writeFileSync(join(project, 'README.md'), '# A project\n\nSome words about it.\n')
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      cwd: project,
      stdio: 'ignore',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    })
  git('init', '-b', 'main')
  git('add', '-A')
  git('commit', '-m', 'feat: start')
  for (let i = 0; i < 10; i++) {
    writeFileSync(join(project, 'src', `part-${i}.ts`), `export const changed = ${i}\n`)
  }
  writeFileSync(
    join(profile, 'data', 'settings.json'),
    JSON.stringify({
      version: 1,
      general: { language: 'en' },
      appearance: { sidebarStyle: 'classic', theme: 'light' },
      onboarding: { done: true, step: 'agents' },
      updates: { automatic: 'off' },
    }),
  )
  writeFileSync(
    join(profile, 'data', 'window-state.json'),
    JSON.stringify({
      version: 1,
      bounds: { x: 40, y: 60, width: 1400, height: 860 },
      maximized: false,
    }),
  )
  const { page, browser } = await launch(profile)
  /** @param {string} method @param {unknown} params @returns {Promise<any>} */
  const host = (method, params) =>
    page.evaluate(
      ([name, given]) => /** @type {any} */ (window).kettu.agents.request(name, given),
      /** @type {const} */ ([method, params]),
    )
  await host('projects.add', { path: project })
  const text = (/** @type {string} */ value) => [{ type: 'text', text: value }]
  for (const title of [LONG, ...SHORT]) {
    const { id } = await host('sessions.create', {
      agentId: 'fake-agent',
      projectPath: project,
      prompt: text(title),
    })
    const idle = async () => {
      const until = Date.now() + 120_000
      for (;;) {
        await sleep(150)
        const { session } = await host('sessions.snapshot', { sessionId: id })
        if (session.status === 'ready') return
        if (Date.now() > until) throw new Error(`${title} is ${session.status} for two minutes`)
      }
    }
    await idle()
    await host('sessions.rename', { sessionId: id, title }).catch(skip)
    for (const turn of title === LONG ? LONG_TURNS : TURNS) {
      await host('sessions.prompt', { sessionId: id, content: text(turn) })
      await idle()
    }
    console.log(`  ${title}`)
  }
  await sleep(3000)
  await browser.close().catch(() => {})
  const gone = new Promise((done) => child?.once('exit', done))
  child?.kill('SIGTERM')
  await Promise.race([gone, sleep(15_000)])
  stop()
  writeFileSync(join(fixture, 'ready'), '')
}

/** @param {string} profile */
async function launch(profile) {
  const home = join(profile, 'home')
  const log = createWriteStream(join(root, 'app.log'), { flags: 'a' })
  child = spawn(
    values.app ?? '',
    [...values.arg, `--user-data-dir=${join(profile, 'data')}`, '--use-mock-keychain'].concat(
      `--remote-debugging-port=${values.port}`,
    ),
    {
      env: { ...process.env, HOME: home, USERPROFILE: home, FAKE_AGENT_DELAY_SCALE: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  )
  const endpoint = await new Promise((done, reject) => {
    let seen = ''
    const read = (/** @type {Buffer} */ chunk) => {
      log.write(chunk)
      seen += chunk.toString()
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(seen)
      if (match) done(match[1])
    }
    child?.stdout?.on('data', read)
    child?.stderr?.on('data', read)
    child?.on('exit', () => reject(new Error(`the app exited:\n${seen}`)))
    setTimeout(() => reject(new Error('no debugging port in 60 s')), 60_000).unref()
  })
  const browser = await chromium.connectOverCDP(String(endpoint))
  const until = Date.now() + 60_000
  while (Date.now() < until) {
    for (const page of browser.contexts().flatMap((it) => it.pages())) {
      if (!/(?:\/renderer|^kettu-app:\/\/app)\/index\.html/.test(page.url())) continue
      page.setDefaultTimeout(20_000)
      await page.locator('[data-kettu-region="sidebar"]').waitFor({ timeout: 60_000 })
      return { browser, page }
    }
    await sleep(250)
  }
  throw new Error('no main window in 60 s')
}

function stop() {
  if (!child?.pid || child.exitCode !== null) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/** @param {unknown} error */
function skip(error) {
  console.log(`  skipped: ${error instanceof Error ? error.message.split('\n')[0] : error}`)
}

/** @param {number} bytes */
function mb(bytes) {
  return Math.round((bytes / 1024 / 1024) * 10) / 10
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}
