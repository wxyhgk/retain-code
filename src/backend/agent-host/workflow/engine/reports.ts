// What a step's agent hands in through Kettu's tools: its report, checked before it is taken, and
// the picks of who does the next steps.

import path from 'node:path'
import type { AgentId } from '@shared/thread'
import {
  type CheckLine,
  type CheckNext,
  type PickCheck,
  type ReportCheck,
  type StepDeliverable,
  isBackArrow,
} from '@shared/workflow'
import { HostError } from '../../errors'
import { arrowKey, outcomeOf, stepOf } from '../graph'
import type { RoundRecord, TaskRecord } from '../model'
import {
  type PickFacts,
  type PickInput,
  type WorkflowAgent,
  checkPick,
  effectiveAutoPool,
  withNamedModel,
} from '../picks'
import type { TaskEngineDeps, WrittenDocument } from './deps'
import { MAIN } from './helpers'
import {
  ReportAbortError,
  type ReportDeadline,
  type ReportMetrics,
  type ReportOptions,
  createReportDeadline,
} from './report-deadline'
import { worktreeKey, worktreeWorkDir } from './worktree-paths'
import type { TaskCore } from './core'
import type { TaskParts } from './parts'
import { type PendingSessionRequest, formatAskingRejection, questionOf } from '../ask-user'
import { isPickStuck, isReportStuck } from '../round-state'
import { endMergeRefusal } from '../end-merge'
import { PICK_TOOL } from '../tools'

/** Refused picks in a row before the task waits for the user. */
export const MAX_PICK_REFUSALS = 3

/** Per-file and total UTF-8 byte caps when embedding coordinator attachments for a remote step. */
export const REMOTE_ATTACHMENT_MAX_BYTES = 64 * 1024

export const REMOTE_ATTACHMENT_TOTAL_BYTES = 128 * 1024

export interface ReportInput {
  outcome: string | null
  note: string | null
  artifactId: string | null
  /** Files, by a path absolute or from the step's folder, and links it hands over. */
  deliverables?: StepDeliverable[] | null
  /** What the step asks the user, in place of a report. */
  question?: string | null
}

export interface ReportResult {
  accepted: boolean
  checks: CheckLine<ReportCheck>[]
  next: CheckNext
  /** What the agent picks from, when it must pick who does the next steps. */
  facts: PickFacts | null
}

export interface PickResult {
  accepted: boolean
  checks: { step: string; lines: CheckLine<PickCheck>[] }[]
  next: CheckNext
}

/** 锁外只读校验最多重检次数（防止极端并发下锁外快照失效导致在锁内等待只读 I/O）。 */
const MAX_REPORT_VERIFY_ATTEMPTS = 3

interface PrecheckedDeliverable {
  item: StepDeliverable
  path: string | null
  exists: boolean
}

export interface PrecheckedReport {
  document?: {
    artifactId: string
    since: number
    written: WrittenDocument
  }
  deliverables?: {
    baseFolder: string
    items: PrecheckedDeliverable[]
  }
  uncommitted?: {
    key: string
    left: string[]
    error: string | null
  }
  outside?: OutsideFiles
}

/** The files a step changed outside its `allowed_paths`, or why they could not be told. */
export interface OutsideFiles {
  files: string[]
  /** Further files a paired computer counted but did not list. */
  more?: number
  error: string | null
}

export interface RemoteOutsideFiles extends OutsideFiles {
  /** The paired computer could not be reached. */
  offline: boolean
}

export class StepReports {
  /** 在途 report_step 调用的取消句柄集合，引擎关闭时统一中止。 */
  private readonly activeReports = new Set<() => void>()

  constructor(
    private readonly deps: Pick<
      TaskEngineDeps,
      'agents' | 'documents' | 'library' | 'log' | 'readAgentOptions' | 'sessions'
    >,
    private readonly core: TaskCore,
    private readonly parts: Pick<TaskParts, 'flow' | 'lanes' | 'picks' | 'titles' | 'turns'>,
  ) {}

  /** Aborts the reports still running. */
  close(): void {
    for (const cancel of [...this.activeReports]) cancel()
    this.activeReports.clear()
  }

  /** 检查当前轮次是否仍开放上报；若已关闭或等待挑人则直接给出拒绝响应（供无锁预检与锁内复核复用）。 */
  private closedReportResult(task: TaskRecord, round: RoundRecord): ReportResult | null {
    if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) {
      return {
        accepted: false,
        checks: [
          {
            check: 'step_open',
            ok: false,
            detail:
              'This workflow task is paused by its global circuit breaker and waiting for the user to extend or stop it. Stop and do not call report_step again until resumed.',
          },
        ],
        next: { kind: 'stop' },
        facts: null,
      }
    }
    const waitingPick =
      task.status === 'running' &&
      ((round.state === 'picking' && round.picks !== null) || isPickStuck(round))
    const openForReport =
      task.status === 'running' &&
      (round.state === 'working' || round.state === 'starting' || isReportStuck(round))
    if (openForReport) return null
    const pendingPickSteps = waitingPick
      ? round.picks!.needed.filter((s) => !round.picks!.made.includes(s))
      : []
    return {
      accepted: false,
      checks: [
        {
          check: 'step_open',
          ok: false,
          detail: waitingPick
            ? `Your report was accepted already; call pick_step_agents for ${pendingPickSteps.join(', ')}.`
            : `This step is not open for a report (task status: ${task.status}, round state: ${round.state}). Stop and do not call report_step again.`,
        },
      ],
      next: waitingPick ? { kind: 'pick', steps: pendingPickSteps } : { kind: 'stop' },
      facts: null,
    }
  }

  /** 并发检查交付物中的本地文件是否存在（纯只读 I/O，严禁在全局锁内调用）。 */
  async checkDeliverablesReadOnly(
    baseFolder: string,
    items: readonly StepDeliverable[],
  ): Promise<PrecheckedDeliverable[]> {
    return await Promise.all(
      items.map(async (item): Promise<PrecheckedDeliverable> => {
        if (item.kind !== 'file') return { item, path: null, exists: true }
        const file = path.resolve(baseFolder, item.path)
        const exists = await this.core.exists(file)
        return { item, path: file, exists }
      }),
    )
  }

  /**
   * 步骤会话上报入口：
   * 1. 无锁轻量快照与开放态快速路径（已关闭步骤立即返回 stop/pick，不等待全局锁）；
   * 2. 在全局锁外带服务端 deadline 与 AbortSignal 执行文档元数据、版本及交付文件只读校验；
   * 3. 排队获取锁（支持提前取消且跳过迟到提交）后仅做轻量状态复核与原子提交。
   */
  async report(
    sessionId: string,
    input: ReportInput,
    options?: ReportOptions,
  ): Promise<ReportResult> {
    if (input.question) return this.ask(sessionId, input.question)
    const totalStart = Date.now()
    const deadline = createReportDeadline(options)
    const cancelOnClose = () => deadline.abortByClose()
    this.activeReports.add(cancelOnClose)

    const fileCount = input.deliverables?.filter((item) => item.kind === 'file').length ?? 0
    const linkCount = input.deliverables?.filter((item) => item.kind === 'link').length ?? 0
    const metrics: ReportMetrics = {
      docVerifyMs: 0,
      filesVerifyMs: 0,
      gitVerifyMs: 0,
      lockWaitMs: 0,
      commitMs: 0,
      attempts: 0,
    }
    let lastTaskId = 'unknown'
    let lastRoundId = 'unknown'
    let lastStepId = 'unknown'

    // 脱敏收包诊断日志：仅记录 ID 与计数，绝不记录正文、note 或文件路径。
    this.deps.log(
      'info',
      `workflow.report received session=${sessionId} hasArtifact=${input.artifactId !== null} files=${fileCount} links=${linkCount} timeoutMs=${deadline.timeoutMs}`,
    )

    try {
      for (let attempt = 0; attempt < MAX_REPORT_VERIFY_ATTEMPTS; attempt++) {
        metrics.attempts = attempt + 1
        deadline.throwIfAborted('preflight')

        // 阶段 1：无锁快照检查——非步骤会话直接报错，已关闭/待挑人轮次零等待快速返回。
        const snapshot = this.core.roundOfSession(sessionId)
        if (!snapshot) {
          throw new HostError('restricted', 'This session does not work on a workflow step')
        }
        const snapTask = snapshot.task
        const snapRound = snapshot.round
        lastTaskId = snapTask.id
        lastRoundId = snapRound.id
        lastStepId = snapRound.stepId

        const closedFast = this.closedReportResult(snapTask, snapRound)
        if (closedFast) {
          this.deps.log(
            'info',
            `workflow.report closed_fast session=${sessionId} task=${lastTaskId} round=${lastRoundId} step=${lastStepId} next=${closedFast.next.kind} totalMs=${Date.now() - totalStart}`,
          )
          return closedFast
        }

        const snapStep = stepOf(snapTask.workflow, snapRound.stepId)!
        const snapLane = snapTask.lanes.find((l) => l.id === snapRound.lane)
        const snapWorktree = snapLane?.worktree ?? null
        const snapBaseFolder = snapWorktree ? worktreeWorkDir(snapWorktree) : snapTask.projectPath
        const snapSince = snapRound.startedAt ?? snapRound.queuedAt
        const snapOutcome =
          input.outcome === null
            ? snapStep.outcomes.length === 1
              ? snapStep.outcomes[0]!
              : undefined
            : outcomeOf(snapStep, input.outcome)
        const snapSplits = (snapOutcome?.to.length ?? 0) > 1
        const askingBlocks = snapRound.asking && this.pendingForAsking(sessionId, false).blocked

        // 阶段 2：在全局锁之外执行所有只读 I/O 校验（文档元数据/版本、交付文件 stat、只读 git 状态）。
        const prechecked: PrecheckedReport = {}
        if (!askingBlocks) {
          if (snapStep.handIn === 'document' && input.artifactId !== null) {
            deadline.throwIfAborted('verify_document')
            const docStart = Date.now()
            const written = await deadline.race(
              this.deps.documents.written(input.artifactId, sessionId, snapSince),
              'verify_document',
            )
            metrics.docVerifyMs += Date.now() - docStart
            prechecked.document = {
              artifactId: input.artifactId,
              since: snapSince,
              written,
            }
          }

          if (input.deliverables && input.deliverables.length > 0 && fileCount > 0) {
            deadline.throwIfAborted('verify_deliverables')
            const filesStart = Date.now()
            const items = await deadline.race(
              this.checkDeliverablesReadOnly(snapBaseFolder, input.deliverables),
              'verify_deliverables',
            )
            metrics.filesVerifyMs += Date.now() - filesStart
            prechecked.deliverables = { baseFolder: snapBaseFolder, items }
          }

          if (snapWorktree && !snapRound.merge && (snapRound.lane !== MAIN || snapSplits)) {
            deadline.throwIfAborted('verify_deliverables')
            const gitStart = Date.now()
            const checked = await deadline.race(
              this.parts.lanes.worktreeUncommitted(snapWorktree, deadline.signal),
              'verify_deliverables',
            )
            metrics.gitVerifyMs += Date.now() - gitStart
            prechecked.uncommitted = {
              key: worktreeKey(snapWorktree),
              left: checked.left,
              error: checked.error,
            }
          }

          if (snapRound.pathBase && !snapRound.merge) {
            deadline.throwIfAborted('verify_deliverables')
            const gitStart = Date.now()
            prechecked.outside = await deadline.race(
              this.parts.lanes.outsideFiles(snapTask, snapRound, deadline.signal),
              'verify_deliverables',
            )
            metrics.gitVerifyMs += Date.now() - gitStart
          }
        }

        // 阶段 3：带取消/超时感知地进入全局锁，复核轮次一致性并原子提交。
        const { value: commitOutcome, lockWaitMs } = await this.core.lockedCancellable<
          { kind: 'done'; result: ReportResult } | { kind: 'reverify' }
        >(deadline, async () => {
          const commitStart = Date.now()
          const found = this.core.roundOfSession(sessionId)
          if (!found) {
            throw new HostError('restricted', 'This session does not work on a workflow step')
          }
          const { task, round } = found
          lastTaskId = task.id
          lastRoundId = round.id
          lastStepId = round.stepId

          const closedNow = this.closedReportResult(task, round)
          if (closedNow) {
            metrics.commitMs += Date.now() - commitStart
            return { kind: 'done', result: closedNow }
          }

          // 复核轮次在锁外校验期间是否发生变化，若只读预检缓存缺失或过期则释放锁重检，严禁锁内等待只读 I/O。
          const step = stepOf(task.workflow, round.stepId)!
          const stillAskingBlocks = round.asking && this.pendingForAsking(sessionId, false).blocked
          if (!stillAskingBlocks) {
            const latestSince = round.startedAt ?? round.queuedAt
            const latestLane = task.lanes.find((l) => l.id === round.lane)
            const latestWorktree = latestLane?.worktree ?? null
            const latestBaseFolder = latestWorktree
              ? worktreeWorkDir(latestWorktree)
              : task.projectPath
            const latestOutcome =
              input.outcome === null
                ? step.outcomes.length === 1
                  ? step.outcomes[0]!
                  : undefined
                : outcomeOf(step, input.outcome)
            const latestSplits = (latestOutcome?.to.length ?? 0) > 1
            const needsDoc = step.handIn === 'document' && input.artifactId !== null
            const docStale =
              needsDoc &&
              (!prechecked.document ||
                prechecked.document.artifactId !== input.artifactId ||
                prechecked.document.since !== latestSince)
            const filesStale =
              fileCount > 0 &&
              (!prechecked.deliverables || prechecked.deliverables.baseFolder !== latestBaseFolder)
            const uncommittedStale =
              latestWorktree !== null &&
              !round.merge &&
              (round.lane !== MAIN || latestSplits) &&
              (!prechecked.uncommitted ||
                prechecked.uncommitted.key !== worktreeKey(latestWorktree))
            if (docStale || filesStale || uncommittedStale) {
              metrics.commitMs += Date.now() - commitStart
              return { kind: 'reverify' }
            }
          }

          const result = await this.applyReport(task, round, sessionId, input, {
            remote: false,
            prechecked,
            deadline,
          })
          metrics.commitMs += Date.now() - commitStart
          return { kind: 'done', result }
        })
        metrics.lockWaitMs += lockWaitMs

        if (commitOutcome.kind === 'reverify') continue

        this.deps.log(
          'info',
          `workflow.report done session=${sessionId} task=${lastTaskId} round=${lastRoundId} step=${lastStepId} accepted=${commitOutcome.result.accepted} next=${commitOutcome.result.next.kind} docVerifyMs=${metrics.docVerifyMs} filesVerifyMs=${metrics.filesVerifyMs} gitVerifyMs=${metrics.gitVerifyMs} lockWaitMs=${metrics.lockWaitMs} commitMs=${metrics.commitMs} totalMs=${Date.now() - totalStart} attempts=${metrics.attempts}`,
        )
        return commitOutcome.result
      }

      // 连续多次并发变动仍未能完成一致预检：返回明确重试错误，不挂起也不在锁内强等只读 I/O。
      throw new ReportAbortError(
        'timeout',
        'commit',
        'report_step could not complete because the step state changed concurrently during verification. Please retry report_step.',
      )
    } catch (error) {
      if (error instanceof ReportAbortError) {
        this.deps.log(
          'warn',
          `workflow.report aborted session=${sessionId} task=${lastTaskId} round=${lastRoundId} step=${lastStepId} code=${error.code} stage=${error.stage} docVerifyMs=${metrics.docVerifyMs} filesVerifyMs=${metrics.filesVerifyMs} gitVerifyMs=${metrics.gitVerifyMs} lockWaitMs=${metrics.lockWaitMs} commitMs=${metrics.commitMs} totalMs=${Date.now() - totalStart} attempts=${metrics.attempts}`,
        )
      }
      throw error
    } finally {
      this.activeReports.delete(cancelOnClose)
      deadline.dispose()
    }
  }

  /** The step waits for the user's answer to `question`, which their reply in its session gives. */
  ask(sessionId: string, question: string): Promise<ReportResult> {
    return this.core.locked(() => {
      const found = this.core.roundOfSession(sessionId)
      if (!found) throw new HostError('restricted', 'This session does not work on a workflow step')
      const { task, round } = found
      const closed = this.closedReportResult(task, round)
      if (closed && closed.next.kind !== 'pick') return closed
      const pending = round.asking ? this.pendingForAsking(sessionId, false) : null
      if (pending?.blocked) {
        const detail = formatAskingRejection(pending.items)
        const checks: ReportResult['checks'] = [{ check: 'answered', ok: false, detail }]
        return { accepted: false, checks, next: { kind: 'retry' }, facts: null }
      }
      this.parts.turns.resumeStuck(round, false)
      this.parts.turns.resumedFromStuck.delete(round.id)
      round.question = questionOf(question)!
      round.reminded = false
      this.core.save(task)
      this.parts.flow.pump()
      return { accepted: true, checks: [], next: { kind: 'user' }, facts: null }
    })
  }

  private pendingForAsking(
    sessionId: string | null,
    remote: boolean,
  ): { blocked: boolean; items: readonly PendingSessionRequest[] } {
    if (remote || sessionId === null) return { blocked: true, items: [] }
    if (this.deps.sessions.pendingRequests !== undefined) {
      const items = this.deps.sessions.pendingRequests(sessionId)
      return { blocked: items.length > 0, items }
    }
    if (this.deps.sessions.hasPending !== undefined) {
      return { blocked: this.deps.sessions.hasPending(sessionId), items: [] }
    }
    return { blocked: true, items: [] }
  }

  /** Unified report validation and advancement shared by MCP `report_step` and structured reports. */
  async applyReport(
    task: TaskRecord,
    round: RoundRecord,
    sessionId: string,
    input: ReportInput,
    mode: {
      remote: boolean
      structured?: boolean
      prebuiltDocument?: RoundRecord['document']
      prechecked?: PrecheckedReport
      deadline?: ReportDeadline
    },
  ): Promise<ReportResult> {
    const deadline = mode.deadline
    const step = stepOf(task.workflow, round.stepId)!
    const checks: CheckLine<ReportCheck>[] = []
    const line = (check: ReportCheck, ok: boolean, detail: string | null = null) =>
      checks.push({ check, ok, detail: ok ? null : detail })
    const refused = (): ReportResult => ({
      accepted: false,
      checks,
      next: { kind: 'retry' },
      facts: null,
    })
    const closed = this.closedReportResult(task, round)
    if (closed) return closed
    line('step_open', true)
    if (round.question) {
      line('answered', false, formatAskingRejection([]))
      return refused()
    }
    const checkPaths = async (known?: OutsideFiles): Promise<ReportResult | null> => {
      if (!round.pathBase && !known) return null
      const outside = known ?? (await this.parts.lanes.outsideFiles(task, round, deadline?.signal))
      deadline?.throwIfAborted('commit')
      if (outside.error !== null) {
        line(
          'allowed_paths',
          false,
          `Could not check the changed files against allowed_paths (${outside.error}). Resolve the Git error and report again.`,
        )
        return refused()
      }
      if (outside.files.length === 0) return null
      const listed = this.parts.lanes.stickOutside(task, round, outside)
      line('allowed_paths', false, `This step changed files outside its allowed_paths: ${listed}.`)
      return { accepted: false, checks, next: { kind: 'stuck' }, facts: null }
    }
    if (round.asking) {
      // Reconcile against live pending requests in memory so already-settled or empty-answer
      // questions never deadlock report_step, and include actionable details when a real one blocks.
      const pending = this.pendingForAsking(round.sessionId, mode.remote)
      if (!pending.blocked) {
        round.asking = false
        this.parts.turns.unpause(round.id)
        this.core.save(task)
      } else {
        line('answered', false, formatAskingRejection(pending.items))
        return refused()
      }
    }
    const outcome =
      input.outcome === null
        ? step.outcomes.length === 1
          ? step.outcomes[0]!
          : undefined
        : outcomeOf(step, input.outcome)
    const names = step.outcomes.map((o) => `"${o.name}"`).join(', ')
    line('outcome', outcome !== undefined, `Report one of this step's outcomes: ${names}.`)
    const back = outcome ? isBackArrow(task.workflow, step.id, outcome) : false
    const note = input.note?.trim() || null
    const needsNote = step.handIn === 'note' || back
    line(
      'note',
      !needsNote || note !== null,
      back
        ? 'An outcome that sends work back needs a note that says what must change.'
        : 'This step hands in a note: say what you did and how you checked it.',
    )
    let document: RoundRecord['document'] = null
    if (step.handIn === 'document') {
      if (mode.remote || mode.structured) {
        if (mode.prebuiltDocument) {
          document = mode.prebuiltDocument
          line('document', true)
        } else {
          line(
            'document',
            false,
            'This step hands in a document; include a "document": { "title", "content" } object in your kettu-step-report block.',
          )
        }
      } else if (input.artifactId === null) {
        line(
          'document',
          false,
          'This step hands in a document artifact; pass its id as artifact_id.',
        )
      } else {
        const since = round.startedAt ?? round.queuedAt
        const preDoc = mode.prechecked?.document
        const written =
          preDoc && preDoc.artifactId === input.artifactId && preDoc.since === since
            ? preDoc.written
            : await (deadline
                ? deadline.race(
                    this.deps.documents.written(input.artifactId, sessionId, since),
                    'verify_document',
                  )
                : this.deps.documents.written(input.artifactId, sessionId, since))
        if (written.ok) {
          document = {
            artifactId: input.artifactId,
            version: written.version,
            title: written.title,
          }
          line('document', true)
        } else {
          line(
            'document',
            false,
            written.why === 'not_found'
              ? `No artifact ${input.artifactId} exists.`
              : written.why === 'not_document'
                ? `${input.artifactId} is not a document artifact; write one of type document.`
                : `This session wrote no version of ${input.artifactId} during this step; write your result into it first.`,
          )
        }
      }
    }
    const lane = task.lanes.find((l) => l.id === round.lane)
    const worktree = mode.remote ? null : (lane?.worktree ?? null)
    const deliverables: StepDeliverable[] = []
    if (input.deliverables && input.deliverables.length > 0) {
      const missing: string[] = []
      const baseFolder = worktree ? worktreeWorkDir(worktree) : task.projectPath
      const preFiles = mode.prechecked?.deliverables
      if (!mode.remote && preFiles && preFiles.baseFolder === baseFolder) {
        for (const checked of preFiles.items) {
          if (checked.item.kind === 'link') {
            deliverables.push({ ...checked.item })
          } else if (checked.exists && checked.path !== null) {
            deliverables.push({ ...checked.item, path: checked.path })
          } else {
            missing.push(checked.item.path)
          }
        }
      } else {
        for (const item of input.deliverables) {
          if (item.kind === 'link') {
            deliverables.push({ ...item })
            continue
          }
          if (mode.remote) {
            // 远端交付物文件位于目标主机文件系统上，不在本机检查存在性。
            deliverables.push({ ...item })
            continue
          }
          const file = path.resolve(baseFolder, item.path)
          const exists = await (deadline
            ? deadline.race(this.core.exists(file), 'verify_deliverables')
            : this.core.exists(file))
          if (exists) deliverables.push({ ...item, path: file })
          else missing.push(item.path)
        }
      }
      line(
        'deliverables',
        missing.length === 0,
        `These files you hand over are not there: ${missing.join(', ')}. Pass paths that exist, absolute or from your folder.`,
      )
    }
    const commitSignal = deadline?.signal ?? this.core.closeController.signal
    const hadMerge = Boolean(worktree && round.merge)
    if (worktree && round.merge) {
      deadline?.throwIfAborted('commit')
      const { merging, conflicts } = await this.parts.lanes.worktreeMergeState(
        worktree,
        commitSignal,
      )
      deadline?.throwIfAborted('commit')
      if (merging || conflicts.length > 0) {
        line(
          'merged',
          false,
          `The merge is not committed yet${conflicts.length > 0 ? `; these files still conflict: ${conflicts.join(', ')}` : ''}. Resolve and commit it.`,
        )
      } else if (round.merge.lanes.length > 0) {
        // The step's own changes are told apart before Kettu merges the other branches' into them.
        const refusal = await checkPaths()
        if (refusal) return refusal
        // Verify resolved branches via ancestry and merge any remaining arrival branches.
        const firstLaneBefore = round.merge.lanes[0]
        const ok = await this.parts.lanes.mergeArrivals(task, round, commitSignal)
        if (round.pathBase) {
          // A merge that failed runs again when the step is retried, which records the files anew.
          if (ok) round.pathBase = await this.parts.lanes.recordPathBase(task, round)
          else if (round.state === 'stuck') delete round.pathBase
          this.core.save(task)
        }
        deadline?.throwIfAborted('commit')
        const left = round.merge as RoundRecord['merge']
        if (!ok) {
          line(
            'merged',
            false,
            left?.error ?? 'Could not merge the parallel branch into this folder.',
          )
          return refused()
        }
        if (left && (left.conflicts.length > 0 || left.lanes.length > 0)) {
          const sameBranch = left.lanes[0] === firstLaneBefore
          line(
            'merged',
            false,
            left.conflicts.length > 0
              ? sameBranch
                ? `The merge is not committed yet; these files still conflict: ${left.conflicts.join(', ')}. Resolve and commit it.`
                : `The next branch conflicts in: ${left.conflicts.join(', ')}. Resolve and commit that merge too.`
              : 'The merge is not complete yet. Resolve and commit it.',
          )
        } else line('merged', true)
      } else line('merged', true)
    }
    const splits = (outcome?.to.length ?? 0) > 1
    if (worktree && (round.lane !== MAIN || splits)) {
      const preUncommitted = mode.prechecked?.uncommitted
      const currentKey = worktreeKey(worktree)
      const checked =
        !hadMerge && preUncommitted && preUncommitted.key === currentKey
          ? preUncommitted
          : await this.parts.lanes.worktreeUncommitted(worktree, commitSignal)
      deadline?.throwIfAborted('commit')
      if (checked.error !== null) {
        line(
          'committed',
          false,
          `Could not check uncommitted changes (${checked.error}). Resolve the git status error and retry reporting.`,
        )
      } else {
        line(
          'committed',
          checked.left.length === 0,
          `Commit your changes before reporting; not committed: ${checked.left.slice(0, 10).join(', ')}.`,
        )
      }
    }
    if (checks.some((c) => !c.ok) || !outcome) return refused()
    const pathsRefusal = await checkPaths(hadMerge ? undefined : mode.prechecked?.outside)
    if (pathsRefusal) return pathsRefusal
    if (round.pathBase || mode.prechecked?.outside) line('allowed_paths', true)

    // Final abort check before mutating task/round state.
    deadline?.throwIfAborted('commit')

    if (hadMerge && worktree) {
      await this.parts.lanes.relocateDescendantMergedDeliverables(
        task,
        round.lane,
        worktree,
        commitSignal,
      )
      deadline?.throwIfAborted('commit')
    }

    const needed = this.parts.picks.picksNeeded(task, round, outcome)
    const facts = needed.length > 0 ? await this.parts.picks.factsFor(task, needed) : null
    deadline?.throwIfAborted('commit')

    const wasUserResumed = this.parts.turns.dropResume(round.id)
    round.stuck = null
    round.limited = null
    round.reminded = false
    delete round.awaitingUser
    round.outcome = outcome.name
    if (outcome.end === null) this.parts.flow.dropEnding(task, round)
    round.note = note
    round.document = document
    if (deliverables.length > 0) round.deliverables = deliverables
    else delete round.deliverables
    if (round.merge) round.merge = null
    const reportSummary = [document?.title, note].filter(Boolean).join('\n')
    if (reportSummary) {
      this.parts.titles.maybeGenerateStepTitle(task, round, reportSummary, {
        directTitle: document?.title ?? null,
      })
    }
    if (back) {
      const key = arrowKey(step.id, outcome.name)
      const limit = (outcome.limit ?? task.workflow.sendBackLimit) + (task.extra[key] ?? 0)
      if ((task.arrows[key] ?? 0) >= limit) {
        this.parts.flow.stick(round, 'send_back_limit', `${step.name} -> ${outcome.name}`)
        this.core.save(task)
        this.parts.flow.pump()
        return { accepted: true, checks, next: { kind: 'stuck' }, facts: null }
      }
    }
    if (needed.length > 0) {
      round.state = 'picking'
      round.picks = { needed, made: [], refusals: 0 }
      round.reminded = false
      if (wasUserResumed) {
        this.parts.turns.markResumed(round.id, { reason: 'no_pick', detail: null })
      }
      for (const stepId of needed) {
        const waiting = task.waiting.find((w) => w.stepId === stepId)
        if (waiting) waiting.picker = round.id
      }
      this.core.save(task)
      return {
        accepted: true,
        checks,
        next: { kind: 'pick', steps: needed },
        facts,
      }
    }
    const next = await this.parts.flow.afterReport(task, round)
    if (next.kind === 'retry') {
      const before = checks.findIndex((c) => c.check === 'merged')
      if (before >= 0) checks.splice(before, 1)
      line('merged', false, endMergeRefusal(task, round))
      return refused()
    }
    return { accepted: true, checks, next, facts: null }
  }

  /** Who does the next steps, from the agent that reported. */
  pick(sessionId: string, picks: PickInput[]): Promise<PickResult> {
    return this.core.locked(async () => {
      const found = this.core.roundOfSession(sessionId)
      if (!found) throw new HostError('restricted', 'This session does not work on a workflow step')
      const { task, round } = found
      const refuse = (detail: string): PickResult => ({
        accepted: false,
        checks: [{ step: round.stepId, lines: [{ check: 'step', ok: false, detail }] }],
        next: { kind: 'retry' },
      })
      if (
        task.status !== 'running' ||
        task.circuitBreaker?.tripped ||
        round.pausedByCircuitBreaker ||
        (round.state !== 'picking' && !isPickStuck(round)) ||
        !round.picks ||
        !round.by
      ) {
        return refuse('Nothing waits for your pick now.')
      }
      if (round.question) return refuse(formatAskingRejection([], PICK_TOOL, round.question))
      if (isPickStuck(round)) {
        round.state = 'picking'
        round.stuck = null
        round.limited = null
        round.reminded = false
        round.picks.refusals = 0
      }
      const owed = round.picks.needed.filter((id) => !round.picks!.made.includes(id))
      let agents = this.deps.agents()
      if (this.deps.readAgentOptions) {
        const missingIds = new Set<AgentId>()
        for (const input of picks) {
          if (!owed.includes(input.step) || !input.model) continue
          const matched = agents.find(
            (agent) =>
              agent.id === input.agent &&
              !agent.disabled &&
              !agent.missing &&
              agent.models === null,
          )
          if (matched) missingIds.add(matched.id)
        }
        if (missingIds.size > 0) {
          for (const id of missingIds) {
            await this.deps.readAgentOptions(id).catch(() => {})
          }
          agents = this.deps.agents()
        }
      }
      const inherited = this.parts.picks.inheritedPick(task)
      const pool = effectiveAutoPool(task)
      const allowed = (agent: WorkflowAgent) =>
        this.deps.library.autoPick(agent.id, agent.apiKey).allowed
      const checks: PickResult['checks'] = []
      for (const picked of picks) {
        const input = withNamedModel(picked, agents)
        const step = stepOf(task.workflow, input.step)
        if (!step || !owed.includes(input.step)) {
          checks.push({
            step: input.step,
            lines: [
              {
                check: 'step',
                ok: false,
                detail: `Pick only for ${owed.map((id) => `"${id}"`).join(', ')}.`,
              },
            ],
          })
          continue
        }
        const { lines, reviewShared, resolved } = checkPick(
          input,
          step,
          task,
          agents,
          allowed,
          this.core.now(),
          inherited,
          pool,
        )
        checks.push({
          step: input.step,
          lines: [{ check: 'step', ok: true, detail: null }, ...lines],
        })
        if (lines.some((l) => !l.ok)) continue
        task.ahead[step.id] = {
          by: resolved,
          pickedBy: {
            kind: 'agent',
            stepId: round.stepId,
            roundId: round.id,
            agentId: round.by.agentId,
          },
          reason: input.reason.trim().slice(0, 300) || null,
          roundId: round.id,
        }
        if (reviewShared) round.reviewShared = true
        round.picks.made.push(step.id)
      }
      const refused = checks.some((c) => c.lines.some((l) => !l.ok))
      const still = round.picks.needed.filter((id) => !round.picks!.made.includes(id))
      if (refused) {
        round.picks.refusals++
        if (round.picks.refusals >= MAX_PICK_REFUSALS) {
          this.parts.flow.stick(round, 'picks_refused', null)
          this.core.save(task)
          this.parts.flow.pump()
          return { accepted: false, checks, next: { kind: 'stuck' } }
        }
      }
      if (still.length > 0) {
        this.core.save(task)
        return {
          accepted: !refused,
          checks,
          next: refused ? { kind: 'retry' } : { kind: 'pick', steps: still },
        }
      }
      round.picks.refusals = 0
      const next = await this.parts.flow.afterReport(task, round)
      return { accepted: true, checks, next }
    })
  }
}
