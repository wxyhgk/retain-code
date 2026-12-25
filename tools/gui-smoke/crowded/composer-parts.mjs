// @ts-check
/* global window */
// The composer of a session with more than fits: its tray, queue, files and menus, beside each
// side pane too; then the board, New session's workflows, a task that waits for the user, and the
// workflow editor. What they show is made up by src/frontend/renderer/src/smoke/seeds/composer-parts.ts.

import { mkdirSync } from 'node:fs'

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkComposerParts({ page, step, seed, folder }) {
  mkdirSync(folder, { recursive: true })
  // The scripted agent's, since the page closes a session that its host does not know.
  const session = await page.evaluate(async (path) => {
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
  /** Calls a function of the seeds once, such as one that opens a page. */
  const run = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) =>
    page.evaluate(async ([called, given]) => {
      const { seeds } = /** @type {any} */ (window)
      return (await seeds['./smoke/seeds/composer-parts.ts']())[called](...given)
    }, /** @type {const} */ ([name, args]))
  const composer = page.locator('[data-kettu-region="composer"]:visible').first()
  const tray = composer.locator('.ks-tray').first()
  const menus = async (/** @type {string} */ where, /** @type {string} */ within) => {
    const triggers = page.locator(`${within} button[aria-haspopup]:visible`)
    for (let index = 0; index < (await triggers.count()); index += 1) {
      const trigger = triggers.nth(index)
      if (!(await trigger.isEnabled().catch(() => false))) continue
      const label = (await trigger.getAttribute('aria-label')) ?? `#${index + 1}`
      await step(`${where} menu: ${label.slice(0, 40)}`, () => trigger.click())
      await page.keyboard.press('Escape')
      await page.waitForTimeout(300)
    }
  }

  await step('composer: running', async () => {
    await run('showComposer', session, folder)
    await seed('composer', 'running')
    await tray.waitFor()
  })
  for (const section of ['ssh-forwards', 'agent-timers', 'live']) {
    await step(`composer tray: ${section}`, async () => {
      await tray.locator(`[data-section="${section}"] [aria-expanded="false"]`).first().click()
    })
    await page.keyboard.press('Escape')
  }
  await step('composer tray: terminals', async () => {
    await seed('composerTerminals')
    await tray.locator('[data-section="live"] .ks-more').first().click()
    await page.waitForTimeout(300)
    for (const group of await tray.locator('button.ks-row[aria-expanded="false"]').all()) {
      await group.click().catch(() => {})
    }
  })
  await page.keyboard.press('Escape')
  await step('composer tray: waiting tasks', async () => {
    await seed('composer', 'running')
    await tray.locator('.ks-isq__trigger, [data-section="inter-session"] button').first().click()
  })
  await step('composer tray: a waiting task under the pointer', async () => {
    await tray.locator('.ks-isq__item').first().hover()
    await tray.locator('.ks-isq__acts button').nth(2).waitFor()
  })
  await page.keyboard.press('Escape')
  await step('composer tray: stash', () => tray.locator('.ks-row--stash').first().click())
  await page.keyboard.press('Escape')
  await step('composer: failed, with details', async () => {
    await seed('composer', 'failed')
    await tray.locator('[data-tray-state] .ks-more').first().click()
  })
  await page.keyboard.press('Escape')
  await step('composer: idle, with files', () => seed('composerFiles', 'idle'))
  for (const look of ['switching', 'running']) {
    for (const pane of ['files', 'git']) {
      await step(`composer beside ${pane}: ${look}`, async () => {
        await seed('composerFiles', look)
        await run('besideComposer', pane)
      })
    }
  }
  await run('noComposerFiles')
  await step('composer beside git: using a computer', async () => {
    await seed('composerComputer')
    await run('besideComposer', 'git')
    await tray.locator('.ks-row .ks-tray-btn--on-fox-white').first().waitFor()
  })
  await run('besideComposer', null)
  await seed('composer', 'idle')
  await menus('composer', '[data-kettu-region="composer"]')
  for (const typed of ['/', '@', '#']) {
    await step(`composer popover: ${typed}`, async () => {
      await composer.locator('.cm-content').first().click()
      await page.keyboard.type(typed)
    })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Backspace')
  }

  await step('composer: message another session', async () => {
    await composer.locator('button[aria-haspopup]:visible').first().click()
    await page
      .getByRole('menuitem', {
        name: /Message another session|\u53d1\u7ed9\u53e6\u4e00\u4e2a\u4f1a\u8bdd/,
      })
      .click()
    await page.locator('[data-mention-sessions-controls]').waitFor()
  })
  await step('composer: another session picked', async () => {
    await page.locator('[data-mention-project-session]').first().click()
    await composer.locator('.cm-content', { hasText: /Tell|\u544a\u8bc9/ }).waitFor()
  })
  await composer.locator('.cm-content').first().click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')

  await step('board: floating', async () => {
    await seed('board', 'running')
    await run('floatingBoard')
  })
  await step('board: beside', () => run('besideComposer', 'board'))
  await run('besideComposer', null)

  for (const [mode, name] of /** @type {const} */ ([
    ['chat', 'chat'],
    ['workflows', 'workflows'],
    ['ai', 'planned by an agent'],
    ['chosen', 'a workflow'],
  ])) {
    await step(`new session: ${name}`, async () => {
      await seed('workflows')
      await run('showNewSession', mode)
      await composer.waitFor()
    })
    if (mode === 'chat' || mode === 'chosen') {
      await menus(`new session, ${name}`, '[data-kettu-region="composer"]')
    }
  }

  for (const need of [
    'person',
    'review',
    'asking',
    'blocked',
    'stuck',
    'end_merge',
    'circuit_breaker',
  ]) {
    await step(`task: ${need}`, async () => {
      await seed('taskWaiting', need)
      await run('showTask', need !== 'review')
      await page.locator('[data-kettu-region="task"]').first().waitFor()
    })
  }
  await menus('task', '[data-kettu-region="task"]')
  await step('task: a step', () => page.locator('.react-flow__node').nth(1).click())

  await step('workflow editor', async () => {
    await seed('workflows')
    const text = await run('workflowText')
    const id = await page.evaluate(async (yaml) => {
      const { agents } = /** @type {any} */ (window).kettu
      return (await agents.request('workflows.save', { text: yaml, approve: true })).entry.id
    }, text)
    await run('showEditor', id)
    await page.locator('.react-flow__node').first().waitFor()
  })
  await step('workflow editor: a step', () => page.locator('.react-flow__node').nth(1).click())

  // Narrow, the inspectors lie over their page, and the editor's opens only when asked.
  const size = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }))
  await step('workflow editor: a step, narrow', async () => {
    await page.setViewportSize({ width: 760, height: size.height })
    await page.locator('[data-kettu-region="workflow-editor"] header button').last().click()
  })
  await step('task: person, narrow', async () => {
    await seed('taskWaiting', 'person')
    await run('showTask', true)
    await page.locator('[data-kettu-region="task"]').first().waitFor()
  })
  await page.setViewportSize(size)
}
