// The worktrees on a computer as Settings > Storage lists them, and which of them can go.

import type { WorktreeInspection, WorktreeSavedCommits } from '@shared/git'

/**
 * Whom a worktree belongs to: a session, a workflow task, nobody here any more (its session was
 * deleted and the folder stayed), or another program, which is the only one to remove it.
 */
export type WorktreeOwner = 'session' | 'task' | 'none' | 'other'

export interface WorktreeFolderSession {
  id: string
  title: string | null
  archived: boolean
}

export interface WorktreeFolder {
  path: string
  /** The project, or the repository for a worktree of nobody here. */
  projectPath: string
  /** Empty when a commit and no branch is checked out. */
  branch: string
  base: string
  owner: WorktreeOwner
  /** Those that work in it, the latest first. */
  sessions: WorktreeFolderSession[]
  task?: { id: string; title: string }
  /** A turn, a task or something in the background runs in it now. */
  busy?: true
  /** It is a Bot's, which removes it once its work is delivered. */
  bot?: true
  /** When something last happened in it, or null when nothing tells. */
  usedAt: number | null
}

export interface WorktreeFolderState {
  state: WorktreeInspection
  /** Nothing was ever changed or committed in it. */
  unchanged: boolean
}

export interface WorktreeFolderRemoved {
  branchDeleted: boolean
  /** What stayed of a folder with several repositories, and why. */
  kept?: string[]
  saved?: WorktreeSavedCommits[]
}

/**
 * Every worktree on the computer that is there, for the storage page. The other calls name one of
 * them by its path, and refuse any other folder.
 */
export interface WorktreeFoldersContract {
  'worktrees.list': { params: void; result: WorktreeFolder[] }
  'worktrees.check': { params: { path: string }; result: WorktreeFolderState }
  'worktrees.size': { params: { path: string }; result: { bytes: number | null } }
  // Refused with `conflict` when it changed since `expected` was read, and with `busy` when
  // something runs in it.
  'worktrees.clean': {
    params: { path: string; branch: 'keep' | 'delete'; expected: WorktreeInspection }
    result: WorktreeFolderRemoved
  }
}

export const WORKTREE_FOLDER_METHODS = [
  'worktrees.list',
  'worktrees.check',
  'worktrees.size',
  'worktrees.clean',
] as const satisfies readonly (keyof WorktreeFoldersContract)[]

/** How long nothing happened in a worktree until the list calls it unused. */
export const WORKTREE_UNUSED_DAYS = 14

const DAY_MS = 86_400_000

/** Whether the user can remove it here, as far as the list tells. */
export function canCleanWorktree(folder: WorktreeFolder): boolean {
  return folder.owner !== 'other' && !folder.bot && !folder.busy
}

/**
 * Whether something works in it or did lately. One whose conversations are all archived is done
 * with, however short a time ago that was.
 */
export function isWorktreeInUse(folder: WorktreeFolder, now: number): boolean {
  if (folder.busy) return true
  const { sessions, usedAt } = folder
  if (sessions.length > 0 && sessions.every((session) => session.archived)) return false
  return usedAt !== null && now - usedAt < WORKTREE_UNUSED_DAYS * DAY_MS
}
