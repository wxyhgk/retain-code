// @ts-check
/* global window */
// The side panes at their least width: a repository with hundreds of changes and names that do not
// break, a browser, devices and terminals with many tabs, and artifacts of every type.
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LONG = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const WORDS =
  'Keep every reconnect timer of the session host in one place so that a slow relay holds'
const DEEP = `packages/${LONG}/src/${LONG}`
const BRANCH = `fix/123456-${LONG}`

/** @param {string} cwd @param {string[]} args */
function git(cwd, ...args) {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: WORDS,
      GIT_AUTHOR_EMAIL: `${LONG}@example.com`,
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

/** @param {string} root @param {string} path @param {string} text */
function put(root, path, text) {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** @param {number} count @param {string} word */
const lines = (count, word) =>
  Array.from({ length: count }, (_, i) => `export const ${word}${i} = '${word} ${i}'\n`).join('')

/**
 * A repository with commits to push and to pull, branches, stashes and changes of every kind.
 * @param {string} folder
 */
function makeRepository(folder) {
  const root = join(folder, `app-${LONG}`)
  const remote = join(folder, 'remotes', 'acme', 'app.git')
  mkdirSync(root, { recursive: true })
  mkdirSync(remote, { recursive: true })
  git(remote, 'init', '--bare', '-b', 'main')
  git(root, 'init', '-b', 'main')
  // It reads as a GitHub one, while every push and fetch stays in the folder.
  git(root, 'config', `url.${join(folder, 'remotes')}/.insteadOf`, 'https://github.com/')
  git(root, 'remote', 'add', 'origin', 'https://github.com/acme/app.git')
  for (let i = 0; i < 40; i++) put(root, `${DEEP}/part-${i}.ts`, lines(20, 'old'))
  put(root, `src/${LONG}.ts`, lines(1200, 'line'))
  put(root, `docs/${LONG}.md`, `# ${WORDS}\n\n${WORDS} ${LONG}\n\n## ${LONG}\n\n${WORDS}\n`)
  put(root, `docs/${LONG}.csv`, `Name,${LONG}\n${WORDS},1\n`)
  put(root, 'README.md', `# App\n\n${WORDS}\n`)
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'feat: start')
  git(root, 'push', '-u', 'origin', 'main')
  git(root, 'checkout', '-b', BRANCH)
  git(root, 'commit', '--allow-empty', '-m', 'on the remote only')
  git(root, 'push', '-u', 'origin', BRANCH)
  git(root, 'reset', '--hard', 'HEAD~1')
  for (let i = 0; i < 30; i++) {
    put(root, `${DEEP}/part-${i}.ts`, lines(20 + i, 'made'))
    git(root, 'add', '-A')
    git(root, 'commit', '-m', `fix: ${i % 2 ? WORDS : LONG} (#${123_456 + i})`)
  }
  for (let i = 0; i < 12; i++) git(root, 'branch', `feat/${i}-${LONG}`)
  for (let i = 0; i < 4; i++) {
    put(root, `src/${LONG}.ts`, lines(1200 + i, 'stash'))
    git(root, 'stash', 'push', '-m', i % 2 ? WORDS : LONG)
  }
  put(root, `src/${LONG}.ts`, lines(1500, 'changed'))
  for (let i = 0; i < 20; i++) put(root, `${DEEP}/part-${i}.ts`, lines(400, 'changed'))
  for (let i = 0; i < 60; i++) put(root, `${DEEP}/made/${LONG}-${i}.ts`, lines(3, 'made'))
  renameSync(join(root, DEEP, 'part-39.ts'), join(root, DEEP, `${LONG}.moved.ts`))
  git(root, 'add', '-A', DEEP)
  return root
}

/** @param {string} root A folder for each artifact the fake agent makes. */
function makeArtifacts(root) {
  const made = {
    document: {
      'index.md': Array.from(
        { length: 14 },
        (_, i) => `## ${i % 2 ? LONG : WORDS}\n\n${WORDS} ${LONG}\n`,
      ).join('\n'),
    },
    page: {
      'index.html': `<!doctype html><title>${WORDS}</title><h1>${WORDS}</h1><p>${LONG}</p>`,
      [`${LONG}.css`]: 'h1 { color: teal }',
    },
  }
  for (const [name, files] of Object.entries(made)) {
    for (const [file, text] of Object.entries(files)) put(root, `made/${name}/${file}`, text)
    const type = name === 'page' ? {} : { type: name }
    const title = `${name} ${LONG} ${WORDS}`
    put(root, `made/${name}/artifact.json`, JSON.stringify({ title, ...type }))
  }
  return Object.keys(made).map((name) => `--from made/${name}`)
}

/** @type {import('./types.mjs').CrowdedWalk} */
export default async function walkPanes({ page, step, seed, folder }) {
  const root = makeRepository(folder)
  const from = makeArtifacts(root)
  /** @param {string} method @param {unknown} params */
  const ask = (method, params) =>
    page.evaluate(
      ([name, given]) => /** @type {any} */ (window).kettu.agents.request(name, given),
      /** @type {const} */ ([method, params]),
    )
  await ask('projects.add', { path: root })
  const made = await ask('sessions.create', {
    agentId: 'fake-agent',
    projectPath: root,
    prompt: [{ type: 'text', text: 'hello' }],
  })
  const sessionId = made.id
  const summary = async () => {
    const until = Date.now() + 30_000
    for (;;) {
      const all = await ask('sessions.list', {})
      const mine = all.find((/** @type {any} */ it) => it.id === sessionId)
      if (mine?.status === 'ready' || Date.now() > until) return mine
      await page.waitForTimeout(300)
    }
  }
  await summary()
  const prompts = [
    `/artifacts ${from.join(' ')}`,
    ...['document', 'slides', 'sheet', 'diagram'].map((type) => `/artifacts --type ${type}`),
    '/artifacts',
  ]
  for (const text of prompts) {
    await ask('sessions.prompt', { sessionId, content: [{ type: 'text', text }] })
    await page.waitForTimeout(500)
    await summary()
  }
  const session = await summary()
  const project = (await ask('projects.list', undefined)).find(
    (/** @type {any} */ it) => it.path === session.projectPath,
  )
  for (const it of await ask('artifacts.list', {})) {
    await ask('artifacts.rename', {
      id: it.id,
      title: `${it.title} ${LONG} ${WORDS}`.slice(0, 120),
    })
  }
  const artifacts = await ask('artifacts.list', {})
  const base = { session, project }
  console.log(
    session.status,
    artifacts.map((/** @type {any} */ it) => `${it.type} ${it.title}`),
  )

  /** @param {string} name @param {object} request @param {() => Promise<unknown>} [then] */
  const pane = (name, request, then) =>
    step(`panes: ${name}`, async () => {
      await seed('panes', { ...base, ...request })
      const divider = page.locator('.kp-resizer').first()
      if (await divider.isVisible()) {
        await divider.focus()
        await page.keyboard.press('End')
      }
      await page.waitForTimeout(700)
      await then?.()
    })
  const changed = `src/${LONG}.ts`
  /** @param {string} path */
  const diff = (path) => ({
    kind: 'diff',
    id: `${path}\0`,
    path,
    oldPath: null,
    ref: null,
    projectFile: path,
  })

  await pane('files', { pane: 'files' })
  await pane('files open', {
    pane: 'files',
    files: [changed, `docs/${LONG}.md`, `docs/${LONG}.csv`, 'README.md', `${DEEP}/part-1.ts`],
  })
  await pane('files markdown', { pane: 'files', files: [`docs/${LONG}.md`] })
  await pane('git changes', { pane: 'git', gitTab: 'changes', pullRequest: 'open' })
  await pane('git stashes', { pane: 'git', gitTab: 'changes', pullRequest: 'open' }, () =>
    page.locator('[data-git-stash] button').first().click(),
  )
  for (const dialog of [
    'publishRepo',
    'publishBranch',
    'confirmPush',
    'discard',
    'dropStash',
    'merge',
    'dirtyConflict',
    'newBranch',
    'log',
  ]) {
    await pane(`git dialog ${dialog}`, { pane: 'git', gitTab: 'changes', dialog })
  }
  await pane('git commits', { pane: 'git', gitTab: 'commits', pullRequest: 'open' })
  await pane('git pull request', { pane: 'git', gitTab: 'pr', pullRequest: 'open' })
  await pane('git merged', { pane: 'git', gitTab: 'pr', pullRequest: 'merged' })
  await pane('git new pull request', { pane: 'git', gitTab: 'pr', pullRequest: 'none' })
  await pane('git branches', { pane: 'git', gitTab: 'changes', pullRequest: 'open' }, () =>
    page
      .locator('[data-git-pane] [data-git-branch-graph]')
      .locator('xpath=preceding::button[1]')
      .click(),
  )
  await page.keyboard.press('Escape')
  await pane('git graph', { pane: 'gitGraph' }, () =>
    page.locator('[data-graph-commit]').first().click(),
  )
  await pane('diffs', { pane: 'diff', docs: [diff(`${DEEP}/part-1.ts`), diff(changed)] })
  await pane('requests', { pane: 'requests' }, async () => {
    await page.locator('.kr-row').last().click()
  })
  for (const browser of ['busy', 'notice', 'certificate', 'crashed', 'dialog']) {
    await pane(`browser ${browser}`, { pane: 'browser', browser })
  }
  await pane('devices', { pane: 'devices' })
  await pane('computer', { pane: 'computer', computer: 'app' })
  await pane('computer elsewhere', { pane: 'computer', computer: 'remote' })
  await pane('terminal', { pane: 'terminal', terminals: true })
  await pane('list', { pane: 'surfaces' })
  for (const [i, it] of artifacts.entries()) {
    const docs = [{ kind: 'artifact', id: it.id }]
    await pane(`artifact ${it.type ?? 'page'} ${i}`, { pane: 'artifact', docs })
  }

  await step('artifacts: page', () => seed('artifactPages', base))
  for (const grouped of ['project', 'session']) {
    await step(`artifacts: by ${grouped}`, () => seed('artifactPages', { ...base, grouped }))
  }
  for (const [i, it] of artifacts.entries()) {
    const open = { ...base, open: it.id, history: i % 2 === 0 }
    await step(`artifacts: ${it.type ?? 'page'} ${i}`, () => seed('artifactPages', open))
  }
}
