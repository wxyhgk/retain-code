// The worktrees of parallel lanes: where a lane starts, how its branch merges back, and where its
// deliverables go after the merge.

import { PRODUCT_NAME } from '@shared/product'
import path from 'node:path'
import type { OutsideFiles, RemoteOutsideFiles } from './reports'
import {
  DELIVERABLE_PATH_CHARS,
  MAX_CHECKED_STEP_PATHS,
  MAX_OUTSIDE_LISTED,
} from '@shared/workflow'
import { t } from '../../i18n'
import type { WorktreeRecord } from '../../storage'
import type { MergeResult } from '../git'
import type { RoundRecord, TaskRecord, LaneRecord, PathBase } from '../model'
import type { TaskEngineDeps } from './deps'
import { MAIN } from './helpers'
import {
  type WorktreePathMapping,
  mergeTargetsFor,
  relocateWorktreeFile,
  resolveRealMappings,
  scopeRepoPath,
  worktreeKey,
  worktreePathMappings,
  worktreeRootsOf,
  worktreeWorkDir,
} from './worktree-paths'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import {
  isMultiRepoWorktree,
  repoLabel,
  recordStepFiles,
  stepFilesOutside,
  repoKey,
} from '../step-paths'
import { stepOf } from '../graph'
import { parseRemoteStepPaths } from '@shared/host-dispatch'

const MAX_UNCOMMITTED_LISTED = 50

export class TaskLanes {
  constructor(
    private readonly deps: Pick<TaskEngineDeps, 'git' | 'log' | 'worktrees'>,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow' | 'hosts'>,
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

  /** Records the files before a step with `allowed_paths` works; undefined where nothing can be. */
  async recordPathBase(task: TaskRecord, round: RoundRecord): Promise<PathBase[] | undefined> {
    if (!stepOf(task.workflow, round.stepId)?.allowedPaths?.length) return undefined
    const worktree = task.lanes.find((l) => l.id === round.lane)?.worktree ?? null
    const folder = worktree ? worktreeWorkDir(worktree) : task.projectPath
    const bases = await recordStepFiles(this.deps.git, folder, worktree)
    if (bases === null) {
      this.deps.log(
        'warn',
        `Changed files are not checked against allowed_paths outside Git: task=${task.id} step=${round.stepId}`,
      )
      return undefined
    }
    return bases
  }

  /**
   * The step's `allowed_paths` and, where rounds share its folder, those of the rounds `shares`
   * accepts that ran at the same time, so another's own paths are not held against it.
   */
  private allowedEntries(
    task: TaskRecord,
    round: RoundRecord,
    shares: (other: RoundRecord) => boolean,
  ): string[] {
    const entries = [...(stepOf(task.workflow, round.stepId)?.allowedPaths ?? [])]
    const since = round.startedAt ?? round.queuedAt
    for (const other of task.rounds) {
      if (other.id === round.id || other.startedAt === null || !shares(other)) continue
      if (other.endedAt !== null && other.endedAt < since) continue
      entries.push(...(stepOf(task.workflow, other.stepId)?.allowedPaths ?? []))
    }
    return [...new Set(entries)]
  }

  /** The files the round changed that its `allowed_paths` do not cover. */
  async outsideFiles(
    task: TaskRecord,
    round: RoundRecord,
    signal?: AbortSignal,
  ): Promise<OutsideFiles> {
    const allowed = stepOf(task.workflow, round.stepId)?.allowedPaths ?? []
    const bases = round.pathBase
    if (!bases || allowed.length === 0) return { files: [], error: null }
    const worktree = task.lanes.find((l) => l.id === round.lane)?.worktree ?? null
    // Parallel steps share the project folder without a worktree.
    const entries = this.allowedEntries(task, round, (other) => !worktree && !other.hostId)
    // Kettu asked the step to resolve these.
    const folder = worktree ? worktreeWorkDir(worktree) : task.projectPath
    const conflicts = new Set(
      (round.merge?.conflicts ?? []).map((file) =>
        path.relative(folder, path.join(worktree?.path ?? folder, file)).replace(/\\/g, '/'),
      ),
    )
    try {
      const files = await stepFilesOutside(this.deps.git, bases, entries, conflicts, signal)
      return { files, error: null }
    } catch (error) {
      return { files: [], error: (error as Error).message || 'git failed' }
    }
  }

  /**
   * Asks the paired computer which files a round there changed outside its `allowed_paths`. Null
   * when that computer cannot tell, and the step goes on unchecked.
   */
  async remoteOutsideFiles(
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<RemoteOutsideFiles | null> {
    const { hostId, sessionId } = round
    if (!hostId || !sessionId) return null
    if (!stepOf(task.workflow, round.stepId)?.allowedPaths?.length) return null
    const folder = round.projectPath ? repoKey(round.projectPath) : null
    const allowedPaths = this.allowedEntries(
      task,
      round,
      (other) =>
        other.hostId === hostId &&
        folder !== null &&
        Boolean(other.projectPath) &&
        repoKey(other.projectPath!) === folder,
    ).slice(0, MAX_CHECKED_STEP_PATHS)
    const answer = await this.parts.hosts.callRemote(
      { kind: 'check_step_paths', hostId, sessionId, allowedPaths },
      this.parts.hosts.remotePathsTimeoutMs(),
    )
    if (!answer.ok) {
      return { files: [], error: answer.message, offline: answer.code === 'offline' }
    }
    const checked = parseRemoteStepPaths(answer.data)
    if (checked?.recorded) {
      return { files: checked.files, more: checked.more, error: checked.error, offline: false }
    }
    this.deps.log(
      'warn',
      `Changed files are not checked against allowed_paths: ${
        checked
          ? 'the paired computer has no record of the files before the step, as outside Git'
          : `the paired computer runs a ${PRODUCT_NAME} that cannot report them`
      }: task=${task.id} step=${round.stepId} host=${hostId}`,
    )
    return null
  }

  /** Stops the workflow at a step that changed files outside its `allowed_paths`, naming them. */
  stickOutside(task: TaskRecord, round: RoundRecord, outside: OutsideFiles): string {
    const { files } = outside
    const more = Math.max(files.length - MAX_OUTSIDE_LISTED, 0) + (outside.more ?? 0)
    const listed = [...files.slice(0, MAX_OUTSIDE_LISTED), ...(more > 0 ? [`+${more}`] : [])]
    // Retry must go through the step again, not finish an end these files were never checked for.
    this.parts.flow.dropEnding(task, round)
    this.parts.flow.stick(round, 'paths_outside', listed.join('\n'))
    this.core.save(task)
    this.parts.flow.pump()
    return listed.join(', ')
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
  ): Promise<MergeResult> {
    const opts = signal ? { signal } : undefined
    const targets = mergeTargetsFor(into, source)
    const branch = source.branch
    for (let i = 0; i < targets.length; i++) {
      if (signal?.aborted) {
        return { merged: false, conflicts: [], error: 'The command was aborted' }
      }
      const target = targets[i]!
      if (await this.deps.git.contains(target.path, branch, opts)) continue
      if (signal?.aborted) {
        return { merged: false, conflicts: [], error: 'The command was aborted' }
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
        }
      }
    }
    return { merged: true, conflicts: [], error: null }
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
      const target = { projectPath: plan.projectPath, record: createdWorktree, into: [] }
      const result = await worktrees.remove(target, 'delete')
      if (!result.removed) {
        this.deps.log('warn', `Kept a cancelled lane worktree at ${createdWorktree.path}`)
      }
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
            if (
              !lane ||
              !source ||
              !branch ||
              lane.state === 'merged' ||
              lane.state === 'removed'
            ) {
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

      const result = await this.core.withWorktreeMergeLock(worktreeKey(step.into), async () => {
        const mergeResult = await this.mergeWorktreeBranch(
          step.into,
          step.source,
          `Merge ${step.branch}`,
          this.core.closeController.signal,
        )
        if (
          !mergeResult.merged &&
          mergeResult.error !== null &&
          !this.core.closeController.signal.aborted
        ) {
          // A retriggered or restarted launch may encounter an already-staged MERGE_HEAD.
          const mergeState = await this.worktreeMergeState(
            step.into,
            this.core.closeController.signal,
          )
          if (mergeState.merging || mergeState.conflicts.length > 0) {
            return { merged: false, conflicts: mergeState.conflicts, error: null }
          }
        }
        return mergeResult
      })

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
        // Keep the conflicting lane open and queued until its merge commit is verified.
        round.merge.conflicts = result.conflicts
        round.merge.error = result.error
        if (result.error !== null) {
          this.parts.flow.stick(round, 'merge_failed', result.error)
          this.core.save(task)
          this.parts.flow.pump()
          return 'abort'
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
      if (!lane || !source || !branch || lane.state === 'merged' || lane.state === 'removed') {
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        continue
      }
      const result = await this.core.withWorktreeMergeLock(lockKey, () => {
        if (signal?.aborted) {
          return Promise.resolve({
            merged: false,
            conflicts: [],
            error: 'The command was aborted',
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
      // Keep the conflicting lane open and queued until its merge commit is verified.
      round.merge.conflicts = result.conflicts
      round.merge.error = result.error
      if (result.error !== null) {
        this.parts.flow.stick(round, 'merge_failed', result.error)
        this.core.save(task)
        this.parts.flow.pump()
        return false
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
}
