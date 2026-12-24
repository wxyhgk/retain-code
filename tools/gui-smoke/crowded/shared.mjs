// @ts-check
// The shared parts with more than fits: menus, selects, tooltips, popovers, cards and dialogs in a
// gallery of their own, toasts over the app, and Network topology with many devices. The menu bar
// panel and the overlays of computer use are windows of their own, which this does not open.

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkShared({ page, step, seed }) {
  const opener = (/** @type {string} */ name = '') =>
    page.locator(name ? `[data-gallery-open="${name}"]` : '[data-gallery-open]').first()
  const closeFloats = async () => {
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
  }

  await step('shared: menu', async () => {
    await seed('seedGallery', 'menus')
    await opener().click()
    await page.locator('[data-slot="dropdown-menu-content"]').first().waitFor()
  })
  await step('shared: menu › sub-menu', async () => {
    if ((await page.locator('[data-gallery-sub]').count()) === 0) await opener().click()
    await page.locator('[data-gallery-sub]').click()
    await page.locator('[data-slot="dropdown-menu-sub-content"]').waitFor()
  })
  await closeFloats()
  await step('shared: selects, segments, tabs and badges', () => seed('seedGallery', 'selects'))
  await step('shared: select open', async () => {
    await opener().click()
    await page.locator('[data-slot="select-content"]').waitFor()
  })
  await closeFloats()
  await step('shared: cards, alerts, fields and empty', () => seed('seedGallery', 'cards'))
  await step('shared: popover', async () => {
    await seed('seedGallery', 'popovers')
    await opener('popover').click()
    await page.locator('[data-slot="popover-content"]').waitFor()
  })
  await closeFloats()
  await step('shared: tooltip', async () => {
    await opener('tooltip').hover()
    await page.locator('[data-slot="tooltip-content"]').waitFor()
  })
  await step('shared: dialog with three buttons', async () => {
    await seed('seedGallery', 'three-buttons')
    await page.locator('[data-slot="alert-dialog-content"]').waitFor()
  })
  await step('shared: long dialog', async () => {
    await seed('seedGallery', 'dialog')
    await page.locator('[data-slot="dialog-content"]').waitFor()
  })
  await seed('seedGallery')

  await step('shared: toasts', async () => {
    await seed('seedToasts')
    await page.locator('[data-toast-id]').first().waitFor()
  })
  await step('shared: toasts opened out', () =>
    page.locator('[data-toast-id]:not([data-behind])').first().hover(),
  )
  await page.mouse.move(1, 1)
  await seed('clearToasts')

  await step('shared: settings › remote', async () => {
    await seed('openRemoteSettings')
    await page.locator('.kettu-settings__body[data-section="remote"]').waitFor()
    const more = page.locator('.kettu-settings__more[aria-expanded="false"]:enabled')
    if ((await more.count()) > 0) await more.first().click()
    await page.locator('[data-topology-expand]').first().waitFor()
  })
  await step('shared: network topology', async () => {
    await seed('seedCrowdedTopology')
    await page.locator('[data-topology-expand]').first().click()
    await page.locator('.topo-sheet').first().waitFor()
  })
  await step('shared: network topology › details', async () => {
    await page.locator('[data-topology-details]').click()
    await page.locator('.topo-side').waitFor()
  })
  await step('shared: network topology › all computers', async () => {
    const fleet = page.locator('.topo-head [role="radio"]').nth(1)
    if ((await fleet.count()) > 0) await fleet.click()
  })
  await page.keyboard.press('Escape')
}
