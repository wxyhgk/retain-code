// @ts-check
/* global document, innerHeight, innerWidth, window */
// Opens a built Kettu in a throwaway profile and clicks through the first run, every page of the
// sidebar, the composer's menus and every Settings section. Any crash fails the run: the
// error boundary showing, the renderer or the app exiting, an uncaught exception in the page, or
// React reporting an update loop. It also counts the frames of a running session (beat.mjs).
// A release is only made from builds that pass it.
//
//   node tools/gui-smoke/run.mjs --app <executable> [--arg <app argument>]... [--locale en|zh-CN]
//     [--sidebar classic|activity] [--out <folder>] [--no-sandbox] [--layout list|fail]
//     [--crowded] [--only <walk>,<walk>] [--theme light|dark]
//
// `--layout` also looks for what sticks out of its card or row (spill.mjs). `--crowded` does so with
// more of everything than fits, at two widths and with each thing hovered; it builds a page of
// its own for that, so `out/` only has to hold the other processes.
//
// The app gets its own temporary HOME and data folder, a mock keychain and a free debugging port,
// so it never touches the data of the user or of another Kettu on the machine. On Windows it keeps
// the user's HOME, since Electron finds no appData folder with another USERPROFILE.
import { spawn, spawnSync } from 'node:child_process'
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { checkBeat, checkRest } from './beat.mjs'
import { servePage } from './page-server.mjs'
import { findSpills, restoreText, stretchText } from './spill.mjs'
import { checkTitleBars } from './title-bar.mjs'

const { values } = parseArgs({
  options: {
    app: { type: 'string' },
    arg: { type: 'string', multiple: true, default: [] },
    locale: { type: 'string', default: 'en' },
    sidebar: { type: 'string', default: 'classic' },
    // The color mode; the computer's own without it.
    theme: { type: 'string' },
    out: { type: 'string' },
    'no-sandbox': { type: 'boolean', default: false },
    // Looks for what sticks out of its card or row on every page: only listed, or failing the run.
    layout: { type: 'string', default: 'off' },
    crowded: { type: 'boolean', default: false },
    // The walks to make, by name; all of them without it.
    only: { type: 'string' },
    'settle-ms': { type: 'string', default: '1200' },
    'timeout-ms': { type: 'string', default: '300000' },
  },
})

if (!values.app) {
  console.error('Usage: node tools/gui-smoke/run.mjs --app <executable> [--arg <arg>]...')
  process.exit(2)
}
const locale = values.locale === 'zh-CN' ? 'zh-CN' : 'en'
const sidebar = values.sidebar === 'activity' ? 'activity' : 'classic'
const out = resolve(values.out ?? join('gui-smoke-results', `${locale}-${sidebar}`))
const onWindows = process.platform === 'win32'
const settleMs = Number(values['settle-ms'])
const deadline = Date.now() + Number(values['timeout-ms']) * (values.crowded ? 6 : 1)
const layout = values.layout === 'off' && values.crowded ? 'list' : values.layout
const only = values.only?.split(',')

// Where each layout of the sidebar keeps what the walk clicks.
const READY = '[data-onboarding-step], [data-kettu-region="sidebar"]'
const NARROW = 760
const MAIN_PAGE = /(?:\/renderer|^kettu-app:\/\/app)\/index\.html/
const SETTINGS_BUTTON = '[data-ab-item="settings"], [data-kettu-slot="user-action"]'
const CLASSIC_PAGES =
  '.ui-as-side__nav > .ui-as-side__group:first-child [data-kettu-slot="sidebar-item"]'

// The pages the classic sidebar keeps under More, which is the last of its pages.
const MORE_PAGES = '[data-sidebar-hidden-page]'

// Console messages that only appear when a component cannot settle; React logs them before (or
// instead of) throwing, so they fail the run even when the page survives them.
const FATAL_CONSOLE = [
  /Maximum update depth exceeded/i,
  /getSnapshot should be cached/i,
  /Minified React error #\d+/i,
  /Too many re-renders/i,
]

/** @typedef {{ name: string, ok: boolean, error?: string, screenshot?: string, ms: number }} Step */
/** @type {Step[]} */
const steps = []
/** @type {string[]} */
let pending = []
/**
 * What an area's walk fills the stores with, on top of the crowd's own.
 * @type {{ name: string, args: unknown[] } | null}
 */
let seeded = null
/** @type {string[]} */
const consoleErrors = []
/** @type {({ step: string, when: 'now' | 'hover' | 'narrow' | 'long' } & import('./spill.mjs').Spill)[]} */
const spills = []

mkdirSync(out, { recursive: true })
const root = mkdtempSync(join(tmpdir(), 'kettu-gui-smoke-'))
const home = join(root, 'home')
const data = join(root, 'data')
mkdirSync(home, { recursive: true })
mkdirSync(data, { recursive: true })
// The first run's walk needs onboarding on, and a fixed language and sidebar make each run
// deterministic whatever the machine's own settings are. Updates are off: a build older than the
// latest release would otherwise download it and, on quit, have Squirrel.Mac replace the app under
// test through a launchd job that this HOME does not contain and that outlives the run. Every other
// setting keeps its default.
writeFileSync(
  join(data, 'settings.json'),
  JSON.stringify({
    version: 1,
    general: { language: locale },
    appearance: { sidebarStyle: sidebar, ...(values.theme && { theme: values.theme }) },
    onboarding: { done: false, step: 'welcome' },
    updates: { automatic: 'off' },
  }),
)

const pageServer = values.crowded ? await servePage(basename(out)) : null
const appLog = createWriteStream(join(out, 'app.log'))
const child = spawn(
  values.app,
  [
    ...(values.arg ?? []),
    `--user-data-dir=${data}`,
    '--use-mock-keychain',
    '--remote-debugging-port=0',
    ...(values['no-sandbox'] ? ['--no-sandbox'] : []),
  ],
  {
    env: {
      ...process.env,
      ...(onWindows ? {} : { HOME: home, USERPROFILE: home }),
      ...(pageServer ? { ELECTRON_RENDERER_URL: pageServer.url } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own process group, so the helpers and hosts it starts go with it at the end.
    detached: !onWindows,
  },
)
/** @type {string | null} */
let appExit = null
child.on('exit', (code, signal) => {
  appExit = `the app exited (code ${code}, signal ${signal})`
})

// A run that is stopped takes its app along, which has a process group of its own.
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
  process.once(signal, () => {
    stop()
    process.exit(1)
  })
}

const endpoint = await new Promise((resolveEndpoint, reject) => {
  let buffer = ''
  const timer = setTimeout(
    () => reject(new Error('the app opened no debugging port in 60 s')),
    60_000,
  )
  /** @param {Buffer} chunk */
  const read = (chunk) => {
    appLog.write(chunk)
    buffer += chunk.toString()
    const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer)
    if (match) {
      clearTimeout(timer)
      resolveEndpoint(match[1])
    }
  }
  // A packaged Windows app may print nothing, so its port is read from the file Chromium leaves in
  // the profile: the port, then the path of the browser's address.
  if (onWindows) {
    const poll = setInterval(() => {
      let text = ''
      try {
        text = readFileSync(join(data, 'DevToolsActivePort'), 'utf8')
      } catch {
        // Not written yet.
      }
      const match = /^(\d+)\r?\n(\/devtools\/browser\/\S+)/.exec(text)
      if (!match) return
      clearInterval(poll)
      clearTimeout(timer)
      resolveEndpoint(`ws://127.0.0.1:${match[1]}${match[2]}`)
    }, 250)
  }
  child.stdout?.on('data', read)
  child.stderr?.on('data', read)
  child.on('exit', () => reject(new Error(appExit ?? 'the app exited')))
}).catch((error) => fail('launch', error))

const browser = await chromium.connectOverCDP(String(endpoint))
const page = await findMainWindow()
// A step that cannot click or find what it needs fails fast; the crash checks explain why.
page.setDefaultTimeout(10_000)
page.on('pageerror', (error) => pending.push(`uncaught exception: ${error.message}`))
page.on('crash', () => pending.push('the renderer process crashed'))
page.on('console', (message) => {
  if (message.type() !== 'error') return
  const text = message.text()
  if (FATAL_CONSOLE.some((pattern) => pattern.test(text))) pending.push(`console: ${text}`)
  else consoleErrors.push(text.slice(0, 500))
})

try {
  // The settings file turns onboarding on, so the first screen must be its welcome step; the
  // sidebar renders beneath it before it loads.
  await page.locator('[data-onboarding-step="welcome"]').waitFor({ timeout: 60_000 })
  await check('first screen')
  await walkOnboarding()
  const walks = {
    pages: walkPages,
    marketplace: walkMarketplace,
    'session-import': walkSessionImport,
    composer: walkComposerMenus,
    settings: walkSettings,
    // Frames are counted in the built app; one served from its sources is slower.
    ...(values.crowded ? {} : { frames: walkFrames, 'title-bars': walkTitleBars }),
  }
  for (const [name, walk] of Object.entries(walks)) {
    if (!only || only.includes(name)) await walk()
  }
  if (values.crowded) await walkCrowded()
} catch (error) {
  steps.push({ name: 'walk', ok: false, error: describe(error), ms: 0 })
  await shoot('walk-error').catch(() => {})
}

await finish()

// ---- The walks

async function walkOnboarding() {
  await step('onboarding: welcome', async () => {
    await page.locator('[data-onboarding-step="welcome"]').waitFor()
  })
  await step('onboarding: choose', async () => {
    await page.getByTestId('onboarding-start').click()
    await page.locator('[data-onboarding-step="choose"]').waitFor()
    await page.getByTestId('onboarding-choice-self-hosted').click()
    await page.getByTestId('onboarding-continue').click()
  })
  await step('onboarding: agents', async () => {
    await page.locator('[data-onboarding-step="agents"]').waitFor()
    // The agents step looks for harnesses first; it can be started or skipped once that is done.
    const start = page.getByTestId('onboarding-finish')
    const skip = page.getByTestId('onboarding-skip')
    const until = Date.now() + 30_000
    while (Date.now() < until) {
      if (await start.isEnabled().catch(() => false)) break
      if (await skip.isVisible().catch(() => false)) break
      await page.waitForTimeout(250)
    }
    await sleep(settleMs)
    await check('onboarding: agents (settled)')
    if (await start.isEnabled().catch(() => false)) await start.click()
    else await skip.click()
    await page.locator('[data-onboarding-step]').first().waitFor({ state: 'detached' })
    await page.locator('[data-kettu-region="sidebar"]').waitFor()
  })
}

async function walkPages() {
  await step('page: sessions', async () => {
    const row = page.locator('.kettu-sm-foot button')
    await row.click()
    const places = page.locator('.kettu-sm__places button')
    for (let index = 0; index < (await places.count()); index += 1) await places.nth(index).click()
  })
  if (sidebar === 'activity') {
    await step('page: newSession', () => page.locator('[data-ab-item="newSession"]').click())
    const ids = await page
      .locator('button[data-page]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-page') ?? ''))
    if (ids.length === 0) throw new Error('the activity bar shows no pages')
    for (const id of ids) {
      await step(`page: ${id}`, () => page.locator(`button[data-page="${id}"]`).click())
    }
    if ((await moreButton().count()) > 0) await step('page: more', () => moreButton().click())
    await walkMorePages()
    return
  }
  const names = await page
    .locator(CLASSIC_PAGES)
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? '').trim()))
  if (names.length === 0) throw new Error('the sidebar shows no pages')
  for (const [index, name] of names.entries()) {
    await step(`page: ${name || index + 1}`, () => page.locator(CLASSIC_PAGES).nth(index).click())
  }
  // The last step opened More, when the sidebar has it.
  await walkMorePages()
}

/** Each page in the open More menu, as a step of its own. */
async function walkMorePages() {
  const more = page.locator(MORE_PAGES)
  const ids = await more.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-sidebar-hidden-page') ?? ''),
  )
  if (ids.length > 0) await page.keyboard.press('Escape')
  for (const id of ids) await step(`page: ${id}`, () => openMorePage(id))
}

/** What opens the pages the sidebar does not list. */
function moreButton() {
  return sidebar === 'activity'
    ? page.locator('[data-ab-item="more"]')
    : page.locator(CLASSIC_PAGES).last()
}

/**
 * Opens a page the sidebar keeps under More.
 * @param {string} id
 */
async function openMorePage(id) {
  await moreButton().click()
  await page.locator(`[data-sidebar-hidden-page="${id}"]`).click()
}

async function walkMarketplace() {
  await step('marketplace: open', async () => {
    await openMorePage('marketplace')
    await page.locator('[data-market-tab]').first().waitFor()
  })
  const tabs = await page
    .locator('[data-market-tab]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-market-tab') ?? ''))
  for (const id of tabs) {
    await step(`marketplace: ${id}`, () => page.locator(`[data-market-tab="${id}"]`).click())
  }
  await step('marketplace: installed', () => page.locator('[data-market-tab="installed"]').click())
  const kinds = await page.locator('[role="tab"][data-installed-tab]').count()
  for (let index = 0; index < kinds; index += 1) {
    await step(`marketplace: installed tab ${index + 1}`, () =>
      page.locator('[role="tab"][data-installed-tab]').nth(index).click(),
    )
  }
}

async function walkSessionImport() {
  await step('session-import: open', async () => {
    // Import sessions… lives in the Projects heading's More menu.
    // With several computers listed the classic sidebar has it in each computer's own menu.
    const projects = page.locator(
      sidebar === 'activity'
        ? '[data-view="projects"] .kettu-ab-view__head'
        : '.kettu-projects-label',
    )
    const byHost = (await projects.count()) === 0
    const head = (byHost ? page.locator('.kettu-host-row') : projects).first()
    await head.scrollIntoViewIfNeeded()
    await head.hover()
    await (
      byHost
        ? head.locator('button[aria-haspopup]').last()
        : head.locator('[data-heading-more]').first()
    ).click()
    const trigger = page.locator('[data-import-sessions-trigger]:visible').first()
    await trigger.waitFor()
    await trigger.click()
    await page.locator('[data-session-import-dialog]').first().waitFor()
  })
  await step('session-import: close', async () => {
    await page.keyboard.press('Escape')
    await page.locator('[data-session-import-dialog]').first().waitFor({ state: 'detached' })
  })
}

async function walkComposerMenus() {
  await step('page: new session (composer)', async () => {
    // New session is the first page in either layout.
    const target =
      sidebar === 'activity'
        ? page.locator('[data-ab-item="newSession"]')
        : page.locator(CLASSIC_PAGES).first()
    await target.click()
    await page.locator('[data-kettu-region="composer"]').first().waitFor()
  })
  const triggers = page.locator('[data-kettu-region="composer"] button[aria-haspopup]:visible')
  const count = await triggers.count()
  for (let index = 0; index < count; index += 1) {
    const trigger = triggers.nth(index)
    if (!(await trigger.isEnabled().catch(() => false))) continue
    const label = (await trigger.getAttribute('aria-label')) ?? `#${index + 1}`
    await step(`composer menu: ${label}`, async () => {
      await trigger.click()
      await sleep(400)
      await check(`composer menu open: ${label}`)
      await page.keyboard.press('Escape')
    })
  }
}

/** Settings' list of every section: its home page leads to only a few of them itself. */
async function openAllSettings() {
  if (!(await page.locator('[data-settings-dialog]').isVisible())) {
    await page.locator(SETTINGS_BUTTON).first().click()
  }
  const home = page.locator('.kettu-settings__home')
  await page.locator('.kettu-settings__title, .kettu-settings__home').first().waitFor()
  if (await home.isVisible()) await home.click()
  await page.locator('.kettu-settings__foot button').last().click()
  await page.locator('.kettu-settings__home').waitFor()
}

/** @param {string} id */
async function openSettingsSection(id) {
  await openAllSettings()
  await page.locator(`[data-settings-section="${id}"]`).click()
  await page.locator(`.kettu-settings__body[data-section="${id}"]`).waitFor()
  const more = page.locator('.kettu-settings__more[aria-expanded="false"]:enabled')
  if ((await more.count()) > 0) await more.first().click()
}

async function walkSettings() {
  await step('settings: open', async () => {
    await page.locator(SETTINGS_BUTTON).first().click()
    await page.locator('.kettu-settings__foot').waitFor()
  })
  /** @type {string[]} */
  let ids = []
  await step('settings: all settings', async () => {
    await openAllSettings()
    ids = await page
      .locator('[data-settings-section]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-settings-section') ?? ''))
  })
  if (ids.length === 0) throw new Error('Settings shows no sections')
  for (const id of ids) {
    await step(`settings: ${id}`, () => openSettingsSection(id))
    if (id === 'remote') await walkTopology()
    if (id === 'advanced') await walkToast()
  }
  await walkSshAddDialog(ids)
  await step('settings: close', async () => {
    await page.locator('.kettu-settings__top > button').last().click()
    await page.locator('[data-settings-dialog]').waitFor({ state: 'detached' })
  })
}

/** The areas' own walks, one file each in `crowded/`. */
async function walkCrowded() {
  const folder = new URL('./crowded/', import.meta.url)
  for (const file of readdirSync(folder).sort()) {
    const name = file.replace(/\.mjs$/, '')
    if (name === file || name === 'types' || (only && !only.includes(name))) continue
    /** @type {import('./crowded/types.mjs').CrowdedWalk} */
    const walk = (await import(new URL(file, folder).href)).default
    // Each starts on a window of its own, whatever the one before left open.
    seeded = null
    await page.reload()
    await page.waitForFunction(() => 'crowdStores' in window)
    await page.locator('[data-kettu-region="sidebar"]').waitFor({ timeout: 30_000 })
    try {
      await walk({ page, step, seed: useSeed, folder: join(root, 'project') })
    } catch (error) {
      steps.push({ name: `${name}: walk`, ok: false, error: describe(error), ms: 0 })
      console.log(`FAIL ${name}: walk\n     ${describe(error)}`)
    }
  }
  seeded = null
}

/** @param {string} name @param {unknown[]} args */
async function useSeed(name, ...args) {
  seeded = { name, args }
  await crowd()
}

async function walkFrames() {
  await step('frames of a running session', () => checkBeat(browser, page, join(root, 'project')))
  await step('frames of a Bot at rest', () => checkRest(browser, page))
}

/** Every title bar keeps room to drag the window by, and no control in it drags the window. */
async function walkTitleBars() {
  await step('title bar: drag regions', async () => {
    const sessionId = await fakeSession()
    if (sessionId) await page.locator(`[data-session-id="${sessionId}"]`).first().click()
    await sleep(settleMs)
    const problems = await checkTitleBars(page, { sessionId })
    if (problems.length > 0) throw new Error(problems.join('; '))
  })
}

/**
 * A session with the fake agent, which only an unpackaged build has: a packaged one is measured with
 * the page it shows, whose title is short.
 * @returns {Promise<string | undefined>}
 */
async function fakeSession() {
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  return page.evaluate(async (path) => {
    const { agents } = /** @type {any} */ (window).kettu
    await agents.request('projects.add', { path })
    const made = await agents
      .request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: path,
        prompt: [{ type: 'text', text: 'hello' }],
      })
      .catch(() => null)
    return made?.id
  }, project)
}

/**
 * A toast raised from Settings shows above its window, and its button takes the click without
 * closing Settings.
 */
async function walkToast() {
  // Deleting the detailed records, of which this profile has none, always answers with a toast.
  const remove = page.locator('[data-setting-row="detailed-records"] button:not([role="switch"])')
  await step('settings: advanced › toast', async () => {
    await remove.first().click()
    const toast = page.locator('[data-toast-id]:not([data-removing])').first()
    // Playwright clicks only what no other element covers, so a toast under the window fails here.
    await toast.locator('button').last().click()
    await toast.waitFor({ state: 'detached' })
    if (!(await page.locator('[data-settings-dialog]').isVisible())) {
      throw new Error('clicking a toast closed Settings')
    }
  })
}

/** Network topology over Settings: opened from its card, in both of its views. */
async function walkTopology() {
  const expand = page.locator('[data-topology-expand]').first()
  if ((await expand.count()) === 0) return
  await step('settings: remote › network topology', async () => {
    await expand.click()
    await page.locator('.topo-sheet').first().waitFor()
  })
  await step('settings: remote › network topology › details', async () => {
    await page.locator('[data-topology-details]').click()
    await page.locator('.topo-side').waitFor()
  })
  const fleet = page.locator('.topo-head [role="radio"]').nth(1)
  if ((await fleet.count()) > 0) {
    await step('settings: remote › network topology › all computers', () => fleet.click())
  }
  await step('settings: remote › network topology › close', async () => {
    await page.keyboard.press('Escape')
    await page
      .locator('.topo-sheet')
      .first()
      .waitFor({ state: 'detached' })
      .catch(() => {})
  })
}

/**
 * Opens and closes SSH servers' Add server dialog, wherever the section that has it sits.
 * @param {string[]} ids
 */
async function walkSshAddDialog(ids) {
  const section = ids.includes('ssh-servers') ? 'ssh-servers' : 'devtools'
  if (!ids.includes(section)) return
  await step('settings: ssh add dialog', async () => {
    await openSettingsSection(section)
    const trigger = page.locator('[data-ssh-add-trigger]').first()
    await trigger.waitFor()
    await trigger.scrollIntoViewIfNeeded()
    await trigger.click()
    await page.locator('[data-ssh-add-dialog]').first().waitFor()
  })
  await step('settings: ssh add dialog close', async () => {
    await page.keyboard.press('Escape')
    await page.locator('[data-ssh-add-dialog]').first().waitFor({ state: 'detached' })
  })
}

// ---- Steps and checks

/**
 * Runs one step, lets the page settle and checks it, then saves a screenshot. A failed step
 * reloads the window so the walk can go on and report every broken page, not just the first.
 * @param {string} name
 * @param {() => Promise<unknown>} action
 */
async function step(name, action) {
  if (Date.now() > deadline) throw new Error('the walk ran out of time')
  const started = Date.now()
  /** @type {string | undefined} */
  let error
  /** @type {string | undefined} */
  let screenshot
  try {
    await action()
    await sleep(settleMs)
    await check(name)
    screenshot = await shoot(name).catch(() => undefined)
    await checkLayout(name)
  } catch (caught) {
    // A click or wait that times out is usually the symptom; a crash found now is the cause.
    error = await check(name).then(
      () => describe(caught),
      (crash) => describe(crash),
    )
  }
  screenshot ??= await shoot(name).catch(() => undefined)
  steps.push({ name, ok: !error, error, screenshot, ms: Date.now() - started })
  console.log(`${error ? 'FAIL' : 'ok  '} ${name}${error ? `\n     ${error}` : ''}`)
  if (error && !appExit) {
    await page.reload().catch(() => {})
    await page
      .locator(READY)
      .first()
      .waitFor({ timeout: 30_000 })
      .catch(() => {})
    pending = []
  }
}

/** Throws when the app crashed in any way since the last check. @param {string} where */
async function check(where) {
  if (appExit) throw new Error(appExit)
  const boundary = page.locator('[data-error-boundary]')
  if ((await boundary.count()) > 0) {
    const text = (
      await boundary
        .first()
        .innerText()
        .catch(() => '')
    ).replace(/\s+/g, ' ')
    throw new Error(`error boundary at ${where}: ${text.slice(0, 400)}`)
  }
  if (pending.length > 0) {
    const found = pending.join(' | ')
    pending = []
    throw new Error(found.slice(0, 800))
  }
  const text = (await page.locator('body').innerText()).trim().length
  if (text === 0) throw new Error(`the window is blank at ${where}`)
}

/**
 * Finds what does not stay in its place, with the page's words and with longer ones; in a crowded
 * window also at a narrow width, and with each thing on it hovered.
 * @param {string} name
 */
async function checkLayout(name) {
  if (layout === 'off') return
  const before = spills.length
  if (values.crowded) await crowd()
  await lookFor(name, 'now')
  if (values.crowded) {
    await hoverAll(name)
    const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    await page.setViewportSize({ width: NARROW, height: size.height })
    await sleep(400)
    await lookFor(name, 'narrow')
    await page.setViewportSize(size)
    await sleep(400)
  }
  await page.evaluate(stretchText)
  await sleep(150)
  await lookFor(name, 'long')
  await page.evaluate(restoreText)
  const first = spills[before]
  if (layout === 'fail' && first) {
    throw new Error(`layout: ${first.kind} by ${first.by}px: "${first.what}" ${first.where}`)
  }
}

/** @param {string} name @param {(typeof spills)[number]['when']} when */
async function lookFor(name, when) {
  let added = 0
  for (const spill of await page.evaluate(findSpills)) {
    if (spills.some((it) => it.kind === spill.kind && it.where === spill.where)) continue
    spills.push({ step: name, when, ...spill })
    added += 1
  }
  if (added > 0) await shoot(`${name} ${when}`).catch(() => {})
}

/**
 * Points at one of each kind of thing that answers the pointer, since hovering may widen it.
 * @param {string} name
 */
async function hoverAll(name) {
  const points = await page.evaluate(() => {
    const kinds = new Map()
    for (const el of document.querySelectorAll('[class*="group/"], .group, [data-glide], button')) {
      const box = el.getBoundingClientRect()
      if (box.width < 8 || box.height < 8 || !el.checkVisibility({ opacityProperty: true }))
        continue
      const x = box.left + box.width / 2
      const y = box.top + box.height / 2
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue
      if (!el.contains(document.elementFromPoint(x, y))) continue
      const kind = `${el.tagName} ${el.className}`
      if (!kinds.has(kind)) kinds.set(kind, { x, y })
    }
    return [...kinds.values()].slice(0, 60)
  })
  for (const { x, y } of points) {
    await page.mouse.move(x, y)
    await sleep(320)
    await lookFor(name, 'hover')
  }
  await page.mouse.move(1, 1)
}

/** Fills the stores anew: the app's hosts report their own, nearly empty state now and then. */
async function crowd() {
  await page.evaluate(async (extra) => {
    const { crowdStores, seeds } = /** @type {any} */ (window)
    crowdStores()
    if (!extra) return
    for (const load of Object.values(seeds)) {
      const seed = (await load())[extra.name]
      if (seed) return seed(...extra.args)
    }
    throw new Error(`no seed is called ${extra.name}`)
  }, seeded)
  await sleep(500)
}

/** @param {string} name */
async function shoot(name) {
  const file = join(out, `${String(steps.length + 1).padStart(2, '0')}-${slug(name)}.png`)
  await page.screenshot({ path: file, timeout: 10_000 })
  return file
}

async function findMainWindow() {
  const until = Date.now() + 60_000
  while (Date.now() < until) {
    for (const context of browser.contexts()) {
      for (const candidate of context.pages()) {
        const url = candidate.url()
        if (pageServer ? url.split(/[?#]/)[0] === pageServer.url : MAIN_PAGE.test(url)) {
          return candidate
        }
      }
    }
    if (appExit) break
    await sleep(250)
  }
  return fail('main window', new Error(appExit ?? 'no main window in 60 s'))
}

async function finish() {
  const failed = steps.filter((entry) => !entry.ok)
  const report = {
    locale,
    sidebar,
    passed: failed.length === 0 && steps.length > 0,
    steps,
    spills,
    consoleErrors: consoleErrors.slice(0, 50),
    appExit,
  }
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log(
    `\n${report.passed ? 'PASSED' : 'FAILED'}: ${steps.length - failed.length}/${steps.length} steps (${locale}, ${sidebar} sidebar), report in ${out}`,
  )
  await browser.close().catch(() => {})
  await pageServer?.close()
  stop()
  process.exit(report.passed ? 0 : 1)
}

/** @param {string} name @param {unknown} error @returns {never} */
function fail(name, error) {
  steps.push({ name, ok: false, error: describe(error), ms: 0 })
  writeFileSync(
    join(out, 'report.json'),
    `${JSON.stringify({ locale, sidebar, passed: false, steps, consoleErrors, appExit }, null, 2)}\n`,
  )
  console.error(`FAIL ${name}: ${describe(error)}`)
  stop()
  process.exit(1)
}

function stop() {
  if (child.exitCode === null && child.pid) {
    try {
      if (onWindows) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
      } else {
        process.kill(-child.pid, 'SIGKILL')
      }
    } catch {
      child.kill('SIGKILL')
    }
  }
  // A macOS app opened from a temporary folder registers itself with Launch Services; forget it.
  const bundle = /^(.*?\.app)\//.exec(values.app ?? '')?.[1]
  if (process.platform === 'darwin' && bundle) {
    spawnSync(
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
      ['-u', bundle],
    )
  }
  appLog.end()
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: onWindows ? 10 : 3 })
  } catch (error) {
    // Windows can hold files of a process that just ended; a folder left behind is no crash.
    if (!onWindows) throw error
    console.warn(`left ${root} behind: ${describe(error)}`)
  }
}

/** @param {unknown} error */
function describe(error) {
  return error instanceof Error ? error.message.split('\n')[0] : String(error)
}

/** @param {string} text */
function slug(text) {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'step'
  )
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}
