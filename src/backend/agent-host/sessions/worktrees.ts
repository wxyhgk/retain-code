// The worktrees sessions run in: created, set up, checked, recovered and removed. A first message
// waits for the setup unless the project says not to, and a branch gets its name meanwhile.

import type { SessionSummary } from '@shared/agent-host'
import {
  isWorktreeUnreadable,
  type SessionWorktree,
  type WorktreeFailure,
  type WorktreeKeptRepository,
  type WorktreeSavedCommits,
} from '@shared/git'
import type { AgentId, UserContent } from '@shared/thread'
import { mkdir } from 'node:fs/promises'
import { pathKey } from '../../../common/node/paths'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { fallbackTitle } from '../small-model/session-titles'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { WorktreeBranchRemoval, WorktreeInspection } from '../worktrees/api'
import type { PrepareState, SetupLog, WorktreeManager } from '../worktrees/manager'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isFolder, isExternalWorktreeRecord, worktreeRepositories } from './worktree-records'

export class SessionWorktrees {
  /** Worktrees being prepared or whose preparation failed, by path key. */
  readonly preparing = new Map<string, Exclude<PrepareState, { state: 'ready' }>>()
  /** Worktrees whose folder was found gone, by path key, until they are made again. */
  readonly missingWorktrees = new Set<string>()

  /** Worktrees being deleted, by path key: a turn that needs one waits until it is settled. */
  readonly worktreeRemovals = new Map<string, Promise<void>>()

  /** Worktrees an automatic removal passed the check of and could not delete whole. */
  readonly partlyRemovedWorktrees = new Set<string>()

  readonly savedCommits = new Map<string, WorktreeSavedCommits[]>()

  /** What each session was already told about a worktree kept, by path and reason. */
  readonly keptWorktreesTold = new Map<string, Set<string>>()
  /** Repositories kept behind after a partial task-folder removal, by container path key. */
  readonly keptWorktrees = new Map<string, WorktreeKeptRepository[]>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'platform' | 'runsHeld' | 'scratch' | 'worktrees'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'interSession' | 'queue' | 'summaries' | 'worktreesUnit'
    >,
  ) {}

  /** Names the task's branch before it is saved or any step uses it. */
  async createTaskWorktree(
    projectPath: string,
    request: Parameters<WorktreeManager['create']>[1],
    first: { agentId: AgentId; options: Record<string, string | boolean> },
  ): Promise<WorktreeRecord> {
    const message: UserContent[] = [{ type: 'text', text: request.text }]
    const worktree = await this.parts.worktreesUnit.createWorktree(
      projectPath,
      { ...request, text: fallbackTitle(message) ?? '' },
      first,
      message,
    )
    await this.parts.worktreesUnit.finishBranchName(projectPath, worktree)
    return worktree
  }

  /** 判断会话是否属于无项目（Scratch）会话：优先读取持久化标记，同时兼容旧版按路径匹配。 */
  isScratchRecord(record: Pick<SessionRecord, 'projectPath' | 'scratch'>): boolean {
    return record.scratch === true || this.deps.scratch.contains(record.projectPath)
  }

  /** Whether the session belongs to an archived project. */
  isProjectArchived(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ): boolean {
    if (this.isScratchRecord(record)) return false
    return this.parts.summaries.owningProjectOf(record)?.archivedAt != null
  }

  /**
   * 用户发消息不会自动恢复已归档会话；默认仍拒绝已删分支工作树（保留重启恢复等自动路径的保护），
   * 仅在用户显式续聊且工作树元数据可读时允许进入发送并按需重建新工作树。
   */
  runsHeld(): boolean {
    return (this.deps.runsHeld?.() ?? null) !== null
  }

  refuseWhileHeld(): void {
    const reason = this.deps.runsHeld?.() ?? null
    if (reason !== null) throw new HostError('busy', reason)
  }

  /** Runs may start again: what waited in the queues meanwhile goes on. */
  runsReleased(): void {
    for (const live of [...this.core.live.values()]) {
      if (!this.parts.interSession.drainInterSessionSync(live)) this.parts.queue.drainQueue(live)
    }
  }

  refuseIfCannotSend(sessionId: string, options?: { allowRecoverGoneWorktree?: boolean }): void {
    const record = this.core.recordOf(sessionId)
    if (this.core.isArchived(record)) {
      throw new HostError('restricted', t('session.archived'), { archived: true })
    }
    if (this.isProjectArchived(record)) {
      throw new HostError('restricted', t('session.projectArchived'))
    }
    if (record.worktree?.removed === 'branch') {
      if (options?.allowRecoverGoneWorktree !== true || isWorktreeUnreadable(record.worktree)) {
        throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
      }
    }
  }

  // Worktrees.

  worktreeSummary(worktree: NonNullable<SessionRecord['worktree']>): SessionWorktree {
    const { path, cwd, branch, base, baseOid, repositories } = worktree
    const key = pathKey(path, this.deps.platform)
    const preparing = this.preparing.get(key)
    let state: SessionWorktree['state'] = 'ready'
    if (worktree.removed === 'branch') state = 'gone'
    else if (worktree.removed === 'worktree') state = 'removed'
    else if (preparing) state = preparing.state
    else if (worktree.pending) state = 'setup-failed'
    else if (this.missingWorktrees.has(key)) state = 'missing'
    const failure: WorktreeFailure | undefined =
      preparing?.state === 'setup-failed'
        ? preparing.failure
        : state === 'setup-failed'
          ? { stage: 'setup', exitCode: null, message: t('session.worktreeInterrupted') }
          : undefined
    const kept = this.keptWorktrees.get(key)
    const saved = this.savedCommits.get(key)
    return {
      path,
      ...(cwd !== undefined ? { cwd } : {}),
      branch,
      base,
      baseOid,
      ...(repositories && repositories.length > 0
        ? { repositories: repositories.map((entry) => ({ ...entry })) }
        : {}),
      ...(kept && kept.length > 0 ? { kept: kept.map((entry) => ({ ...entry })) } : {}),
      ...(saved ? { saved } : {}),
      state,
      ...(failure ? { failure } : {}),
      ...(worktree.externalWorktree ? { externalWorktree: true as const } : {}),
    }
  }

  /** Whether the session's first message, and what follows it, waits for its worktree. */
  waitsForWorktree(live: Live): boolean {
    const { worktree } = live.record
    if (!worktree || worktree.removed !== undefined) return false
    const key = pathKey(worktree.path, this.deps.platform)
    if (!this.preparing.has(key) && !worktree.pending) return false
    return this.deps.worktrees?.settings(live.record.projectPath).waitForSetup ?? true
  }

  /** 判断会话是否正等待工作树处于进行中的 setup 阶段（不含 setup-failed，避免失败后永久阻塞回收）。 */
  waitsForWorktreeSetup(live: Live): boolean {
    const { worktree } = live.record
    if (!worktree || worktree.removed !== undefined) return false
    const key = pathKey(worktree.path, this.deps.platform)
    if (this.preparing.get(key)?.state !== 'setup') return false
    return this.deps.worktrees?.settings(live.record.projectPath).waitForSetup ?? true
  }

  /**
   * 解析启动或恢复智能体会话所使用的工作目录：
   * - 工作树仅目录缺失而原分支仍在时，按原分支重建原目录；
   * - 工作树和分支均已删除时，默认拒绝（保护重启自动恢复、工具发送与子会话预热等路径）；
   *   仅在 `recoverGone: true`（用户主动发下一条消息）且元数据可读时，基于最新默认分支自动新建工作树并续接历史上下文。
   */
  async cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string> {
    const { worktree } = live.record
    if (!worktree) {
      if (
        this.isScratchRecord(live.record) &&
        this.deps.scratch.contains(live.record.projectPath) &&
        !(await isFolder(live.record.projectPath))
      ) {
        await mkdir(live.record.projectPath, { recursive: true, mode: 0o700 })
      }
      return live.record.projectPath
    }
    const removing = pathKey(worktree.path, this.deps.platform)
    await this.worktreeRemovals.get(removing)
    this.partlyRemovedWorktrees.delete(removing)
    if (worktree.removed === 'branch') {
      if (options?.recoverGone === true && !isWorktreeUnreadable(worktree)) {
        const fresh = await this.parts.worktreesUnit.recoverGoneWorktree(live, options.hintText)
        return fresh.cwd ?? fresh.path
      }
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const targetCwd = worktree.cwd ?? worktree.path
    const key = pathKey(worktree.path, this.deps.platform)
    const foldersExist =
      (await isFolder(worktree.path)) &&
      (targetCwd === worktree.path || (await isFolder(targetCwd)))
    const there =
      foldersExist &&
      (this.deps.worktrees?.isIntact ? await this.deps.worktrees.isIntact(worktree) : true)
    if (worktree.removed === undefined && there) {
      this.missingWorktrees.delete(key)
      return targetCwd
    }
    if (worktree.externalWorktree === true || live.record.externalWorktree === true) {
      this.missingWorktrees.add(key)
      throw new HostError('restricted', t('session.importCwdMissing', { path: targetCwd }), {
        worktreeGone: true,
        externalWorktree: true,
      })
    }
    const manager = this.deps.worktrees
    if (!manager) throw new HostError('restricted', t('session.worktreeGone'))
    try {
      await manager.recreate(live.record.projectPath, worktree)
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') {
        this.parts.worktreesUnit.markWorktree(worktree.path, (record) => {
          record.removed = 'branch'
        })
        if (options?.recoverGone === true && !isWorktreeUnreadable(worktree)) {
          const fresh = await this.parts.worktreesUnit.recoverGoneWorktree(live, options.hintText)
          return fresh.cwd ?? fresh.path
        }
        throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
      }
      throw error
    }
    this.missingWorktrees.delete(key)
    this.parts.worktreesUnit.markWorktree(worktree.path, (record) => {
      delete record.removed
    })
    return targetCwd
  }

  /** The sessions working in a worktree, by path, live or indexed. */
  worktreeUsers(path: string): SessionRecord[] {
    return this.parts.worktreesUnit.worktreeUsers(path)
  }

  /**
   * What removing the session's worktree would lose, and the other sessions that work in it and
   * are not archived, which keep it in use.
   */
  inspectWorktree(sessionId: string): Promise<WorktreeInspection & { others: string[] }> {
    return this.parts.worktreesUnit.inspectWorktree(sessionId)
  }

  /** Throws `restricted` if `sessionId` is an imported external worktree (never eligible for cleanup). */
  assertNotExternalWorktree(sessionId: string): void {
    this.parts.worktreesUnit.assertNotExternalWorktree(sessionId)
  }

  /**
   * Removes the session's worktree, and its branch when asked and safe, once its sessions' agents
   * have stopped. `expected` is what the user was shown: anything changed since stops it. With
   * `settled`, for a cleanup nobody was asked about, it goes only while that holds and git finds
   * nothing in it that would be lost, both asked again as the last thing before deleting.
   */
  removeWorktree(
    sessionId: string,
    branch: WorktreeBranchRemoval,
    expected: WorktreeInspection,
    reason?: string,
    settled?: () => boolean,
  ): Promise<SessionSummary> {
    return this.parts.worktreesUnit.removeWorktree(sessionId, branch, expected, reason, settled)
  }

  /**
   * Adds another project repository to a running session's task-folder worktree on the same branch,
   * updates all sessions sharing that worktree, and returns the refreshed summary.
   */
  addWorktreeRepository(
    sessionId: string,
    repositoryPath: string,
    base?: string,
  ): Promise<SessionWorktree> {
    return this.parts.worktreesUnit.addWorktreeRepository(sessionId, repositoryPath, base)
  }

  /** Runs a failed or interrupted preparation again. */
  retryWorktreeSetup(sessionId: string): void {
    const record = this.core.recordOf(sessionId)
    const { worktree } = record
    if (!worktree || worktree.removed !== undefined) throw notFound(t('session.noWorktree'))
    if (isExternalWorktreeRecord(record)) {
      throw new HostError('restricted', t('session.externalWorktreeProtected'))
    }
    if (this.deps.worktrees?.isPreparing(worktree.path)) return
    this.parts.worktreesUnit.prepareWorktree(record.projectPath, worktree)
  }

  /** Goes on without the setup command: what waited for it is sent now. */
  skipWorktreeSetup(sessionId: string): void {
    const record = this.core.recordOf(sessionId)
    const { worktree } = record
    if (!worktree || worktree.removed !== undefined) throw notFound(t('session.noWorktree'))
    if (isExternalWorktreeRecord(record)) {
      throw new HostError('restricted', t('session.externalWorktreeProtected'))
    }
    this.deps.worktrees?.stop(worktree.path)
    this.parts.worktreesUnit.afterBranchName(record.projectPath, worktree.path, () => {
      this.preparing.delete(pathKey(worktree.path, this.deps.platform))
      this.parts.worktreesUnit.markWorktree(worktree.path, (item) => {
        delete item.pending
      })
      this.parts.worktreesUnit.releaseWorktreeWaiters(worktree.path)
    })
  }

  /** The setup command's output in the session's worktree, whole or from an offset. */
  worktreeSetupLog(sessionId: string, from?: number): SetupLog {
    const { worktree } = this.core.recordOf(sessionId)
    const log =
      worktree && worktree.path !== '' && worktree.removed === undefined
        ? this.deps.worktrees?.setupLog(worktree.path, from)
        : undefined
    return log ?? { log: '', start: 0, end: 0 }
  }

  /** Marks worktrees whose folders are gone, so their sessions say so; run at load. */
  async checkWorktrees(): Promise<void> {
    const seen = new Set<string>()
    void this.deps.worktrees?.sweepSaved?.(worktreeRepositories(this.core.allRecords()))
    for (const record of this.core.allRecords()) {
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      const key = pathKey(worktree.path, this.deps.platform)
      if (seen.has(key)) continue
      seen.add(key)
      if (await isFolder(worktree.path)) continue
      this.missingWorktrees.add(key)
      if (!isExternalWorktreeRecord(record)) {
        await this.deps.worktrees?.prune(record.projectPath, worktree).catch(() => {})
      }
      for (const user of this.parts.worktreesUnit.worktreeUsers(worktree.path))
        this.core.touch(user.id)
    }
  }
}
