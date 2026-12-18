// Shares a harness's own folder (`~/.claude`, `~/.codex`) with the accounts a user adds beside it,
// so every account sees the same skills, plugins and session history and can resume a session
// another account started. Each account keeps its own sign-in: the entries that hold it are never
// linked. Directories are linked (junctions on Windows, which need no elevation); files are linked
// only where symbolic links need no privilege.

import { lstat, mkdir, readdir, realpath, rename, rm, symlink, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { HarnessId } from '@shared/thread'

export type SharedHomeHarness = 'claude-code' | 'codex'

/** The harnesses whose added accounts can share their default account's folder. */
export const SHARED_HOME_HARNESSES: readonly HarnessId[] = ['claude-code', 'codex']

export function canShareHome(harness: HarnessId): harness is SharedHomeHarness {
  return SHARED_HOME_HARNESSES.includes(harness)
}

/** Claude Code: only what is the user's own work, never `.claude.json` or `.credentials.json`. */
const CLAUDE_DIRS = [
  'skills',
  'commands',
  'agents',
  'plugins',
  'hooks',
  'output-styles',
  'projects',
  'todos',
  'file-history',
  'shell-snapshots',
  'session-env',
  'plans',
  'tasks',
  'paste-cache',
]
const CLAUDE_FILES = ['CLAUDE.md', 'history.jsonl']

/** Codex: everything but the sign-in, the model list it fetched with it, and its own scratch. */
const CODEX_DIRS = ['sessions', 'archived_sessions', 'skills']
const CODEX_PRIVATE = new Set(['auth.json', 'auth.lock', 'log', 'tmp', '.DS_Store', 'Thumbs.db'])
const CODEX_PRIVATE_PATTERN = /^models_cache(\..+)?\.json$/
const BACKUP_MARK = '.isolated-backup-'

interface Options {
  homeDir?: string
  platform?: NodeJS.Platform
}

function pathMod(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/** The default account's folder an added account shares. */
export function sharedHomeSource(
  harness: SharedHomeHarness,
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  return pathMod(platform).join(homeDir, harness === 'claude-code' ? '.claude' : '.codex')
}

/** Whether an entry of the source folder is one an account of `harness` shares. */
export function isSharedEntry(harness: SharedHomeHarness, name: string): boolean {
  if (name.includes(BACKUP_MARK)) return false
  if (harness === 'claude-code') return CLAUDE_DIRS.includes(name) || CLAUDE_FILES.includes(name)
  return !CODEX_PRIVATE.has(name) && !CODEX_PRIVATE_PATTERN.test(name)
}

async function resolve(target: string): Promise<string> {
  return await realpath(target).catch(() => path.resolve(target))
}

function same(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function within(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const relative = pathMod(platform).relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !pathMod(platform).isAbsolute(relative))
}

async function exists(target: string): Promise<boolean> {
  return (await lstat(target).catch(() => null)) !== null
}

function backupName(target: string, platform: NodeJS.Platform): string {
  const p = pathMod(platform)
  return p.join(p.dirname(target), `${p.basename(target)}${BACKUP_MARK}${Date.now()}`)
}

/**
 * Moves what `from` holds into `to` where `to` has nothing of that name, descending into folders
 * both have. Resolves to whether something was left behind, which the caller keeps as a backup.
 */
async function mergeInto(from: string, to: string, platform: NodeJS.Platform): Promise<boolean> {
  const p = pathMod(platform)
  let left = false
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = p.join(from, entry.name)
    const target = p.join(to, entry.name)
    const there = await lstat(target).catch(() => null)
    if (!there) {
      await rename(source, target)
    } else if (entry.isDirectory() && there.isDirectory()) {
      if (await mergeInto(source, target, platform)) left = true
    } else {
      left = true
    }
  }
  return left
}

/** Points `target` at `source`, moving what the account had there into the shared folder first. */
async function linkEntry(source: string, target: string, platform: NodeJS.Platform): Promise<void> {
  const sourceStat = await lstat(source).catch(() => null)
  if (!sourceStat) return
  const isDir = sourceStat.isDirectory()
  // A file link on Windows needs Developer Mode or elevation, so files stay the account's there.
  if (!isDir && platform === 'win32') return
  const resolvedSource = await resolve(source)
  const existing = await lstat(target).catch(() => null)
  if (existing?.isSymbolicLink()) {
    if (same(await resolve(target), resolvedSource, platform)) return
    await unlink(target)
  } else if (existing?.isDirectory() && isDir) {
    if (await mergeInto(target, source, platform)) {
      await rename(target, backupName(target, platform))
    } else {
      await rm(target, { recursive: true, force: true })
    }
  } else if (existing) {
    await rename(target, backupName(target, platform))
  }
  await symlink(
    resolvedSource,
    target,
    isDir ? (platform === 'win32' ? 'junction' : 'dir') : 'file',
  )
}

/**
 * Links the shared entries of the default account's folder into an added account's folder, and
 * moves the sessions the account made on its own into the shared folder. Safe to run on every
 * start: entries already linked are left alone, and the source gains folders the account will
 * write to so that what it writes lands where every account sees it.
 */
export async function ensureSharedHome(
  harness: SharedHomeHarness,
  agentFolder: string,
  options: Options = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const p = pathMod(platform)
  const source = sharedHomeSource(harness, options.homeDir, platform)
  await mkdir(source, { recursive: true, mode: 0o700 })
  await mkdir(agentFolder, { recursive: true, mode: 0o700 })
  const [from, to] = await Promise.all([resolve(source), resolve(agentFolder)])
  if (within(from, to, platform) || within(to, from, platform)) return
  for (const dir of harness === 'claude-code' ? CLAUDE_DIRS : CODEX_DIRS) {
    await mkdir(p.join(source, dir), { recursive: true, mode: 0o700 })
  }
  for (const name of await readdir(source)) {
    if (!isSharedEntry(harness, name)) continue
    await linkEntry(p.join(source, name), p.join(agentFolder, name), platform)
  }
}

/**
 * Removes the links into the default account's folder, so the account works on its own again.
 * Nothing in the shared folder is touched, the sessions included.
 */
export async function detachSharedHome(
  harness: SharedHomeHarness,
  agentFolder: string,
  options: Options = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const p = pathMod(platform)
  const source = await resolve(sharedHomeSource(harness, options.homeDir, platform))
  const entries = await readdir(agentFolder).catch(() => [] as string[])
  for (const name of entries) {
    const target = p.join(agentFolder, name)
    const found = await lstat(target).catch(() => null)
    if (!found?.isSymbolicLink()) continue
    if (within(source, await resolve(target), platform)) await unlink(target)
  }
}

/** Whether the account's folder shares its sessions with the default account's. */
export async function isSharedHomeLinked(
  harness: SharedHomeHarness,
  agentFolder: string,
  options: Options = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform
  const p = pathMod(platform)
  const history = harness === 'claude-code' ? 'projects' : 'sessions'
  const target = p.join(agentFolder, history)
  if (!(await exists(target))) return false
  const source = p.join(sharedHomeSource(harness, options.homeDir, platform), history)
  return same(await resolve(target), await resolve(source), platform)
}
