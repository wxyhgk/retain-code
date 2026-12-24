// The entries a Bot's work adds to its chat: handoffs, notices, receipts, channel replies and
// requests, and how the work reports its delivery and is answered from the chat.

import type {
  BotWorkDeliveryAnswer,
  BotWorkDeliveryOp,
  BotWorkPermissionAnswer,
} from '@shared/bots'
import {
  type BotChannelReplyEntry,
  type BotDeliveryEntry,
  type BotHandoffDispatchRef,
  type BotHandoffEntry,
  type BotNoticeEntry,
  type BotReceiptEntry,
  type BotReceiptJob,
  type BotWorkRequestEntry,
  type FromDevice,
  type ToolEntry,
  threadEntries,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { allowOnceOption } from '../turns/attention'
import {
  CHECKS_FAILED_TEXT,
  checksPassed,
  deliveryFromReport,
  deliveryNextText,
  type BotDeliveryReport,
  deliverySynced,
  refusedDiscard,
  DeliveryGoesOnError,
} from '../bots/delivery'
import { HostError } from '../errors'
import type { SessionManagerDeps } from './deps'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { ANSWERS_KEPT } from './constants'
import { hasActiveWorktree } from './worktree-records'
import { normalizeWorktreeBaseBranch } from '@shared/branch-name'

export class BotEntries {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'diagnostics' | 'events' | 'git'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'activity' | 'botSessions' | 'checkpoints' | 'permissions' | 'release' | 'viewers'
    >,
  ) {}

  /** Appends an @Bot handoff event row inside a regular user session or Bot main chat. */
  addBotHandoffEntry(
    sessionId: string,
    params: {
      botId: string
      botName: string
      botHandle: string
      botSessionId: string | null
      prompt: string
      title?: string
      fromBot?: true
    },
  ): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: BotHandoffEntry = {
      kind: 'bot_handoff',
      id: this.core.nextId(live),
      botId: params.botId,
      botName: params.botName,
      botHandle: params.botHandle,
      botSessionId: params.botSessionId,
      prompt: params.prompt,
      status: 'sent',
      summary: null,
      ...(params.title ? { title: params.title } : {}),
      ...(params.fromBot ? { fromBot: true as const } : {}),
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.parts.checkpoints.checkpoint(live)
    this.core.touch(live.id)
    return entry.id
  }

  /** Updates an @Bot handoff row inside a regular session, reviving closed unarchived threads as needed. */
  async updateBotHandoffEntry(
    sessionId: string,
    entryId: string,
    changes: {
      status: 'sent' | 'completed' | 'failed'
      summary: string | null
      endedAt?: number
      dispatches?: BotHandoffDispatchRef[]
    },
  ): Promise<void> {
    let live = this.core.live.get(sessionId)
    if (!live) {
      const record = this.core.records.get(sessionId)
      // Skip deleted or archived source sessions without unarchiving or spawning an agent.
      if (!record || record.archivedAt !== undefined) return
      const storedEntry = await this.parts.checkpoints.readEntry(record, entryId)
      if (storedEntry?.entry.kind !== 'bot_handoff') return
      try {
        live = await this.parts.release.revive(sessionId)
      } catch {
        return
      }
    }
    if (live.thread.byId[entryId]?.kind !== 'bot_handoff') return
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    if (
      (changes.status === 'completed' || changes.status === 'failed') &&
      !this.parts.viewers.inFrontForUnread(live.id, live.sender)
    ) {
      live.unread = true
      this.parts.activity.updateBadge()
    }
    this.parts.checkpoints.checkpoint(live)
    this.core.touch(live.id)
  }

  /** Appends a visible notice entry to a Bot main session thread, reviving closed threads without starting an agent. */
  async addBotNotice(
    sessionId: string,
    notice: {
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
      cause?: 'reports_paused'
    },
    /** `once`: not again when the thread has it, and without marking the session unread. */
    options: { once?: true } = {},
  ): Promise<void> {
    const record = this.core.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    let live = this.core.live.get(sessionId)
    if (!live) {
      try {
        live = await this.parts.release.revive(sessionId)
      } catch {
        return
      }
    }
    if (
      options.once &&
      threadEntries(live.thread).some(
        (entry) =>
          entry.kind === 'notice' &&
          entry.title === notice.title &&
          entry.description === notice.description,
      )
    ) {
      return
    }
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: notice.severity,
          title: notice.title,
          ...(notice.description ? { description: notice.description } : {}),
          ...(notice.cause ? { cause: notice.cause } : {}),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    if (!options.once && !this.parts.viewers.inFrontForUnread(live.id, live.sender)) {
      live.unread = true
      this.parts.activity.updateBadge()
    }
    this.parts.checkpoints.checkpoint(live)
    this.core.touch(live.id)
  }

  /** Adds Kettu's line for something the user did to a Bot, such as pausing it, to its chat. */
  async addBotEvent(
    sessionId: string,
    event: { botId: string; botName: string; event: 'paused' | 'resumed'; at: number },
  ): Promise<void> {
    const record = this.core.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    let live = this.core.live.get(sessionId)
    if (!live) {
      try {
        live = await this.parts.release.revive(sessionId)
      } catch {
        return
      }
    }
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'bot_event',
          id: this.core.nextId(live),
          ...event,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.parts.checkpoints.checkpoint(live)
    this.core.touch(live.id)
  }

  /** Adds a Bot channel chat's reply line or waiting card, reviving a closed thread for it. */
  async addBotChannelReplyEntry(
    sessionId: string,
    draft: Omit<BotChannelReplyEntry, 'id' | 'after' | 'kind'>,
  ): Promise<string | null> {
    const record = this.core.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return null
    let live = this.core.live.get(sessionId)
    if (!live) {
      try {
        live = await this.parts.release.revive(sessionId)
      } catch {
        return null
      }
    }
    const entry: BotChannelReplyEntry = {
      kind: 'bot_channel_reply',
      ...draft,
      id: this.core.nextId(live),
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.parts.checkpoints.checkpoint(live)
    this.core.touch(live.id)
    return entry.id
  }

  /** Settles a Bot channel chat's waiting reply card: sent, kept in Kettu or failed. */
  async updateBotChannelReplyEntry(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<BotChannelReplyEntry, 'state' | 'body' | 'files' | 'by' | 'at' | 'edited' | 'error'>
    >,
  ): Promise<void> {
    const record = this.core.records.get(sessionId)
    if (!record) return
    let live = this.core.live.get(sessionId)
    if (!live) {
      try {
        live = await this.parts.release.revive(sessionId)
      } catch {
        return
      }
    }
    if (live.thread.byId[entryId]?.kind !== 'bot_channel_reply') return
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    this.parts.checkpoints.checkpoint(live)
    this.core.touch(live.id)
  }

  /**
   * Puts a job a Bot's chat handed out on that chat's receipt: on the row of the same job, else on
   * the card of the turn handing it out, else on a new card. A job an older dispatch card tracks
   * updates that card instead.
   */
  upsertBotReceiptJob(sessionId: string, botId: string, job: BotReceiptJob): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    const { order, byId } = live.thread
    for (const id of order) {
      const entry = byId[id]
      if (entry?.kind === 'bot_receipt' && entry.jobs.some((j) => j.requestId === job.requestId)) {
        const jobs = entry.jobs.map((j) => (j.requestId === job.requestId ? job : j))
        this.core.emit(live, [{ op: 'entry.update', id, changes: { jobs } }])
        this.core.touch(live.id)
        return
      }
      if (entry?.kind === 'bot_dispatch' && entry.requestId === job.requestId) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id,
            changes: { status: job.status, sessionId: job.sessionId, branch: job.branch },
          },
        ])
        this.core.touch(live.id)
        return
      }
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const entry = byId[order[i]!]
      if (!entry) continue
      if (entry.kind === 'user' || entry.kind === 'turn_end') break
      if (entry.kind === 'bot_receipt' && entry.botId === botId) {
        this.core.emit(live, [
          { op: 'entry.update', id: entry.id, changes: { jobs: [...entry.jobs, job] } },
        ])
        this.core.touch(live.id)
        return
      }
    }
    const entry: BotReceiptEntry = {
      kind: 'bot_receipt',
      id: this.core.nextId(live),
      botId,
      jobs: [job],
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.core.touch(live.id)
  }

  /**
   * Updates a Bot's notice or delivery card for a request in a chat, or adds it when `adds`, reviving
   * a closed chat without starting its agent.
   */
  async upsertBotRequestCard(
    sessionId: string,
    draft: Omit<BotNoticeEntry, 'id' | 'after'> | Omit<BotDeliveryEntry, 'id' | 'after'>,
    adds = true,
  ): Promise<void> {
    const record = this.core.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    let live = this.core.live.get(sessionId)
    if (!live) {
      try {
        live = await this.parts.release.revive(sessionId)
      } catch {
        return
      }
    }
    const existing = Object.values(live.thread.byId).find(
      (entry) =>
        entry.kind === draft.kind &&
        (entry as BotNoticeEntry | BotDeliveryEntry).requestId === draft.requestId,
    )
    if (existing) {
      this.core.emit(live, [{ op: 'entry.update', id: existing.id, changes: draft }])
    } else if (adds) {
      const entry = {
        ...draft,
        id: this.core.nextId(live),
        after: agentEntryBefore(live.thread),
      } as BotNoticeEntry | BotDeliveryEntry
      this.core.emit(live, [{ op: 'entry.add', entry }])
      if (!this.parts.viewers.inFrontForUnread(live.id, live.sender)) {
        live.unread = true
        this.parts.activity.updateBadge()
      }
    }
    this.parts.checkpoints.checkpoint(live)
    this.core.touch(live.id)
  }

  /**
   * Whether a local session currently owns an active Git worktree ('active'), previously owned
   * one that was removed ('removed'), ran in place without a worktree ('none'), or does not exist.
   */
  worktreeState(sessionId: string): 'active' | 'removed' | 'none' | null {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record) return null
    const worktree = record.worktree
    if (!worktree || worktree.path === '') return 'none'
    return worktree.removed === undefined ? 'active' : 'removed'
  }

  /**
   * The change a Bot work session made in its worktree: the branch it merges into, without the
   * remote's name, and the lines and files it changes against it; null without a worktree.
   */
  async botWorkChange(sessionId: string): Promise<{
    base: string | null
    added: number | null
    removed: number | null
    files: number | null
    uncommitted: number | null
  } | null> {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    const worktree = record?.worktree
    if (!worktree || worktree.path === '' || worktree.removed !== undefined) return null
    const git = this.deps.git()
    const cwd = worktree.cwd ?? worktree.path
    let base = normalizeWorktreeBaseBranch(worktree.base)
    if (!git || (worktree.repositories && worktree.repositories.length > 0)) {
      return { base, added: null, removed: null, files: null, uncommitted: null }
    }
    try {
      const status = await git.status(cwd)
      const remote = status.remote?.name
      base = normalizeWorktreeBaseBranch(worktree.base, remote)
      const context = await git.pullRequestContext(cwd, worktree.base, {
        preferLocalBase: true,
        ...(worktree.baseOid ? { baseOid: worktree.baseOid } : {}),
      })
      let added = 0
      let removed = 0
      for (const file of context.files) {
        added += file.insertions ?? 0
        removed += file.deletions ?? 0
      }
      const { staged, unstaged, untracked, conflicted } = status.changes
      return {
        base,
        added,
        removed,
        files: context.files.length,
        uncommitted: status.stale ? null : staged + unstaged + untracked + conflicted,
      }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the change of ${sessionId}: ${(error as Error).message}`,
      )
      return { base, added: null, removed: null, files: null, uncommitted: null }
    }
  }

  /** Whether the session is Bot work another computer sent, whose home keeps the Bot. */
  isRemoteBotWork(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return record?.origin === 'bot_work' && typeof record.bot?.homeHostId === 'string'
  }

  /**
   * `report_delivery` from Bot work another computer sent: kept on the session for its home to
   * read, with what the home last said of the user's answers; returns what the session does next.
   */
  async reportRemoteBotDelivery(sessionId: string, report: BotDeliveryReport): Promise<string> {
    const record = this.core.recordOf(sessionId)
    if (!this.isRemoteBotWork(sessionId)) {
      throw new HostError('forbidden', 'Only Bot work from another computer reports here.')
    }
    if (!hasActiveWorktree(record.worktree)) {
      throw new HostError(
        'conflict',
        'This work does not change code in a worktree of its own, so it has nothing to deliver.',
      )
    }
    const previous = record.botDelivery
    if (previous?.choice === 'discard' || previous?.cleanedAt !== undefined) {
      return deliveryNextText(previous)
    }
    if (!checksPassed(report)) return CHECKS_FAILED_TEXT
    const change = await this.botWorkChange(sessionId)
    const delivery = deliveryFromReport(
      previous,
      report,
      change,
      this.core.now(),
      normalizeWorktreeBaseBranch(record.worktree?.base),
    )
    record.botDelivery = delivery
    this.core.saveRecord(sessionId)
    return deliveryNextText(delivery)
  }

  /**
   * What the Bot's home computer asks of the delivery of work it sent here; only that computer
   * may, and only for its own work.
   */
  async botWorkDelivery(
    sessionId: string,
    op: BotWorkDeliveryOp,
    callerId: string | null,
  ): Promise<BotWorkDeliveryAnswer> {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (
      !record ||
      record.origin !== 'bot_work' ||
      typeof record.bot?.homeHostId !== 'string' ||
      callerId === null ||
      record.bot.homeHostId !== callerId
    ) {
      throw new HostError('forbidden', 'Only the Bot’s home computer reaches the work it sent.')
    }
    if (op.op === 'read') return { delivery: record.botDelivery ?? null }
    if (op.op === 'sync') {
      // The home's answers win; what the session reported stays as it reported it.
      record.botDelivery = deliverySynced(record.botDelivery, op.delivery)
      this.core.saveRecord(sessionId)
      return {}
    }
    // A merge done on the remote shows once the project's remote is fetched.
    if (op.why === 'merged')
      await this.deps
        .git()
        ?.fetch(record.projectPath)
        .catch(() => {})
    else if (record.botDelivery?.passedAt !== undefined) {
      return refusedDiscard(new DeliveryGoesOnError('reworked'))
    }
    const outcome = await this.parts.botSessions
      .removeBotWorktree(sessionId, op.why, {
        ...(op.turnEndedAt !== undefined ? { turnEndedAt: op.turnEndedAt } : {}),
        ...(op.explain ? { explain: true } : {}),
        ...(op.expected ? { expected: op.expected } : {}),
      })
      .catch(refusedDiscard)
    if (typeof outcome === 'object') return outcome
    return outcome === 'merged_kept' ? { result: 'kept', merged: true } : { result: outcome }
  }

  /** Inserts an escalated work-session request card into a Bot's main chat thread. */
  async addBotWorkRequestEntry(
    mainSessionId: string,
    draft: Omit<BotWorkRequestEntry, 'id' | 'after'>,
  ): Promise<string | null> {
    if (!this.core.records.has(mainSessionId)) return null
    const live = await this.parts.release.revive(mainSessionId)
    const requestId = draft.permission?.requestId
    if (!requestId) return null
    const existing = live.workRequests.get(requestId)
    if (existing) return existing.entryId
    const entryId = this.core.nextId(live)
    const entry: BotWorkRequestEntry = {
      ...draft,
      id: entryId,
      after: agentEntryBefore(live.thread),
    }
    live.workRequests.set(requestId, {
      entryId,
      workSessionId: draft.workSessionId,
      permission: draft.permission!,
    })
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.core.touch(live.id)
    this.core.persist(live)
    this.parts.activity.updateBadge()
    const permission = draft.permission!
    // 复用全站统一的 allowOnceOption 安全护栏，避免对表单/提问/计划/多行高危命令发出无效快捷审批按钮导致点击失败卡住。
    const toolForNotice: ToolEntry | undefined =
      permission.plan || permission.questions || permission.elicitation
        ? undefined
        : {
            kind: 'tool',
            id: entryId,
            title: draft.toolTitle,
            toolKind: draft.toolKind,
            status: 'pending',
            locations: draft.locations,
            content: [],
            ...(draft.rawInput !== undefined ? { rawInput: draft.rawInput } : {}),
            permission,
            permissionResult: null,
          }
    const allowOptionId = allowOnceOption(toolForNotice, permission.options)
    const allow = allowOptionId ? permission.options.find((o) => o.id === allowOptionId) : undefined
    const deny = permission.options.find((o) => o.kind === 'reject_once')
    const body =
      permission.questions && permission.questions.length > 0 && permission.questions[0]!.question
        ? permission.questions[0]!.question
        : draft.toolTitle || draft.workSessionTitle
    this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
      id: requestId,
      ...(allow ? { allow: { optionId: allow.id, name: allow.name } } : {}),
      ...(allow && deny ? { deny: { optionId: deny.id, name: deny.name } } : {}),
    })
    return entryId
  }

  /** Settles an escalated work-session request card in a Bot's main chat thread. */
  settleBotWorkRequestEntry(
    mainSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): boolean {
    const live = this.core.live.get(mainSessionId)
    const pending = live?.workRequests.get(requestId)
    if (!live || !pending) return false
    live.workRequests.delete(requestId)
    // 记录已结算的真实审批来源设备，确保工作会话内就地审批后，主对话/总览/手机端晚到的重复点击返回 ALREADY_ANSWERED。
    if (typeof result === 'object') {
      live.answered.set(requestId, result.device ?? null)
      if (live.answered.size > ANSWERS_KEPT) {
        live.answered.delete(live.answered.keys().next().value!)
      }
    }
    if (live.thread.byId[pending.entryId]) {
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: pending.entryId,
          changes: { permission: null, permissionResult: result },
        },
      ])
    }
    this.core.touch(live.id)
    this.core.persist(live)
    this.parts.activity.updateBadge()
    return true
  }

  /** Answers a pending permission/question/plan/elicitation on a Bot work session on behalf of the Bot or escalated card. */
  async respondFromBot(
    sessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    const live = this.core.live.get(sessionId)
    const toolEntryId = live?.permissions.get(requestId)?.toolEntryId ?? null
    const remoteBotMcpPersisted = live?.record.bot?.homeHostId != null
    await this.parts.permissions.respond(sessionId, requestId, answer, device, undefined, {
      remoteBotMcpPersisted,
    })
    const entry = toolEntryId ? this.core.live.get(sessionId)?.thread.byId[toolEntryId] : undefined
    if (entry?.kind === 'tool' && entry.permissionResult) return entry.permissionResult
    if ('optionId' in answer) {
      return {
        optionId: answer.optionId,
        kind: 'allow_once',
        ...(answer.note ? { note: answer.note } : {}),
      }
    }
    return 'cancelled'
  }
}
