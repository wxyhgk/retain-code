// @ts-check
/* global window */
// The sidebar with more than fits, in either layout: every state of its update card and of the
// other cards over the account row, its headings and rows with their menus, the account's and the
// computers' menus, then the dialogs that the shell opens over it. SIDEBAR_STEPS=<regex> takes only
// the steps whose names match.

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const UPDATE_CARDS = [
  'several',
  'one',
  'app-ready',
  'app-available',
  'app-beta',
  'app-downloading',
  'app-updated',
  'extension',
  'batch',
  'installing',
  'waiting',
  'failed',
  'batch-then-app',
  'done',
]
const FLEET_CARDS = ['available', 'updating', 'attention', 'attention-one', 'done']
const NOTICES = ['sign-in', 'sign-in-one', 'proxy', 'star']
const APP = '/Users/me/code/app'

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkSidebar({ page, step: runStep, seed, folder }) {
  const only = process.env.SIDEBAR_STEPS && new RegExp(process.env.SIDEBAR_STEPS)
  /** @type {typeof runStep} */
  const step = async (name, action) => {
    if (!only || only.test(name)) await runStep(name, action)
  }
  const activity = (await page.locator('[data-ab-item="newSession"]').count()) > 0
  const card = page.locator('[data-update-card]').first()
  const menu = page.locator('[data-slot$="menu-content"]:visible').first()
  const dialog = page.locator('[role="dialog"][data-open], [role="alertdialog"][data-open]').first()

  /** @param {string} method @param {unknown} params */
  const ask = (method, params) =>
    page.evaluate(
      ([name, given]) => /** @type {any} */ (window).kettu.agents.request(name, given),
      /** @type {const} */ ([method, params]),
    )
  /** Closes what the step before left open. */
  const clear = async () => {
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape')
    await seed('dialog', 'none')
  }
  /**
   * Points at a card of the footer, where nothing in it may move: its words and buttons are where
   * they were before. @param {import('playwright-core').Locator} on
   */
  const pointAt = async (on) => {
    const places = () =>
      on.evaluate((it) =>
        [...it.querySelectorAll('button, .truncate')].map((part) => {
          const { left, width } = part.getBoundingClientRect()
          return { what: part.getAttribute('aria-label') ?? part.textContent, left, width }
        }),
      )
    await page.mouse.move(1, 1)
    // The card slides in first.
    await page.waitForTimeout(500)
    const before = await places()
    await on.hover({ position: { x: 24, y: 20 } })
    await page.waitForTimeout(500)
    const after = await places()
    before.forEach((was, i) => {
      const is = after[i]
      if (!is || is.what !== was.what) return
      const by = Math.max(Math.abs(is.left - was.left), Math.abs(is.width - was.width))
      if (by > 1) throw new Error(`"${was.what}" moves by ${by} px while the card is hovered`)
    })
  }
  /** Shows a row, points at it and opens its menu. @param {string} selector */
  const rowMenu = async (selector) => {
    const row = page.locator(selector).first()
    await row.scrollIntoViewIfNeeded()
    await row.click({ button: 'right' })
    await menu.waitFor()
  }

  await step('sidebar: rows', async () => {
    await page
      .locator('[data-ab-item="newSession"], .ui-as-side__nav [data-kettu-slot]')
      .first()
      .click()
  })

  for (const state of UPDATE_CARDS) {
    await step(`sidebar: update card ${state}`, async () => {
      await seed('updateCard', state)
      await pointAt(card)
    })
  }
  for (const state of FLEET_CARDS) {
    await step(`sidebar: fleet card ${state}`, async () => {
      await seed('fleetCard', state)
      await pointAt(card)
    })
  }
  /** @type {[string, string][]} */
  const lists = [
    ['updateCard', 'several'],
    ['updateCard', 'batch'],
    ['fleetCard', 'available'],
    ['fleetCard', 'attention'],
  ]
  for (const [name, state] of lists) {
    await step(`sidebar: list of ${name} ${state}`, async () => {
      await clear()
      await seed(name, state)
      await card.locator('button').first().click({ force: true })
      await page.locator('[data-slot="popover-content"]').first().waitFor()
    })
  }
  await step('sidebar: log of the failed update', async () => {
    await clear()
    await seed('updateCard', 'failed')
    await card.locator('[aria-haspopup="dialog"]').last().click()
    await page.locator('[data-slot="popover-content"]').first().waitFor()
  })
  for (const kind of NOTICES) {
    await step(`sidebar: notice ${kind}`, async () => {
      await clear()
      await seed('notices', kind)
      await pointAt(page.locator('[data-notice], .kstar-card').first())
    })
  }

  await step('sidebar: project groups', async () => {
    await clear()
    await seed('groups')
    await page.locator('[data-project-row]').first().scrollIntoViewIfNeeded()
  })
  await step('sidebar: filtered, one computer', async () => {
    await seed('groups', true)
    await seed('hostFilter', 'this-computer')
    const heading = page.locator(
      '.kettu-projects-label, [data-view="projects"] .kettu-ab-view__head',
    )
    await heading.first().scrollIntoViewIfNeeded()
    await heading.first().hover()
  })
  await step('sidebar: projects menu', async () => {
    const heading = page.locator(
      '.kettu-projects-label, [data-view="projects"] .kettu-ab-view__head',
    )
    await seed('groups', true)
    await seed('hostFilter', 'this-computer')
    await heading.first().hover()
    await heading.first().locator('[data-heading-more]').click()
    await menu.waitFor()
  })
  await step('sidebar: one other computer', async () => {
    await clear()
    await seed('hostFilter', 'long')
  })
  await step('sidebar: offline computer', () => seed('hostFilter', 'build'))
  await step('sidebar: session menu', async () => {
    await seed('hostFilter', null)
    await rowMenu('.ui-as-side [data-session-id^="crowd-"]')
  })
  await step('sidebar: project menu', async () => {
    await clear()
    await rowMenu('[data-project-row]')
  })
  await step('sidebar: bot menu', async () => {
    await clear()
    await rowMenu('.kettu-bot-row[data-bot-id]')
  })
  await step('sidebar: computer menu', async () => {
    await clear()
    await rowMenu('.kettu-host-row')
  })
  // With several computers listed there is no Projects heading: each computer's + imports.
  await step('sidebar: import sessions', async () => {
    await clear()
    if (activity) await seed('hostFilter', 'this-computer')
    const head = page
      .locator(activity ? '[data-view="projects"] .kettu-ab-view__head' : '.kettu-host-row')
      .first()
    await head.scrollIntoViewIfNeeded()
    await head.hover()
    await head
      .locator(activity ? '[data-heading-more]' : 'button[aria-haspopup]')
      .last()
      .click()
    await page.locator('[data-import-sessions-trigger]:visible').first().click()
    await page.locator('[data-session-import-dialog]').first().waitFor()
  })
  await step('sidebar: page menu', async () => {
    await clear()
    await rowMenu('[data-ab-item="overview"], .ui-as-side__nav [data-kettu-slot="sidebar-item"]')
  })
  await step('sidebar: rename a session', async () => {
    await clear()
    const row = page.locator('.ui-as-side [data-session-id^="crowd-"]').first()
    await row.scrollIntoViewIfNeeded()
    await row.focus()
    await page.keyboard.press('F2')
  })

  await step('sidebar: account row', async () => {
    await clear()
    await seed('account', 'long')
  })
  await step('sidebar: account menu', async () => {
    await page.locator('.ui-as-user, [data-ab-item="account"]').first().click()
    await page.locator('.kettu-account').waitFor()
    // Opening it reads the real sign-in, which there is none of.
    await page.waitForTimeout(500)
    await seed('account', 'long')
  })
  await step('sidebar: plan limits', async () => {
    await clear()
    await seed('plan')
    await page.locator('.kettu-plan-ring__button, [data-ab-item="planRing"]').first().click()
    await page.locator('.kettu-plan-pop').waitFor()
  })
  await step('sidebar: computers menu', async () => {
    await clear()
    await seed('account')
    await page.locator('.kettu-host-bar').click()
    await page.locator('.kettu-host-menu').waitFor()
  })
  await step('sidebar: activity', async () => {
    await clear()
    await page.locator('[data-sidebar-activity]').first().click()
  })
  await step('sidebar: not activity', async () => {
    await page.locator('[data-sidebar-activity]').first().click()
  })

  await step('sidebar: search', async () => {
    await clear()
    await page.locator('[data-sidebar-search]').first().click()
    await page.locator('[data-kettu-region="search"]').first().waitFor()
  })
  await step('sidebar: search results', async () => {
    await page.keyboard.type('re')
    await page.waitForTimeout(600)
  })
  await step('sidebar: search without results', async () => {
    await page.keyboard.type('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz')
    await page.waitForTimeout(600)
  })
  for (const name of ['shortcuts', 'update', 'extension', 'ssh', 'report']) {
    await step(`sidebar: dialog ${name}`, async () => {
      await clear()
      await seed('dialog', name)
      await dialog.waitFor()
    })
  }
  await step('sidebar: history', async () => {
    await clear()
    // Somewhere to have been.
    await seed('dialog', 'session', 'crowd-1', APP)
    await seed('dialog', 'history')
    await dialog.waitFor()
  })
  // The row of the side panel's tabs scrolls, so a selected tab cut by its end is looked for here.
  await step('sidebar: many tabs in a narrow panel', async () => {
    await clear()
    // The app leaves a session that its host does not know, so this one is real.
    const root = join(folder, 'tabs')
    mkdirSync(root, { recursive: true })
    await ask('projects.add', { path: root })
    const prompt = [{ type: 'text', text: 'hello' }]
    const session = await ask('sessions.create', {
      agentId: 'fake-agent',
      projectPath: root,
      prompt,
    })
    const project = (await ask('projects.list', undefined)).find(
      (/** @type {any} */ it) => it.path === session.projectPath,
    )
    // Others stand before it, so the end of the row can cut it.
    for (const pane of ['files', 'git', 'requests']) {
      await seed('panes', { session, project, pane })
      await page.waitForTimeout(300)
    }
    await seed('panes', { session, project, pane: 'browser', browser: 'notice' })
    const divider = page.locator('.kp-resizer').first()
    await divider.focus()
    for (const key of ['Home', 'End']) {
      await page.keyboard.press(key)
      await page.waitForTimeout(700)
      const cut = await page.locator('.kp-stabs').evaluate((row) => {
        const tab = row.querySelector(':scope > [data-selected]')
        if (!tab) return -1
        const room = row.getBoundingClientRect()
        const box = tab.getBoundingClientRect()
        return Math.max(room.left - box.left, box.right - room.right, 0)
      })
      if (cut < 0 || cut > 1) throw new Error(`The selected tab is cut by ${cut} px after ${key}`)
      // The bar over it folds the tools that do not fit, never the one that shows.
      const shown = await page.locator('[data-surface-strip]').evaluate((bar) => {
        const tool = bar.querySelector('[data-surface-tool][aria-selected="true"]')
        const add = bar.lastElementChild
        if (!tool || !add) return false
        const room = bar.getBoundingClientRect()
        return [tool, add].every((it) => {
          const box = it.getBoundingClientRect()
          return box.width > 0 && box.left >= room.left - 1 && box.right <= room.right + 1
        })
      })
      if (!shown) throw new Error(`The bar of tools is cut after ${key}`)
    }
  })
  await step('sidebar: closed', async () => {
    await clear()
    await page.locator('[data-sidebar-toggle]').first().click()
  })
  await step('sidebar: open again', () => page.locator('[data-sidebar-toggle]').first().click())
  if (activity) return
  await step('sidebar: hosts folded', async () => {
    await clear()
    const open = page.locator('.kettu-host-row__item[aria-expanded="true"]')
    // Forced: a single heading, with none to sort it among, is marked disabled but still folds.
    for (let left = await open.count(); left > 0; left -= 1) {
      await open.first().click({ force: true })
    }
  })
}
