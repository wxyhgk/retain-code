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
import type { LaneRecord } from '../model'
import { repoLabel } from './worktree-paths'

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

  /** Checks uncommitted changes across all real git repos in a worktree; surfaces git status errors instead of swallowing them. */
  async worktreeUncommitted(
    worktree: WorktreeRecord,
    signal?: AbortSignal,
  ): Promise<{ left: string[]; error: string | null }> {
    const opts = signal ? { signal } : undefined
    if (!isMultiRepoWorktree(worktree)) {
      try {
        return { left: await this.deps.git.uncommitted(worktree.path, opts), error: null }
      } catch (error) {
        return { left: [], error: (error as Error).message || 'git status failed' }
      }
    }
    const left: string[] = []
    for (const entry of worktree.repositories) {
      if (signal?.aborted) {
        return { left: [], error: 'The command was aborted' }
      }
      let files: string[]
      try {
        files = await this.deps.git.uncommitted(entry.path, opts)
      } catch (error) {
        const prefix = repoLabel(worktree.path, entry.path)
        const detail = (error as Error).message || 'git status failed'
        return { left: [], error: prefix ? `${prefix}: ${detail}` : detail }
      }
      for (const file of files) {
        left.push(scopeRepoPath(worktree.path, entry.path, file))
        if (left.length >= MAX_UNCOMMITTED_LISTED) return { left, error: null }
      }
    }
    return { left, error: null }
  }

  /** Checks whether any real git repo in a worktree has an unfinished merge and lists remaining conflicts. */
  async worktreeMergeState(
    worktree: WorktreeRecord,
    signal?: AbortSignal,
  ): Promise<{ merging: boolean; conflicts: string[] }> {
    const opts = signal ? { signal } : undefined
    if (!isMultiRepoWorktree(worktree)) {
      const merging = await this.deps.git.merging(worktree.path, opts)
      if (signal?.aborted) return { merging, conflicts: [] }
      const conflicts = merging ? await this.deps.git.conflicts(worktree.path, opts) : []
      return { merging, conflicts }
    }
    let merging = false
    const conflicts: string[] = []
    for (const entry of worktree.repositories) {
      if (signal?.aborted) return { merging, conflicts }
      if (!(await this.deps.git.merging(entry.path, opts))) continue
      merging = true
      if (signal?.aborted) return { merging, conflicts }
      const found = await this.deps.git.conflicts(entry.path, opts)
      for (const file of found) {
        conflicts.push(scopeRepoPath(worktree.path, entry.path, file))
      }
    }
    return { merging, conflicts }
  }

  /** Merges the source lane's branch repo by repo into the target worktree. */
  async mergeWorktreeBranch(
    into: WorktreeRecord,
    source: WorktreeRecord,
    message: string,
    signal?: AbortSignal,
  ): Promise<MergeResult & { remaining: boolean }> {
    const opts = signal ? { signal } : undefined
    const targets = mergeTargetsFor(into, source)
    const branch = source.branch
    for (let i = 0; i < targets.length; i++) {
      if (signal?.aborted) {
        return { merged: false, conflicts: [], error: 'The command was aborted', remaining: false }
      }
      const target = targets[i]!
      if (await this.deps.git.contains(target.path, branch, opts)) continue
      if (signal?.aborted) {
        return { merged: false, conflicts: [], error: 'The command was aborted', remaining: false }
      }
      const result = await this.deps.git.merge(target.path, branch, message, opts)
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

  /** Makes a parallel branch's worktree when its first step starts, re-checking launch state under the lock. */
  async prepareLaneForLaunch(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<
    | { ok: false }
    | {
        ok: true
        prepared: boolean
        created: { projectPath: string; lane: LaneRecord; worktree: WorktreeRecord } | null
      }
  > {
    const plan = await this.core.locked(
      ():
        | { kind: 'abort' }
        | { kind: 'ready'; prepared: boolean }
        | {
            kind: 'create'
            projectPath: string
            laneId: string
            branch: string
            text: string
            laneBase: string | null
            parentWorktree: WorktreeRecord | null
          } => {
        if (!this.core.isStartingRound(taskId, roundId, task, round)) {
          this.core.pauseStartingRoundOnBreaker(task, round)
          return { kind: 'abort' }
        }
        if (round.hostId) return { kind: 'ready', prepared: false }
        const lane = task.lanes.find((l) => l.id === round.lane)
        const main = task.lanes.find((l) => l.id === MAIN)!
        if (!lane || lane.id === MAIN) {
          return {
            kind: 'ready',
            prepared: !task.rounds.some((r) => r !== round && r.startedAt !== null),
          }
        }
        if (lane.worktree || !main.worktree || !this.deps.worktrees) {
          return { kind: 'ready', prepared: false }
        }
        const parent = task.lanes.find((l) => l.id === lane.parent) ?? main
        const n = task.lanes.filter((l) => l.id.startsWith(`${round.stepId}~`)).length
        const branch = `${main.worktree.branch}-${round.stepId}${n > 1 ? `-${n}` : ''}`
        const text = `${task.title} ${round.stepId}`
        return {
          kind: 'create',
          projectPath: task.projectPath,
          laneId: lane.id,
          branch,
          text,
          laneBase: lane.base,
          parentWorktree: parent.worktree ? structuredClone(parent.worktree) : null,
        }
      },
    )
    if (plan.kind === 'abort') return { ok: false }
    if (plan.kind === 'ready') return { ok: true, prepared: plan.prepared, created: null }

    const worktrees = this.deps.worktrees!
    let createdWorktree: WorktreeRecord
    if (isMultiRepoWorktree(plan.parentWorktree)) {
      for (const entry of plan.parentWorktree.repositories) {
        const head = await this.deps.git.head(entry.path)
        if (!head) throw new Error(t('tasks.noCommit'))
      }
      const base = plan.parentWorktree.branch.trim()
      if (!base) throw new Error(t('tasks.noCommit'))
      createdWorktree = await worktrees.create(plan.projectPath, {
        base,
        branch: plan.branch,
        repositories: plan.parentWorktree.repositories.map((entry) => entry.repo),
        text: plan.text,
      })
    } else {
      const base =
        plan.laneBase ?? (await this.deps.git.head(plan.parentWorktree?.path ?? plan.projectPath))
      if (!base) throw new Error(t('tasks.noCommit'))
      createdWorktree = await worktrees.create(plan.projectPath, {
        base,
        branch: plan.branch,
        text: plan.text,
      })
    }

    const attached = await this.core.locked((): LaneRecord | null => {
      if (!this.core.isStartingRound(taskId, roundId, task, round)) {
        this.core.pauseStartingRoundOnBreaker(task, round)
        return null
      }
      const lane = task.lanes.find((l) => l.id === plan.laneId)
      if (!lane || lane.worktree) return null
      lane.worktree = createdWorktree
      this.core.save(task)
      return lane
    })

    if (!attached) {
      await worktrees
        .remove(plan.projectPath, createdWorktree, 'delete')
        .catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not remove cancelled lane worktree: ${(error as Error).message}`,
          )
        })
      return { ok: false }
    }

    return {
      ok: true,
      prepared: true,
      created: { projectPath: plan.projectPath, lane: attached, worktree: createdWorktree },
    }
  }

  /** Merges joining arrival branches during `launch()`, mutating task state only inside `this.core.locked()`. */
  async mergeArrivalsForLaunch(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<boolean> {
    let initialized = false
    for (;;) {
      const step = await this.core.locked(
        ():
          | { kind: 'done' }
          | { kind: 'abort' }
          | {
              kind: 'merge'
              laneId: string
              into: WorktreeRecord
              source: WorktreeRecord
              branch: string
            } => {
          if (!this.core.isStartingRound(taskId, roundId, task, round)) {
            this.core.pauseStartingRoundOnBreaker(task, round)
            return { kind: 'abort' }
          }
          if (!round.merge || round.merge.lanes.length === 0) {
            if (initialized) this.core.save(task)
            return { kind: 'done' }
          }
          const into = task.lanes.find((l) => l.id === round.lane)
          if (!into?.worktree) {
            round.merge = null
            this.core.save(task)
            return { kind: 'done' }
          }
          if (!initialized) {
            round.merge.conflicts = []
            round.merge.error = null
            initialized = true
          }
          while (round.merge.lanes.length > 0) {
            const laneId = round.merge.lanes[0]!
            const lane = task.lanes.find((l) => l.id === laneId)
            const source = lane?.worktree
            const branch = source?.branch
            if (!lane || !source || !branch) {
              round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
              continue
            }
            return { kind: 'merge', laneId, into: into.worktree, source, branch }
          }
          this.core.save(task)
          return { kind: 'done' }
        },
      )
      if (step.kind === 'done') return true
      if (step.kind === 'abort') return false

      const result = await this.core.withWorktreeMergeLock(worktreeKey(step.into), () =>
        this.mergeWorktreeBranch(
          step.into,
          step.source,
          `Merge ${step.branch}`,
          this.core.closeController.signal,
        ),
      )

      const outcome = await this.core.locked(async (): Promise<'continue' | 'done' | 'abort'> => {
        if (!this.core.isStartingRound(taskId, roundId, task, round)) {
          this.core.pauseStartingRoundOnBreaker(task, round)
          return 'abort'
        }
        const lane = task.lanes.find((l) => l.id === step.laneId)
        if (!round.merge) return 'done'
        if (result.merged) {
          if (lane) lane.state = 'merged'
          round.merge.lanes = round.merge.lanes.filter((id) => id !== step.laneId)
          await this.relocateMergedDeliverables(
            task,
            step.source,
            step.into,
            this.core.closeController.signal,
          )
          if (!this.core.isStartingRound(taskId, roundId, task, round)) {
            this.core.pauseStartingRoundOnBreaker(task, round)
            return 'abort'
          }
          this.core.save(task)
          return 'continue'
        }
        // The rest merge once the step's agent committed this one.
        round.merge.conflicts = result.conflicts
        round.merge.error = result.error
        if (result.error !== null) {
          this.parts.flow.stick(round, 'merge_failed', result.error)
          this.core.save(task)
          this.parts.flow.pump()
          return 'abort'
        }
        if (!result.remaining) {
          round.merge.lanes = round.merge.lanes.filter((id) => id !== step.laneId)
          if (lane) lane.state = 'merged'
        }
        this.core.save(task)
        return 'done'
      })
      if (outcome === 'done') return true
      if (outcome === 'abort') return false
    }
  }

  /** Merges the branches that join at the round into its folder under `this.core.locked()`; false when it cannot go on. */
  async mergeArrivals(
    task: TaskRecord,
    round: RoundRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!round.merge || round.merge.lanes.length === 0) return true
    const into = task.lanes.find((l) => l.id === round.lane)
    if (!into?.worktree) {
      round.merge = null
      return true
    }
    const targetWorktree = into.worktree
    const lockKey = worktreeKey(targetWorktree)
    round.merge.conflicts = []
    round.merge.error = null
    for (const laneId of [...round.merge.lanes]) {
      if (signal?.aborted) return false
      const lane = task.lanes.find((l) => l.id === laneId)
      const source = lane?.worktree
      const branch = source?.branch
      if (!lane || !source || !branch) {
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        continue
      }
      const result = await this.core.withWorktreeMergeLock(lockKey, () => {
        if (signal?.aborted) {
          return Promise.resolve({
            merged: false,
            conflicts: [],
            error: 'The command was aborted',
            remaining: false,
          })
        }
        return this.mergeWorktreeBranch(targetWorktree, source, `Merge ${branch}`, signal)
      })
      if (signal?.aborted) return false
      if (result.merged) {
        lane.state = 'merged'
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        await this.relocateMergedDeliverables(task, source, targetWorktree, signal)
        if (signal?.aborted) return false
        this.core.save(task)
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
      // Keep laneId queued when a multi-repo merge still has subsequent repos to merge after this conflict.
      if (!result.remaining) {
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        lane.state = 'merged'
      }
      break
    }
    if (signal?.aborted) return false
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
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false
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
      if (signal?.aborted) return changed
      if (round.hostId || !round.deliverables || round.deliverables.length === 0) continue
      for (const item of round.deliverables) {
        if (signal?.aborted) return changed
        if (item.kind !== 'file') continue
        const candidate = await relocateWorktreeFile(
          item.path,
          mappings,
          otherRoots,
          getRealMappings,
        )
        if (signal?.aborted) return changed
        if (!candidate || candidate === item.path || candidate.length > DELIVERABLE_PATH_CHARS) {
          continue
        }
        if (!(await this.core.exists(candidate))) continue
        if (signal?.aborted) return changed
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
    signal?: AbortSignal,
  ): Promise<boolean> {
    let changed = false
    for (let i = task.lanes.length - 1; i >= 0; i--) {
      if (signal?.aborted) return changed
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
      if (await this.relocateMergedDeliverables(task, lane.worktree, target, signal)) {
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
    const candidates: {
      lane: LaneRecord
      worktree: WorktreeRecord
      branch: 'delete' | 'keep'
      key: string
    }[] = []
    for (const lane of task.lanes) {
      if (lane.id === MAIN || !lane.worktree) continue
      if (lane.state !== 'merged' && lane.state !== 'abandoned') continue
      const key = `${task.id}:${lane.id}`
      if (this.core.cleaningLanes.has(key)) continue
      this.core.cleaningLanes.add(key)
      candidates.push({
        lane,
        worktree: lane.worktree,
        branch: lane.state === 'merged' ? 'delete' : 'keep',
        key,
      })
    }
    if (candidates.length === 0) return
    const removed: LaneRecord[] = []
    try {
      for (const item of candidates) {
        try {
          await worktrees.remove(task.projectPath, item.worktree, item.branch)
          removed.push(item.lane)
        } catch (error) {
          this.deps.log(
            'warn',
            `Could not remove a task's branch worktree: ${(error as Error).message}`,
          )
        }
      }
    } finally {
      for (const item of candidates) this.core.cleaningLanes.delete(item.key)
    }
    if (removed.length === 0) return
    await this.core.locked(() => {
      for (const lane of removed) lane.state = 'removed'
      if (this.core.tasks.get(task.id) !== task) return
      this.core.save(task)
    })
  }
}
