// Paths in a task's worktrees: the folder a step works in, its repositories, and where a file goes
// when a lane's work merges into another's.

import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { isInside, pathKey, samePath } from '../../../../common/node/paths'
import type { WorktreeRecord } from '../../storage'

type MultiRepoWorktree = WorktreeRecord & {
  repositories: NonNullable<WorktreeRecord['repositories']>
}

/** 判断 worktree 记录是否为包含子仓库列表的多仓库任务容器。 */
export function isMultiRepoWorktree(
  worktree: WorktreeRecord | null | undefined,
): worktree is MultiRepoWorktree {
  return Boolean(worktree?.repositories && worktree.repositories.length > 0)
}

/** 返回 worktree 对应的实际工作目录，与会话层 `workDir` 保持一致。 */
export function worktreeWorkDir(worktree: WorktreeRecord): string {
  return worktree.cwd ?? worktree.path
}

/** 生成用于锁外预检一致性核对的 worktree 键（多仓库包含所有子仓库路径）。 */
export function worktreeKey(worktree: WorktreeRecord): string {
  if (!isMultiRepoWorktree(worktree)) return worktree.path
  return `${worktree.path}\0${worktree.repositories.map((entry) => entry.path).join('\0')}`
}

/** 规范化源仓库路径键，兼容 Windows 盘符与 POSIX 路径比对。 */
function repoKey(value: string): string {
  const platform: Platform = /^[A-Za-z]:[\\/]/.test(value)
    ? 'win32'
    : (process.platform as Platform)
  return pathKey(value, platform)
}

/** 计算多仓库容器内子仓库的可读前缀，便于区分未提交或冲突文件所属仓库。 */
export function repoLabel(containerPath: string, repoPath: string): string {
  if (repoKey(containerPath) === repoKey(repoPath)) return ''
  const rel = path.relative(containerPath, repoPath).replace(/\\/g, '/')
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel
  return path.basename(repoPath)
}

export function scopeRepoPath(containerPath: string, repoPath: string, file: string): string {
  const prefix = repoLabel(containerPath, repoPath)
  return prefix ? `${prefix}/${file}` : file
}

/** 列出目标 worktree 与来源 worktree 需要逐仓执行合并的子仓库工作树路径。 */
export function mergeTargetsFor(
  into: WorktreeRecord,
  source: WorktreeRecord,
): { path: string; label: string }[] {
  if (!isMultiRepoWorktree(into)) return [{ path: into.path, label: '' }]
  const sourceRepos = isMultiRepoWorktree(source)
    ? new Set(source.repositories.map((entry) => repoKey(entry.repo)))
    : null
  return into.repositories
    .filter((entry) => sourceRepos === null || sourceRepos.has(repoKey(entry.repo)))
    .map((entry) => ({ path: entry.path, label: repoLabel(into.path, entry.path) }))
}

export interface WorktreePathMapping {
  from: string
  to: string | null
  fromKey: string
  platform: Platform
}

function pathPlatformFor(value: string): Platform {
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]/.test(value)) return 'win32'
  return process.platform as Platform
}

function pathApiFor(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/**
 * Pairs roots of a merged source worktree with their counterparts in the retained target worktree,
 * ordered deepest-first so nested or same-basename repositories resolve unambiguously by repo identity.
 */
export function worktreePathMappings(
  source: WorktreeRecord,
  target: WorktreeRecord,
): WorktreePathMapping[] {
  const out: WorktreePathMapping[] = []
  const seenFrom = new Set<string>()
  const push = (from: string, to: string | null) => {
    if (!from) return
    const platform = pathPlatformFor(from)
    const fromKey = pathKey(from, platform)
    if (seenFrom.has(fromKey)) return
    if (to !== null && fromKey === pathKey(to, platform)) return
    seenFrom.add(fromKey)
    out.push({ from, to, fromKey, platform })
  }

  if (isMultiRepoWorktree(source)) {
    const targetByRepo = isMultiRepoWorktree(target)
      ? new Map(target.repositories.map((entry) => [repoKey(entry.repo), entry.path]))
      : new Map<string, string>()
    for (const entry of source.repositories) {
      push(entry.path, targetByRepo.get(repoKey(entry.repo)) ?? null)
    }
  }
  if (source.cwd && target.cwd) {
    push(source.cwd, target.cwd)
  }
  push(source.path, target.path)

  out.sort((a, b) => b.fromKey.length - a.fromKey.length)
  return out
}

function mapUnderRoot(
  filePath: string,
  fromRoot: string,
  toRoot: string,
  platform: Platform,
): string | null {
  const p = pathApiFor(platform)
  const resolvedFile = p.resolve(filePath)
  const resolvedFrom = p.resolve(fromRoot)
  if (samePath(resolvedFile, resolvedFrom, platform)) return p.resolve(toRoot)
  if (!isInside(resolvedFile, resolvedFrom, platform)) return null
  const rel = p.relative(resolvedFrom, resolvedFile)
  if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) return null
  return p.join(p.resolve(toRoot), rel)
}

function matchWorktreeMapping(
  filePath: string,
  mappings: readonly WorktreePathMapping[],
): { matched: true; path: string | null } | { matched: false } {
  const filePlatform = pathPlatformFor(filePath)
  for (const mapping of mappings) {
    if (filePlatform !== mapping.platform) continue
    const p = pathApiFor(mapping.platform)
    const resolvedFile = p.resolve(filePath)
    const resolvedFrom = p.resolve(mapping.from)
    if (
      !samePath(resolvedFile, resolvedFrom, mapping.platform) &&
      !isInside(resolvedFile, resolvedFrom, mapping.platform)
    ) {
      continue
    }
    if (mapping.to === null) return { matched: true, path: null }
    return {
      matched: true,
      path: mapUnderRoot(resolvedFile, resolvedFrom, mapping.to, mapping.platform),
    }
  }
  return { matched: false }
}

export function worktreeRootsOf(worktree: WorktreeRecord): WorktreePathMapping[] {
  const out: WorktreePathMapping[] = []
  const seen = new Set<string>()
  const push = (root: string) => {
    if (!root) return
    const platform = pathPlatformFor(root)
    const fromKey = pathKey(root, platform)
    if (seen.has(fromKey)) return
    seen.add(fromKey)
    out.push({ from: root, to: null, fromKey, platform })
  }
  if (isMultiRepoWorktree(worktree)) {
    for (const entry of worktree.repositories) push(entry.path)
  }
  if (worktree.cwd) push(worktree.cwd)
  push(worktree.path)
  return out
}

export async function resolveRealMappings(
  mappings: readonly WorktreePathMapping[],
): Promise<WorktreePathMapping[]> {
  const resolved: WorktreePathMapping[] = await Promise.all(
    mappings.map(async (mapping) => {
      if (mapping.platform !== process.platform) return mapping
      const realFrom = await realpath(mapping.from).catch(() => mapping.from)
      return {
        ...mapping,
        from: realFrom,
        fromKey: pathKey(realFrom, mapping.platform),
      }
    }),
  )
  resolved.sort((a, b) => b.fromKey.length - a.fromKey.length)
  return resolved
}

export async function relocateWorktreeFile(
  filePath: string,
  mappings: readonly WorktreePathMapping[],
  otherRoots: readonly WorktreePathMapping[],
  getRealMappings: () => Promise<WorktreePathMapping[]>,
): Promise<string | null> {
  const direct = matchWorktreeMapping(filePath, mappings)
  if (direct.matched) return direct.path

  // Skip filesystem realpath I/O for files that already reside lexically in another lane's worktree.
  if (otherRoots.length > 0 && matchWorktreeMapping(filePath, otherRoots).matched) {
    return null
  }

  if (pathPlatformFor(filePath) !== process.platform) return null
  const realFile = await realpath(filePath).catch(() => null)
  if (!realFile) return null

  const realMappings = await getRealMappings()
  const resolved = matchWorktreeMapping(realFile, realMappings)
  return resolved.matched ? resolved.path : null
}
