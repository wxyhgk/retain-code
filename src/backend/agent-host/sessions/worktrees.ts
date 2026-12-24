// The worktrees sessions run in: created, set up, checked, recovered and removed. A first message
// waits for the setup unless the project says not to, and a branch gets its name meanwhile.

import type { SessionSummary } from '@shared/agent-host'
import {
  isWorktreeUnreadable,
  type SessionWorktree,
  type WorktreeFailure,
  type WorktreeKeptRepository,
} from '@shared/git'
import type { AgentId, SessionProviderView, UserContent } from '@shared/thread'
import { mkdir } from 'node:fs/promises'
import { pathKey, samePath } from '../../../common/node/paths'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { HiddenLightExecutionError, HiddenLightTargetError } from '../small-model/light-model'
import { logText } from '../localized-error'
import { fallbackTitle, titleMessageText, writeBranchSlug } from '../small-model/session-titles'
import { newTurnScope } from '../session-updates'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { WorktreeBranchRemoval, WorktreeInspection } from '../worktrees/api'
import type { PrepareState, SetupLog, WorktreeManager } from '../worktrees/manager'
import { BranchNaming } from '../worktrees/naming'
import { RECOVERED_CARRY_ID } from './carry'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { canSend, cloneWorktreeRecord, isFolder } from './records'
import { removedWhileStarting } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionWorktrees {
  /** Worktrees being prepared or whose preparation failed, by path key. */
  private readonly preparing = new Map<string, Exclude<PrepareState, { state: 'ready' }>>()
  /** Worktrees whose folder was found gone, by path key, until they are made again. */
  private readonly missingWorktrees = new Set<string>()
  /** Repositories kept behind after a partial task-folder removal, by container path key. */
  private readonly keptWorktrees = new Map<string, WorktreeKeptRepository[]>()
  /**
   * New worktrees whose branch name their agent is writing, by path key, until it is settled, with
   * the template's other values they were made with.
   */
  private readonly branchNames = new Map<
    string,
    { naming: BranchNaming; values: { type?: string; issue?: string } }
  >()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'diagnostics'
      | 'options'
      | 'platform'
      | 'projects'
      | 'reportsDir'
      | 'scratch'
      | 'settings'
      | 'worktrees'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'create'
      | 'lightTasks'
      | 'prepared'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'release'
      | 'removal'
      | 'summaries'
      | 'switching'
    >,
  ) {}

  /** Names the task's branch before it is saved or any step uses it. */
  async createTaskWorktree(
    projectPath: string,
    request: Parameters<WorktreeManager['create']>[1],
    first: { agentId: AgentId; options: Record<string, string | boolean> },
  ): Promise<WorktreeRecord> {
    const message: UserContent[] = [{ type: 'text', text: request.text }]
    const worktree = await this.createWorktree(
      projectPath,
      { ...request, text: fallbackTitle(message) ?? '' },
      first,
      message,
    )
    await this.finishBranchName(projectPath, worktree)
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
    const { projectPath } = record
    if (this.isScratchRecord(record)) return false
    const { projects, platform } = this.deps
    if (typeof projects.find === 'function') {
      const owner =
        projects.find(projectPath) ??
        (record.projectOwner !== undefined ? projects.findPrimary(record.projectOwner) : undefined)
      return owner?.archivedAt != null
    }
    const owner = projects
      .list()
      .find(
        (project) =>
          samePath(project.path, projectPath, platform) ||
          (project.folders?.some((folder) => samePath(folder, projectPath, platform)) ?? false) ||
          (record.projectOwner !== undefined &&
            samePath(project.path, record.projectOwner, platform)),
      )
    return owner?.archivedAt != null
  }

  /**
   * 用户发消息不会自动恢复已归档会话；默认仍拒绝已删分支工作树（保留重启恢复等自动路径的保护），
   * 仅在用户显式续聊且工作树元数据可读时允许进入发送并按需重建新工作树。
   */
  refuseIfCannotSend(sessionId: string, options?: { allowRecoverGoneWorktree?: boolean }): void {
    const record = this.core.recordOf(sessionId)
    if (this.core.isArchived(record)) throw new HostError('restricted', t('session.archived'))
    if (this.isProjectArchived(record)) {
      throw new HostError('restricted', t('session.projectArchived'))
    }
    if (record.worktree?.removed === 'branch') {
      if (options?.allowRecoverGoneWorktree !== true || isWorktreeUnreadable(record.worktree)) {
        throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
      }
    }
  }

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
      state,
      ...(failure ? { failure } : {}),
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
    if (worktree.removed === 'branch') {
      if (options?.recoverGone === true && !isWorktreeUnreadable(worktree)) {
        const fresh = await this.recoverGoneWorktree(live, options.hintText)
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
    const manager = this.deps.worktrees
    if (!manager) throw new HostError('restricted', t('session.worktreeGone'))
    try {
      await manager.recreate(live.record.projectPath, worktree)
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') {
        this.markWorktree(worktree.path, (record) => {
          record.removed = 'branch'
        })
        if (options?.recoverGone === true && !isWorktreeUnreadable(worktree)) {
          const fresh = await this.recoverGoneWorktree(live, options.hintText)
          return fresh.cwd ?? fresh.path
        }
        throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
      }
      throw error
    }
    this.missingWorktrees.delete(key)
    this.markWorktree(worktree.path, (record) => {
      delete record.removed
    })
    return targetCwd
  }

  /**
   * 为工作树与分支均已删除的会话基于最新默认分支自动新建工作树，并重置底层会话 ID、
   * 通过 `RECOVERED_CARRY_ID` 携带既有历史上下文，避免原分支清理后会话永久锁死。
   */
  private async recoverGoneWorktree(live: Live, hintText?: string): Promise<WorktreeRecord> {
    const { record } = live
    const previous = record.worktree
    if (!previous || isWorktreeUnreadable(previous)) {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const manager = this.deps.worktrees
    if (!manager) {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const text =
      (hintText && hintText.trim() !== '' ? hintText : null) ??
      record.customTitle ??
      live.thread.session.title ??
      record.title ??
      ''
    const isTaskFolder = Boolean(previous.repositories && previous.repositories.length > 0)
    // 省略 base，让 Git 层为单仓或多仓中的每个子仓解析各自的最新默认分支基线。
    const request: Parameters<WorktreeManager['create']>[1] = isTaskFolder
      ? {
          repositories: previous.repositories!.map((entry) => entry.repo),
          ...(record.projectOwner ? { projectRoot: record.projectOwner } : {}),
          text,
        }
      : {
          singleRepository: true,
          text,
        }
    const fresh = await manager.create(record.projectPath, request)
    if (live.closing || this.core.live.get(live.id) !== live) {
      if (!this.core.has(live.id)) {
        void this.discardWorktree(record.projectPath, fresh)
      }
      throw removedWhileStarting()
    }
    if (typeof manager.copyLocalFiles === 'function') {
      await manager.copyLocalFiles(record.projectPath, fresh)
    }
    if (live.closing || this.core.live.get(live.id) !== live) {
      if (!this.core.has(live.id)) {
        void this.discardWorktree(record.projectPath, fresh)
      }
      throw removedWhileStarting()
    }

    if (live.connection) {
      await this.parts.switching.letGo(live)
    }
    const oldPath = previous.path
    const oldKey = pathKey(oldPath, this.deps.platform)

    record.worktree = fresh
    record.branch = fresh.branch
    record.acpSessionId = ''
    delete record.noForkRewind
    live.scope = newTurnScope()
    this.parts.promptPrefixes.clearPromptPrefix(record)
    delete record.systemPromptSentTo
    delete record.memorySentTo
    delete record.memorySentAt
    delete record.branchLeafId
    delete record.outside
    delete record.outsideTail

    // 仅当旧路径已无其他会话引用时再清理其缓存状态，避免影响曾共享该工作树的其他会话。
    if (this.worktreeUsers(oldPath).length === 0) {
      this.missingWorktrees.delete(oldKey)
      this.keptWorktrees.delete(oldKey)
      this.preparing.delete(oldKey)
    }

    const currentEntryId = live.turn?.entryId ?? null
    const hasPriorHistory =
      live.windowFrom > 0 ||
      live.thread.order.some((id) => {
        if (id === currentEntryId) return false
        const entry = live.thread.byId[id]
        return entry?.kind === 'user' || entry?.kind === 'agent'
      })
    if (record.carry) {
      record.carry = { ...record.carry, fromTurn: 1 }
    } else if (hasPriorHistory) {
      record.carry = { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
    }

    this.core.update(live, {
      acpSessionId: null,
      ...(live.thread.session.noForkRewind ? { noForkRewind: false } : {}),
    })
    this.core.save(live)
    this.core.touch(live.id)
    this.deps.diagnostics.log(
      'info',
      `Recreated gone worktree for session ${live.id} on latest default base (branch=${fresh.branch}, base=${fresh.base}, path=${fresh.path})`,
    )
    return fresh
  }

  /** A new worktree for a fork of a session in one, cut from the source's branch; null to share. */
  async forkWorktree(source: SessionRecord, mode: 'new' | 'same'): Promise<WorktreeRecord | null> {
    const { worktree } = source
    if (!worktree || mode === 'same') return null
    if (worktree.removed === 'branch') throw new HostError('restricted', t('session.worktreeGone'))
    const manager = this.deps.worktrees
    if (!manager) throw new HostError('restricted', t('session.worktreeGone'))
    return manager.create(source.projectPath, {
      base: `refs/heads/${worktree.branch}`,
      ...(worktree.repositories && worktree.repositories.length > 0
        ? { repositories: worktree.repositories.map((entry) => entry.repo) }
        : {}),
      text: source.customTitle ?? source.title ?? '',
    })
  }

  /** Removes a worktree made for a session that never came to be, when nothing is in it yet. */
  async discardWorktree(projectPath: string, worktree: WorktreeRecord): Promise<void> {
    const manager = this.deps.worktrees
    if (!manager) return
    try {
      const state = await manager.inspect(projectPath, worktree)
      if (state.uncommitted > 0) return
      if (worktree.repositories && worktree.repositories.length > 0) {
        const byPath = new Map(
          (state.repositories ?? []).map((entry) => [
            pathKey(entry.path, this.deps.platform),
            entry,
          ]),
        )
        const untouched = worktree.repositories.every((entry) => {
          const item = byPath.get(pathKey(entry.path, this.deps.platform))
          return item !== undefined && item.uncommitted === 0 && item.head === entry.baseOid
        })
        if (!untouched) return
      } else if (state.head !== worktree.baseOid) {
        return
      }
      await manager.remove(projectPath, worktree, { branch: 'delete', expected: state })
      this.deps.diagnostics.log(
        'info',
        `Removed unused worktree (branch=${worktree.branch}, path=${worktree.path}, reason=discard-unused)`,
      )
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not remove the unused worktree ${worktree.path}: ${(error as Error).message}`,
      )
    }
  }

  /** Changes every session record that names the worktree, then saves and announces them. */
  private markWorktree(
    path: string,
    change: (worktree: NonNullable<SessionRecord['worktree']>) => void,
  ): void {
    const key = pathKey(path, this.deps.platform)
    const changed = new Set<string>()
    for (const record of this.core.allRecords()) {
      if (record.worktree && pathKey(record.worktree.path, this.deps.platform) === key) {
        change(record.worktree)
        changed.add(record.id)
      }
    }
    for (const id of changed) {
      const live = this.core.live.get(id)
      if (live) this.core.persist(live)
      else this.core.saveIndex(id)
      this.core.touch(id)
    }
  }

  /** The sessions working in a worktree, by path, live or indexed. */
  worktreeUsers(path: string): SessionRecord[] {
    const key = pathKey(path, this.deps.platform)
    const seen = new Set<string>()
    const out: SessionRecord[] = []
    for (const record of this.core.allRecords()) {
      if (seen.has(record.id) || !record.worktree) continue
      seen.add(record.id)
      if (pathKey(record.worktree.path, this.deps.platform) === key) out.push(record)
    }
    return out
  }

  /**
   * Copies the project's local files into the worktree and runs its setup command, then sends the
   * first messages that waited for it. Failure leaves them waiting for a retry or a skip.
   */
  prepareWorktree(projectPath: string, worktree: NonNullable<SessionRecord['worktree']>): void {
    const manager = this.deps.worktrees
    if (!manager) return
    const key = pathKey(worktree.path, this.deps.platform)
    // 在异步回调触发前先同步标记 setup 状态，消除建树到首条消息挂起之间的竞态窗口。
    this.preparing.set(key, { state: 'setup' })
    this.markWorktree(worktree.path, (record) => {
      record.pending = true
    })
    const handleSetupFailed = (state: Extract<PrepareState, { state: 'setup-failed' }>): void => {
      this.preparing.set(key, state)
      for (const record of this.worktreeUsers(worktree.path)) {
        const live = this.core.live.get(record.id)
        if (live) {
          // 工作树初始化失败后清理 heldFirst 占位并刷新空闲释放，避免内存高压下永久滞留。
          live.heldFirst = null
          this.parts.release.refreshRelease(live)
        }
        this.core.touch(record.id)
      }
    }
    void Promise.resolve(
      manager.prepare(projectPath, worktree, (next) => {
        if (next.state === 'ready') {
          this.afterBranchName(projectPath, worktree.path, () => {
            this.preparing.delete(key)
            this.markWorktree(worktree.path, (record) => {
              delete record.pending
            })
            this.releaseWorktreeWaiters(worktree.path)
          })
          return
        }
        if (next.state === 'setup-failed') {
          handleSetupFailed(next)
          return
        }
        this.preparing.set(key, next)
        for (const record of this.worktreeUsers(worktree.path)) this.core.touch(record.id)
      }),
    ).catch((error: unknown) => {
      if (this.preparing.get(key)?.state !== 'setup') return
      handleSetupFailed({
        state: 'setup-failed',
        failure: {
          stage: 'setup',
          exitCode: null,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    })
  }

  /**
   * Allocates an isolated worktree cut from the repository's default branch for a write-capable
   * Bot work session or Bot routine run; returns undefined when worktrees are unavailable or the
   * folder has no committed Git repository.
   */
  async createBotWorktree(
    projectPath: string,
    text: string,
    repositories?: string[],
  ): Promise<WorktreeRecord | undefined> {
    const manager = this.deps.worktrees
    if (!manager || this.deps.scratch.contains(projectPath)) return undefined
    const request = {
      text,
      ...(repositories && repositories.length > 0 ? { repositories } : {}),
    }
    const worktree =
      typeof manager.createDefault === 'function'
        ? await manager.createDefault(projectPath, request)
        : await manager.create(projectPath, request)
    return worktree ?? undefined
  }

  /** Creates a worktree and starts writing its branch name while the caller gets it ready. */
  async createWorktree(
    projectPath: string,
    request: Parameters<WorktreeManager['create']>[1],
    first: {
      agentId: AgentId
      options?: Record<string, string | boolean>
      provider?: SessionProviderView | null
    },
    message: UserContent[] | null,
  ): Promise<WorktreeRecord> {
    const manager = this.deps.worktrees
    if (!manager) throw invalidParams(t('session.worktreeNeedsRepo'))
    const worktree = await manager.create(projectPath, request)
    if (
      message &&
      !request.branch?.trim() &&
      this.deps.settings().sessionTitles &&
      manager.settings(projectPath).waitForSetup &&
      titleMessageText(message).trim() !== ''
    ) {
      const resolvedProvider = this.parts.providers.resolveInitialProvider(
        first.agentId,
        first.provider,
        first.options,
      )
      const naming = new BranchNaming(
        this.writeBranchSlug(
          first.agentId,
          this.startModel(first.agentId, first.options ?? {}),
          message,
          resolvedProvider.provider,
        ),
      )
      const { type, issue } = request
      this.branchNames.set(pathKey(worktree.path, this.deps.platform), {
        naming,
        values: {
          ...(type === undefined ? {} : { type }),
          ...(issue === undefined ? {} : { issue }),
        },
      })
    }
    return worktree
  }

  /** The slug the lightweight model's hidden session writes for a branch, or null when it writes none. */
  private async writeBranchSlug(
    preferredAgentId: AgentId,
    preferredModel: string | null,
    message: UserContent[],
    preferredProvider?: SessionProviderView | null,
  ): Promise<string | null> {
    try {
      const { value } = await this.parts.lightTasks.runLightTask({
        preferredAgentId,
        preferredModel,
        preferredProvider: preferredProvider ?? null,
        run: async (runtime, target, providerLaunch) => {
          await mkdir(this.deps.reportsDir, { recursive: true })
          return writeBranchSlug(runtime, {
            dir: this.deps.reportsDir,
            model: target.model,
            message,
            log: (line) => this.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        this.deps.diagnostics.log('warn', `Could not name a branch: ${error.kind}`)
        return null
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : preferredAgentId
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(failedId)}: could not name a branch: ${logText(cause)}`,
      )
      return null
    }
  }

  /** The model a new session of the agent starts on with New session's picks, as cached. */
  private startModel(agentId: AgentId, picks: Record<string, string | boolean>): string | null {
    const cached = this.deps.options?.get(agentId)
    const option = cached?.config.find((o) => o.category === 'model' && o.type === 'select')
    if (!cached || !option) return null
    const value = picks[option.id] ?? cached.remembered[option.id] ?? option.value
    return typeof value === 'string' ? value : null
  }

  /**
   * Runs `release`, which sends what waited for the worktree, once its branch has the name its
   * agent wrote or keeps its own: at once when no name is being written.
   */
  private afterBranchName(projectPath: string, path: string, release: () => void): void {
    const worktree = this.branchNames.has(pathKey(path, this.deps.platform))
      ? this.worktreeUsers(path)[0]?.worktree
      : undefined
    if (!worktree) {
      release()
      return
    }
    void this.finishBranchName(projectPath, worktree).then(release)
  }

  private async finishBranchName(projectPath: string, worktree: WorktreeRecord): Promise<void> {
    const key = pathKey(worktree.path, this.deps.platform)
    const entry = this.branchNames.get(key)
    if (!entry) return
    await entry.naming.settle((slug) =>
      this.renameBranch(projectPath, worktree, { ...entry.values, slug }),
    )
    if (this.branchNames.get(key) === entry) this.branchNames.delete(key)
  }

  /** Names the worktree's branch from the slug, for every session in it; never rejects. */
  private async renameBranch(
    projectPath: string,
    worktree: WorktreeRecord,
    values: { slug: string; type?: string; issue?: string },
  ): Promise<void> {
    const manager = this.deps.worktrees
    if (!manager || worktree.removed !== undefined) return
    const { path } = worktree
    try {
      const branch = await manager.renameBranch(projectPath, { ...worktree }, values)
      if (branch === null) return
      worktree.branch = branch
      this.markWorktree(path, (record) => {
        record.branch = branch
      })
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not rename the branch of the worktree ${path}: ${(error as Error).message}`,
      )
    }
  }

  dropBranchName(path: string): void {
    const key = pathKey(path, this.deps.platform)
    this.branchNames.get(key)?.naming.drop()
    this.branchNames.delete(key)
  }

  /** Sends what waited for the worktree: each session's first message, then its queue. */
  private releaseWorktreeWaiters(path: string): void {
    for (const record of this.worktreeUsers(path)) {
      const live = this.core.live.get(record.id)
      if (!live) continue
      const first = live.heldFirst
      live.heldFirst = null
      if (first && !live.startSignal?.aborted && canSend(live.thread.session.status)) {
        this.parts.prompts.startFirst(live, first)
      } else {
        if (first && !live.startSignal?.aborted) this.parts.create.holdPendingFirst(live, first)
        this.parts.queue.drainQueue(live)
        this.parts.release.refreshRelease(live)
      }
      this.core.touch(live.id)
    }
  }

  /**
   * What removing the session's worktree would lose, and the other sessions that work in it and
   * are not archived, which keep it in use.
   */
  async inspectWorktree(sessionId: string): Promise<WorktreeInspection & { others: string[] }> {
    const record = this.core.recordOf(sessionId)
    const { worktree } = record
    const manager = this.deps.worktrees
    if (!worktree || worktree.path === '' || !manager) {
      throw notFound(t('session.noWorktree'))
    }
    const state = await manager.inspect(record.projectPath, worktree)
    const others = this.worktreeUsers(worktree.path)
      .filter(
        (user) =>
          user.id !== sessionId &&
          user.origin !== 'subagent' &&
          !this.core.live.get(user.id)?.prepared &&
          !this.core.isArchived(user),
      )
      .filter((user) => this.topOf(user).id !== this.topOf(record).id)
      .map((user) => user.id)
    return { ...state, others }
  }

  /**
   * Removes the session's worktree, and its branch when asked and safe, once its sessions' agents
   * have stopped. `expected` is what the user was shown: anything changed since stops it.
   */
  async removeWorktree(
    sessionId: string,
    branch: WorktreeBranchRemoval,
    expected: WorktreeInspection,
    reason = 'manual',
  ): Promise<SessionSummary> {
    const record = this.core.recordOf(sessionId)
    const { worktree } = record
    const manager = this.deps.worktrees
    if (!worktree || worktree.path === '' || worktree.removed !== undefined || !manager) {
      throw notFound(t('session.noWorktreeToRemove'))
    }
    const users = this.worktreeUsers(worktree.path)
    const preparedUsers: Live[] = []
    const liveUsers: SessionRecord[] = []
    const closedUsers: SessionRecord[] = []
    for (const user of users) {
      const live = this.core.live.get(user.id)
      if (!live) {
        if (user.origin !== 'subagent' && user.acpSessionId) closedUsers.push(user)
        continue
      }
      if (live.prepared) preparedUsers.push(live)
      else liveUsers.push(user)
    }
    await Promise.all(preparedUsers.map((live) => this.parts.prepared.dropPrepared(live)))
    await this.parts.removal.closeAll(liveUsers, true)
    // 先前已关闭的会话（或此前 closeSession 失败的会话）仍可能在共享后台进程持有工作树目录句柄；
    // 定向补发 closeSession 释放资源，绝不停止共享后台进程或影响其他项目会话。
    await this.releaseClosedWorktreeSessions(closedUsers)
    manager.stop(worktree.path)
    this.dropBranchName(worktree.path)
    const result = await manager.remove(record.projectPath, worktree, { branch, expected })
    this.deps.diagnostics.log(
      'info',
      `Removed worktree for session ${sessionId} (branch=${worktree.branch}, path=${worktree.path}, mode=${branch}, branchDeleted=${result.branchDeleted}, reason=${reason})`,
    )
    const key = pathKey(worktree.path, this.deps.platform)
    this.preparing.delete(key)
    this.missingWorktrees.delete(key)
    if (result.kept && result.kept.length > 0) {
      const keptKeys = new Set(result.kept.map((entry) => pathKey(entry.path, this.deps.platform)))
      this.keptWorktrees.set(key, result.kept)
      this.markWorktree(worktree.path, (item) => {
        if (item.repositories) {
          item.repositories = item.repositories.filter((entry) =>
            keptKeys.has(pathKey(entry.path, this.deps.platform)),
          )
        }
        delete item.pending
      })
    } else {
      this.keptWorktrees.delete(key)
      this.markWorktree(worktree.path, (item) => {
        item.removed = result.branchDeleted ? 'branch' : 'worktree'
        delete item.pending
      })
    }
    return this.parts.summaries.summary(sessionId)
  }

  /**
   * 对工作树下已处于 closed 状态的关联会话定向补发一次 `closeSession`（仅当对应 Agent 的
   * 共享连接仍在运行且支持 `closeSession` 时），释放可能遗留的目录句柄且不影响其他会话。
   */
  private async releaseClosedWorktreeSessions(
    closedUsers: readonly SessionRecord[],
  ): Promise<void> {
    if (closedUsers.length === 0) return
    const seen = new Set<string>()
    const tasks: Promise<void>[] = []
    for (const user of closedUsers) {
      if (!user.acpSessionId) continue
      const dedupeKey = `${user.agentId}\0${user.acpSessionId}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const runtime = this.deps.agents.runtime(user.agentId)
      if (!runtime?.init.capabilities.closeSession) continue
      tasks.push(
        runtime.connection.closeSession(user.acpSessionId).catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `worktree closeSession retry failed for ${user.id}: ${(error as Error).message}`,
          )
        }),
      )
    }
    if (tasks.length > 0) await Promise.all(tasks)
  }

  /**
   * Adds another project repository to a running session's task-folder worktree on the same branch,
   * updates all sessions sharing that worktree, and returns the refreshed summary.
   */
  async addWorktreeRepository(
    sessionId: string,
    repositoryPath: string,
    base?: string,
  ): Promise<SessionWorktree> {
    const record = this.core.recordOf(sessionId)
    const { worktree } = record
    const manager = this.deps.worktrees
    if (!worktree || worktree.path === '' || worktree.removed !== undefined || !manager) {
      throw notFound(t('session.noWorktree'))
    }
    if (!worktree.repositories || worktree.repositories.length === 0) {
      throw invalidParams(t('worktree.notTaskFolder'))
    }
    const repoCanonical = await this.deps.projects.resolveDirectory(repositoryPath)
    const existing = worktree.repositories.find((entry) =>
      samePath(entry.repo, repoCanonical, this.deps.platform),
    )
    if (existing) return this.worktreeSummary(worktree)

    const owner =
      this.deps.projects.find(record.projectOwner ?? record.projectPath) ??
      (await this.deps.projects.matchRepository(record.projectPath))
    if (!owner) throw notFound(t('project.noProject', { path: record.projectPath }))
    const projectRepos = await this.deps.projects.repositoriesOf(owner)
    const allowed = projectRepos.some(
      (entry) =>
        entry.git &&
        entry.missing !== true &&
        samePath(entry.path, repoCanonical, this.deps.platform),
    )
    if (!allowed) {
      throw invalidParams(t('worktree.repoNotInProject', { path: repositoryPath }))
    }

    const added = await manager.addRepository(
      owner.path,
      record.projectPath,
      cloneWorktreeRecord(worktree),
      repoCanonical,
      base,
    )
    this.keptWorktrees.delete(pathKey(worktree.path, this.deps.platform))
    this.markWorktree(worktree.path, (item) => {
      const list = item.repositories ?? []
      if (!list.some((entry) => samePath(entry.repo, added.repo, this.deps.platform))) {
        item.repositories = [...list, { ...added }]
      }
    })
    return this.worktreeSummary(this.core.recordOf(sessionId).worktree!)
  }

  /** The top-level session of a sub-session's tree. */
  private topOf(record: SessionRecord): SessionRecord {
    let top = record
    while (top.parentId !== null) {
      const parent = this.core.live.get(top.parentId)?.record ?? this.core.records.get(top.parentId)
      if (!parent) break
      top = parent
    }
    return top
  }

  /** Runs a failed or interrupted preparation again. */
  retryWorktreeSetup(sessionId: string): void {
    const record = this.core.recordOf(sessionId)
    const { worktree } = record
    if (!worktree || worktree.removed !== undefined) throw notFound(t('session.noWorktree'))
    if (this.deps.worktrees?.isPreparing(worktree.path)) return
    this.prepareWorktree(record.projectPath, worktree)
  }

  /** Goes on without the setup command: what waited for it is sent now. */
  skipWorktreeSetup(sessionId: string): void {
    const record = this.core.recordOf(sessionId)
    const { worktree } = record
    if (!worktree || worktree.removed !== undefined) throw notFound(t('session.noWorktree'))
    this.deps.worktrees?.stop(worktree.path)
    this.afterBranchName(record.projectPath, worktree.path, () => {
      this.preparing.delete(pathKey(worktree.path, this.deps.platform))
      this.markWorktree(worktree.path, (item) => {
        delete item.pending
      })
      this.releaseWorktreeWaiters(worktree.path)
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
    for (const record of this.core.allRecords()) {
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      const key = pathKey(worktree.path, this.deps.platform)
      if (seen.has(key)) continue
      seen.add(key)
      if (await isFolder(worktree.path)) continue
      this.missingWorktrees.add(key)
      await this.deps.worktrees?.prune(record.projectPath, worktree).catch(() => {})
      for (const user of this.worktreeUsers(worktree.path)) this.core.touch(user.id)
    }
  }
}
