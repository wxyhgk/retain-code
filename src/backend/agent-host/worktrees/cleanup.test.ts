import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { createExec } from '../git/exec'
import type { SessionsWorktree } from '../sessions/worktree-folders'
import type { WorktreeRecord } from '../storage'
import { WorktreeCleanup, type TaskWorktree, type WorktreeCleanupDeps } from './cleanup'
import { createWorktreeGit } from './git'

const PLATFORM = process.platform as Platform
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()

const isThere = (target: string): Promise<boolean> =>
  stat(target).then(
    () => true,
    () => false,
  )

describe('WorktreeCleanup', () => {
  const exec = createExec(() => ENV).exec
  let dir: string
  let project: string
  let ours: string
  let theirs: string
  let sessions: SessionsWorktree[]
  let tasks: TaskWorktree[]
  let projects: string[]
  const removeSession = vi.fn<WorktreeCleanupDeps['sessions']['remove']>()
  let cleanup: WorktreeCleanup

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-cleanup-')))
    project = path.join(dir, 'app')
    await mkdir(project)
    git(project, 'init', '-q', '-b', 'main')
    await writeFile(path.join(project, 'a.txt'), 'a')
    git(project, 'add', '.')
    git(project, 'commit', '-q', '-m', 'first')
    ours = path.join(dir, 'app-worktrees', 'left')
    theirs = path.join(dir, 'elsewhere', 'other')
    git(project, 'worktree', 'add', '-q', '-b', 'left', ours)
    git(project, 'worktree', 'add', '-q', '-b', 'other', theirs)
    sessions = []
    tasks = []
    projects = [project]
    removeSession.mockReset()
    const worktrees = createWorktreeGit({ exec, platform: PLATFORM, homeDir: dir })
    cleanup = new WorktreeCleanup({
      platform: PLATFORM,
      homeDir: dir,
      exec,
      root: () => null,
      projectFolders: () => projects,
      repositories: () => Promise.resolve([project]),
      sessions: {
        list: () => sessions,
        isUsed: (at) => sessions.some((entry) => entry.worktree.path === at),
        remove: removeSession,
      },
      tasks: {
        worktrees: () => tasks,
        inspectWorktree: (id) =>
          worktrees.inspect(project, tasks.find((task) => task.taskId === id)!.worktree),
        removeWorktree: () => Promise.reject(new Error('not asked')),
      },
      worktrees: () => worktrees,
    })
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  const record = (at: string, branch: string): WorktreeRecord => ({
    path: at,
    branch,
    base: 'main',
    baseOid: git(project, 'rev-parse', 'main'),
  })

  const session = (at: string, more: Partial<SessionsWorktree> = {}): SessionsWorktree => ({
    sessionId: 's1',
    projectPath: project,
    worktree: record(at, 'left'),
    sessions: [{ id: 's1', title: 'One', archived: false }],
    usedAt: 5,
    busy: false,
    bot: false,
    external: false,
    ...more,
  })

  const owners = async (): Promise<Record<string, string>> =>
    Object.fromEntries(
      (await cleanup.list()).map((folder) => [path.basename(folder.path), folder.owner]),
    )

  it('tells whose each worktree is and leaves the project itself out', async () => {
    expect(await owners()).toEqual({ left: 'none', other: 'other' })
    sessions = [session(ours)]
    expect(await owners()).toEqual({ left: 'session', other: 'other' })
    tasks = [
      {
        taskId: 't1',
        title: 'Task',
        lane: 'main',
        projectPath: project,
        worktree: record(ours, 'left'),
        running: true,
        updatedAt: 9,
      },
    ]
    expect((await cleanup.list())[0]).toMatchObject({
      owner: 'task',
      busy: true,
      usedAt: 9,
      sessions: [{ id: 's1' }],
    })
    // One opened as a project is somewhere the user works.
    sessions = []
    tasks = []
    projects = [project, ours]
    expect(await owners()).toEqual({ left: 'other', other: 'other' })
  })

  it('removes one nobody uses, with its branch when that is merged', async () => {
    const { state } = await cleanup.check(ours)
    expect(state).toMatchObject({ exists: true, uncommitted: 0, merged: true })
    expect(await cleanup.remove(ours, 'delete', state)).toEqual({ branchDeleted: true })
    expect(await isThere(ours)).toBe(false)
    expect(git(project, 'branch', '--list', 'left')).toBe('')
  })

  it('keeps a branch whose work is nowhere else', async () => {
    await writeFile(path.join(ours, 'b.txt'), 'b')
    git(ours, 'add', '.')
    git(ours, 'commit', '-q', '-m', 'work')
    const { state } = await cleanup.check(ours)
    expect(state).toMatchObject({ unpushed: 1, merged: false })
    expect(await cleanup.remove(ours, 'delete', state)).toMatchObject({ branchDeleted: false })
    expect(git(project, 'branch', '--list', 'left')).toContain('left')
  })

  it('keeps one that changed since the user looked', async () => {
    const { state } = await cleanup.check(ours)
    await writeFile(path.join(ours, 'new.txt'), 'new')
    await expect(cleanup.remove(ours, 'delete', state)).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(ours, 'new.txt'))).toBe(true)
  })

  it('never removes what is not its to remove', async () => {
    const { state } = await cleanup.check(theirs)
    await expect(cleanup.remove(theirs, 'keep', state)).rejects.toMatchObject({
      code: 'restricted',
    })
    for (const folder of [project, dir, path.join(ours, '..'), path.join(dir, 'nowhere')]) {
      await expect(cleanup.check(folder)).rejects.toMatchObject({ code: 'not_found' })
      await expect(cleanup.size(folder)).rejects.toMatchObject({ code: 'not_found' })
      await expect(cleanup.remove(folder, 'keep', state)).rejects.toMatchObject({
        code: 'not_found',
      })
    }
    expect(await isThere(theirs)).toBe(true)
    expect(await isThere(project)).toBe(true)
  })

  it('goes through the session, and not while one is at work or is of a Bot', async () => {
    sessions = [session(ours, { busy: true })]
    const { state, unchanged } = await cleanup.check(ours)
    expect(unchanged).toBe(true)
    await expect(cleanup.remove(ours, 'keep', state)).rejects.toMatchObject({ code: 'busy' })
    sessions = [session(ours, { bot: true })]
    await expect(cleanup.remove(ours, 'keep', state)).rejects.toMatchObject({ code: 'restricted' })
    sessions = [session(ours, { external: true })]
    await expect(cleanup.remove(ours, 'keep', state)).rejects.toMatchObject({ code: 'restricted' })
    expect(removeSession).not.toHaveBeenCalled()
    sessions = [session(ours)]
    removeSession.mockResolvedValue({ worktree: { state: 'gone' } } as SessionSummary)
    expect(await cleanup.remove(ours, 'delete', state)).toEqual({ branchDeleted: true })
    expect(removeSession).toHaveBeenCalledWith('s1', 'delete', state)
  })

  it('measures the folder', async () => {
    await writeFile(path.join(ours, 'big.bin'), Buffer.alloc(300_000, 1))
    const { bytes } = await cleanup.size(ours)
    expect(bytes).toBeGreaterThan(290_000)
    expect(bytes).toBeLessThan(1_000_000)
  })
})
