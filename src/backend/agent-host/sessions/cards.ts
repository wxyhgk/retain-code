// Cards a tool leaves in a thread: report drafts, memory, published tasks and generated forms. Of
// these only a form can hold up its tool's call, until it is sent, dismissed or ended.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type { GenUiState } from '@shared/genui'
import {
  MEMORY_PROPOSALS_WAITING,
  type MemoryDecision,
  type MemoryScope,
  type MemorySource,
} from '@shared/memory'
import type {
  FromDevice,
  GenUiEntry,
  MemoryWriteEntry,
  ProblemReportEntry,
  ProblemReportOutcome,
  TaskDeliveryEntry,
} from '@shared/thread'
import { agentEntryBefore, writePatch, type ArtifactWrite } from '../artifacts/entries'
import { HostError, invalidParams, notFound } from '../errors'
import type {
  GenUiAnswer,
  GenUiCreateRequest,
  GenUiCreateResult,
  GenUiUpdateRequest,
  GenUiUpdateResult,
} from '../genui/tools'
import { t } from '../i18n'
import { REPORTS_PER_DAY, type ReportDraft } from '../turns/report-tool'
import type { MemoryProposal, MemoryWritten, SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { SessionEntryMap } from './entry-map'

export class SessionCards {
  /** Blocking GenUI cards waiting for a user submission or dismissal, scoped by `(sessionId, entryId)`. */
  readonly genuiWaits = new SessionEntryMap<(answer: GenUiAnswer) => void>()
  /** Memory proposals and writes being answered or taken back, by session and entry, with who. */
  private readonly memoryAnswers = new Map<string, FromDevice | null>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'memory'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'botSessions' | 'checkpoints' | 'genUiCards' | 'release' | 'requestCards'
    >,
  ) {}

  /**
   * A problem report the agent drafted waits in its thread for the user to send. It does not mark
   * the session as waiting: the agent carries on, and nothing is sent until the user answers.
   */
  reportDrafted(sessionId: string, draft: ReportDraft): 'added' | 'none' | 'open' | 'daily' {
    const live = this.core.live.get(sessionId)
    if (!live) return 'none'
    const now = Date.now()
    const midnight = new Date(now).setHours(0, 0, 0, 0)
    let today = 0
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'problem_report') continue
      if (entry.outcome === null) return 'open'
      if (entry.at >= midnight) today++
    }
    if (today >= REPORTS_PER_DAY) return 'daily'
    const entry: ProblemReportEntry = {
      kind: 'problem_report',
      id: this.core.nextId(live),
      ...draft,
      at: now,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    // 待发送的草稿卡纳入会话保活并立刻落盘，防止切去总览/启动工作流期间被释放丢卡。
    this.parts.release.refreshRelease(live)
    if (!this.core.stopped && !live.closing) this.parts.checkpoints.checkpoint(live)
    return 'added'
  }

  /** What became of a drafted problem report, from the window or device that answered it first. */
  async answerReport(
    sessionId: string,
    entryId: string,
    outcome: ProblemReportOutcome,
    device?: FromDevice,
  ): Promise<void> {
    this.core.recordOf(sessionId)
    const live = await this.parts.release.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'problem_report') throw notFound(t('session.waiting.report.gone'))
    if (entry.outcome !== null) {
      throw new HostError('not_found', t('session.waiting.report.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    const changes = { outcome, ...(device ? { device } : {}) }
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    this.parts.release.refreshRelease(live)
    if (!this.core.stopped && !live.closing) this.parts.checkpoints.checkpoint(live)
  }

  /** A write to the artifacts service by the session, or by a subagent of it, goes in its thread. */
  artifactWritten(sessionId: string, write: ArtifactWrite): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    this.core.emit(live, [writePatch(live.thread, write, () => this.core.nextId(live, 'a'))])
  }

  /** A project memory write the session's agent made goes in its thread, with its Undo. */
  memoryWritten(sessionId: string, write: MemoryWritten): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    const entry: MemoryWriteEntry = {
      kind: 'memory',
      id: this.core.nextId(live),
      layer: write.layer,
      action: write.action,
      memoryId: write.memoryId,
      title: write.title,
      status: 'written',
      undo: write.undo,
      draft: null,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
  }

  /**
   * A global memory write the agent proposed waits in its thread for the user, unless the session
   * is not in memory or enough proposals wait already. It does not mark the session as waiting:
   * the agent carries on meanwhile.
   */
  memoryProposed(
    sessionId: string,
    proposal: MemoryProposal,
    added?: (entryId: string) => void,
  ): 'added' | 'closed' | 'full' {
    const live = this.core.live.get(sessionId)
    if (!live) return 'closed'
    let waiting = 0
    for (const item of Object.values(live.thread.byId)) {
      if (item.kind === 'memory' && item.status === 'proposed') waiting++
    }
    if (waiting >= MEMORY_PROPOSALS_WAITING) return 'full'
    const entry: MemoryWriteEntry = {
      kind: 'memory',
      id: this.core.nextId(live),
      layer: proposal.layer ?? 'global',
      action: proposal.action,
      memoryId: proposal.memoryId,
      title: proposal.title,
      status: 'proposed',
      undo: null,
      draft: proposal.draft,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    added?.(entry.id)
    return 'added'
  }

  /**
   * The answer to a proposed global or external-bot memory write, from the window or device that
   * answered first: `remember` writes it in the proposed layer as the session's agent's.
   */
  async answerMemory(
    sessionId: string,
    entryId: string,
    decision: MemoryDecision,
    device?: FromDevice,
  ): Promise<void> {
    const memory = this.deps.memory
    this.core.recordOf(sessionId)
    const live = await this.parts.release.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (
      !memory ||
      entry?.kind !== 'memory' ||
      (entry.layer !== 'global' && entry.layer !== 'bot')
    ) {
      throw notFound(t('session.waiting.memoryProposal.gone'))
    }
    const key = `${sessionId}\n${entryId}`
    const answering = this.memoryAnswers.get(key)
    if (entry.status !== 'proposed' || answering !== undefined) {
      throw new HostError('not_found', t('session.waiting.memoryProposal.answered'), {
        reason: ALREADY_ANSWERED,
        device: answering !== undefined ? answering : (entry.device ?? null),
      })
    }
    const from = device ? { device } : {}
    if (decision === 'skip') {
      this.core.emit(live, [
        { op: 'entry.update', id: entryId, changes: { status: 'declined', ...from } },
      ])
      return
    }
    this.memoryAnswers.set(key, device ?? null)
    try {
      let scope: MemoryScope
      if (entry.layer === 'bot') {
        const botId = this.parts.botSessions.botIdOfSession(sessionId)
        if (!botId) throw notFound(t('session.waiting.memoryProposal.gone'))
        scope = { layer: 'bot', botId }
      } else {
        scope = { layer: 'global' }
      }
      const by: MemorySource = { agentId: live.record.agentId, sessionId }
      let memoryId = entry.memoryId
      if (entry.action === 'forget') {
        if (memoryId === null) throw invalidParams(t('session.waiting.memoryProposal.noForget'))
        await memory.remove(scope, memoryId, by)
      } else {
        if (entry.draft === null) throw invalidParams(t('session.waiting.memoryProposal.noDraft'))
        const id = entry.action === 'update' ? memoryId : null
        memoryId = (await memory.save(scope, id, entry.draft, by)).entry.id
      }
      const changes = { status: 'accepted' as const, memoryId, ...from }
      this.core.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    } finally {
      this.memoryAnswers.delete(key)
    }
  }

  /** Takes an agent's project memory write back, while the entry is as that write left it. */
  async undoMemory(sessionId: string, entryId: string): Promise<void> {
    const memory = this.deps.memory
    this.core.recordOf(sessionId)
    const live = await this.parts.release.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (!memory || entry?.kind !== 'memory' || entry.status !== 'written' || entry.undo === null) {
      throw notFound(t('session.waiting.memoryUndo.gone'))
    }
    const key = `${sessionId}\n${entryId}`
    if (this.memoryAnswers.has(key)) throw notFound(t('session.waiting.memoryUndo.busy'))
    this.memoryAnswers.set(key, null)
    let result: 'undone' | 'changed' | 'gone'
    try {
      result = await memory.undo(entry.undo)
    } finally {
      this.memoryAnswers.delete(key)
    }
    if (result === 'undone') {
      this.core.emit(live, [
        { op: 'entry.update', id: entryId, changes: { status: 'undone', undo: null } },
      ])
      return
    }
    if (result === 'changed') {
      throw new HostError('conflict', t('session.waiting.memoryUndo.changed'), {
        reason: 'memory_changed',
      })
    }
    // Its record is gone for good, so the thread offers Undo no more.
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { undo: null } }])
    throw new HostError('not_found', t('session.waiting.memoryUndo.undone'), {
      reason: 'memory_gone',
    })
  }

  /**
   * A task this session's suggestion card started ended: what it delivered goes at the end of
   * the conversation, which is read back from storage if it is not open, without its agent.
   */
  taskDelivered(
    sessionId: string,
    delivery: Omit<TaskDeliveryEntry, 'kind' | 'id' | 'after'>,
  ): Promise<void> {
    return this.parts.requestCards.taskDelivered(sessionId, delivery)
  }

  /** The delivery of a task in the conversation it started from, for Save and Publish. */
  taskDelivery(sessionId: string, taskId: string): Promise<TaskDeliveryEntry | null> {
    return this.parts.requestCards.taskDelivery(sessionId, taskId)
  }

  /** The user asked the session's agent to publish the workflow a task delivered. */
  taskPublishAsked(sessionId: string, entryId: string): void {
    this.parts.requestCards.taskPublishAsked(sessionId, entryId)
  }

  /** Creates an inline GenUI card in the session thread; arms a wait when `blocking`. */
  genuiCreated(
    sessionId: string,
    req: GenUiCreateRequest,
    waitMs: number,
  ): GenUiCreateResult | null {
    return this.parts.genUiCards.genuiCreated(sessionId, req, waitMs)
  }

  /** Updates an existing inline GenUI card in place (spec, state patch, title, or status). */
  genuiUpdated(
    sessionId: string,
    entryId: string,
    req: GenUiUpdateRequest,
    waitMs: number,
  ): GenUiUpdateResult | null {
    return this.parts.genUiCards.genuiUpdated(sessionId, entryId, req, waitMs)
  }

  /** Persists local interactive state changes on an inline GenUI card without waking the agent. */
  saveGenUiState(sessionId: string, entryId: string, state: GenUiState): Promise<void> {
    return this.parts.genUiCards.saveGenUiState(sessionId, entryId, state)
  }

  /** Handles a GenUI card submission: resolves blocking waits or starts a passive follow-up turn. */
  submitGenUi(
    params: {
      sessionId: string
      entryId: string
      action: string
      label?: string
      summary?: string
      state: GenUiState
      payload?: GenUiState
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.genUiCards.submitGenUi(params, portId, device)
  }

  /** Dismisses a waiting or active GenUI card without submitting. */
  dismissGenUi(sessionId: string, entryId: string, device?: FromDevice): Promise<void> {
    return this.parts.genUiCards.dismissGenUi(sessionId, entryId, device)
  }

  /** Reads a GenUI card and its session's project path for Artifact promotion, persisting optional latest state first. */
  genuiForPromote(
    sessionId: string,
    entryId: string,
    state?: GenUiState,
  ): Promise<{ projectPath: string; entry: GenUiEntry }> {
    return this.parts.genUiCards.genuiForPromote(sessionId, entryId, state)
  }

  /** Records the Artifact id on a GenUI card after promoting it into the project's Artifacts. */
  genuiPromoted(sessionId: string, entryId: string, artifactId: string): Promise<void> {
    return this.parts.genUiCards.genuiPromoted(sessionId, entryId, artifactId)
  }

  settleBlockingGenUi(live: Live, options?: { notify?: boolean }): boolean {
    let settled = false
    for (const [requestId, entryId] of [...live.origins]) {
      if (!requestId.startsWith('genui:')) continue
      settled = true
      this.parts.genUiCards.settleGenUi(live.id, entryId, { kind: 'dismissed' })
    }
    if (settled && options?.notify !== false) this.core.persist(live)
    return settled
  }

  /**
   * Ends an unanswered blocking GenUI card with its turn or its session; false for a card of
   * another part.
   */
  endCard(live: Live, requestId: string, entryId: string): boolean {
    if (!requestId.startsWith('genui:')) return false
    this.parts.genUiCards.settleGenUi(live.id, entryId, { kind: 'ended' })
    return true
  }

  shutdown(): void {
    for (const resolve of this.genuiWaits.takeAll()) resolve({ kind: 'ended' })
  }
}
