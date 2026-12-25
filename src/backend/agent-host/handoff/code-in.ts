// Brings in the code of a handoff file, which may be anyone's. It is unpacked into a repository of
// its own, where git checks every object, and only paths that are safe to write go on from there.
// Nothing of it runs: no hook, no filter, no submodule and no setup command of the project.

import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { HANDOFF_LIMITS } from '@shared/handoff'
import { isSecretFile } from '@shared/share-secrets'
import { isInside } from '../../../common/node/paths'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import type { WorktreeRecord } from '../storage'
import { folderNameFor, nameWithSuffix } from '../worktrees/names'
import { changeIndex, linkTargets, NO_ONE } from './code-out'
import type { CodeManifest } from './code-types'
import { HandoffError } from './errors'
import { GitFailure, type GitCall, type HandoffGit } from './git'
import { parseTree, unfitEntries, type TreeEntry } from './tree-paths'

const REFS = ['head', 'index', 'work'] as const

/** Code that has been checked and can be placed. */
export interface CheckedCode {
  manifest: CodeManifest
  /** The repository it waits in, whose refs/handoff/{head,index,work} hold its states. */
  repository: string
}

/** Code that was written, until its session is made: `undo` takes all of it back. */
export interface Placed {
  undo(): Promise<void>
}

/** Unpacks and checks the pack in a new repository at `folder`. */
export async function checkCode(
  git: HandoffGit,
  pack: string,
  manifest: CodeManifest,
  folder: string,
  signal: AbortSignal,
): Promise<CheckedCode> {
  await git.run(
    ['init', '--quiet', '--bare', '--template=', `--object-format=${manifest.format}`, folder],
    { cwd: path.dirname(folder), signal },
  )
  const call: GitCall = { cwd: folder, signal, env: { GIT_DIR: folder } }
  try {
    await git.run(
      ['index-pack', '--stdin', '--strict', `--max-input-size=${HANDOFF_LIMITS.pack}`],
      { ...call, input: { file: pack } },
    )
  } catch (error) {
    if (error instanceof GitFailure) throw new HandoffError('unsafe', error.message)
    throw error
  }
  const typeOf = async (oid: string): Promise<string | undefined> =>
    (await git.ask(['cat-file', '-t', oid], call))?.trim()
  const { head, index, work } = manifest
  if (
    (await typeOf(work)) !== 'tree' ||
    (index !== null && (await typeOf(index)) !== 'tree') ||
    (head !== null && (await typeOf(head)) !== 'commit')
  ) {
    throw new HandoffError('damaged', 'objects')
  }
  for (const tree of new Set([work, ...(index === null ? [] : [index])])) {
    await checkTree(git, tree, call, path.join(folder, 'links'))
  }
  // Commits, so that git can fetch them; they are gone once the code is placed.
  const commit = async (tree: string, parent: string | null): Promise<string> =>
    (
      await git.run(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'handoff'], {
        ...call,
        env: { ...call.env, ...NO_ONE },
      })
    ).trim()
  const staged = index === null ? null : await commit(index, head)
  const states = { head, index: staged, work: await commit(work, staged) }
  for (const name of REFS) {
    const oid = states[name]
    if (oid) await git.run(['update-ref', `refs/handoff/${name}`, oid], call)
  }
  return { manifest, repository: folder }
}

async function checkTree(
  git: HandoffGit,
  tree: string,
  call: GitCall,
  scratch: string,
): Promise<void> {
  const entries = parseTree(await git.run(['ls-tree', '-r', '-l', '-z', tree], call))
  if (!entries) throw new HandoffError('damaged', 'tree')
  const size = entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0)
  if (entries.length > HANDOFF_LIMITS.files || size > HANDOFF_LIMITS.unpacked) {
    throw new HandoffError('too_big', 'files')
  }
  const links = await linkTargets(git, entries, call, scratch)
  const unfit = unfitEntries(entries, links, git.platform === 'win32')
  const [first] = unfit
  if (first) throw new HandoffError('unsafe', `${first[1]}: ${JSON.stringify(first[0])}`)
}

/** Whether the repository at `root` has commits of the code: the same project. */
export async function holdsCode(
  git: HandoffGit,
  root: string,
  manifest: CodeManifest,
  signal: AbortSignal,
): Promise<boolean> {
  return (await knownIn(git, root, manifest, signal)) !== null
}

/** The latest commit of the code's past that the repository has. */
async function knownIn(
  git: HandoffGit,
  root: string,
  { known }: CodeManifest,
  signal: AbortSignal,
): Promise<string | null> {
  if (known.length === 0) return null
  const found = await git.ask(['rev-list', '--no-walk=unsorted', '--ignore-missing', ...known], {
    cwd: root,
    signal,
  })
  const has = new Set(found?.split('\n'))
  return known.find((oid) => has.has(oid)) ?? null
}

/** Switches off every filter the settings name, since a file's attributes could pick any of them. */
async function filtersOff(git: HandoffGit, call: GitCall): Promise<NodeJS.ProcessEnv> {
  const listed = await git.ask(
    ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'],
    call,
  )
  const drivers = new Set(
    (listed ?? '')
      .split('\0')
      .map((key) => /^filter\.([\s\S]+)\.[^.]+$/.exec(key)?.[1])
      .filter((name) => name !== undefined),
  )
  const env: NodeJS.ProcessEnv = {}
  let count = 0
  const set = (key: string, value: string): void => {
    env[`GIT_CONFIG_KEY_${count}`] = key
    env[`GIT_CONFIG_VALUE_${count}`] = value
    count++
  }
  for (const name of drivers) {
    for (const command of ['clean', 'smudge', 'process']) set(`filter.${name}.${command}`, '')
    set(`filter.${name}.required`, 'false')
  }
  env.GIT_CONFIG_COUNT = String(count)
  return env
}

/** Writes the files as they were, then sets the index to what was staged. */
async function restore(
  git: HandoffGit,
  folder: string,
  states: { index: string; work: string },
  signal: AbortSignal,
): Promise<void> {
  const call: GitCall = { cwd: folder, signal }
  call.env = await filtersOff(git, call)
  await git.run(['read-tree', states.work], call)
  await git.run(['checkout-index', '--all', '--quiet'], call)
  await git.run(['read-tree', states.index], call)
  // Fails when a file differs from the index, which is the point.
  await git.ask(['update-index', '-q', '--refresh'], call)
}

const pathOf = (platform: string): path.PlatformPath =>
  platform === 'win32' ? path.win32 : path.posix

/** A folder to write to: new, or there and empty. Says whether it is new, to take it back. */
async function claimFolder(folder: string): Promise<boolean> {
  const info = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) {
    await mkdir(folder, { recursive: true })
    return true
  }
  if (!info.isDirectory() || (await readdir(folder)).length > 0) {
    throw invalidParams(t('handoff.folderNotEmpty', { path: folder }))
  }
  return false
}

/** Fetches the states into the repository at `root` under a name of their own. */
async function fetchStates(
  git: HandoffGit,
  root: string,
  code: CheckedCode,
  name: string,
  signal: AbortSignal,
): Promise<Record<(typeof REFS)[number], string>> {
  await git.run(
    [
      '-c',
      'protocol.file.allow=always',
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      code.repository,
      `+refs/handoff/*:refs/retaincode-handoff/${name}/*`,
    ],
    { cwd: root, signal },
  )
  const oid = async (ref: string): Promise<string> =>
    (
      await git.run(['rev-parse', '--verify', `refs/retaincode-handoff/${name}/${ref}`], {
        cwd: root,
        signal,
      })
    ).trim()
  return { head: await oid('head'), index: await oid('index'), work: await oid('work') }
}

async function dropStates(git: HandoffGit, root: string, name: string): Promise<void> {
  const signal = new AbortController().signal
  for (const ref of REFS) {
    await git.ask(['update-ref', '-d', `refs/retaincode-handoff/${name}/${ref}`], {
      cwd: root,
      signal,
    })
  }
}

/** Writes the code to a new folder: a repository again when it was one. */
export async function placeInFolder(
  git: HandoffGit,
  code: CheckedCode,
  folder: string,
  name: string,
  signal: AbortSignal,
): Promise<Placed & { folder: string; branch: string | null }> {
  const { manifest } = code
  const made = await claimFolder(folder)
  // The folder itself only goes when it is not the user's own.
  const undo = async (): Promise<void> => {
    if (made) return rm(folder, { recursive: true, force: true })
    for (const item of await readdir(folder)) {
      await rm(path.join(folder, item), { recursive: true, force: true })
    }
  }
  try {
    if (manifest.kind === 'files') {
      const call: GitCall = {
        cwd: folder,
        signal,
        env: {
          GIT_DIR: code.repository,
          GIT_WORK_TREE: folder,
          GIT_INDEX_FILE: path.join(code.repository, 'place-index'),
        },
      }
      const off = await filtersOff(git, call)
      const count = Number(off.GIT_CONFIG_COUNT)
      call.env = {
        ...call.env,
        ...off,
        GIT_CONFIG_COUNT: String(count + 1),
        [`GIT_CONFIG_KEY_${count}`]: 'core.bare',
        [`GIT_CONFIG_VALUE_${count}`]: 'false',
      }
      await git.run(['read-tree', manifest.work], call)
      await git.run(['checkout-index', '--all', '--quiet'], call)
      return { folder, branch: null, undo }
    }
    const branch = manifest.branch ?? 'main'
    await git.run(
      [
        'init',
        '--quiet',
        '--template=',
        `--object-format=${manifest.format}`,
        `--initial-branch=${branch}`,
        folder,
      ],
      { cwd: folder, signal },
    )
    const states = await fetchStates(git, folder, code, name, signal)
    await git.run(['update-ref', `refs/heads/${branch}`, states.head], { cwd: folder, signal })
    await restore(git, folder, states, signal)
    await dropStates(git, folder, name)
    return { folder, branch, undo }
  } catch (error) {
    await undo()
    throw error
  }
}

/**
 * Writes the code beside the repository of a project: a new branch in a worktree of its own, where
 * `worktreesOf` keeps them. The project's own files, index and branches stay as they are.
 */
export async function placeBeside(
  git: HandoffGit,
  code: CheckedCode,
  projectPath: string,
  worktreesOf: (repository: string) => Promise<string>,
  name: string,
  signal: AbortSignal,
): Promise<Placed & { record: WorktreeRecord }> {
  const { manifest } = code
  const p = pathOf(git.platform)
  const at = { cwd: projectPath, signal }
  const root = p.resolve((await git.run(['rev-parse', '--show-toplevel'], at)).trim())
  const common = await knownIn(git, root, manifest, signal)
  if (common === null || manifest.kind !== 'git') throw invalidParams(t('handoff.otherProject'))
  const call = { cwd: root, signal }
  const worktrees = await worktreesOf(root)
  let made: { folder: string; branch: string } | null = null
  const undo = async (): Promise<void> => {
    if (!made) return
    const calm = { cwd: root, signal: new AbortController().signal }
    await git.ask(['worktree', 'remove', '--force', '--', made.folder], calm)
    await rm(made.folder, { recursive: true, force: true })
    await git.ask(['worktree', 'prune'], calm)
    await git.ask(['update-ref', '-d', `refs/heads/${made.branch}`], calm)
  }
  try {
    const states = await fetchStates(git, root, code, name, signal)
    const onto =
      manifest.history === 'whole'
        ? states
        : await ontoCommon(git, root, states, common, manifest, signal)
    const branch = await freeBranch(git, root, manifest.branch ?? 'handoff', signal)
    const folder = p.join(worktrees, folderNameFor(branch, git.platform))
    if (!isInside(folder, worktrees, git.platform)) throw invalidParams(t('worktree.outsideRoot'))
    await claimFolder(folder)
    made = { folder, branch }
    await git.run(
      ['worktree', 'add', '--quiet', '--no-checkout', '-b', branch, '--', folder, onto.head],
      call,
    )
    await restore(git, folder, onto, signal)
    const within = p.relative(root, p.resolve(projectPath))
    const cwd = within === '' || within.startsWith('..') ? folder : p.join(folder, within)
    if (cwd !== folder) await mkdir(cwd, { recursive: true })
    const base = (await git.ask(['symbolic-ref', '--quiet', '--short', 'HEAD'], call))?.trim()
    return {
      record: {
        path: folder,
        ...(cwd === folder ? {} : { cwd }),
        branch,
        base: base ?? onto.head,
        baseOid: onto.head,
      },
      undo,
    }
  } catch (error) {
    await undo()
    throw error
  } finally {
    await dropStates(git, root, name)
  }
}

/**
 * The states over a commit this repository has, for code that came without its past. The files that
 * were left out for their names stay as that commit has them, or they would read as deleted.
 */
async function ontoCommon(
  git: HandoffGit,
  root: string,
  states: { head: string; index: string; work: string },
  common: string,
  manifest: CodeManifest,
  signal: AbortSignal,
): Promise<{ head: string; index: string; work: string }> {
  const scratch = path.join(await scratchOf(git, root, signal), `retaincode-${process.pid}-index`)
  const call: GitCall = { cwd: root, signal, env: { GIT_INDEX_FILE: scratch, ...NO_ONE } }
  try {
    const own = (
      parseTree(await git.run(['ls-tree', '-r', '-l', '-z', common], call)) ?? []
    ).filter((entry: TreeEntry) => isSecretFile(entry.path))
    const withOwn = async (state: string): Promise<string> => {
      await git.run(['read-tree', state], call)
      await changeIndex(
        git,
        call,
        own.map((entry) => ({ path: entry.path, to: entry })),
      )
      return (await git.run(['write-tree'], call)).trim()
    }
    const [index, work] = [await withOwn(states.index), await withOwn(states.work)]
    // The very commit it was made at is here: nothing needs to stand in for it.
    if (common === manifest.known[0]) return { head: common, index, work }
    const tree = await withOwn(states.head)
    const head = await git.run(['commit-tree', tree, '-p', common, '-m', 'Handed over'], call)
    return { head: head.trim(), index, work }
  } finally {
    await rm(scratch, { force: true })
  }
}

async function scratchOf(git: HandoffGit, root: string, signal: AbortSignal): Promise<string> {
  const folder = await git.run(['rev-parse', '--absolute-git-dir'], { cwd: root, signal })
  return folder.trim()
}

async function freeBranch(
  git: HandoffGit,
  root: string,
  wanted: string,
  signal: AbortSignal,
): Promise<string> {
  const listed = await git.run(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
    cwd: root,
    signal,
  })
  // Folded, since a disk may keep the names of branches as files.
  const taken = new Set(listed.split('\n').map((branch) => branch.toLowerCase()))
  const isFree = (branch: string): boolean => {
    const name = branch.toLowerCase()
    return ![...taken].some(
      (other) =>
        other !== '' &&
        (other === name || other.startsWith(`${name}/`) || name.startsWith(`${other}/`)),
    )
  }
  if (isFree(wanted)) return wanted
  for (let i = 1; i < 1000; i++) {
    for (const base of [wanted, wanted.replaceAll('/', '-')]) {
      const branch = nameWithSuffix(base, i === 1 ? 'handoff' : `handoff-${i}`)
      if (isFree(branch)) return branch
    }
  }
  throw new Error('No name is free for the branch')
}
