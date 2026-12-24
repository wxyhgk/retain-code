// What can be told from a session's record alone.

import type { AgentStatus } from '@shared/agent-host'
import type { BotSessionRef } from '@shared/bots'
import { githubReferenceOf } from '@shared/git'
import type { Platform } from '@shared/platform'
import type { PermissionScope } from '@shared/routines'
import type { SessionStatus } from '@shared/thread'
import { stat } from 'node:fs/promises'
import { isInside, pathKey } from '../../../common/node/paths'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { StepLimit } from '../workflow/engine'

/** What a step may do without asking until it reports: edit and run commands in its folder. */
export const STEP_SCOPE: PermissionScope = { level: 'commands', web: false }

// Requests whose answerer a session remembers, so a late answer hears where it was answered.
export const ANSWERS_KEPT = 50

export const MINUTE = 60_000

/** Origins eligible for host-restart interrupted-session capture, reconciliation, and explicit resume. */
export function isRecoverableInterruptedOrigin(origin: SessionRecord['origin']): boolean {
  return origin === 'user' || origin === 'bot_main' || origin === 'bot_work'
}

/**
 * The folder a session works in: its worktree's when it has one, else its project's. A worktree
 * that was removed or did not read is never swapped for the project's folder.
 */
export function workDir(record: Pick<SessionRecord, 'projectPath' | 'worktree'>): string {
  return record.worktree ? (record.worktree.cwd ?? record.worktree.path) : record.projectPath
}

/**
 * Whether `canonical` is allowed by a session record's worktree whitelist:
 * - Single-repo worktrees and agent worktrees allow exact path matches;
 * - Multi-repo task folders allow the container root, `cwd`, each linked repository root,
 *   and paths nested inside the container or any linked repository root.
 */
export function isWorktreeFolderAllowed(
  record: Pick<SessionRecord, 'worktree' | 'agentWorktree'>,
  canonical: string,
  platform: Platform,
): boolean {
  const key = pathKey(canonical, platform)
  const { worktree, agentWorktree } = record
  if (agentWorktree?.path && pathKey(agentWorktree.path, platform) === key) return true
  if (!worktree || worktree.path === '') return false
  if (pathKey(worktree.path, platform) === key) return true
  if (worktree.cwd && pathKey(worktree.cwd, platform) === key) return true
  if (worktree.removed === undefined && worktree.repositories && worktree.repositories.length > 0) {
    if (isInside(canonical, worktree.path, platform)) return true
    for (const repo of worktree.repositories) {
      if (pathKey(repo.path, platform) === key || isInside(canonical, repo.path, platform)) {
        return true
      }
    }
  }
  return false
}

export function cloneWorktreeRecord(worktree: WorktreeRecord): WorktreeRecord {
  return {
    ...worktree,
    ...(worktree.repositories
      ? { repositories: worktree.repositories.map((entry) => ({ ...entry })) }
      : {}),
  }
}

export function hasActiveWorktree(worktree: WorktreeRecord | undefined): boolean {
  return Boolean(worktree && worktree.path !== '' && worktree.removed === undefined)
}

export async function isFolder(value: string): Promise<boolean> {
  if (value === '') return false
  try {
    return (await stat(value)).isDirectory()
  } catch {
    return false
  }
}

export function isExternalBotSource(kind: BotSessionRef['sourceKind']): boolean {
  return kind === 'channel' || kind === 'routine' || kind === 'webhook'
}

export const CONNECTED: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'auth_required',
  'ready',
  'running',
  'awaiting_permission',
])

export const WORKING_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])

export function githubReferenceKey(url: string): string | null {
  const ref = githubReferenceOf(url)
  if (!ref) return null
  const scope = ref.kind === 'stack' ? 'stack:' : ''
  return `${scope}${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
}

export function dismissedReferenceKeys(
  record: Pick<SessionRecord, 'dismissedReferences'>,
): Set<string> {
  const keys = new Set<string>()
  for (const url of record.dismissedReferences ?? []) {
    const key = githubReferenceKey(url)
    if (key) keys.add(key)
  }
  return keys
}

/** Whether a session in this status takes a prompt: an attached one that is free, or one to attach. */
export function canSend(status: SessionStatus): boolean {
  return status === 'ready' || status === 'closed'
}

// An agent in one of these needs the user before it can answer anything.
export const UNUSABLE_STATES: ReadonlySet<AgentStatus['state']> = new Set([
  'not-installed',
  'node-missing',
  'node-outdated',
])

/** The number in an entry id such as `e:12`, which the session's new ids count on from. */
export function idNumber(id: string): number {
  return Number(/^\w+:(\d+)$/.exec(id)?.[1] ?? 0)
}

/** The plan limit that stopped a session's last turn, and when it carries on; null for none. */
export function stepLimit(record: SessionRecord): StepLimit | null {
  const turn = record.lastTurn
  return turn?.reason === 'limit' ? { continuesAt: turn.continuesAt ?? null } : null
}
