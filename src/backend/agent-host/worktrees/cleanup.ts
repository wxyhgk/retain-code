// Every worktree on this computer the storage page lists: the sessions', the workflow tasks', and
// the ones Git still knows of in the projects' repositories. A request names a folder by its path,
// so only a folder this listed is ever looked at or removed.

import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { WorktreeInspection } from '@shared/git'
import type { Platform } from '@shared/platform'
import type { TaskWorktreeRemoved } from '@shared/workflow'
import {
  canCleanWorktree,
  type WorktreeFolder,
  type WorktreeFolderRemoved,
  type WorktreeFolderState,
} from '@shared/worktree-cleanup'
import type { SessionSummary } from '@shared/agent-host'
import { isInside, pathKey } from '../../../common/node/paths'
import { HostError, notFound } from '../errors'
import type { Exec } from '../git/exec'
import { t } from '../i18n'
import type { SessionsWorktree } from '../sessions/worktree-folders'
import type { WorktreeRecord } from '../storage'
import { mapLimit } from '../system/map-limit'
import type { LinkedWorktreeResolution, RemoveWorktreeOptions, RemoveWorktreeResult } from './api'
import { folderSize } from './folder-size'
import { defaultWorktreeRoots } from './roots'
import { gitError, ok } from './stale-entries'

const REPOSITORIES_AT_ONCE = 4

/** A worktree a workflow task has on disk. */
export interface TaskWorktree {
  taskId: string
  title: string
  lane: string
  projectPath: string
  worktree: WorktreeRecord
  running: boolean
  updatedAt: number
}

export interface WorktreeCleanupDeps {
  platform: Platform
  homeDir: string
  exec: Exec
  /** The host's chosen folder for worktrees, or null for the folder beside each project. */
  root(): string | null
  projectFolders(): string[]
  /** The projects' repositories that are there. */
  repositories(): Promise<string[]>
  sessions: {
    list(): SessionsWorktree[]
    isUsed(path: string): boolean
    remove(
      sessionId: string,
      branch: 'keep' | 'delete',
      expected: WorktreeInspection,
    ): Promise<SessionSummary>
  }
  tasks: {
    worktrees(): TaskWorktree[]
    inspectWorktree(taskId: string, lane: string): Promise<WorktreeInspection>
    removeWorktree(
      taskId: string,
      lane: string,
      expected: WorktreeInspection,
    ): Promise<TaskWorktreeRemoved>
  }
  worktrees(): {
    inspect(projectPath: string, record: WorktreeRecord): Promise<WorktreeInspection>
    remove(
      projectPath: string,
      record: WorktreeRecord,
      options: RemoveWorktreeOptions,
    ): Promise<RemoveWorktreeResult>
    resolveLinkedWorktree(path: string): Promise<LinkedWorktreeResolution>
  }
}

type Source =
  | { of: 'session'; sessionId: string; record: WorktreeRecord }
  | { of: 'task'; taskId: string; lane: string; record: WorktreeRecord }
  /** Only Git knows it, so its record is read from there. */
  | { of: 'git' }

interface Found {
  folder: WorktreeFolder
  source: Source
}

export class WorktreeCleanup {
  constructor(private readonly deps: WorktreeCleanupDeps) {}

  async list(): Promise<WorktreeFolder[]> {
    return [...(await this.find()).values()].map((found) => found.folder)
  }

  async check(folderPath: string): Promise<WorktreeFolderState> {
    const { folder, source } = await this.at(folderPath)
    if (source.of === 'git') {
      const { repository, record } = await this.fromGit(folder.path)
      return { state: await this.deps.worktrees().inspect(repository, record), unchanged: false }
    }
    const state =
      source.of === 'task' && !folder.busy
        ? // A task's branch also counts as merged once another branch of the task has its work.
          await this.deps.tasks.inspectWorktree(source.taskId, source.lane)
        : await this.deps.worktrees().inspect(folder.projectPath, source.record)
    return { state, unchanged: isUnchanged(state, source.record) }
  }

  async size(folderPath: string): Promise<{ bytes: number | null }> {
    const { folder } = await this.at(folderPath)
    return { bytes: await folderSize(folder.path, this.deps.exec, this.deps.platform) }
  }

  /** Removes it as the user was shown it; `conflict` when it changed, `busy` when it is at work. */
  async remove(
    folderPath: string,
    branch: 'keep' | 'delete',
    expected: WorktreeInspection,
  ): Promise<WorktreeFolderRemoved> {
    const { folder, source } = await this.at(folderPath)
    if (folder.busy) throw new HostError('busy', t('worktree.busy'))
    if (!canCleanWorktree(folder)) throw new HostError('restricted', t('worktree.notOurs'))
    if (source.of === 'session') {
      const { worktree } = await this.deps.sessions.remove(source.sessionId, branch, expected)
      return {
        branchDeleted: worktree?.state === 'gone',
        ...(worktree?.kept?.length ? { kept: worktree.kept.map((entry) => entry.reason) } : {}),
        ...(worktree?.saved?.length ? { saved: worktree.saved } : {}),
      }
    }
    if (source.of === 'task') {
      const { kept, saved } = await this.deps.tasks.removeWorktree(
        source.taskId,
        source.lane,
        expected,
      )
      return {
        branchDeleted: false,
        ...(kept?.length ? { kept: kept.map((hold) => hold.message ?? hold.path) } : {}),
        ...(saved?.length ? { saved } : {}),
      }
    }
    const { repository, record } = await this.fromGit(folder.path)
    const { branchDeleted, saved } = await this.deps.worktrees().remove(repository, record, {
      branch: record.branch === '' ? 'keep' : branch,
      expected,
      confirmed: true,
      stillWanted: () => !this.deps.sessions.isUsed(folder.path),
    })
    return { branchDeleted, ...(saved?.length ? { saved } : {}) }
  }

  private async at(folderPath: string): Promise<Found> {
    const found = (await this.find()).get(pathKey(folderPath, this.deps.platform))
    if (!found) throw notFound(t('session.noWorktree'))
    return found
  }

  private async find(): Promise<Map<string, Found>> {
    const { platform } = this.deps
    const found = new Map<string, Found>()
    const owned = [...this.ofTasks(), ...this.ofSessions()]
    const there = await Promise.all(owned.map(({ folder }) => isFolder(folder.path)))
    owned.forEach((entry, index) => {
      const key = pathKey(entry.folder.path, platform)
      if (there[index] && !found.has(key)) found.set(key, entry)
    })
    // Git names folders by their real path; a folder with several repositories holds a worktree each.
    const taken = await Promise.all([...found.values()].map(({ folder }) => real(folder.path)))
    for (const entry of await this.ofGit()) {
      const { path: at } = entry.folder
      if (taken.some((folder) => isInside(at, folder, platform))) continue
      const key = pathKey(at, platform)
      if (!found.has(key)) found.set(key, entry)
    }
    return found
  }

  private ofTasks(): Found[] {
    const sessions = new Map(
      this.deps.sessions
        .list()
        .map((entry) => [pathKey(entry.worktree.path, this.deps.platform), entry]),
    )
    return this.deps.tasks.worktrees().map((entry) => {
      const { worktree: record, taskId, lane } = entry
      const inIt = sessions.get(pathKey(record.path, this.deps.platform))
      return {
        folder: {
          path: record.path,
          projectPath: entry.projectPath,
          branch: record.branch,
          base: record.base,
          owner: 'task',
          sessions: inIt?.sessions ?? [],
          task: { id: taskId, title: entry.title },
          ...(entry.running || inIt?.busy ? { busy: true as const } : {}),
          usedAt: Math.max(entry.updatedAt, inIt?.usedAt ?? 0),
        },
        source: { of: 'task', taskId, lane, record },
      }
    })
  }

  private ofSessions(): Found[] {
    return this.deps.sessions.list().map((entry) => {
      const { worktree: record, sessionId } = entry
      return {
        folder: {
          path: record.path,
          projectPath: entry.projectPath,
          branch: record.branch,
          base: record.base,
          owner: entry.external ? 'other' : 'session',
          sessions: entry.sessions,
          ...(entry.busy ? { busy: true as const } : {}),
          ...(entry.bot ? { bot: true as const } : {}),
          usedAt: entry.usedAt,
        },
        source: { of: 'session', sessionId, record },
      }
    })
  }

  private async ofGit(): Promise<Found[]> {
    const { platform } = this.deps
    const repositories = await this.deps.repositories()
    const projects = new Set(
      await Promise.all(
        this.deps.projectFolders().map(async (folder) => pathKey(await real(folder), platform)),
      ),
    )
    const lists = await mapLimit(repositories, REPOSITORIES_AT_ONCE, async (repository) => {
      const { main, linked } = await this.linked(repository).catch(() => ({
        main: repository,
        linked: [],
      }))
      const roots = await this.rootsOf(main)
      return Promise.all(
        linked.map(async ({ path: at, branch }): Promise<Found | null> => {
          if (!(await isFolder(at))) return null
          const key = pathKey(at, platform)
          // A worktree the user opened as a project is one they work in.
          const ours = roots.has(pathKey(path.dirname(at), platform)) && !projects.has(key)
          return {
            folder: {
              path: at,
              projectPath: main,
              branch,
              base: '',
              owner: ours ? 'none' : 'other',
              sessions: [],
              usedAt: await lastChange(at),
            },
            source: { of: 'git' },
          }
        }),
      )
    })
    return lists.flat().filter((entry) => entry !== null)
  }

  private async linked(
    repository: string,
  ): Promise<{ main: string; linked: { path: string; branch: string }[] }> {
    const result = await this.deps.exec('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd: repository,
      timeoutMs: 20_000,
    })
    if (!ok(result)) throw gitError('git worktree list', result)
    const entries = result.stdout.split('\0\0').map((entry) => entry.split('\0'))
    const listed = await Promise.all(
      entries.flatMap((fields) => {
        const at = fields.find((field) => field.startsWith('worktree '))
        const branch = fields.find((field) => field.startsWith('branch refs/heads/'))
        if (!at) return []
        return [
          real(at.slice('worktree '.length)).then((folder) => ({
            path: folder,
            branch: branch?.slice('branch refs/heads/'.length) ?? '',
          })),
        ]
      }),
    )
    // The first is the repository itself.
    const [first, ...linked] = listed
    return { main: first?.path ?? repository, linked }
  }

  /** Where this app puts the repository's worktrees, by path key. */
  private async rootsOf(repository: string): Promise<Set<string>> {
    const { platform, homeDir } = this.deps
    const chosen = this.deps.root()
    const { beside, fallback } = defaultWorktreeRoots(repository, homeDir, platform)
    const roots = await Promise.all([beside, fallback, ...(chosen ? [chosen] : [])].map(real))
    return new Set(roots.map((root) => pathKey(root, platform)))
  }

  private async fromGit(at: string): Promise<{ repository: string; record: WorktreeRecord }> {
    const linked = await this.deps.worktrees().resolveLinkedWorktree(at)
    if (linked.kind !== 'linked_worktree') throw notFound(t('session.noWorktree'))
    return {
      repository: linked.mainRepoPath,
      record: {
        path: linked.worktreePath,
        branch: linked.branch ?? '',
        base: linked.base,
        baseOid: linked.baseOid ?? linked.headOid ?? '',
      },
    }
  }
}

function isUnchanged(state: WorktreeInspection, record: WorktreeRecord): boolean {
  if (state.uncommitted > 0 || state.unsavedHead || state.unlisted || state.unreachable)
    return false
  if (!record.repositories?.length) return state.head === record.baseOid
  return record.repositories.every((entry) => {
    const part = state.repositories?.find((checked) => checked.path === entry.path)
    return part !== undefined && part.head === entry.baseOid
  })
}

/** When a commit was last made or checked out in the worktree. */
async function lastChange(folder: string): Promise<number | null> {
  try {
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(path.join(folder, '.git'), 'utf8'))?.[1]
    if (!pointer) return null
    const log = path.join(path.resolve(folder, pointer.trim()), 'logs', 'HEAD')
    return (await stat(log)).mtimeMs
  } catch {
    return null
  }
}

function real(folder: string): Promise<string> {
  return realpath(folder).catch(() => path.resolve(folder))
}

function isFolder(folder: string): Promise<boolean> {
  return stat(folder).then(
    (info) => info.isDirectory(),
    () => false,
  )
}
