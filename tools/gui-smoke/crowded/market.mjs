/* global window */
// @ts-check
// The Marketplace with more than fits: its catalog, the page of each kind of item, what is
// installed on one computer and on several, the dialogs, the publish flow, and what a plugin draws.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const KINDS = ['plugin', 'skill', 'workflow', 'mcp', 'theme', 'avatar']
const TABS = ['all', 'plugins', 'skills', 'mcp', 'workflow', 'themes']
const VIEWS = ['page', 'list', 'detail', 'form', 'actions']

const OWN = {
  'held plugin': 'plugin:p000000000001',
  'broken plugin': 'plugin:p000000000002',
  'local server': 'mcp:manual:crowd-5',
  'remote server': 'mcp:manual:crowd-2',
  'local skill': 'skill:local:crowd-2',
  theme: 'theme:crowd-theme-1',
  workflow: 'workflow:wf-crowd-2',
  'broken workflow': 'workflow:wf-crowd-3',
  publisher: 'publisher:international-tools-guild-of-it',
}

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkMarket({ page, step: runStep, seed, folder }) {
  // The whole walk takes long: MARKET_STEPS='plugin|theme' looks at the steps it matches only.
  const only = process.env.MARKET_STEPS && new RegExp(process.env.MARKET_STEPS)
  /** @type {typeof runStep} */
  const step = async (name, action) => {
    if (!only || only.test(name)) await runStep(name, action)
  }
  const region = page.locator('[data-kettu-region="marketplace"]')
  const dialog = page.locator('[role="dialog"][data-open], [role="alertdialog"][data-open]').first()

  /** Goes through one of the ways in that the seed offers. @param {string} door @param {unknown[]} args */
  const go = (door, ...args) =>
    page.evaluate(
      ([name, given]) =>
        /** @type {any} */ (window).market[/** @type {string} */ (name)](
          .../** @type {any} */ (given),
        ),
      [door, args],
    )
  const clear = async () => {
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape')
  }
  /** @param {string} door @param {unknown[]} args */
  const show = async (door, ...args) => {
    await clear()
    await go(door, ...args)
    await region.waitFor()
    await page.waitForTimeout(400)
  }

  await seed('seedMarket', 'one', false)
  await step('market: catalog off', () => show('open', { tab: 'all' }))
  await step('market: themes, catalog off', () => show('open', { tab: 'themes' }))
  await seed('seedMarket')
  for (const tab of TABS) {
    await step(`market: ${tab}`, () => show('open', { tab }))
  }
  await step('market: search', async () => {
    await show('open', { tab: 'all' })
    await go('search', 're')
  })
  await step('market: search without results', () => go('search', 'nothing'))
  await step('market: search ended', () => go('search', ''))
  for (const [i, kind] of KINDS.entries()) {
    await step(`market: ${kind} item`, () => show('item', i, 1))
    await step(`market: installed ${kind} item`, () => show('item', i, 0))
  }

  for (const [name, item] of Object.entries(OWN)) {
    await step(`market: kept ${name}`, () => show('open', { item, tab: 'installed' }))
  }

  /** Opens a page and presses one of its buttons, which opens a dialog. @param {string} name @param {() => Promise<unknown>} open @param {string} button */
  const dialogOf = (name, open, button) =>
    step(`market: dialog ${name}`, async () => {
      await open()
      await region.locator(button).first().click()
      await dialog.waitFor()
      await page.waitForTimeout(400)
    })
  await dialogOf('install a server', () => show('item', 3, 1), '.mx-hero__act button')
  await dialogOf('install a plugin', () => show('item', 0, 1), '.mx-hero__act button')
  await dialogOf(
    'plugin update',
    () => show('open', { item: OWN['held plugin'], tab: 'installed' }),
    '.k-plug-banner button',
  )
  await dialogOf('add', () => show('open', { tab: 'all' }), '.mk4-rail__add')
  await step('market: dialog add, repository read', async () => {
    await dialog.locator('input').first().fill('https://github.com/acme/tools')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(600)
  })
  await step('market: dialog add a folder', () => dialog.locator('.mx-source-tab').nth(1).click())
  await step('market: dialog add a server', () => dialog.locator('.mx-source-tab').nth(2).click())
  await dialogOf(
    'changed tools',
    async () => {
      await show('open', { tab: 'installed' })
      await region.locator('[data-installed-tab="mcp"]').click()
    },
    '.mk5-row .ui-buttonc',
  )
  await dialogOf(
    'changed terminal',
    () => show('open', { tab: 'installed' }),
    '.mk5-needs__card:has-text("claude-code") button',
  )
  const server = () => show('open', { item: OWN['local server'], tab: 'installed' })
  await dialogOf('manage terminals', server, '.mx-row__text .mx-inline-link')
  await step('market: dialog terminal plan', async () => {
    await dialog.locator('[role="switch"]:not([aria-checked="true"])').last().click()
    await page.waitForTimeout(600)
  })
  await dialogOf('uninstall a server', server, '.mx-danger-row-btn')
  await step('market: menu of an item', async () => {
    await show('item', 1, 1)
    await region.locator('.mx-hero__act button').last().click()
    await page.locator('[role="menu"]').last().waitFor()
  })
  await step('market: dialog report', async () => {
    await page.locator('[role="menu"] [role="menuitem"]').last().click()
    await dialog.waitFor()
    await page.waitForTimeout(400)
  })
  await step('market: dialogs closed', clear)

  const installed = async () => {
    await show('open', { tab: 'installed' })
    return page
      .locator('[role="tab"][data-installed-tab]')
      .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-installed-tab') ?? ''))
  }
  for (const computers of ['one', 'many']) {
    /** @type {string[]} */
    let tabs = []
    await step(`market: installed, ${computers}`, async () => {
      await seed('seedMarket', computers)
      tabs = await installed()
    })
    for (const tab of tabs) {
      await step(`market: installed ${tab}, ${computers}`, () =>
        page.locator(`[data-installed-tab="${tab}"]`).click(),
      )
    }
  }
  await step('market: item on many computers', () => show('item', 1, 1))
  await step('market: compare computers', async () => {
    await show('open', { tab: 'installed' })
    await region.locator('.mk4-head__end button:not(.ui-as-icon-btn)').last().click()
  })
  await seed('seedMarket', 'one')

  await step('market: published', () => show('open', { tab: 'published' }))
  for (const i of [0, 1, 4]) {
    await step(`market: own listing ${i}`, () => show('mine', i))
  }
  await step('market: publish', () => show('publish', false))
  await step('market: publish an update', () => show('publish', true))
  await step('market: publish sheet', async () => {
    await show('open', { tab: 'published' })
    await go('sheet')
    await dialog.waitFor()
  })
  await step('market: publish sheet closed', clear)

  /** @type {string} */
  let pluginId = ''
  await step('market: plugin installed', async () => {
    pluginId = await installPlugin(page, folder)
  })
  for (const view of pluginId ? VIEWS : []) {
    await step(`market: plugin ${view}`, async () => {
      await clear()
      await go('view', pluginId, view)
      await page.locator('[data-kettu-region="plugin-page"] .kpv').first().waitFor()
      await page.waitForTimeout(400)
    })
  }
}

/** @param {import('playwright-core').Page} page @param {string} folder */
async function installPlugin(page, folder) {
  const path = join(folder, 'crowded-plugin')
  mkdirSync(join(path, 'sh.kettu'), { recursive: true })
  writeFileSync(join(path, 'plugin.json'), JSON.stringify(MANIFEST))
  writeFileSync(join(path, 'sh.kettu/main.js'), SCRIPT)
  return page.evaluate(async (path) => {
    const { request } = /** @type {any} */ (window).kettu.agents
    try {
      const plan = await request('plugins.inspect', { source: { kind: 'local', path } })
      const plugin = await request('plugins.install', { token: plan.token })
      return /** @type {string} */ (plugin.id)
    } catch (error) {
      // The host's errors are plain objects, which the runner would print as `Object`.
      throw new Error(JSON.stringify(error), { cause: error })
    }
  }, path)
}

const WORD = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'

const MANIFEST = {
  $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
  name: 'crowded-plugin',
  version: '1.0.0',
  description: 'Draws every view with more than fits.',
  extensions: {
    'sh.kettu': {
      format: 1,
      script: './sh.kettu/main.js',
      api: 1,
      permissions: [],
      views: VIEWS.map((kind) => ({ id: kind, kind, title: `The ${kind} of ${WORD}`, pane: true })),
      slots: [
        { slot: 'sidebar.page', id: 'crowd', title: WORD.slice(0, 60), view: 'page' },
        { slot: 'overview.card', id: 'card', title: WORD.slice(0, 60), view: 'list' },
        { slot: 'usage.card', id: 'usage', title: WORD.slice(0, 60), view: 'detail' },
        { slot: 'statusbar.item', id: 'line', title: WORD.slice(0, 60), view: 'list' },
        { slot: 'message.action', id: 'message', title: WORD.slice(0, 60) },
        { slot: 'composer.action', id: 'composer', title: WORD.slice(0, 60) },
      ],
    },
  },
}

// Runs in the plugin's own engine, so it brings its words itself.
const SCRIPT = `
const WORD = ${JSON.stringify(WORD)}
const LONG = 'Reads every pull request, issue and discussion of a repository and sorts them for ' + WORD
const cut = (text, most) => text.slice(0, most)
const many = (count, make) => Array.from({ length: count }, (_, i) => make(i))
const badges = many(4, (i) => ({ text: cut(i % 2 ? WORD : 'waits for a review of it all', 40), tone: 'warning' }))
const actions = many(4, (i) => ({
  id: 'act-' + i, label: cut(i % 2 ? WORD : 'Open the pull request', 60), icon: 'list',
}))
const rows = many(24, (i) => ({
  id: 'row-' + i,
  title: i % 2 ? WORD + '-' + WORD : LONG,
  subtitle: LONG,
  icon: 'list',
  mono: i % 3 === 0,
  badges: i % 2 ? badges : badges.slice(0, 1),
  end: cut(i % 3 ? WORD : '12 480 731', 40),
  group: i % 2 ? 'a' : 'b',
  actions,
  ...(i % 4 === 0 ? { progress: { done: 12480, total: 99999 } } : {}),
}))
const groups = [
  { id: 'a', title: cut(WORD + WORD, 120), end: cut(WORD, 40) },
  { id: 'b', title: cut(LONG, 120) },
]
const fields = many(8, (i) => ({ label: cut(i % 2 ? WORD : 'Working folder', 80), value: '/Users/me/' + WORD + '/' + WORD }))
const forms = [
  { type: 'text', key: 'text', label: cut(LONG, 120), description: LONG, value: WORD, required: true },
  { type: 'text', key: 'word', label: WORD, description: WORD, value: WORD, lines: 4 },
  { type: 'switch', key: 'on', label: WORD, description: LONG, value: true },
  { type: 'choice', key: 'one', label: WORD, value: 'a', options: [{ value: 'a', label: cut(LONG, 120) }, { value: 'b', label: WORD }] },
]
const pageForms = [
  { type: 'number', key: 'number', label: WORD, value: 12, unit: 'kilometres/h' },
  { type: 'choices', key: 'some', label: WORD, value: ['a'], options: many(6, (i) => ({ value: 'v' + i, label: i % 2 ? WORD : 'Short' })) },
  { type: 'secret', key: 'secret', label: LONG.slice(0, 120), placeholder: WORD },
  { type: 'url', key: 'url', label: WORD, value: 'https://' + WORD + '.example.com/' + WORD },
]
const submit = { id: 'save', label: cut(WORD, 60), primary: true }
const series = many(6, (i) => ({
  name: cut(i % 2 ? WORD : 'Tokens of the day ' + i, 60), values: many(12, (n) => (n + 1) * (i + 1) * 1234567),
}))
const labels = many(12, (i) => cut(i % 2 ? WORD : 'Day ' + i, 60))
const charts = ['line', 'area', 'bar', 'stacked-bar'].map((chart) => ({
  type: 'chart', chart, size: 'medium', title: WORD, description: LONG, unit: 'tokens', labels, series,
}))
charts.push({ type: 'chart', chart: 'donut', size: 'medium', title: WORD, labels: labels.slice(0, 8), series: [{ name: 'All', values: many(8, (i) => (i + 1) * 1234567) }] })
const stats = many(6, (i) => ({
  label: cut(i % 2 ? WORD : 'Sessions', 80), value: i % 2 ? WORD : 12480731, icon: 'chart', note: LONG, unit: i % 2 ? undefined : 'sessions/day',
  change: { text: cut(WORD, 40), tone: 'success' }, progress: { done: 3, total: 9 },
}))
for (const stat of stats) if (stat.unit === undefined) delete stat.unit
const table = {
  type: 'table', title: WORD,
  columns: many(8, (i) => ({ key: 'c' + i, label: cut(i % 2 ? WORD : 'Column', 80), sortable: true, align: i % 2 ? 'end' : 'start' })),
  rows: many(12, (r) => ({
    id: 'r' + r,
    cells: Object.fromEntries(many(8, (i) => ['c' + i, i % 3 ? WORD : { value: 12480731, note: cut(LONG, 200), icon: 'list', tone: 'danger' }])),
    actions: actions.slice(0, 2),
  })),
  paging: { page: 1048, pages: 99999, total: 12480731 },
}
const list = { type: 'list', title: WORD, groups, rows: rows.slice(0, 8) }
const notice = { type: 'notice', tone: 'warning', title: WORD, text: LONG, actions }
const disclosure = { type: 'disclosure', title: LONG, note: cut(LONG + LONG, 200), icon: 'list', open: true, blocks: [notice] }
const page = [
  { type: 'heading', level: 1, text: WORD + '-' + WORD, description: LONG, icon: 'chart', badges },
  { type: 'stats', items: stats },
  { type: 'progress', label: WORD, note: LONG, done: 3, total: 9 },
  table, list, notice, disclosure,
  { type: 'fields', title: WORD, items: fields },
  { type: 'code', title: '/Users/me/' + WORD + '/' + WORD + '.ts', language: 'typescript', code: 'const a = "' + WORD + WORD + WORD + '"' },
  { type: 'columns', columns: [
    { width: 1, blocks: [list, disclosure] }, { width: 1, blocks: [notice, { type: 'fields', items: fields }] },
    { width: 1, blocks: [{ type: 'stats', items: stats }, { type: 'buttons', actions }] },
  ] },
  { type: 'tabs', tabs: many(8, (i) => ({ id: 't' + i, label: cut(i % 2 ? WORD : 'Tab', 40), icon: 'list', blocks: [{ type: 'heading', level: 2, text: WORD, badges }] })) },
  ...charts,
  { type: 'form', title: WORD, fields: [...forms, ...pageForms], submit, actions },
  { type: 'buttons', actions: many(8, (i) => ({ ...actions[i % 4], id: 'b' + i })) },
  { type: 'empty', title: WORD, description: LONG, icon: 'list', actions },
]
const CONTENT = {
  page: { blocks: page },
  list: { groups, rows, scope: [cut(WORD, 80), 'main'], actions },
  detail: { title: WORD + '-' + WORD, subtitle: LONG, icon: 'list', badges, fields, body: '# ' + LONG + '\\n\\n' + WORD + WORD, actions },
  form: { fields: forms, submit, actions },
  actions: { text: LONG + ' ' + WORD + WORD, actions },
}
kettu.on('view.data', ({ view }) => CONTENT[view])
kettu.on('view.action', () => ({ error: LONG }))
kettu.on('slot.item', () => ({ text: LONG.slice(0, 80), value: '12 480 731' }))
`
