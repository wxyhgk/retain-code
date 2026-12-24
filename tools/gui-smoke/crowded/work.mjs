// @ts-check
/* global window */
// Bots, routines, Overview, Usage, apps and notes with more than fits: their pages, dialogs and
// menus. What the pages ask a host for is answered by smoke/seeds/work.ts, which the page's one
// request function is made to ask first.

const MAIN = ':is([data-kettu-region="sheet"], [data-kettu-region="bot"])'

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkWork({ page, step, seed }) {
  /** @param {string} name @param {unknown[]} args */
  const go = (name, ...args) =>
    page.evaluate(async ([name, args]) => {
      const { seeds } = /** @type {any} */ (window)
      const { workGo } = await seeds['./smoke/seeds/work.ts']()
      workGo(name, ...args)
    }, /** @type {const} */ ([name, args]))
  /** Opens every menu of the main area, one of each kind. @param {string} name @param {number} most */
  const menus = async (name, most = 8) => {
    const triggers = page.locator(`${MAIN} [aria-haspopup]:visible:enabled`)
    const seen = new Set()
    for (let i = 0; i < (await triggers.count()) && seen.size < most; i += 1) {
      const trigger = triggers.nth(i)
      const kind = await trigger
        .evaluate((el) => `${el.className} ${el.parentElement?.className}`)
        .catch(() => '')
      if (seen.has(kind)) continue
      seen.add(kind)
      await step(`${name}: menu ${seen.size}`, async () => {
        await trigger.scrollIntoViewIfNeeded()
        await trigger.click({ force: true })
      })
      await page.keyboard.press('Escape')
    }
  }

  await answerRequests(page)
  try {
    await seed('workRoutines')
    await step('work: routines', () => go('openRoutines', { toList: true }))
    await step('work: routines, a run pointed at', () =>
      page.locator('.k-rstrip__bars').first().hover(),
    )
    await menus('work: routines', 3)
    await step('work: routine', () => go('openRoutine', 'r-0000000000a0'))
    await menus('work: routine')
    await step('work: routine of a Bot, running', () => go('openRoutine', 'r-0000000000a1'))
    await step('work: new routine', () => go('openRoutine', null))
    await seed('workRoutinesFailed')
    await step('work: routines not read', () => go('openRoutines', { toList: true }))
    await seed('workNoRoutines')
    await step('work: no routines', () => go('openRoutines', { toList: true }))

    await seed('workBots')
    await step('work: Bot', () => go('openBot', 'bot-1'))
    for (const column of ['tasks', 'memory', 'space']) {
      await step(`work: Bot ${column}`, () => go('botColumn', 'bot-1', column))
    }
    await step('work: Bot space, a folder', () =>
      page.locator('.kbp-it--btn').first().click({ timeout: 5_000 }),
    )
    await menus('work: Bot')
    await go('openBot', 'bot-1')
    for (const id of ['req-0', 'req-3', 'req-5', 'req-7']) {
      await step(`work: Bot task, ${id}`, () => go('botTask', 'bot-1', 'request', id))
    }
    await step('work: Bot work record', () => go('botRecord', 'bot-1', true))
    await go('botRecord', 'bot-1', false)
    const entry = { botId: 'bot-1', mode: 'edit', entryId: 'memory-1', from: 'chat' }
    await step('work: Bot memory, one', () => go('botMemory', entry))
    for (const id of ['role', 'agent', 'projects', 'ssh', 'space', 'channels', 'webhooks']) {
      await step(`work: Bot settings, ${id}`, () => go('openBotManage', 'bot-1', id))
    }
    for (const id of ['routines', 'bots', 'notifications', 'limits', 'computer', 'lifecycle']) {
      await step(`work: Bot settings, ${id}`, () => go('openBotManage', 'bot-1', id))
    }
    // Bot 3 is open to others, so its channels, webhooks and grants take changes.
    for (const id of ['channels', 'webhooks', 'routines']) {
      await step(`work: open Bot settings, ${id}`, () => go('openBotManage', 'bot-3', id))
      await menus(`work: open Bot settings, ${id}`, 3)
      await step(`work: open Bot settings, one of ${id}`, async () => {
        // A row's button lies under its words, so the event goes to it directly.
        await page
          .locator(`${MAIN} [data-item-row], ${MAIN} .ui-sg-control button`)
          .first()
          .dispatchEvent('click', undefined, { timeout: 5_000 })
      })
    }
    for (const id of ['projects', 'ssh', 'bots']) {
      await step(`work: open Bot settings, ${id}`, () => go('openBotManage', 'bot-3', id))
      await menus(`work: open Bot settings, ${id}`, 3)
    }
    await step('work: new Bot', () => go('openBotEditor', null))
    await seed('workBotsPaused')
    await step('work: Bot, paused', () => go('openBot', 'bot-2'))

    await seed('workIdleBots')
    const idle = page.locator('[data-idle-bots-card]')
    await step('work: idle Bots', async () => {
      await go('openNotes')
      await idle.hover({ timeout: 5_000 })
    })
    await step('work: idle Bots, reviewed', () =>
      idle.locator('button.w-full').click({ timeout: 5_000 }),
    )
    await page.keyboard.press('Escape')

    await seed('workOverview')
    await step('work: Overview', async () => {
      await go('openOverview')
      await go('overviewTab', 'review')
    })
    // A permission, a plan, a question, a report and a reminder are shown each in its own way.
    const rows = page.locator(`${MAIN} .k-ov-q-row`)
    for (let i = 3; i < 30; i += 4) {
      await step(`work: Overview, row ${i}`, async () => {
        // A narrow page shows either the list or the one picked.
        const back = page.locator('.k-ov-narrow-bar button').first()
        if (await back.isVisible()) await back.click()
        await rows.nth(i).click({ timeout: 5_000 })
      })
    }
    await step('work: Overview, context', () =>
      page.locator('.k-ov-topbar__right button').last().click({ timeout: 5_000 }),
    )
    await menus('work: Overview', 3)
    await step('work: Overview, panorama', () => go('overviewTab', 'panorama'))
    await step('work: Overview, resolved', () => go('overviewTab', 'done'))

    await seed('workUsage')
    await step('work: Usage', async () => {
      await go('usage', { view: 'usage' })
      await go('openUsage')
    })
    await menus('work: Usage')
    await step('work: plan limits', () => go('usage', { view: 'quota' }))
    await menus('work: plan limits')

    await seed('workApps')
    await step('work: apps', () => go('openApps'))
    await menus('work: apps', 2)
    await step('work: app', () => go('openApp', 'long', 'app-1'))
    for (const kind of ['errors', 'logs', 'checkpoints', 'permissions', 'remove', 'create']) {
      await step(`work: app dialog, ${kind}`, () =>
        go('appDialog', { kind, hostId: null, appId: 'app-1' }),
      )
      await go('appDialog', null)
    }
    await step('work: notes', () => go('openNotes'))
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await reload(page)
  }
}

/** @param {import('playwright-core').Page} page */
async function reload(page) {
  await page.reload()
  await page.locator('[data-kettu-region="sidebar"]').waitFor({ timeout: 60_000 })
}

/**
 * Loads the window anew with a page whose requests to a host ask the seed first. The build is not
 * minified, so the function every request goes through is found by its name.
 * @param {import('playwright-core').Page} page
 */
async function answerRequests(page) {
  let found = false
  await page.route('**/assets/*.js', async (route) => {
    const response = await route.fetch()
    const code = await response.text()
    const body = code.replace(
      /(function hostAt(?:\$\d+)?\((\w+), (\w+), (\w+)\) \{)/,
      (_, head, _host, method, params) => {
        found = true
        return `${head}\nconst answer = window.answerHost?.(${method}, ${params});\nif (answer !== undefined) return Promise.resolve(answer);\n`
      },
    )
    await route.fulfill({ response, body })
  })
  await reload(page)
  if (!found) throw new Error('the page has no hostAt to answer for')
}
