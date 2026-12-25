import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { checkCode, holdsCode, placeBeside, placeInFolder, type CheckedCode } from './code-in'
import { readCode, type CodeState } from './code-out'
import { codeManifest, type CodeManifest } from './code-types'
import { HandoffError } from './errors'
import { HandoffGit } from './git'

const { signal } = new AbortController()
const quietGit = new HandoffGit(() => process.env, process.platform as Platform)
let base: string
let sender: string
let count = 0

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-c', 'user.name=A', '-c', 'user.email=a@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
const put = async (root: string, file: string, text: string | Buffer): Promise<void> => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await writeFile(path.join(root, file), text)
}
const status = (cwd: string): string[] =>
  git(cwd, 'status', '--porcelain', '--untracked-files=all', '--no-renames').split('\n').sort()

beforeEach(async () => {
  base = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'handoff-code-')))
  sender = path.join(base, 'sender')
  await mkdir(sender)
  git(sender, 'init', '-q', '-b', 'main')
  await put(sender, 'README.md', 'one\n')
  await put(sender, 'src/a.ts', 'a\n')
  await put(sender, 'src/b.ts', 'b\n')
  await put(sender, 'src/gone.ts', 'gone\n')
  await put(sender, 'src/gone too.ts', 'gone\n')
  await put(sender, 'src/old.ts', 'a file that gets a new name\n')
  await put(sender, 'run.sh', '#!/bin/sh\n')
  await put(sender, '.gitignore', 'dist/\n')
  git(sender, 'add', '-A')
  git(sender, 'commit', '-q', '-m', 'first')
})
afterEach(() => rm(base, { recursive: true, force: true }))

async function read(
  project = sender,
  options: { secretHistory?: boolean; known?: string[] } = {},
): Promise<CodeState> {
  const folder = path.join(base, `out-${++count}`)
  await mkdir(folder)
  return readCode(quietGit, project, {
    signal,
    folder,
    secretHistory: false,
    known: [],
    ...options,
  })
}

async function check(state: CodeState, manifest: unknown = state.manifest): Promise<CheckedCode> {
  const pack = path.join(base, `pack-${++count}`)
  await state.pack(pack)
  return checkCode(
    quietGit,
    pack,
    codeManifest(JSON.parse(JSON.stringify(manifest)))!,
    path.join(base, `in-${++count}`),
    signal,
  )
}

/** Uncommitted work of every sort. */
async function work(): Promise<void> {
  git(sender, 'switch', '-q', '-c', 'feat/thing')
  await put(sender, 'src/a.ts', 'a staged\n')
  git(sender, 'add', 'src/a.ts')
  await put(sender, 'src/a.ts', 'a staged\nand more\n')
  await put(sender, 'src/b.ts', 'b changed\r\nwith its line ends\n')
  git(sender, 'rm', '-q', 'src/gone.ts')
  await rm(path.join(sender, 'src/gone too.ts'))
  git(sender, 'mv', 'src/old.ts', 'src/new name.ts')
  await put(sender, 'new/\u4e2d\u6587.txt', 'new\n')
  await put(sender, 'pic.bin', Buffer.from([0, 1, 2, 255, 0, 10, 13]))
  await put(sender, 'dist/out.js', 'built\n')
  if (process.platform !== 'win32') {
    await chmod(path.join(sender, 'run.sh'), 0o755)
    await symlink('src/a.ts', path.join(sender, 'link'))
  }
}

async function expectSame(folder: string): Promise<void> {
  expect(status(folder)).toEqual(status(sender))
  expect(git(folder, 'diff', '--cached')).toBe(git(sender, 'diff', '--cached'))
  expect(git(folder, 'diff')).toBe(git(sender, 'diff'))
  for (const file of [
    'src/a.ts',
    'src/b.ts',
    'new/\u4e2d\u6587.txt',
    'pic.bin',
    'src/new name.ts',
  ]) {
    expect(await readFile(path.join(folder, file))).toEqual(await readFile(path.join(sender, file)))
  }
  expect(existsSync(path.join(folder, 'dist'))).toBe(false)
  if (process.platform !== 'win32') {
    expect((await lstat(path.join(folder, 'run.sh'))).mode & 0o111).not.toBe(0)
    expect(await readlink(path.join(folder, 'link'))).toBe('src/a.ts')
  }
}

describe('the code of a handoff', () => {
  it('arrives in a new folder with its commits and uncommitted work', async () => {
    await work()
    const before = [status(sender), git(sender, 'count-objects', '-v')]
    const state = await read()
    expect(state.manifest).toMatchObject({ kind: 'git', branch: 'feat/thing', history: 'whole' })
    expect([...state.leftOut]).toEqual([['dist/', 'ignored']])
    const code = await check(state)
    const target = path.join(base, 'fresh')
    const placed = await placeInFolder(quietGit, code, target, 'x1', signal)
    expect(placed.branch).toBe('feat/thing')
    expect(git(target, 'log', '--format=%H %s')).toBe(git(sender, 'log', '--format=%H %s'))
    await expectSame(target)
    expect(git(target, 'for-each-ref', '--format=%(refname)').trim()).toBe('refs/heads/feat/thing')
    // The owner's repository is as it was, objects included.
    expect([status(sender), git(sender, 'count-objects', '-v')]).toEqual(before)
  })

  it('sees an edit of the same size made as the index was written', async () => {
    await put(sender, 'README.md', 'on1\n')
    git(sender, 'add', 'README.md')
    await put(sender, 'README.md', 'no1\n')
    // Any later second, when the copy of the index would look newer than the edit.
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const { manifest } = await read()
    expect(manifest.work).not.toBe(manifest.index)
  })

  it('goes to a worktree of its own beside a clone, whose own work stays', async () => {
    const clone = path.join(base, 'clone')
    git(base, 'clone', '-q', sender, clone)
    await put(clone, 'src/a.ts', 'my own work\n')
    await put(clone, 'mine.txt', 'mine\n')
    git(clone, 'branch', 'feat/thing')
    await work()
    git(sender, 'commit', '-q', '-m', 'second')
    await put(sender, 'src/a.ts', 'a third time\n')
    const before = [status(clone), git(clone, 'rev-parse', 'HEAD'), git(clone, 'branch', '-a')]

    const state = await read()
    const code = await check(state)
    expect(await holdsCode(quietGit, clone, code.manifest, signal)).toBe(true)
    expect(await holdsCode(quietGit, base, code.manifest, signal)).toBe(false)
    const trees = path.join(base, 'trees')
    await mkdir(trees)
    const { record } = await placeBeside(quietGit, code, clone, async () => trees, 'x2', signal)
    expect(record.branch).toBe('feat/thing-handoff')
    expect(git(record.path, 'rev-parse', 'HEAD')).toBe(git(sender, 'rev-parse', 'HEAD'))
    await expectSame(record.path)
    expect([status(clone), git(clone, 'rev-parse', 'HEAD')]).toEqual(before.slice(0, 2))
    expect(git(clone, 'for-each-ref', '--format=%(refname)')).not.toContain('retaincode')
    expect(await readFile(path.join(clone, 'src/a.ts'), 'utf8')).toBe('my own work\n')
  })

  it('leaves out secrets, ignored files, repositories within and links that leave', async () => {
    await put(sender, '.env', 'KEY=1\n')
    await put(sender, 'certs/server.pem', 'x\n')
    await put(sender, '.env.example', 'KEY=\n')
    await put(sender, 'src/conf.ts', `export const k = 'sk-${'a1b2c3d4'.repeat(4)}'\n`)
    await put(sender, 'inner/x.txt', 'x\n')
    git(path.join(sender, 'inner'), 'init', '-q')
    if (process.platform !== 'win32') await symlink('/etc/hosts', path.join(sender, 'hosts'))
    const state = await read()
    const expected = new Map([
      ['.env', 'secret'],
      ['certs/server.pem', 'secret'],
      ['inner/', 'repository'],
      ...(process.platform !== 'win32' ? [['hosts', 'link'] as const] : []),
    ])
    expect(new Map(state.leftOut)).toEqual(expected)
    expect(state.suspicious).toEqual(['src/conf.ts'])
    const target = path.join(base, 'fresh')
    await placeInFolder(quietGit, await check(state), target, 'x3', signal)
    expect(existsSync(path.join(target, '.env'))).toBe(false)
    expect(existsSync(path.join(target, '.env.example'))).toBe(true)
    expect(existsSync(path.join(target, 'src/conf.ts'))).toBe(true)
  })

  describe('with a secret in its commits', () => {
    beforeEach(async () => {
      await put(sender, '.env', 'KEY=committed\n')
      git(sender, 'add', '-Af')
      git(sender, 'commit', '-q', '-m', 'oops')
      await put(sender, 'src/a.ts', 'after\n')
      await put(sender, '.env', 'KEY=changed\n')
    })

    it('goes without its past, and the clone keeps its own copy of the file', async () => {
      const state = await read()
      expect(state.manifest).toMatchObject({ history: 'secret', commits: 1 })
      expect(state.secretHistory).toEqual(['.env'])
      expect([...state.leftOut]).toEqual([['.env', 'secret']])
      const code = await check(state)
      const target = path.join(base, 'fresh')
      await placeInFolder(quietGit, code, target, 'x4', signal)
      const objects = git(target, 'cat-file', '--batch-all-objects', '--batch-check').split('\n')
      for (const line of objects) {
        const [oid, type] = line.split(' ')
        if (type === 'blob') expect(git(target, 'cat-file', 'blob', oid!)).not.toContain('KEY=')
      }
      expect(status(target)).toEqual(['', ' M src/a.ts'])

      const clone = path.join(base, 'clone')
      git(base, 'clone', '-q', sender, clone)
      const trees = path.join(base, 'trees')
      await mkdir(trees)
      const { record } = await placeBeside(quietGit, code, clone, async () => trees, 'x5', signal)
      expect(git(record.path, 'rev-parse', 'HEAD')).toBe(git(sender, 'rev-parse', 'HEAD'))
      expect(status(record.path)).toEqual(['', ' M src/a.ts'])
      expect(await readFile(path.join(record.path, '.env'), 'utf8')).toBe('KEY=committed\n')
    })

    it('goes onto the last commit a clone has when that is an older one', async () => {
      const clone = path.join(base, 'clone')
      git(base, 'clone', '-q', sender, clone)
      git(clone, 'reset', '-q', '--hard', 'HEAD~1')
      git(clone, 'reflog', 'expire', '--expire=now', '--all')
      git(clone, 'update-ref', '-d', 'refs/remotes/origin/main')
      git(clone, 'gc', '-q', '--prune=now')
      const code = await check(await read())
      const trees = path.join(base, 'trees')
      await mkdir(trees)
      const { record } = await placeBeside(quietGit, code, clone, async () => trees, 'x6', signal)
      expect(git(record.path, 'rev-parse', 'HEAD~1')).toBe(git(clone, 'rev-parse', 'HEAD'))
      expect(status(record.path)).toEqual(['', ' M src/a.ts'])
    })

    it('takes its past along when the owner says so, the changed secret apart', async () => {
      const state = await read(sender, { secretHistory: true })
      expect(state.manifest).toMatchObject({ history: 'whole', commits: 2 })
      expect([...state.leftOut]).toEqual([['.env', 'secret']])
      const target = path.join(base, 'fresh')
      await placeInFolder(quietGit, await check(state), target, 'x7', signal)
      expect(await readFile(path.join(target, '.env'), 'utf8')).toBe('KEY=committed\n')
    })
  })

  it('brings the files of a folder that is no repository', async () => {
    const loose = path.join(base, 'loose')
    await put(loose, 'a/b.txt', 'b\n')
    await put(loose, '.env', 'KEY=1\n')
    await put(loose, '.gitignore', 'skip\n')
    await put(loose, 'skip', 'x\n')
    const state = await read(loose)
    expect(state.manifest).toMatchObject({ kind: 'files', head: null })
    const target = path.join(base, 'fresh')
    await placeInFolder(quietGit, await check(state), target, 'x8', signal)
    expect(await readFile(path.join(target, 'a/b.txt'), 'utf8')).toBe('b\n')
    expect(existsSync(path.join(target, '.git'))).toBe(false)
    expect(existsSync(path.join(target, 'skip'))).toBe(false)
    expect(existsSync(path.join(target, '.env'))).toBe(false)
    expect(existsSync(path.join(loose, '.git'))).toBe(false)
  })

  it('never writes to a folder that holds something', async () => {
    const code = await check(await read())
    const target = path.join(base, 'taken')
    await put(target, 'README.md', 'mine\n')
    await expect(placeInFolder(quietGit, code, target, 'x9', signal)).rejects.toThrow()
    expect(await readFile(path.join(target, 'README.md'), 'utf8')).toBe('mine\n')
  })

  it('runs nothing the code or the receiver has set up', async () => {
    const ran = path.join(base, 'ran')
    const touch = `echo x >> '${ran.replaceAll('\\', '/')}'; cat`
    await put(sender, '.gitattributes', '*.ts filter=evil\n')
    await put(sender, '.gitmodules', '[submodule "s"]\n\tpath = s\n\turl = https://example.com/s\n')
    await put(sender, '.husky/post-checkout', `#!/bin/sh\n${touch}\n`)
    if (process.platform !== 'win32') await chmod(path.join(sender, '.husky/post-checkout'), 0o755)
    git(sender, 'add', '-A')
    git(sender, 'commit', '-q', '-m', 'hooks')
    const clone = path.join(base, 'clone')
    git(base, 'clone', '-q', sender, clone)
    git(clone, 'config', 'core.hooksPath', path.join(clone, '.husky'))
    for (const command of ['smudge', 'clean']) git(clone, 'config', `filter.evil.${command}`, touch)
    git(clone, 'config', 'filter.evil.required', 'true')
    git(clone, 'config', 'core.fsmonitor', touch)
    const code = await check(await read())
    const trees = path.join(base, 'trees')
    await mkdir(trees)
    const { record } = await placeBeside(quietGit, code, clone, async () => trees, 'x10', signal)
    expect(await readFile(path.join(record.path, 'src/a.ts'), 'utf8')).toBe('a\n')
    expect(existsSync(ran)).toBe(false)
    const target = path.join(base, 'fresh')
    await placeInFolder(quietGit, code, target, 'x11', signal)
    expect(git(target, 'config', '--local', '--list')).not.toMatch(/submodule|filter|hooks/)
  })
})

/** A pack of a tree written by hand, which git itself would not make. */
describe('hostile code', () => {
  const blob = (text: string): string =>
    execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: sender,
      input: text,
      encoding: 'utf8',
    }).trim()
  const tree = (entries: { mode: string; name: string; oid: string }[]): string =>
    execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin', '--literally'], {
      cwd: sender,
      input: Buffer.concat(
        entries.flatMap(({ mode, name, oid }) => [
          Buffer.from(`${mode} ${name}\0`),
          Buffer.from(oid, 'hex'),
        ]),
      ),
      encoding: 'utf8',
    }).trim()

  async function fault(work: string, changes: Partial<CodeManifest> = {}): Promise<string> {
    const pack = path.join(base, `pack-${++count}`)
    const state = await read()
    await writeFile(
      pack,
      execFileSync('git', ['pack-objects', '--revs', '--stdout', '-q'], {
        cwd: sender,
        input: `HEAD\n${work}\n`,
      }),
    )
    const manifest = {
      ...state.manifest,
      index: git(sender, 'rev-parse', 'HEAD^{tree}').trim(),
      work,
      ...changes,
    }
    const folder = path.join(base, `in-${++count}`)
    const error = await checkCode(quietGit, pack, manifest, folder, signal).then(
      () => null,
      (reason: unknown) => reason,
    )
    return error instanceof HandoffError ? error.fault : String(error)
  }

  it('is refused for a path that leaves, git\u2019s own folder, a link out and clashing names', async () => {
    const x = blob('x\n')
    const inner = tree([{ mode: '100644', name: 'x', oid: x }])
    const file = (name: string): { mode: string; name: string; oid: string } => ({
      mode: '100644',
      name,
      oid: x,
    })
    for (const entries of [
      [file('../up')],
      [{ mode: '40000', name: '..', oid: inner }],
      [{ mode: '40000', name: '.git', oid: inner }],
      [{ mode: '40000', name: '.GIT', oid: inner }],
      [file('a\\b')],
      [file('aux.txt')],
      [file('A'), file('a')],
      [{ mode: '120000', name: 'l', oid: blob('../../etc') }],
      [{ mode: '120000', name: 'l', oid: blob('/etc/passwd') }],
    ]) {
      expect([entries, await fault(tree(entries))]).toEqual([entries, 'unsafe'])
    }
    expect(await fault(inner)).toBe('null')
  })

  it('is refused when an object is missing, of another kind, or the pack is none', async () => {
    expect(
      await fault(git(sender, 'rev-parse', 'HEAD^{tree}').trim(), { work: 'a'.repeat(40) }),
    ).toBe('damaged')
    const x = blob('y\n')
    expect(await fault(x)).toBe('damaged')
    const pack = path.join(base, 'no-pack')
    await writeFile(pack, 'PACK nonsense')
    const { manifest } = await read()
    await expect(
      checkCode(quietGit, pack, manifest, path.join(base, 'in'), signal),
    ).rejects.toMatchObject({ fault: 'unsafe' })
  })

  it('is refused for a manifest with anything odd in it', async () => {
    const { manifest } = await read()
    for (const odd of [
      { head: '--upload-pack=x' },
      { work: 'HEAD' },
      { index: null },
      { known: ['x'] },
      { folder: '../up' },
      { commits: -1 },
      { kind: 'svn' },
      { format: 'md5' },
    ]) {
      expect(() => codeManifest({ ...manifest, ...odd })).toThrow(HandoffError)
    }
    expect(codeManifest({ ...manifest, branch: '--force' })!.branch).toBe(null)
  })
})
