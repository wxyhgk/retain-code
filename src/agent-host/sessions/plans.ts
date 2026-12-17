// Plans and workflow cards in a thread, linked to the sessions that carry them out, a plan's
// progress for the session list, and the token limit of the sessions an agent started.

import type { PlanProgress } from '@shared/agent-host'
import { WORKFLOW_CARD_TOOLS, workflowToolOfCall, type WorkflowCardTool } from '@shared/mcp-call'
import { firstLine } from '@shared/outline'
import {
  attachSessionToPlanItems,
  latestPlanInThread,
  mergePlanStepSessions,
} from '@shared/plan-subagents'
import {
  applyPatchInPlace,
  UnknownEntryError,
  type Patch,
  type PlanEntry,
  type PlanItem,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { agentEntryBefore } from '../artifacts/entries'
import { currentLocale, t } from '../i18n'
import { compactToolDiffPatch } from '../threads/diff-normalize'
import { workflowToolStructured } from '../workflow/tools'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { isConversationEntry } from './thread-entries'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

/** Whether a patch can change the latest plan, which the session's summary carries. */
function changesPlan(thread: ThreadState, patch: Patch): boolean {
  if (patch.op === 'entry.add') {
    return patch.entry.kind === 'plan' || (patch.entry.kind === 'user' && !patch.entry.steered)
  }
  if (patch.op === 'entry.update') {
    const kind = thread.byId[patch.id]?.kind
    return kind === 'plan' || kind === 'user'
  }
  return patch.op === 'thread.reset' || patch.op === 'thread.truncate'
}

/** Thread entry kinds that are external records rather than output of a running turn. */
const NON_TURN_OUTPUT_KINDS: ReadonlySet<ThreadEntry['kind']> = new Set([
  'turn_end',
  'git',
  'task_delivery',
  'remote_delegation',
  'takeover',
  'session_message',
])

/** Whether a patch applied during a turn adds visible output, work, or steered input to it. */
function isTurnOutputPatch(thread: ThreadState, patch: Patch): boolean {
  if (patch.op === 'entry.add') {
    if (NON_TURN_OUTPUT_KINDS.has(patch.entry.kind)) return false
    if (patch.entry.kind === 'agent') {
      return patch.entry.markdown !== '' || patch.entry.attachments.length > 0
    }
    if (patch.entry.kind === 'thought') return patch.entry.markdown !== ''
    return true
  }
  if (patch.op === 'entry.appendText' && patch.text !== '') {
    const kind = thread.byId[patch.id]?.kind
    return kind === 'agent' || kind === 'thought'
  }
  if (patch.op === 'entry.appendOutput' && patch.text !== '') {
    return thread.byId[patch.id]?.kind === 'tool'
  }
  if (patch.op === 'entry.update') {
    const entry = thread.byId[patch.id]
    if (!entry) return false
    if (entry.kind === 'plan') return true
    if (entry.kind === 'agent') {
      const changes = patch.changes as Partial<Extract<ThreadEntry, { kind: 'agent' }>>
      return (
        (typeof changes.markdown === 'string' && changes.markdown !== '') ||
        (Array.isArray(changes.attachments) && changes.attachments.length > 0)
      )
    }
  }
  return false
}

/** The id of the entry a patch is for, when the window left that entry in the store. */
function leftEntryOf(live: Live, patch: Patch): string | null {
  const id =
    patch.op === 'entry.add'
      ? patch.entry.id
      : patch.op === 'entry.update' ||
          patch.op === 'entry.appendText' ||
          patch.op === 'entry.appendOutput'
        ? patch.id
        : null
  if (id === null || id in live.thread.byId) return null
  // An entry put back after an edit has its position before it is added again.
  const pos = live.positions.get(id)
  return pos !== undefined && pos < live.windowFrom ? id : null
}

/** The latest plan's progress in the current turn; null without one, or for an empty plan. */
function planProgress({ order, byId }: ThreadState): PlanProgress | null {
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    // A non-steered user prompt starts a new turn; never leak a prior turn's plan into it.
    if (entry.kind === 'user' && !entry.steered) return null
    if (entry.kind !== 'plan') continue
    const { items } = entry
    if (items.length === 0) return null
    const index = items.findIndex((item) => item.status === 'in_progress')
    let lastDoneIndex = -1
    for (let j = items.length - 1; j >= 0; j--) {
      if (items[j]!.status === 'completed') {
        lastDoneIndex = j
        break
      }
    }
    return {
      done: items.filter((item) => item.status === 'completed').length,
      total: items.length,
      current: index === -1 ? null : { index, text: firstLine(items[index]!.content) },
      ...(lastDoneIndex === -1
        ? {}
        : {
            lastCompleted: { index: lastDoneIndex, text: firstLine(items[lastDoneIndex]!.content) },
          }),
    }
  }
  return null
}

export class SessionPlans {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'diagnostics' | 'settings'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'cancel' | 'checkpoints'>,
  ) {}

  /**
   * The ceiling on what a session an agent started may use, once it is past it. A Bot's work has
   * limits of its own.
   */
  tokenLimitReached(live: Live): number | null {
    if (live.record.startedBy === undefined || live.record.origin !== 'user') return null
    const limit = this.deps.settings().startedSessions?.tokens ?? null
    const usage = live.thread.session.usage
    if (limit === null || !usage) return null
    // Most agents give a turn's tokens only at its end, so its context stands for them until then.
    const spent = usage.tokens ? usage.tokens.total - (usage.tokens.cacheRead ?? 0) : 0
    return Math.max(spent, usage.pending ? 0 : usage.used) > limit ? limit : null
  }

  /** Stops a turn an agent asked for once its session is past the ceiling; the user's own go on. */
  checkTokenLimit(live: Live): void {
    const turn = live.turn
    if (!turn || turn.ended || turn.cancelRequested || live.userTurn || live.replaying) return
    if (turn.tokenLimit !== undefined) return
    const limit = this.tokenLimitReached(live)
    if (limit === null) return
    turn.tokenLimit = limit
    // Not within the patch that brought the count, which may be a turn's end being written.
    queueMicrotask(() => {
      if (this.core.stopped || live.turn !== turn || turn.ended) return
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.core.nextId(live),
            severity: 'warning',
            title: t('notice.startedTokens.title'),
            description: t('notice.startedTokens.description', {
              limit: limit.toLocaleString(currentLocale()),
            }),
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      void this.parts.cancel.cancel(live.id).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not stop ${live.id} at its token limit: ${(error as Error).message}`,
        )
      })
    })
  }

  /** 读取带脏标记缓存的计划进度，避免流式/高频 summary 每次倒扫全量 thread.order。 */
  planProgressOf(live: Live): PlanProgress | null {
    if (live.planProgressDirty) {
      live.cachedPlanProgress = planProgress(live.thread)
      live.planProgressDirty = false
    }
    return live.cachedPlanProgress
  }

  /** Applies one patch and queues it to send; false for one the thread could not take. */
  private apply(live: Live, patch: Patch): boolean {
    const late = this.parts.checkpoints.leftOut(live) > 0 ? leftEntryOf(live, patch) : null
    if (late !== null) {
      if (patch.op === 'entry.add') {
        const compacted = compactToolDiffPatch(live.thread, patch)
        return this.parts.checkpoints.addBack(
          live,
          compacted.op === 'entry.add' ? compacted.entry : patch.entry,
        )
      }
      this.parts.checkpoints.updateLate(live, late, patch)
      return false
    }
    const normalized = compactToolDiffPatch(live.thread, patch)
    try {
      live.thread = applyPatchInPlace(live.thread, normalized)
    } catch (error) {
      if (!(error instanceof UnknownEntryError)) throw error
      // A bug in the mapper, not in the agent: recorded, and the patch is not sent.
      this.deps.diagnostics.log('error', `Session ${live.id}: ${error.message}`)
      return false
    }
    if (
      normalized.op === 'entry.add' &&
      !live.record.hasMessages &&
      isConversationEntry(normalized.entry)
    ) {
      live.record.hasMessages = true
    }
    if (
      live.turn &&
      !live.replaying &&
      !live.turn.hadOutput &&
      isTurnOutputPatch(live.thread, normalized)
    ) {
      live.turn.hadOutput = true
    }
    this.core.track(live, normalized)
    live.queue.push(normalized)
    return true
  }

  /** Applies `patch` while maintaining step-to-child session links on plan entries. */
  applyWithPlanLinks(live: Live, patch: Patch): { applied: boolean; changedPlan: boolean } {
    const normalized = this.enrichPlanPatch(live, patch)
    if (this.apply(live, normalized) === false) return { applied: false, changedPlan: false }
    let changedPlan = changesPlan(live.thread, normalized)
    if (
      normalized.op === 'entry.add' &&
      (normalized.entry.kind === 'subagent' || normalized.entry.kind === 'session_started')
    ) {
      if (this.linkChildToActivePlan(live, normalized.entry.sessionId)) {
        changedPlan = true
      }
    }
    if (changedPlan) live.planProgressDirty = true
    return { applied: true, changedPlan }
  }

  /** Preserves and attaches linked child session ids when a plan entry is added or updated. */
  private enrichPlanPatch(live: Live, patch: Patch): Patch {
    if (patch.op === 'entry.update') {
      const existing = live.thread.byId[patch.id]
      if (existing?.kind === 'plan') {
        const incoming = (patch.changes as Partial<PlanEntry>).items
        if (Array.isArray(incoming)) {
          let merged = mergePlanStepSessions(existing.items, incoming, { mode: 'update' })
          if (live.replayPlanItems) {
            merged = mergePlanStepSessions(live.replayPlanItems, merged, {
              mode: 'new_turn',
              allowedSessionIds: this.knownPlanSessionIds(live.id, live.replayPlanItems),
            })
          }
          return { ...patch, changes: { ...patch.changes, items: merged } }
        }
      }
      return patch
    }

    if (patch.op === 'entry.add' && patch.entry.kind === 'plan') {
      let merged = patch.entry.items
      const previous = latestPlanInThread(live.thread)
      if (previous) {
        merged = mergePlanStepSessions(previous.entry.items, merged, { mode: 'new_turn' })
      }
      if (live.replayPlanItems) {
        merged = mergePlanStepSessions(live.replayPlanItems, merged, {
          mode: 'new_turn',
          allowedSessionIds: this.knownPlanSessionIds(live.id, live.replayPlanItems),
        })
      }
      if (!live.replaying && (!previous || !previous.ownTurn)) {
        const order = live.thread.order
        let turnStart = 0
        for (let i = order.length - 1; i >= 0; i--) {
          const entry = live.thread.byId[order[i]!]
          if (entry?.kind === 'user' && !entry.steered && !entry.from && !entry.approval) {
            turnStart = i + 1
            break
          }
        }
        for (let i = turnStart; i < order.length; i++) {
          const entry = live.thread.byId[order[i]!]
          if (!entry || (entry.kind !== 'subagent' && entry.kind !== 'session_started')) continue
          if (!this.isSessionActiveInHost(entry.sessionId)) continue
          const linked = attachSessionToPlanItems(merged, entry.sessionId, {
            allowPendingFallback: false,
            childText: this.childTextHint(entry.sessionId),
          })
          if (linked) merged = linked
        }
      }
      return merged === patch.entry.items
        ? patch
        : { op: 'entry.add', entry: { ...patch.entry, items: merged } }
    }

    return patch
  }

  /** Attaches a newly spawned child/subagent session to the active step of the session's plan. */
  private linkChildToActivePlan(live: Live, childId: string): boolean {
    const latest = latestPlanInThread(live.thread)
    if (!latest) return false
    if (!latest.ownTurn && !latest.hasActiveStep) return false
    const nextItems = attachSessionToPlanItems(latest.entry.items, childId, {
      allowPendingFallback: latest.ownTurn,
      childText: this.childTextHint(childId),
    })
    if (!nextItems) return false
    return this.apply(live, {
      op: 'entry.update',
      id: latest.entry.id,
      changes: { items: nextItems },
    })
  }

  private childTextHint(childId: string): string | null {
    const childLive = this.core.live.get(childId)
    const record = childLive?.record ?? this.core.records.get(childId)
    if (!record) return null
    const title = childLive?.thread.session.title ?? record.title
    const parts = [title, record.description].filter((part): part is string =>
      Boolean(part?.trim()),
    )
    return parts.length > 0 ? parts.join(' ') : null
  }

  private isSessionActiveInHost(childId: string): boolean {
    const childLive = this.core.live.get(childId)
    if (!childLive) return false
    const { status } = childLive.thread.session
    return status === 'running' || status === 'starting' || status === 'awaiting_permission'
  }

  private knownPlanSessionIds(parentId: string, items: readonly PlanItem[]): ReadonlySet<string> {
    const allowed = new Set<string>()
    for (const item of items) {
      for (const id of item.sessionIds ?? []) {
        if (id !== parentId && (this.core.live.has(id) || this.core.records.has(id))) {
          allowed.add(id)
        }
      }
    }
    return allowed
  }

  /**
   * 记录 Kettu 内置 MCP 服务端刚完成的工作流卡片工具结果：
   * 当部分 ACP 客户端（如 agy）在 MCP 工具完成帧中省略 `content` / `rawOutput` 时，
   * 可在对应 `ToolEntry` 进入终态时兜底回填 `structured` 与文本输出，确保交互卡片正常渲染。
   */
  workflowToolCalled(sessionId: string, toolName: string, result: CallToolResult): void {
    const entry = Object.entries(WORKFLOW_CARD_TOOLS).find(([, name]) => name === toolName)
    if (!entry) return
    const live = this.core.live.get(sessionId)
    if (!live) return
    const text = (result.content ?? [])
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim()
    const structured = workflowToolStructured(toolName, result.structuredContent)
    if (text === '' && structured === undefined) return
    live.pendingWorkflowResults.push({
      tool: entry[0] as WorkflowCardTool,
      text,
      ...(structured ? { structured } : {}),
    })
    if (live.pendingWorkflowResults.length > 16) live.pendingWorkflowResults.shift()
  }

  /** 收集重放前线程内已具备输出或结构化数据的工作流卡片工具条目，供重放时按 ID 兜底恢复。 */
  snapshotWorkflowToolResults(
    thread: ThreadState,
  ): Map<string, { content: ToolEntry['content']; structured?: Record<string, unknown> }> | null {
    const kept = new Map<
      string,
      { content: ToolEntry['content']; structured?: Record<string, unknown> }
    >()
    for (const id of thread.order) {
      const entry = thread.byId[id]
      if (entry?.kind !== 'tool') continue
      if (!workflowToolOfCall(entry.title, entry.rawInput)) continue
      if (entry.structured === undefined && entry.content.length === 0) continue
      kept.set(entry.id, {
        content: entry.content,
        ...(entry.structured !== undefined ? { structured: entry.structured } : {}),
      })
    }
    return kept.size > 0 ? kept : null
  }

  /** 在 `session/load` 重放期间，为省略输出的工作流卡片工具条目按 ID 恢复之前保留的 `structured` 与 `content`。 */
  restoreReplayedWorkflowToolPatch(live: Live, patch: Patch): Patch {
    const saved = live.replayWorkflowResults
    if (!saved) return patch
    if (patch.op === 'entry.add') {
      const entry = patch.entry
      if (entry.kind !== 'tool' || (entry.status !== 'completed' && entry.status !== 'failed')) {
        return patch
      }
      if (!workflowToolOfCall(entry.title, entry.rawInput)) return patch
      const prior = saved.get(entry.id)
      if (!prior) return patch
      const needStructured = entry.structured === undefined && prior.structured !== undefined
      const needContent = entry.content.length === 0 && prior.content.length > 0
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.add',
        entry: {
          ...entry,
          ...(needStructured ? { structured: prior.structured } : {}),
          ...(needContent ? { content: prior.content } : {}),
        },
      }
    }
    if (patch.op === 'entry.update') {
      const existing = live.thread.byId[patch.id]
      if (existing?.kind !== 'tool') return patch
      const changes = patch.changes as Partial<Omit<ToolEntry, 'id' | 'kind'>>
      const nextStatus = changes.status ?? existing.status
      if (nextStatus !== 'completed' && nextStatus !== 'failed') return patch
      const title = typeof changes.title === 'string' ? changes.title : existing.title
      const rawInput = changes.rawInput ?? existing.rawInput
      if (!workflowToolOfCall(title, rawInput)) return patch
      const prior = saved.get(patch.id)
      if (!prior) return patch
      const effectiveStructured = changes.structured ?? existing.structured
      const effectiveContent = changes.content ?? existing.content
      const needStructured = effectiveStructured === undefined && prior.structured !== undefined
      const needContent = effectiveContent.length === 0 && prior.content.length > 0
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.update',
        id: patch.id,
        changes: {
          ...changes,
          ...(needStructured ? { structured: prior.structured } : {}),
          ...(needContent ? { content: prior.content } : {}),
        },
      }
    }
    return patch
  }

  /** 为终态工作流工具条目按 FIFO 补齐缺失的 `structured` 与 `content`，不覆盖已有输出。 */
  enrichWorkflowToolPatch(live: Live, patch: Patch): Patch {
    const take = (tool: WorkflowCardTool) => {
      const index = live.pendingWorkflowResults.findIndex((item) => item.tool === tool)
      if (index < 0) return null
      return live.pendingWorkflowResults.splice(index, 1)[0]!
    }
    if (patch.op === 'entry.add') {
      const entry = patch.entry
      if (entry.kind !== 'tool' || (entry.status !== 'completed' && entry.status !== 'failed')) {
        return patch
      }
      const cardTool = workflowToolOfCall(entry.title, entry.rawInput)
      if (!cardTool) return patch
      const pending = take(cardTool)
      if (!pending) return patch
      const needStructured = entry.structured === undefined && pending.structured !== undefined
      const needContent = entry.content.length === 0 && pending.text !== ''
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.add',
        entry: {
          ...entry,
          ...(needStructured ? { structured: pending.structured } : {}),
          ...(needContent ? { content: [{ type: 'markdown', markdown: pending.text }] } : {}),
        },
      }
    }
    if (patch.op === 'entry.update') {
      const existing = live.thread.byId[patch.id]
      if (existing?.kind !== 'tool') return patch
      const nextStatus = (patch.changes as Partial<ToolEntry>).status
      if (
        (nextStatus !== 'completed' && nextStatus !== 'failed') ||
        existing.status === 'completed' ||
        existing.status === 'failed'
      ) {
        return patch
      }
      const changes = patch.changes as Partial<Omit<ToolEntry, 'id' | 'kind'>>
      const title = typeof changes.title === 'string' ? changes.title : existing.title
      const rawInput = changes.rawInput ?? existing.rawInput
      const cardTool = workflowToolOfCall(title, rawInput)
      if (!cardTool) return patch
      const pending = take(cardTool)
      if (!pending) return patch
      const effectiveStructured = changes.structured ?? existing.structured
      const effectiveContent = changes.content ?? existing.content
      const needStructured = effectiveStructured === undefined && pending.structured !== undefined
      const needContent = effectiveContent.length === 0 && pending.text !== ''
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.update',
        id: patch.id,
        changes: {
          ...changes,
          ...(needStructured ? { structured: pending.structured } : {}),
          ...(needContent ? { content: [{ type: 'markdown', markdown: pending.text }] } : {}),
        },
      }
    }
    return patch
  }

  /**
   * The plan an agent set through the plan tool: the turn's plan entry takes it, as an agent's own
   * todo list would, or a new entry goes in. False for a session that is not in memory.
   */
  planSet(sessionId: string, items: PlanItem[]): boolean {
    const live = this.core.live.get(sessionId)
    if (!live) return false
    const current = live.scope.planId ? live.thread.byId[live.scope.planId] : undefined
    if (current?.kind === 'plan') {
      this.core.emit(live, [{ op: 'entry.update', id: current.id, changes: { items } }])
      return true
    }
    const id = this.core.nextId(live)
    live.scope.planId = id
    this.core.emit(live, [{ op: 'entry.add', entry: { kind: 'plan', id, items } }])
    return true
  }
}
