// Which project a folder belongs to, and which existing worktree a session starts in.

import { resolveHarnessCapabilities } from '@shared/harness-capabilities'
import { PRODUCT_NAME } from '@shared/product'
import { isInside, pathKey, samePath } from '../../../common/node/paths'
import type { AgentRuntime } from '../agents'
import { invalidParams } from '../errors'
import {
  resolveSessionWorkspace,
  sessionWorkspace,
  workspacePromptBlock,
  type SessionWorkspace,
} from '../lifecycle/session-workspace'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import { cloneWorktreeRecord, isWorktreeFolderAllowed } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

const WORKTREE_COMMIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

export class SessionProjects {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'platform' | 'projects' | 'scratch' | 'worktrees'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'worktrees'>,
  ) {}

  /**
   * The folders sessions work in outside the projects, live or indexed: scratch folders and
   * worktrees, so files, git and terminals may open there.
   */
  sessionFolders(): string[] {
    const { platform } = this.deps
    const folders = new Map<string, string>()
    const records = [
      ...this.core.records.values(),
      ...[...this.core.live.values()].filter((l) => !l.prepared).map((l) => l.record),
    ]
    for (const record of records) {
      const { projectPath, worktree } = record
      // Include every existing session's working directory (scratch folders as well as secondary
      // source folders that may have been removed from a project) so existing sessions stay usable.
      if (projectPath) folders.set(pathKey(projectPath, platform), projectPath)
      if (worktree && worktree.path !== '' && worktree.removed === undefined) {
        folders.set(pathKey(worktree.path, platform), worktree.path)
        if (worktree.cwd) folders.set(pathKey(worktree.cwd, platform), worktree.cwd)
        for (const repo of worktree.repositories ?? []) {
          folders.set(pathKey(repo.path, platform), repo.path)
        }
      }
    }
    return [...folders.values()]
  }

  /** Whether a canonical folder is the working directory of any indexed or live session. */
  isSessionProjectPath(canonical: string): boolean {
    const key = pathKey(canonical, this.deps.platform)
    for (const record of this.core.allRecords()) {
      if (record.projectPath && pathKey(record.projectPath, this.deps.platform) === key) {
        return true
      }
    }
    return false
  }

  /**
   * Collects the owning project's existing directories as a multi-directory snapshot for a new
   * local session. Returns undefined for scratch or single-directory projects.
   */
  async sessionFoldersOf(
    projectPath: string,
    projectOwner?: string,
  ): Promise<string[] | undefined> {
    if (this.deps.scratch.contains(projectPath)) return undefined
    const { projects, platform } = this.deps
    const ownerPath = projectOwner ?? projectPath
    const project =
      (typeof projects.findPrimary === 'function' ? projects.findPrimary(ownerPath) : undefined) ??
      (typeof projects.find === 'function' ? projects.find(projectPath) : undefined)
    if (!project) return undefined
    let candidates: string[]
    if (typeof projects.repositoriesOf === 'function') {
      const repos = await projects.repositoriesOf(project)
      candidates = repos.filter((repo) => !repo.missing).map((repo) => repo.path)
    } else if (typeof projects.foldersOf === 'function') {
      candidates = projects.foldersOf(project)
    } else {
      candidates = [project.path, ...(project.folders ?? [])]
    }
    const workspace = resolveSessionWorkspace({
      cwd: projectPath,
      folders: candidates,
      platform,
    })
    return workspace.folders.length > 1 ? workspace.folders : undefined
  }

  /**
   * Additional workspace roots passed to turn-undo for `record`: all session-authorized roots
   * outside `cwd`, plus nested project repositories under `cwd` for per-repo attribution.
   * Single-repository worktrees stay isolated to their own root (`[]`), while task-folder
   * worktrees expose only their linked repository worktrees without inheriting shared project roots.
   */
  async turnUndoAdditionalRoots(record: SessionRecord): Promise<string[]> {
    const { platform, projects } = this.deps
    const workspace = sessionWorkspace(record, platform)
    const roots: string[] = []
    const seen = new Set<string>([pathKey(workspace.cwd, platform)])
    const add = (folder: string): void => {
      if (!folder) return
      const key = pathKey(folder, platform)
      if (seen.has(key)) return
      seen.add(key)
      roots.push(folder)
    }
    for (const folder of workspace.folders) add(folder)
    if (record.worktree) return roots
    if (!this.parts.worktrees.isScratchRecord(record)) {
      const ownerPath = record.projectOwner ?? record.projectPath
      const project =
        (typeof projects.findPrimary === 'function'
          ? projects.findPrimary(ownerPath)
          : undefined) ??
        (typeof projects.find === 'function' ? projects.find(record.projectPath) : undefined)
      if (project && typeof projects.repositoriesOf === 'function') {
        const repos = await projects.repositoriesOf(project).catch(() => [])
        for (const repo of repos) {
          // Only include sub-repositories nested inside cwd automatically; external roots come
          // strictly from the session's captured `folders` snapshot.
          if (!repo.missing && isInside(repo.path, workspace.cwd, platform)) {
            add(repo.path)
          }
        }
      }
    }
    return roots
  }

  /** Whether the agent for `record` supports `additionalDirectories` at runtime. */
  private supportsAdditionalDirectories(
    record: Pick<SessionRecord, 'agentId'>,
    runtime: AgentRuntime | null | undefined,
  ): boolean {
    const resolved = resolveHarnessCapabilities(record.agentId, runtime?.init.capabilities ?? null)
    return resolved.find((item) => item.id === 'additionalDirectories')?.status === 'supported'
  }

  /** Multi-directory workspace prompt block for `record`, or null for single-folder sessions. */
  workspacePromptFor(
    record: Pick<SessionRecord, 'agentId' | 'projectPath' | 'folders' | 'worktree'>,
    runtime: AgentRuntime | null | undefined,
    workspace: SessionWorkspace = sessionWorkspace(record, this.deps.platform),
  ): string | null {
    return workspacePromptBlock({
      cwd: workspace.cwd,
      folders: workspace.folders,
      extraRoots: workspace.extraRoots,
      supportsAdditionalDirectories: this.supportsAdditionalDirectories(record, runtime),
      platform: this.deps.platform,
    })
  }

  /** Primary path of the project that owns `projectPath` when it is an additional source folder. */
  projectOwnerOf(projectPath: string): string | undefined {
    if (this.deps.scratch.contains(projectPath)) return undefined
    const { projects, platform } = this.deps
    const project =
      typeof projects.find === 'function'
        ? projects.find(projectPath)
        : projects
            .list()
            .find(
              (item) =>
                samePath(item.path, projectPath, platform) ||
                (item.folders?.some((folder) => samePath(folder, projectPath, platform)) ?? false),
            )
    if (!project || samePath(project.path, projectPath, platform)) return undefined
    return project.path
  }

  /** The project of the session worktree at `folder`, or null when no session works there. */
  worktreeProject(folder: string): string | null {
    const { platform } = this.deps
    const key = pathKey(folder, platform)
    for (const { projectPath, worktree } of this.core.allRecords()) {
      if (!worktree || worktree.path === '') continue
      if (pathKey(worktree.path, platform) === key) return projectPath
      if (worktree.cwd && pathKey(worktree.cwd, platform) === key) return projectPath
      if (worktree.repositories && worktree.repositories.length > 0) {
        if (isInside(folder, worktree.path, platform)) return projectPath
        if (
          worktree.repositories.some(
            (repo) => pathKey(repo.path, platform) === key || isInside(folder, repo.path, platform),
          )
        ) {
          return projectPath
        }
      }
    }
    return null
  }

  /** Finds a session's active task-folder worktree containing `canonical`, or null. */
  worktreeByFolder(canonical: string): { record: SessionRecord; worktree: WorktreeRecord } | null {
    const { platform } = this.deps
    const key = pathKey(canonical, platform)
    for (const record of this.core.allRecords()) {
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      if (!worktree.repositories || worktree.repositories.length === 0) continue
      if (
        pathKey(worktree.path, platform) === key ||
        (worktree.cwd !== undefined && pathKey(worktree.cwd, platform) === key) ||
        worktree.repositories.some((repo) => pathKey(repo.path, platform) === key) ||
        isInside(canonical, worktree.path, platform)
      ) {
        return { record, worktree }
      }
    }
    return null
  }

  /** 收集本机所有尚未移除且匹配 `canonicalTarget` 的会话 worktree 记录（按会话 ID 去重）。 */
  private findActiveWorktreeMatches(
    canonicalTarget: string,
  ): { record: SessionRecord; worktree: WorktreeRecord }[] {
    const { platform } = this.deps
    const key = pathKey(canonicalTarget, platform)
    const seen = new Set<string>()
    const matches: { record: SessionRecord; worktree: WorktreeRecord }[] = []
    for (const record of this.core.allRecords()) {
      if (seen.has(record.id)) continue
      seen.add(record.id)
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      const isTaskFolder = Boolean(worktree.repositories && worktree.repositories.length > 0)
      const matched =
        pathKey(worktree.path, platform) === key ||
        (worktree.cwd !== undefined && pathKey(worktree.cwd, platform) === key) ||
        isInside(canonicalTarget, worktree.path, platform) ||
        (isTaskFolder &&
          worktree.repositories!.some(
            (repo) =>
              pathKey(repo.path, platform) === key ||
              isInside(canonicalTarget, repo.path, platform),
          ))
      if (matched) matches.push({ record, worktree })
    }
    return matches
  }

  /** 校验已有项目目录是否已被用户显式注册为独立项目（主目录或附加目录）。 */
  private isExplicitlyRegisteredProject(canonicalTarget: string): boolean {
    const { projects, platform } = this.deps
    if (typeof projects.find === 'function') {
      return projects.find(canonicalTarget) !== undefined
    }
    return projects
      .list()
      .some(
        (item) =>
          samePath(item.path, canonicalTarget, platform) ||
          (item.folders?.some((folder) => samePath(folder, canonicalTarget, platform)) ?? false),
      )
  }

  /** 根据真实 Git 主仓路径查找其归属的逻辑项目，并检测多项目归属冲突。 */
  private async resolveOwnerProjectForRepo(
    mainRepoPath: string,
    caller?: SessionRecord,
  ): Promise<{ projectPath: string; viaParentProject: boolean } | null> {
    const { projects, platform } = this.deps
    const directMatches = projects
      .list()
      .filter(
        (item) =>
          samePath(item.path, mainRepoPath, platform) ||
          (item.folders?.some((folder) => samePath(folder, mainRepoPath, platform)) ?? false),
      )
    if (directMatches.length === 0 && typeof projects.find === 'function') {
      const found = projects.find(mainRepoPath)
      if (found) {
        directMatches.push({
          path: found.path,
          name: found.name,
          ...(found.folders && found.folders.length > 0
            ? { folders: [found.path, ...found.folders] }
            : {}),
          missing: false,
          lastOpenedAt: found.lastOpenedAt,
          pinnedAt: found.pinnedAt ?? null,
          archivedAt: found.archivedAt ?? null,
          order: found.order ?? null,
          sessionSort: found.sessionSort ?? 'activity',
        })
      }
    }
    if (directMatches.length > 0) {
      const uniqueDirect = [
        ...new Map(directMatches.map((item) => [pathKey(item.path, platform), item])).values(),
      ]
      if (uniqueDirect.length > 1) {
        const callerDirect = caller
          ? uniqueDirect.find(
              (item) =>
                samePath(item.path, caller.projectPath, platform) ||
                (caller.projectOwner !== undefined &&
                  samePath(item.path, caller.projectOwner, platform)),
            )
          : undefined
        if (!callerDirect) {
          throw invalidParams(
            `Repository "${mainRepoPath}" belongs to multiple registered projects (${uniqueDirect.map((item) => item.path).join(', ')}). Pass the intended project path explicitly.`,
          )
        }
        return samePath(callerDirect.path, mainRepoPath, platform)
          ? { projectPath: callerDirect.path, viaParentProject: false }
          : caller && samePath(caller.projectPath, callerDirect.path, platform)
            ? { projectPath: callerDirect.path, viaParentProject: true }
            : { projectPath: mainRepoPath, viaParentProject: false }
      }
      const owner = uniqueDirect[0]!
      if (samePath(owner.path, mainRepoPath, platform)) {
        return { projectPath: owner.path, viaParentProject: false }
      }
      // 主仓是已注册项目的附加目录：若父会话位于项目主目录则归回主目录以维持同项目父子关系，否则保持附加目录路径（不会新增项目）。
      if (caller && samePath(caller.projectPath, owner.path, platform)) {
        return { projectPath: owner.path, viaParentProject: true }
      }
      return { projectPath: mainRepoPath, viaParentProject: false }
    }

    let nestedMatches: { path: string }[] = []
    if (typeof projects.matchRepositories === 'function') {
      nestedMatches = await projects.matchRepositories(mainRepoPath)
    } else if (typeof projects.matchRepository === 'function') {
      const matched = await projects.matchRepository(mainRepoPath)
      if (matched) nestedMatches = [matched]
    }
    const uniqueNested = [
      ...new Map(nestedMatches.map((item) => [pathKey(item.path, platform), item])).values(),
    ]
    if (uniqueNested.length > 1) {
      const callerNested = caller
        ? uniqueNested.find(
            (item) =>
              samePath(item.path, caller.projectPath, platform) ||
              (caller.projectOwner !== undefined &&
                samePath(item.path, caller.projectOwner, platform)),
          )
        : undefined
      if (!callerNested) {
        throw invalidParams(
          `Repository "${mainRepoPath}" matches multiple registered projects (${uniqueNested.map((item) => item.path).join(', ')}). Pass the intended project path explicitly.`,
        )
      }
      return { projectPath: callerNested.path, viaParentProject: true }
    }
    if (uniqueNested.length === 1) {
      return { projectPath: uniqueNested[0]!.path, viaParentProject: true }
    }

    if (caller && samePath(caller.projectPath, mainRepoPath, platform)) {
      return { projectPath: caller.projectPath, viaParentProject: false }
    }
    return null
  }

  /**
   * 解析 `start_session` / 跨机委派传入的目标目录：
   * - 若已由用户显式注册为独立项目或就是父会话逻辑项目，原样保留，绝不强行重映射；
   * - 若经真实 Git 元数据校验为有效 linked worktree（或已验证的多仓 task-folder worktree），解析回其所属逻辑项目并绑定已有 worktree；
   * - 对 worktree 失效/损坏、与 `worktree: true` 语义冲突、归属冲突或无归属主仓，抛出清晰可恢复的参数错误。
   */
  async resolveExistingWorktreeTarget(
    canonicalTarget: string,
    options: { caller?: SessionRecord; requestedNewWorktree: boolean },
  ): Promise<
    | { kind: 'project'; projectPath: string }
    | { kind: 'existing_worktree'; projectPath: string; worktree: WorktreeRecord }
  > {
    const { platform, worktrees: manager } = this.deps
    const { caller, requestedNewWorktree } = options

    // 1. 用户已显式注册为独立项目（含附加目录）时，绝对尊重用户项目，不重映射。
    if (this.isExplicitlyRegisteredProject(canonicalTarget)) {
      return { kind: 'project', projectPath: canonicalTarget }
    }
    // 2. 与父会话逻辑项目路径一致时直接视为同项目目标。
    if (caller && samePath(canonicalTarget, caller.projectPath, platform)) {
      return { kind: 'project', projectPath: canonicalTarget }
    }

    // 3. 优先检查多仓 task-folder worktree 的已有活动会话记录，并用真实 Git 元数据校验其子仓仍有效。
    const knownMatches = this.findActiveWorktreeMatches(canonicalTarget)
    const knownTaskFolders = knownMatches.filter(
      ({ worktree }) => worktree.repositories !== undefined && worktree.repositories.length > 0,
    )
    if (knownTaskFolders.length > 0) {
      const distinctProjects = [
        ...new Map(
          knownTaskFolders.map((item) => [
            pathKey(item.record.projectPath, platform),
            item.record.projectPath,
          ]),
        ).values(),
      ]
      let chosen =
        (caller
          ? (knownTaskFolders.find((item) => item.record.id === caller.id) ??
            knownTaskFolders.find((item) =>
              samePath(item.record.projectPath, caller.projectPath, platform),
            ))
          : undefined) ?? knownTaskFolders[0]!
      if (distinctProjects.length > 1) {
        const callerMatched = caller
          ? knownTaskFolders.find((item) =>
              samePath(item.record.projectPath, caller.projectPath, platform),
            )
          : undefined
        if (!callerMatched) {
          throw invalidParams(
            `Worktree folder "${canonicalTarget}" matches multiple projects (${distinctProjects.join(', ')}). Pass the owning project path explicitly.`,
          )
        }
        chosen = callerMatched
      }
      const baseRecord = cloneWorktreeRecord(chosen.worktree)
      if (manager && typeof manager.resolveLinkedWorktree === 'function') {
        const liveBranches = new Set<string>()
        for (const repoEntry of baseRecord.repositories ?? []) {
          const check = await manager.resolveLinkedWorktree(repoEntry.path)
          if (
            check.kind !== 'linked_worktree' ||
            !samePath(check.mainRepoPath, repoEntry.repo, platform) ||
            !samePath(check.worktreePath, repoEntry.path, platform)
          ) {
            const detail =
              check.kind === 'invalid'
                ? check.reason
                : 'One or more linked repositories in this task folder are no longer active Git worktrees.'
            throw invalidParams(
              `Target path "${canonicalTarget}" points to an invalid or stale worktree (${detail}). Check or recreate the worktree, or pass project "${chosen.record.projectPath}" instead.`,
            )
          }
          if (check.branch) liveBranches.add(check.branch)
        }
        if (liveBranches.size === 1) {
          baseRecord.branch = [...liveBranches][0]!
        }
      }
      if (requestedNewWorktree) {
        throw invalidParams(
          `"${canonicalTarget}" is already an existing Git worktree of project "${chosen.record.projectPath}". Omit worktree: true to continue in this existing worktree, or pass project "${chosen.record.projectPath}" with worktree: true to create a new isolated worktree.`,
        )
      }
      delete baseRecord.pending
      delete baseRecord.removed
      if (!samePath(canonicalTarget, baseRecord.path, platform)) {
        baseRecord.cwd = canonicalTarget
      }
      return {
        kind: 'existing_worktree',
        projectPath: chosen.record.projectPath,
        worktree: baseRecord,
      }
    }

    // 4. 经真实 Git 元数据校验单仓 linked worktree 及其所属主仓。
    if (!manager || typeof manager.resolveLinkedWorktree !== 'function') {
      return { kind: 'project', projectPath: canonicalTarget }
    }
    const resolution = await manager.resolveLinkedWorktree(canonicalTarget)
    if (resolution.kind === 'not_linked_worktree') {
      return { kind: 'project', projectPath: canonicalTarget }
    }
    if (resolution.kind === 'invalid') {
      throw invalidParams(
        `Target path "${canonicalTarget}" points to an invalid or unregistered Git worktree (${resolution.reason}). Check or recreate the worktree, or pass the owning project path instead.`,
      )
    }

    const owner = await this.resolveOwnerProjectForRepo(resolution.mainRepoPath, caller)
    if (owner === null) {
      throw invalidParams(
        `"${canonicalTarget}" is a linked Git worktree of "${resolution.mainRepoPath}", which is not a registered project in ${PRODUCT_NAME}. Register "${resolution.mainRepoPath}" as a project first, pass a registered project path, or open "${canonicalTarget}" explicitly as its own project.`,
      )
    }
    if (requestedNewWorktree) {
      throw invalidParams(
        `"${canonicalTarget}" is already an existing Git worktree of project "${owner.projectPath}". Omit worktree: true to continue in this existing worktree, or pass project "${owner.projectPath}" with worktree: true to create a new isolated worktree.`,
      )
    }

    const knownSingle = knownMatches.find(
      ({ record, worktree }) =>
        (!worktree.repositories || worktree.repositories.length === 0) &&
        samePath(worktree.path, resolution.worktreePath, platform) &&
        samePath(record.projectPath, owner.projectPath, platform) &&
        WORKTREE_COMMIT_OID_RE.test(worktree.baseOid),
    )?.worktree

    const base = knownSingle?.base ?? resolution.base
    const baseOid = knownSingle?.baseOid ?? resolution.baseOid ?? resolution.headOid ?? ''
    const branch = resolution.branch ?? (resolution.headOid ? resolution.headOid.slice(0, 8) : '')
    if (branch === '' || !WORKTREE_COMMIT_OID_RE.test(baseOid)) {
      throw invalidParams(
        `Existing Git worktree "${canonicalTarget}" does not have a committed HEAD or branch that ${PRODUCT_NAME} can bind safely. Commit or check out a branch there first, or pass project "${owner.projectPath}".`,
      )
    }

    const hasSubdirCwd = !samePath(resolution.requestedPath, resolution.worktreePath, platform)
    const worktree: WorktreeRecord = {
      path: resolution.worktreePath,
      ...(hasSubdirCwd ? { cwd: resolution.requestedPath } : {}),
      branch,
      base,
      baseOid,
      ...(owner.viaParentProject
        ? {
            repositories: [
              {
                repo: resolution.mainRepoPath,
                path: resolution.worktreePath,
                base,
                baseOid,
              },
            ],
          }
        : {}),
    }
    return {
      kind: 'existing_worktree',
      projectPath: owner.projectPath,
      worktree,
    }
  }

  /** Whether a canonical folder is a worktree a session record names. */
  isSessionWorktree(canonical: string): boolean {
    for (const record of this.core.allRecords()) {
      if (isWorktreeFolderAllowed(record, canonical, this.deps.platform)) return true
    }
    return false
  }
}
