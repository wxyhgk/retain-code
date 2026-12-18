// The worktrees of parallel lanes: where a lane starts, how its branch merges back, and where its
// deliverables go after the merge.

import { DELIVERABLE_PATH_CHARS } from '@shared/workflow'
import { t } from '../../i18n'
import type { WorktreeRecord } from '../../storage'
import type { MergeResult } from '../git'
import type { RoundRecord, TaskRecord } from '../model'
import type { TaskEngineDeps } from './deps'
import { MAIN } from './helpers'
import {
  type WorktreePathMapping,
  isMultiRepoWorktree,
  mergeTargetsFor,
  relocateWorktreeFile,
  resolveRealMappings,
  scopeRepoPath,
  worktreeKey,
  worktreePathMappings,
  worktreeRootsOf,
} from './worktree-paths'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'

const MAX_UNCOMMITTED_LISTED = 50

export class TaskLanes {
  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'git' | 'log' | 'worktrees'>,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow'>,
  ) {}

  /** 分叉出并行 lane 时计算起点基线：多仓库逐仓校验 HEAD 后采用共享分支名，单仓库保留原 OID 语义。 */
  async laneBaseForSplit(worktree: WorktreeRecord): Promise<string | null> {
    if (!isMultiRepoWorktree(worktree)) {
      return this.deps.git.head(worktree.path)
    }
    const branch = worktree.branch.trim()
    if (!branch) return null
    for (const entry of worktree.repositories) {
      const head = await this.deps.git.head(entry.path)
      if (!head) return null
    }
    return branch
  }

  /** 聚合检查 worktree 下所有真实 Git 仓库的未提交改动（单仓库原样返回，多仓库带子仓前缀）。 */
  async worktreeUncommitted(worktree: WorktreeRecord): Promise<string[]> {
    if (!isMultiRepoWorktree(worktree)) {
      return this.deps.git.uncommitted(worktree.path).catch(() => [] as string[])
    }
    const left: string[] = []
    for (const entry of worktree.repositories) {
      const files = await this.deps.git.uncommitted(entry.path).catch(() => [] as string[])
      for (const file of files) {
        left.push(scopeRepoPath(worktree.path, entry.path, file))
        if (left.length >= MAX_UNCOMMITTED_LISTED) return left
      }
    }
    return left
  }

  /** 检查 worktree 下所有真实 Git 仓库是否处于未提交合并态，并汇总全部冲突路径。 */
  async worktreeMergeState(
    worktree: WorktreeRecord,
  ): Promise<{ merging: boolean; conflicts: string[] }> {
    if (!isMultiRepoWorktree(worktree)) {
      const merging = await this.deps.git.merging(worktree.path)
      const conflicts = merging ? await this.deps.git.conflicts(worktree.path) : []
      return { merging, conflicts }
    }
    let merging = false
    const conflicts: string[] = []
    for (const entry of worktree.repositories) {
      if (!(await this.deps.git.merging(entry.path))) continue
      merging = true
      const found = await this.deps.git.conflicts(entry.path)
      for (const file of found) {
        conflicts.push(scopeRepoPath(worktree.path, entry.path, file))
      }
    }
    return { merging, conflicts }
  }

  /** 将来源 lane 的共享分支按仓库逐一合入目标 worktree；中途遇冲突时标记是否尚余未处理子仓。 */
  async mergeWorktreeBranch(
    into: WorktreeRecord,
    source: WorktreeRecord,
    message: string,
  ): Promise<MergeResult & { remaining: boolean }> {
    const targets = mergeTargetsFor(into, source)
    const branch = source.branch
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!
      if (await this.deps.git.contains(target.path, branch)) continue
      const result = await this.deps.git.merge(target.path, branch, message)
      if (!result.merged) {
        const prefix = target.label
        return {
          merged: false,
          conflicts: prefix
            ? result.conflicts.map((file) => `${prefix}/${file}`)
            : result.conflicts,
          error: result.error !== null && prefix ? `${prefix}: ${result.error}` : result.error,
          remaining: i < targets.length - 1,
        }
      }
    }
    return { merged: true, conflicts: [], error: null, remaining: false }
  }

  /** Makes a parallel branch's worktree when its first step starts; true when it is new. */
  async prepareLane(task: TaskRecord, round: RoundRecord): Promise<boolean> {
    if (round.hostId) return false
    const lane = task.lanes.find((l) => l.id === round.lane)
    const main = task.lanes.find((l) => l.id === MAIN)!
    if (!lane || lane.id === MAIN)
      return !task.rounds.some((r) => r !== round && r.startedAt !== null)
    if (lane.worktree || !main.worktree || !this.deps.worktrees) return false
    const parent = task.lanes.find((l) => l.id === lane.parent) ?? main
    const n = task.lanes.filter((l) => l.id.startsWith(`${round.stepId}~`)).length
    const branch = `${main.worktree.branch}-${round.stepId}${n > 1 ? `-${n}` : ''}`
    const text = `${task.title} ${round.stepId}`
    if (isMultiRepoWorktree(parent.worktree)) {
      // 多仓库任务容器外层本身不是 Git 仓库：逐一核验各子仓库 HEAD，并以父 lane 共享分支名及仓库列表派生并行容器。
      for (const entry of parent.worktree.repositories) {
        const head = await this.deps.git.head(entry.path)
        if (!head) throw new Error(t('tasks.noCommit'))
      }
      const base = parent.worktree.branch.trim()
      if (!base) throw new Error(t('tasks.noCommit'))
      lane.worktree = await this.deps.worktrees.create(task.projectPath, {
        base,
        branch,
        repositories: parent.worktree.repositories.map((entry) => entry.repo),
        text,
      })
      this.core.save(task)
      return true
    }
    const base = lane.base ?? (await this.deps.git.head(parent.worktree?.path ?? task.projectPath))
    if (!base) throw new Error(t('tasks.noCommit'))
    lane.worktree = await this.deps.worktrees.create(task.projectPath, {
      base,
      branch,
      text,
    })
    this.core.save(task)
    return true
  }

  /** Merges the branches that join at the round into its folder; false when it cannot go on. */
  async mergeArrivals(task: TaskRecord, round: RoundRecord): Promise<boolean> {
    if (!round.merge || round.merge.lanes.length === 0) return true
    const into = task.lanes.find((l) => l.id === round.lane)
    if (!into?.worktree) {
      round.merge = null
      return true
    }
    round.merge.conflicts = []
    round.merge.error = null
    for (const laneId of [...round.merge.lanes]) {
      const lane = task.lanes.find((l) => l.id === laneId)
      const source = lane?.worktree
      const branch = source?.branch
      if (!lane || !source || !branch) {
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        continue
      }
      const result = await this.mergeWorktreeBranch(into.worktree, source, `Merge ${branch}`)
      if (result.merged) {
        lane.state = 'merged'
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        await this.relocateMergedDeliverables(task, source, into.worktree)
        continue
      }
      // The rest merge once the step's agent committed this one.
      round.merge.conflicts = result.conflicts
      round.merge.error = result.error
      if (result.error !== null) {
        this.parts.flow.stick(round, 'merge_failed', result.error)
        this.core.save(task)
        this.parts.flow.pump()
        return false
      }
      // 多仓库若尚余后续子仓未合入该 lane，保留 laneId 待当前冲突解决提交后继续合入剩余子仓。
      if (!result.remaining) {
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        lane.state = 'merged'
      }
      break
    }
    this.core.save(task)
    return true
  }

  private isDescendantLane(task: TaskRecord, laneId: string, ancestorId: string): boolean {
    let cur = task.lanes.find((l) => l.id === laneId)
    const seen = new Set<string>()
    while (cur?.parent && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (cur.parent === ancestorId) return true
      cur = task.lanes.find((l) => l.id === cur!.parent)
    }
    return false
  }

  /** Relocates verified file deliverables inside a merged branch worktree to the target worktree. */
  async relocateMergedDeliverables(
    task: TaskRecord,
    source: WorktreeRecord,
    target: WorktreeRecord,
  ): Promise<boolean> {
    const mappings = worktreePathMappings(source, target)
    if (mappings.length === 0) return false
    const sourceKey = worktreeKey(source)
    const otherRoots: WorktreePathMapping[] = []
    for (const lane of task.lanes) {
      if (!lane.worktree || worktreeKey(lane.worktree) === sourceKey) continue
      otherRoots.push(...worktreeRootsOf(lane.worktree))
    }
    let realMappingsPromise: Promise<WorktreePathMapping[]> | null = null
    const getRealMappings = (): Promise<WorktreePathMapping[]> => {
      realMappingsPromise ??= resolveRealMappings(mappings)
      return realMappingsPromise
    }
    let changed = false
    for (const round of task.rounds) {
      if (round.hostId || !round.deliverables || round.deliverables.length === 0) continue
      for (const item of round.deliverables) {
        if (item.kind !== 'file') continue
        const candidate = await relocateWorktreeFile(
          item.path,
          mappings,
          otherRoots,
          getRealMappings,
        )
        if (!candidate || candidate === item.path || candidate.length > DELIVERABLE_PATH_CHARS) {
          continue
        }
        if (!(await this.core.exists(candidate))) continue
        item.path = candidate
        changed = true
      }
    }
    return changed
  }

  /** Relocates any remaining file deliverables from merged descendant lanes into `target`. */
  async relocateDescendantMergedDeliverables(
    task: TaskRecord,
    targetLaneId: string,
    target: WorktreeRecord,
  ): Promise<boolean> {
    let changed = false
    for (let i = task.lanes.length - 1; i >= 0; i--) {
      const lane = task.lanes[i]!
      if (
        lane.id === MAIN ||
        lane.id === targetLaneId ||
        lane.state !== 'merged' ||
        !lane.worktree
      ) {
        continue
      }
      if (!this.isDescendantLane(task, lane.id, targetLaneId)) continue
      if (await this.relocateMergedDeliverables(task, lane.worktree, target)) {
        changed = true
      }
    }
    return changed
  }

  /** Collects non-main lanes (the round's own plus pending join arrivals) to merge on `done`. */
  lanesToMergeOnEnd(round: RoundRecord): string[] {
    const lanes: string[] = []
    if (round.lane !== MAIN) lanes.push(round.lane)
    if (round.merge) {
      for (const laneId of round.merge.lanes) {
        if (laneId !== MAIN && !lanes.includes(laneId)) lanes.push(laneId)
      }
    }
    return lanes
  }

  /** Removes merged and dropped branch worktrees; the task's own stays with its branch. */
  async cleanLanes(task: TaskRecord): Promise<void> {
    const worktrees = this.deps.worktrees
    if (!worktrees) return
    let changed = false
    for (const lane of task.lanes) {
      if (lane.id === MAIN || !lane.worktree) continue
      if (lane.state !== 'merged' && lane.state !== 'abandoned') continue
      try {
        await worktrees.remove(
          task.projectPath,
          lane.worktree,
          lane.state === 'merged' ? 'delete' : 'keep',
        )
        lane.state = 'removed'
        changed = true
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not remove a task's branch worktree: ${(error as Error).message}`,
        )
      }
    }
    if (!changed) return
    await this.core.locked(() => {
      if (this.core.tasks.get(task.id) !== task) return
      this.core.save(task)
    })
  }
}
