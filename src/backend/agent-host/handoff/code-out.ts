// Takes the state of a project's code without touching it: its objects go to a store of their own
// beside the repository's, and its index is a copy. What git would run for a status, such as the
// user's filters, runs here too, so a file goes as the repository would hold it.

import { copyFile, lstat, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HANDOFF_LIMITS, type HandoffHistory, type HandoffLeftReason } from '@shared/handoff'
import { hideSecrets, isSecretFile } from '@shared/share-secrets'
import { KNOWN_COMMITS, type CodeManifest } from './code-types'
import { HandoffError, stopIfCancelled } from './errors'
import type { GitCall, HandoffGit } from './git'
import { isSafePath, LINK, parseTree, unfitEntries, type TreeEntry } from './tree-paths'

/** Whoever commits in a handoff is no person: it only holds a state together. */
export const NO_ONE: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'RetainCode',
  GIT_AUTHOR_EMAIL: 'handoff@localhost',
  GIT_COMMITTER_NAME: 'RetainCode',
  GIT_COMMITTER_EMAIL: 'handoff@localhost',
}
/** What is read of the files to warn of keys in them: the changed ones first. */
const SCAN_FILE = 512 * 1024
const SCAN_ALL = 48 * 1024 ** 2
const LINK_BYTES = 4096

export interface CodeState {
  manifest: CodeManifest
  leftOut: Map<string, HandoffLeftReason>
  suspicious: string[]
  secretHistory: string[]
  /** About how much the pack takes. */
  bytes: number
  /** Writes the pack; only while the state's folder is there. */
  pack(target: string): Promise<void>
}

export interface CodeOptions {
  signal: AbortSignal
  /** An empty folder for the objects and the index. */
  folder: string
  /** The commits go although they hold files that name secrets. */
  secretHistory: boolean
  /** The secrets the host knows. */
  known: readonly string[]
  /** Leaves out the search for keys in the files, which only the preview shows. */
  quick?: boolean
}

const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '')
const records = (text: string): string[] => text.split('\0').filter((line) => line !== '')

/** The targets of a tree's links by object, read at once. */
export async function linkTargets(
  git: HandoffGit,
  entries: readonly TreeEntry[],
  call: GitCall,
  scratch: string,
): Promise<Map<string, string>> {
  const oids = [
    ...new Set(
      entries
        .filter(({ mode, size }) => mode === LINK && size !== null && size <= LINK_BYTES)
        .map(({ oid }) => oid),
    ),
  ]
  const targets = new Map<string, string>()
  if (oids.length === 0) return targets
  // To a file, since a target need not be text.
  await git.run(['cat-file', '--batch'], {
    ...call,
    input: `${oids.join('\n')}\n`,
    output: { file: scratch },
  })
  const all = await readFile(scratch)
  for (let at = 0; at < all.length;) {
    const end = all.indexOf(10, at)
    if (end < 0) break
    const [oid, type, size] = all.toString('latin1', at, end).split(' ')
    if (type !== 'blob') break
    const from = end + 1
    targets.set(oid!, all.toString('utf8', from, from + Number(size)))
    at = from + Number(size) + 1
  }
  return targets
}

export async function readCode(
  git: HandoffGit,
  projectPath: string,
  options: CodeOptions,
): Promise<CodeState> {
  const { signal, folder } = options
  const at = { cwd: projectPath, signal }
  const top = (await git.ask(['rev-parse', '--show-toplevel'], at))?.trim()
  const head = top
    ? (await git.ask(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], at))?.trim()
    : undefined
  await mkdir(path.join(folder, 'objects', 'info'), { recursive: true })
  return top && head
    ? repositoryState(git, projectPath, path.resolve(top), head, options)
    : folderState(git, top ? path.resolve(top) : projectPath, projectPath, options)
}

/** As many ignored files are told as anyone would read. */
const MAX_IGNORED = 200

async function repositoryState(
  git: HandoffGit,
  projectPath: string,
  root: string,
  head: string,
  options: CodeOptions,
): Promise<CodeState> {
  const { signal, folder } = options
  const plain = { cwd: root, signal }
  const ask = async (...args: string[]): Promise<string> =>
    (await git.ask(args, plain))?.trim() ?? ''
  const [objects, index, shallow, partial, format, branch, prefix] = await Promise.all([
    ask('rev-parse', '--git-path', 'objects'),
    ask('rev-parse', '--git-path', 'index'),
    ask('rev-parse', '--is-shallow-repository'),
    ask('config', '--get', 'extensions.partialClone'),
    ask('rev-parse', '--show-object-format'),
    ask('symbolic-ref', '--quiet', '--short', 'HEAD'),
    git.ask(['rev-parse', '--show-prefix'], { cwd: projectPath, signal }),
  ])
  await writeFile(
    path.join(folder, 'objects', 'info', 'alternates'),
    `${path.resolve(root, objects).replaceAll('\\', '/')}\n`,
  )
  const env = {
    GIT_INDEX_FILE: path.join(folder, 'index'),
    GIT_OBJECT_DIRECTORY: path.join(folder, 'objects'),
  }
  const call: GitCall = { ...plain, env }
  try {
    const own = path.resolve(root, index)
    const { mtimeMs } = await stat(own)
    await copyFile(own, env.GIT_INDEX_FILE)
    // Git reads a file again whose change is no older than the index: a copy that looks newer than
    // the index was would hide an edit of the same size made right after the last command.
    const at = Math.floor(mtimeMs / 1000)
    await utimes(env.GIT_INDEX_FILE, at, at)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await git.run(['read-tree', head], call)
  }
  // With a merge's conflicts in it the index makes no tree: then nothing counts as staged.
  const staged = (await git.ask(['write-tree'], call))?.trim() ?? null
  const leftOut = new Map<string, HandoffLeftReason>()
  await git.run(['add', '-u'], call)
  await addNewFiles(git, root, call, leftOut, {
    files: HANDOFF_LIMITS.files,
    bytes: HANDOFF_LIMITS.unpacked,
  })
  const work = (await git.run(['write-tree'], call)).trim()

  const secretHistory = new Set<string>()
  await git.run(['rev-list', '--objects', head], {
    ...call,
    output: {
      lines: (line) => {
        const name = line.slice(head.length + 1)
        if (name !== '' && isSecretFile(name)) secretHistory.add(name)
      },
    },
  })
  const past = Number(await ask('rev-list', '--disk-usage', '--objects', head)) || 0
  const history: HandoffHistory =
    shallow === 'true' || partial !== ''
      ? 'shallow'
      : secretHistory.size > 0 && !options.secretHistory
        ? 'secret'
        : past > HANDOFF_LIMITS.pack / 2
          ? 'size'
          : 'whole'

  const trees = new Trees(git, call, folder)
  const headFiles = await trees.files(head)
  const inHead = new Map(headFiles.map((entry) => [entry.path, entry]))
  /** The tree without what stays behind; a secret the commits hold anyway stays as they have it. */
  const clean = async (tree: string): Promise<string> => {
    const entries = await trees.files(tree)
    const unfit = await trees.unfit(entries)
    const changes: { path: string; to: TreeEntry | null }[] = []
    for (const entry of entries) {
      const reason = unfit.get(entry.path) ?? (isSecretFile(entry.path) ? 'secret' : null)
      if (reason === null) continue
      const before = history === 'whole' && reason === 'secret' ? inHead.get(entry.path) : undefined
      if (before && before.oid === entry.oid && before.mode === entry.mode) continue
      leftOut.set(entry.path, reason)
      changes.push({ path: entry.path, to: before ?? null })
    }
    return trees.changed(tree, changes)
  }
  const cleanWork = await clean(work)
  const cleanIndex = await clean(staged ?? head)
  let sentHead = head
  if (history !== 'whole') {
    const tree = await clean(head)
    sentHead = (
      await git.run(['commit-tree', tree, '-m', `Handed over at ${head.slice(0, 12)}`], {
        ...call,
        env: { ...env, ...NO_ONE },
      })
    ).trim()
  }

  // Folders ignored as a whole, such as installed packages, are one name.
  const ignored = ['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z']
  for (const name of records((await git.ask(ignored, plain)) ?? '').slice(0, MAX_IGNORED)) {
    if (!leftOut.has(name)) leftOut.set(name, isSecretFile(name) ? 'secret' : 'ignored')
  }

  const changed = records(
    await git.run(['diff-tree', '-r', '-z', '--name-only', `${sentHead}^{tree}`, cleanWork], call),
  )
  const known = lines(
    [
      await ask('rev-list', '--first-parent', '--max-count=150', head),
      await ask('rev-list', '--max-parents=0', '--max-count=50', head),
    ].join('\n'),
  )
  const workFiles = await trees.files(cleanWork)
  const suspicious = options.quick
    ? []
    : await suspiciousFiles(
        root,
        [...new Set([...changed, ...workFiles.map((e) => e.path)])],
        options,
      )
  const moved = new Set(changed)
  const going = history === 'whole' ? workFiles.filter((e) => moved.has(e.path)) : workFiles
  const stored = await storedBytes(git, call, going)
  return {
    manifest: {
      kind: 'git',
      format: format === 'sha256' ? 'sha256' : 'sha1',
      branch: branch === '' ? null : branch,
      head: sentHead,
      index: cleanIndex,
      work: cleanWork,
      history,
      commits: history === 'whole' ? Number(await ask('rev-list', '--count', head)) || 1 : 1,
      changed: changed.length,
      known: [...new Set(known)].slice(0, KNOWN_COMMITS),
      folder: folderWithin(prefix ?? ''),
    },
    leftOut,
    suspicious,
    secretHistory: [...secretHistory].sort(),
    bytes: (history === 'whole' ? past : 0) + stored,
    pack: (target) => writePack(git, call, [sentHead, cleanIndex, cleanWork], target),
  }
}

/** A project without commits, or no repository at all: its files as they are. */
async function folderState(
  git: HandoffGit,
  root: string,
  projectPath: string,
  options: CodeOptions,
): Promise<CodeState> {
  const { signal, folder } = options
  const own = path.join(folder, 'repository')
  await git.run(['init', '--quiet', '--bare', '--template=', own], { cwd: folder, signal })
  const call: GitCall = {
    cwd: root,
    signal,
    env: {
      GIT_DIR: own,
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: path.join(folder, 'index'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.bare',
      GIT_CONFIG_VALUE_0: 'false',
    },
  }
  const leftOut = new Map<string, HandoffLeftReason>()
  await addNewFiles(git, root, call, leftOut, {
    files: HANDOFF_LIMITS.looseFiles,
    bytes: HANDOFF_LIMITS.looseBytes,
  })
  const trees = new Trees(git, call, folder)
  const tree = (await git.run(['write-tree'], call)).trim()
  const entries = await trees.files(tree)
  const unfit = await trees.unfit(entries)
  for (const [name, reason] of unfit) leftOut.set(name, reason)
  const work = await trees.changed(
    tree,
    [...unfit.keys()].map((name) => ({ path: name, to: null })),
  )
  const files = entries.filter((entry) => !unfit.has(entry.path))
  const names = files.map((entry) => entry.path)
  return {
    manifest: {
      kind: 'files',
      format: tree.length === 64 ? 'sha256' : 'sha1',
      branch: null,
      head: null,
      index: null,
      work,
      history: 'whole',
      commits: 0,
      changed: files.length,
      known: [],
      folder: folderWithin(path.relative(root, projectPath).split(path.sep).join('/')),
    },
    leftOut,
    suspicious: options.quick ? [] : await suspiciousFiles(root, names, options),
    secretHistory: [],
    bytes: await storedBytes(git, call, files),
    pack: (target) => writePack(git, call, [work], target),
  }
}

function folderWithin(prefix: string): string {
  const folder = prefix.trim().replace(/\/+$/, '')
  return folder !== '' && isSafePath(folder, true) ? folder : ''
}

async function writePack(
  git: HandoffGit,
  call: GitCall,
  objects: readonly string[],
  target: string,
): Promise<void> {
  await git.run(['pack-objects', '--revs', '--stdout', '--quiet', '--delta-base-offset'], {
    ...call,
    input: `${objects.join('\n')}\n`,
    output: { file: target },
  })
}

/** Adds the files git does not know, except those that stay behind, which are not even read. */
async function addNewFiles(
  git: HandoffGit,
  root: string,
  call: GitCall,
  leftOut: Map<string, HandoffLeftReason>,
  most: { files: number; bytes: number },
): Promise<void> {
  const found = records(await git.run(['ls-files', '--others', '--exclude-standard', '-z'], call))
  if (found.length > most.files) throw new HandoffError('too_big', `${found.length} files`)
  const wanted: string[] = []
  let bytes = 0
  for (const name of found) {
    stopIfCancelled(call.signal)
    if (name.endsWith('/')) leftOut.set(name, 'repository')
    else if (isSecretFile(name)) leftOut.set(name, 'secret')
    else if (!isSafePath(name, false)) leftOut.set(name, 'name')
    else {
      const info = await lstat(path.join(root, name)).catch(() => null)
      if (!info || !(info.isFile() || info.isSymbolicLink())) continue
      if (info.size > HANDOFF_LIMITS.newFile) leftOut.set(name, 'size')
      else {
        bytes += info.size
        if (bytes > most.bytes) throw new HandoffError('too_big', 'new files')
        wanted.push(name)
      }
    }
  }
  if (wanted.length === 0) return
  await git.run(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    ...call,
    input: `${wanted.join('\0')}\0`,
  })
}

/** What the files take compressed, as git keeps them, which is about what a pack of them takes. */
async function storedBytes(
  git: HandoffGit,
  call: GitCall,
  entries: readonly TreeEntry[],
): Promise<number> {
  const oids = [...new Set(entries.map((entry) => entry.oid))]
  if (oids.length === 0) return 0
  const sizes = await git.run(['cat-file', '--batch-check=%(objectsize:disk)'], {
    ...call,
    input: `${oids.join('\n')}\n`,
  })
  return lines(sizes).reduce((sum, size) => sum + (Number(size) || 0), 0)
}

/** Reads trees and makes changed ones, in the store of `call`. */
class Trees {
  constructor(
    private readonly git: HandoffGit,
    private readonly call: GitCall,
    private readonly folder: string,
  ) {}

  async files(tree: string): Promise<TreeEntry[]> {
    const entries = parseTree(await this.git.run(['ls-tree', '-r', '-l', '-z', tree], this.call))
    if (!entries) throw new Error('git ls-tree printed what cannot be read')
    if (entries.length > HANDOFF_LIMITS.files) throw new HandoffError('too_big', 'files')
    return entries
  }

  async unfit(entries: readonly TreeEntry[]): Promise<Map<string, HandoffLeftReason>> {
    const links = await linkTargets(this.git, entries, this.call, path.join(this.folder, 'links'))
    return unfitEntries(entries, links, false)
  }

  async changed(
    tree: string,
    changes: readonly { path: string; to: Pick<TreeEntry, 'mode' | 'oid'> | null }[],
  ): Promise<string> {
    const call = {
      ...this.call,
      env: { ...this.call.env, GIT_INDEX_FILE: path.join(this.folder, 'clean-index') },
    }
    if (changes.length === 0) {
      return (await this.git.run(['rev-parse', '--verify', `${tree}^{tree}`], call)).trim()
    }
    await this.git.run(['read-tree', tree], call)
    await changeIndex(this.git, call, changes)
    return (await this.git.run(['write-tree'], call)).trim()
  }
}

export async function changeIndex(
  git: HandoffGit,
  call: GitCall,
  changes: readonly { path: string; to: Pick<TreeEntry, 'mode' | 'oid'> | null }[],
): Promise<void> {
  if (changes.length === 0) return
  await git.run(['update-index', '-z', '--index-info'], {
    ...call,
    input: changes
      .map(({ path: name, to }) =>
        to ? `${to.mode} ${to.oid}\t${name}\0` : `0 ${'0'.repeat(40)}\t${name}\0`,
      )
      .join(''),
  })
}

/** The files something in which reads like a key, of the first ones read within the limits. */
async function suspiciousFiles(
  root: string,
  names: readonly string[],
  { signal, known }: CodeOptions,
): Promise<string[]> {
  const found: string[] = []
  let read = 0
  for (const name of names) {
    stopIfCancelled(signal)
    if (read > SCAN_ALL || found.length >= 200) break
    const file = path.join(root, name)
    const info = await lstat(file).catch(() => null)
    if (!info?.isFile() || info.size > SCAN_FILE) continue
    const bytes = await readFile(file).catch(() => null)
    if (!bytes || bytes.subarray(0, 8192).includes(0)) continue
    read += bytes.length
    if (hideSecrets(bytes.toString('utf8'), known).hidden > 0) found.push(name)
  }
  return found
}
