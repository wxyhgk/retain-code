// @ts-check
/* global window */
// Settings beyond its sections, which the built-in walk opens: the pages of an agent, a provider,
// a server, a computer, a role and a memory, their dialogs, the search and the archive.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LONG = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const WORDS = 'Work out why the window can hardly be dragged by its title bar while a session runs'

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkSettingsPages({ page, step, seed, folder }) {
  mkdirSync(folder, { recursive: true })
  const body = page.locator('.kettu-settings__body')
  const dialog = page.locator('[data-slot="dialog-content"], [data-slot="alert-dialog-content"]')

  /** @param {string} method @param {unknown} params @returns {Promise<any>} */
  const request = async (method, params) => {
    const { value, error } = await page.evaluate(
      ([name, given]) =>
        /** @type {any} */ (window).kettu.agents.request(name, given).then(
          (/** @type {unknown} */ it) => ({ value: it }),
          (/** @type {any} */ it) => ({ error: String(it?.message ?? JSON.stringify(it)) }),
        ),
      /** @type {const} */ ([method, params]),
    )
    if (error) throw new Error(`${method}: ${error}`)
    return value
  }

  /** @param {string} name @param {string} section @param {string | null} [item] */
  const open = (name, section, item = null) =>
    step(`settings pages: ${name}`, async () => {
      await seed('settings', section, item)
      await body.waitFor()
      // A page folds its lesser rows, which are measured only once every fold is open.
      const more = body.locator('.kettu-settings__more[aria-expanded="false"]:enabled')
      while ((await more.count()) > 0) await more.first().click()
      await page.waitForTimeout(500)
      // The page scrolls down, which lets the check for spills miss a line that runs off its side.
      const sideways = await body.evaluate((at) => at.scrollWidth - at.clientWidth)
      if (sideways > 1) throw new Error(`the page scrolls ${sideways}px sideways`)
    })

  /**
   * A dialog or menu of the page shown, closed again behind it.
   * @param {string} name @param {() => Promise<unknown>} action
   */
  const over = async (name, action) => {
    await step(`settings pages: ${name}`, action)
    for (let left = 3; left > 0 && (await dialog.count()) > 0; left--) {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
    }
  }

  await step('settings pages: fill', async () => {
    await fill(request, folder)
    await fillWorktrees(request, `${folder}-git`)
  })

  await open('agents', 'agents')
  await open('agent', 'agents', 'codex~work')
  await open('harness', 'harnesses', 'codex')

  const connection = body.locator('.kmp-sec').last().locator('.kmp-row__r .ui-buttonc')
  await open('providers', 'providers')
  await over('add provider', async () => {
    await body.locator('.kmp-head button').last().click()
    await dialog.first().waitFor()
  })
  await open('provider', 'providers', 'crowd-long')
  await over('provider › change key', async () => {
    await connection.first().click()
    await dialog.first().waitFor()
  })
  await over('provider › edit address', async () => {
    await connection.last().click()
    await dialog.first().waitFor()
  })
  await open('provider with an error', 'providers', 'crowd-error')
  await open('provider unconfirmed', 'providers', 'crowd-unconfirmed')

  await open('ssh servers', 'ssh-servers')
  await open('ssh audit', 'ssh-servers', 'audit')

  await open('computers', 'hosts')
  await open('computer over ssh', 'hosts', 'crowd-ssh-host')
  await open('computer over a relay', 'hosts', 'crowd-relay-host')
  await open('computer stopped', 'hosts', 'crowd-stopped')

  await open('roles', 'roles')
  await open('role', 'roles', `edit:${LONG.slice(0, 40)}`)
  await open('memory', 'memory')
  await open('new memory', 'memory', 'g/+')
  await open('archived', 'archived')
  await open('worktrees', 'worktrees')
  await over('delete worktrees', async () => {
    for (const row of await body.locator('.k-ar-hit').all()) await row.click()
    await body.locator('.k-ar-selbar__del').click()
    await dialog.first().waitFor()
  })
  await open('sync', 'sync')

  await open('search from', 'general')
  await step('settings pages: search results', () =>
    page.locator('.kettu-settings__search input').fill('session'),
  )
  await step('settings pages: no result', () =>
    page.locator('.kettu-settings__search input').fill(`${LONG} ${WORDS}`),
  )
  await page.locator('.kettu-settings__search input').fill('')

  await open('import', 'storage')
  const target = writePlan(folder)
  await over('migration wizard', async () => {
    await seed('settingsMigration', target)
    await dialog.first().waitFor()
  })
  const preview = await request('migration.inspectOffline', {
    scanId: 'crowd',
    targetPath: target,
  })
  await over('import bot', async () => {
    await seed('settingsImportBot', target, preview)
    await dialog.first().waitFor()
  })
}

/**
 * What the pages read from the host each time: memories, roles and archived sessions.
 * @param {(method: string, params: unknown) => Promise<any>} request @param {string} folder
 */
async function fill(request, folder) {
  const { path } = await request('projects.add', { path: folder })
  for (let i = 0; i < 16; i++) {
    const title = i % 2 === 0 ? `${LONG}`.slice(0, 78) : `${WORDS}`.slice(0, 78)
    const draft = { title: `${i} ${title}`.slice(0, 80), description: WORDS, body: `${LONG}\n` }
    const scope = i % 3 === 0 ? { layer: 'project', project: path } : { layer: 'global' }
    await request('memory.save', { scope, id: null, draft })
  }
  for (let i = 0; i < 6; i++) {
    const slug = i === 0 ? LONG.slice(0, 40) : `role-${i}`
    await request('roles.save', {
      slug,
      title: i % 2 === 0 ? LONG : WORDS,
      description: `${WORDS} ${LONG}`,
      suggests: { agent: 'codex', model: `accounts/models/${LONG}`, effort: 'xhigh' },
      needs: { skills: [LONG, 'review'], mcp: [LONG] },
      body: `# ${WORDS}\n`,
    })
  }
  for (const text of [WORDS, LONG, 'Fix', `${WORDS} ${WORDS}`]) {
    const made = await request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: path,
      prompt: [{ type: 'text', text }],
    }).catch(() => null)
    if (made) await request('sessions.archive', { sessionId: made.id }).catch(() => {})
  }
}

/**
 * A repository with worktrees no session has: long names, files not committed, commits not pushed.
 * @param {(method: string, params: unknown) => Promise<any>} request @param {string} folder
 */
async function fillWorktrees(request, folder) {
  mkdirSync(folder, { recursive: true })
  /** @param {string} cwd @param {string[]} args */
  const git = (cwd, ...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd })
  git(folder, 'init', '-q', '-b', 'main')
  git(folder, 'commit', '-q', '--allow-empty', '-m', 'first')
  for (let i = 0; i < 9; i++) {
    const name = `${i}-${i % 2 === 0 ? LONG.slice(0, 80) : 'tidy'}`
    const at = join(`${folder}-worktrees`, name)
    git(folder, 'worktree', 'add', '-q', '-b', name, at)
    if (i % 3 === 1) writeFileSync(join(at, `${LONG.slice(0, 60)}.txt`), WORDS)
    if (i % 3 === 2) git(at, 'commit', '-q', '--allow-empty', '-m', WORDS)
  }
  await request('projects.add', { path: folder })
}

/** An offline plan of another tool with more than fits. @param {string} folder */
function writePlan(folder) {
  const target = join(folder, 'plan')
  mkdirSync(target, { recursive: true })
  const names = [LONG, WORDS, 'Writer', `${WORDS} ${WORDS}`]
  const plan = {
    schemaVersion: 1,
    migratorVersion: '0.1.0',
    generatedAt: '2026-02-02T00:00:00.000Z',
    sources: [
      { source: 'orca', label: 'Orca', detected: true, inspectedPaths: [], foundPaths: [] },
    ],
    projects: names.map((name, i) => ({
      id: `project-${i}`,
      source: 'orca',
      name,
      path: `/Users/me/code/${LONG}/${LONG}-${i}`,
      worktreePaths: [],
    })),
    sessions: names.map((title, i) => ({
      dedupeKey: `session-${i}`,
      source: 'orca',
      harnessId: 'codex',
      canonicalConfigDir: null,
      nativeSessionId: `native-${i}`,
      title,
      cwd: `/Users/me/code/${LONG}/${LONG}-${i}`,
      projectRoot: `/Users/me/code/${LONG}/${LONG}-${i}`,
      externalWorktree: i % 2 === 0,
      branch: LONG,
      tier: 'A',
      turnCount: 12_345,
    })),
    bots: names.map((name, i) => ({
      id: `bot-${i}`,
      source: 'orca',
      name,
      handle: `bot-${i}`,
      description: WORDS,
      roleMarkdown: `# ${WORDS}\n`,
      memories: [{ filename: `${LONG}.md`, content: WORDS }],
      skillRefs: [`.agents/skills/${LONG}`],
      routines: [{ name: WORDS, schedule: '0 9 * * *', enabled: false }],
      sourcePath: `/Users/me/.orca/bots/${LONG}`,
    })),
    repoInitScripts: [
      {
        source: 'orca',
        projectPath: `/Users/me/code/${LONG}`,
        filename: `${LONG}.sh`,
        filePath: `/Users/me/code/${LONG}/${LONG}.sh`,
        preview: `echo ${LONG}`,
        defaultSelected: false,
      },
    ],
    skipped: names.map((label) => ({
      source: 'orca',
      category: 'credential',
      label,
      reason: WORDS,
      path: `/Users/me/.orca/${LONG}`,
    })),
    warnings: [],
  }
  writeFileSync(join(target, 'kettu-migration.json'), JSON.stringify(plan))
  return target
}
