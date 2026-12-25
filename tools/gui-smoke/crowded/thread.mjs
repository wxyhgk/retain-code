// @ts-check
/* global window, document, getComputedStyle, innerWidth, innerHeight */
// The thread: a session of the scripted agent, whose entries a seed replaces scene by scene with
// every kind of card, each holding more than fits. The window is made tall, since only what is in
// sight is measured.
import { mkdirSync } from 'node:fs'

const SCENES = [
  'messages',
  'notices',
  'tools',
  'running',
  'approvals',
  'plan',
  'questions',
  'form',
  'access',
  'project',
  'changes',
  'publish',
  'bots',
  'bot-rows',
  'ssh',
  'genui',
  'decision',
  'code',
  'blocks',
]

/**
 * What an entry lays past the thread's column, which draws no edge of its own to be measured by.
 * Runs in the page.
 * @returns {string[]}
 */
function findWide() {
  const column = document.querySelector('.ks-thread .ks-thread__column')
  if (!column) return ['no thread is shown']
  const edge =
    column.getBoundingClientRect().right - parseFloat(getComputedStyle(column).paddingRight)
  /** @type {{ el: Element, by: number }[]} */
  const found = []
  for (const el of column.querySelectorAll('[data-message-id] *')) {
    if (el.closest('svg, [aria-hidden="true"], .sr-only')) continue
    const box = el.getBoundingClientRect()
    if (box.width < 1 || box.height < 1 || box.right <= edge + 8) continue
    let cut = false
    for (let at = el.parentElement; at && at !== column; at = at.parentElement) {
      if (getComputedStyle(at).overflowX !== 'visible') cut = true
      if (at.hasAttribute('data-message-id') || cut) break
    }
    if (cut || found.some((it) => it.el.contains(el))) continue
    found.push({ el, by: Math.round(box.right - edge) })
  }
  return found.map(
    ({ el, by }) =>
      `${by}px ${el.closest('[data-message-id]')?.getAttribute('data-message-id')} ${el.tagName.toLowerCase()}.${(el.getAttribute('class') ?? '').slice(0, 80)} "${(el.textContent ?? '').slice(0, 40)}"`,
  )
}

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkThread({ page, step, seed, folder }) {
  mkdirSync(folder, { recursive: true })
  const sessionId = await page.evaluate(async (path) => {
    const { agents } = /** @type {any} */ (window).kettu
    await agents.request('projects.add', { path })
    const made = await agents.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: path,
      prompt: [{ type: 'text', text: 'hello' }],
    })
    return made.id
  }, folder)
  await page.waitForTimeout(4_000)
  await page.locator(`[data-session-id="${sessionId}"]`).first().click()
  await page.locator('.ks-session [data-message-id]').first().waitFor()

  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  await page.setViewportSize({ width: size.width, height: 2_400 })
  await page.mouse.move(1, 1)
  const scenes = process.env.KETTU_THREAD_SCENES?.split(',') ?? SCENES
  for (const scene of scenes) {
    await step(`thread: ${scene}`, async () => {
      await seed('seedThread', sessionId, folder, scene)
      await page
        .locator(`.ks-session [data-message-id^="${scene}-"]`)
        .first()
        .waitFor({ state: 'attached' })
      await page.waitForTimeout(1_500)
      const wide = await page.evaluate(findWide)
      await page.setViewportSize({ width: 760, height: 2_400 })
      await page.waitForTimeout(400)
      const narrow = await page.evaluate(findWide)
      await page.setViewportSize({ width: size.width, height: 2_400 })
      for (const it of new Set([...wide, ...narrow]))
        console.log(`     wider than the thread: ${it}`)
    })
  }
  if (process.env.KETTU_THREAD_SCENES && !process.env.KETTU_THREAD_PARTS) return
  const has = async (/** @type {string} */ selector) => (await page.locator(selector).count()) > 0

  // What a press unfolds: the tool groups, the tools in them, and the rows' details.
  for (const scene of ['tools', 'changes', 'project']) {
    await step(`thread: ${scene}, unfolded`, async () => {
      await seed('seedThread', sessionId, folder, scene)
      await page.waitForTimeout(800)
      for (let depth = 0; depth < 3; depth += 1) {
        await page.evaluate(() => {
          for (const button of document.querySelectorAll(
            '.ks-thread__column button[aria-expanded="false"]:not([aria-haspopup])',
          ))
            /** @type {HTMLElement} */ (button).click()
        })
        await page.waitForTimeout(500)
      }
      for (const it of await page.evaluate(findWide))
        console.log(`     wider than the thread: ${it}`)
    })
  }

  // The bar's menus and popovers, one at a time.
  await seed('seedThread', sessionId, folder, 'messages')
  await page.setViewportSize(size)
  const menus = '.ks-header-group button[aria-haspopup]'
  const count = await page.locator(menus).count()
  for (let i = 0; i < count; i += 1) {
    await step(`thread: bar menu ${i + 1}`, async () => {
      await page.locator(menus).nth(i).click()
      await page.waitForTimeout(600)
    })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }

  await step('thread: find bar', async () => {
    await page
      .locator('.ks-thread__column')
      .first()
      .click({ position: { x: 2, y: 2 } })
    await page.keyboard.press('ControlOrMeta+f')
    await page.locator('.ks-find__input').fill('refactor-the-session-host-connection-and-its')
    await page.waitForTimeout(900)
  })
  if (await has('.ks-find__input')) {
    await page.locator('.ks-find__input').press('Escape')
  }

  for (const pane of ['sideChat', 'swarm']) {
    await step(`thread: ${pane} pane`, async () => {
      await seed('seedThread', sessionId, folder, 'messages', pane)
      await page.waitForTimeout(1_500)
    })
  }
  await step('thread: discussion pane', async () => {
    await seed('seedThread', sessionId, folder, 'messages', 'discussion')
    await page.waitForTimeout(1_000)
    await seed('seedNotes', sessionId, folder)
    await page.waitForTimeout(500)
  })
}
