// @ts-check
// The sidebar with more than fits: its update card opened by the pointer, and its rows.

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkSidebar({ page, step }) {
  const home = page.locator('[data-ab-item="newSession"], .ui-as-side__nav [data-kettu-slot]')
  await step('sidebar: rows', () => home.first().click())
  await step('sidebar: update card hovered', async () => {
    await page
      .locator('[data-update-card]')
      .first()
      .hover({ position: { x: 24, y: 24 } })
  })
}
