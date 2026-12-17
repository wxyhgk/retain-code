import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readChanges } from './details'
import { createExec } from './exec'
import { canName, changedPathspecs } from './parse'
import { createRepoCache, readStatus } from './status'

let repo: string
const runner = createExec(() => process.env)
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  })
const lines = (count: number): string =>
  Array.from({ length: count }, (_, i) => `line ${i}\n`).join('')

beforeEach(async () => {
  repo = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-changes-')))
  git('init', '-q', '-b', 'main')
  await mkdir(path.join(repo, 'in'))
  for (const name of ['a.txt', 'moved.txt', 'gone.txt', 'in/[x] y.txt', ':(top)z']) {
    await writeFile(path.join(repo, name), lines(20))
  }
  await writeFile(path.join(repo, 'gone.txt'), 'other\n'.repeat(20))
  git('--literal-pathspecs', 'add', '-A')
  git('commit', '-qm', 'start')
})
afterEach(() => rm(repo, { recursive: true, force: true }))

it('counts the lines of every kind of change, whatever the files are called', async () => {
  await writeFile(path.join(repo, 'a.txt'), `${lines(20)}more\n`)
  await writeFile(path.join(repo, 'in/[x] y.txt'), lines(19))
  await writeFile(path.join(repo, ':(top)z'), `${lines(20)}one\ntwo\n`)
  await rm(path.join(repo, 'gone.txt'))
  await rename(path.join(repo, 'moved.txt'), path.join(repo, 'in/new.txt'))
  git('add', 'moved.txt', 'in/new.txt')
  await writeFile(path.join(repo, 'in/new.txt'), `${lines(20)}x\n`)
  await writeFile(path.join(repo, 'untracked.txt'), 'u\n')

  // From a folder below the top, whose changes are not the only ones that count.
  const at = path.join(repo, 'in')
  const { status } = await readStatus({
    projectPath: at,
    exec: runner.exec,
    cache: createRepoCache(),
    now: () => 0,
  })
  expect(status.changes).toMatchObject({ insertions: 4, deletions: 21, untracked: 1 })
  const { files } = await readChanges(runner.exec, at, false)
  const counts = files.map((file) => [file.path, file.insertions, file.deletions])
  expect(counts).toEqual([
    [':(top)z', 2, 0],
    ['a.txt', 1, 0],
    ['gone.txt', 0, 20],
    ['in/[x] y.txt', 0, 1],
    ['in/new.txt', 1, 0],
    ['untracked.txt', null, null],
  ])
})

it('names every file to git when it cannot name the changed ones', () => {
  const record = (name: string): string =>
    `1 .M N... 100644 100644 100644 ${'0'.repeat(40)} ${'0'.repeat(40)} ${name}\0`
  expect(changedPathspecs(`# branch.head main\0${record('a b')}? other\0`)).toEqual([
    ':(top,literal)a b',
  ])
  expect(changedPathspecs(record('a') + record('b�'))).toEqual([])
  expect(canName(['é'])).toBe(false)
  expect(canName(['é'])).toBe(true)
  expect(canName(Array.from({ length: 201 }, () => 'a'))).toBe(false)
  expect(canName(['a'.repeat(20_000)])).toBe(false)
})
