// Closing, archiving, pinning and deleting sessions and projects. `settled` waits for what runs on
// a session first, `closeAll` then closes sessions in order, and `forget` drops what every part
// keeps of one that left the index.

import type { SessionPinScope } from '@shared/agent-host'
import { githubReferenceOf } from '@shared/git'
import type { RemoteToolMarkReadResult } from '@shared/host-dispatch'
import { harnessOf, type AgentId, type SessionStatus, type HarnessId } from '@shared/thread'
import { pathKey, samePath } from '../../../common/node/paths'
import { agentError, type AgentRuntime } from '../agents'
import { AgentRequestError } from '../connection'
import { holdsNothing, mayBeEmpty } from '../lifecycle/empty-sessions'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { MAX_DISMISSED_REFERENCES, type SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { dismissedReferenceKeys, githubReferenceKey } from './pull-request-values'
import { queuedAttachments } from './prompt-queue'
import { unknownSession } from './notices'
import {
  LOCAL_DRAFTS,
  INACTIVE_CHECKS,
  type IdleArchiveHold,
  idleArchiveHold,
} from './idle-archive'
import { isFolder } from './worktree-records'
import { worktreeUnsettled } from '../worktrees/held-work'
import { refuseMovedChat } from './moved-bot-chats'
import { isInBotWorkspace } from '../bots/own-workspace'
import type { ImportedLookupMatch } from '../session-import/discovery-service'
import type {
  DiscoverImportableParams,
  DiscoverImportableResult,
  ImportableTitlesParams,
  ImportableTitlesResult,
  PreviewImportableParams,
  SessionImportPreview,
} from '@shared/session-import'

export class SessionRemoval {
  /** Sessions currently running `closeAll`, by id, so revives wait until teardown finishes. */
  readonly closing = new Map<string, Promise<void>>()
  private emptyRemoval: Promise<void> | null = null

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentInbox'
      | 'agents'
      | 'attachments'
      | 'cards'
      | 'diagnostics'
      | 'events'
      | 'file'
      | 'fileAccess'
      | 'onBotChatArchived'
      | 'onThreadHistoryChanged'
      | 'outside'
      | 'platform'
      | 'projects'
      | 'restoreBotChat'
      | 'routine'
      | 'sessionInUse'
      | 'task'
      | 'terminalsOpen'
      | 'threads'
      | 'usage'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'attach'
      | 'botAccess'
      | 'botSessions'
      | 'botTargets'
      | 'cancel'
      | 'checkpoints'
      | 'compact'
      | 'config'
      | 'create'
      | 'decisionsUnit'
      | 'folderQuestions'
      | 'idleCompacts'
      | 'importsUnit'
      | 'limits'
      | 'permissions'
      | 'pluginRouting'
      | 'pluginSessions'
      | 'prepared'
      | 'projectGate'
      | 'promptPrefixes'
      | 'pullRequests'
      | 'queue'
      | 'recovery'
      | 'refresh'
      | 'release'
      | 'replays'
      | 'reports'
      | 'rewind'
      | 'sends'
      | 'sideQuestions'
      | 'summaries'
      | 'switching'
      | 'threadPages'
      | 'titles'
      | 'toolSessions'
      | 'turns'
      | 'upstreamTitles'
      | 'viewers'
      | 'workViews'
      | 'worktrees'
      | 'worktreesUnit'
    >,
  ) {}

  canProjectPin(record: Pick<SessionRecord, 'projectPath' | 'scratch' | 'origin'>): boolean {
    return record.origin === 'user' && !this.parts.worktrees.isScratchRecord(record)
  }

  pin(sessionId: string, pinned: boolean, scope: SessionPinScope = 'global'): void {
    const record = this.core.topLevel(sessionId)
    if (!pinned) {
      if (record.pinnedAt === undefined && record.pinScope === undefined) return
      delete record.pinnedAt
      delete record.pinScope
      this.core.saveRecord(sessionId)
      return
    }
    const nextScope: SessionPinScope = this.canProjectPin(record) ? scope : 'global'
    const currentScope: SessionPinScope | null =
      record.pinnedAt === undefined
        ? null
        : record.pinScope === 'project' && this.canProjectPin(record)
          ? 'project'
          : 'global'
    if (currentScope === nextScope) return
    record.pinnedAt = this.core.now()
    if (nextScope === 'project') record.pinScope = 'project'
    else delete record.pinScope
    this.core.saveRecord(sessionId)
  }

  /**
   * Detaches a GitHub PR, issue or stack reference from this session so neither the board nor the
   * sidebar lists it again on future scans or branch polls.
   */
  dismissReference(sessionId: string, url: string): void {
    const ref = githubReferenceOf(url)
    if (!ref) return
    const key = githubReferenceKey(ref.url)
    if (!key) return
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.recordOf(sessionId)
    let changed = false
    const dismissed = dismissedReferenceKeys(record)
    if (!dismissed.has(key)) {
      record.dismissedReferences = [...(record.dismissedReferences ?? []), ref.url].slice(
        -MAX_DISMISSED_REFERENCES,
      )
      changed = true
    }
    if (record.pullRequests) {
      const kept = record.pullRequests.filter((item) => githubReferenceKey(item) !== key)
      if (kept.length !== record.pullRequests.length) {
        if (kept.length > 0) record.pullRequests = kept
        else delete record.pullRequests
        changed = true
      }
    }
    if (!changed) return
    if (live) {
      this.core.persist(live)
      this.core.touch(sessionId)
    } else {
      this.core.saveRecord(sessionId)
    }
  }

  /**
   * Takes a session off the list, closed, with its sub-sessions; the index keeps them.
   * Without them, its subagents still go with it, and the sub-sessions in the list move up to its
   * parent (or top level) to stay there until it is restored.
   */
  async archive(sessionId: string, subSessions = true): Promise<void> {
    const record = this.core.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.archivedWithParent'))
    }
    if (record.archivedAt !== undefined) return
    const leaveTeardown = this.parts.switching.enterTeardown(sessionId)
    if (!subSessions) this.parts.switching.leavingSubSessions.add(sessionId)
    try {
      await this.settled(sessionId)
      if (!this.core.has(sessionId) || record.archivedAt !== undefined) return
      const left = subSessions ? [] : this.listedSubSessions(sessionId)
      const staying = new Set(
        left.flatMap((child) => [
          child.id,
          ...this.core.descendants(child.id).map((item) => item.id),
        ]),
      )
      const all = [
        ...this.core.descendants(sessionId).filter((item) => !staying.has(item.id)),
        record,
      ]
      this.deps.agentInbox?.resolveOpenForSessions?.(
        all.map((item) => item.id),
        { label: 'Archived', outcome: 'Session archived' },
      )
      this.parts.decisionsUnit.resolveBotWorkAutoInboxForContinuation(record.id, {
        label: 'Archived',
        outcome: 'Session archived',
      })
      for (const item of all) {
        await this.parts.decisionsUnit.withdrawSessionDecisions(item.id)
        this.parts.projectGate.withdraw(item.id)
      }
      await this.closeAll(all, true)
      await this.syncUpstreamArchive(this.activeArchiveTree(record, staying), true)
      let clearedAnyInterrupted = false
      const clearedPrefixIds: string[] = []
      for (const item of all) {
        this.parts.limits.dropContinue(item.id)
        this.parts.recovery.dropFromUpdateAutoResumeQueue(item.id)
        this.parts.recovery.releaseUpdateAutoResumeSlot(item.id)
        if (
          this.parts.promptPrefixes.clearPromptPrefix(item) &&
          item.id !== sessionId &&
          this.core.records.has(item.id)
        ) {
          clearedPrefixIds.push(item.id)
        }
        if (item.interrupted !== undefined) {
          delete item.interrupted
          clearedAnyInterrupted = true
          const live = this.core.live.get(item.id)
          if (live && live.thread.session.interrupted) {
            this.core.update(live, { interrupted: null })
          }
        }
      }
      const leftParentId = record.parentId
      for (const child of left) {
        child.parentId = leftParentId
        this.core.indexRecordLinks(child)
        this.core.saveRecord(child.id)
      }
      if (left.length > 0) record.leftSubSessions = left.map((child) => child.id)
      else delete record.leftSubSessions
      delete record.pinnedAt
      delete record.pinScope
      this.parts.pluginSessions.keep(record.id, this.parts.summaries.lastSummaries.has(record.id))
      record.archivedAt = this.core.now()
      this.core.syncRecordWaitingDecision(record)
      this.core.syncSessionBusy(record.id)
      this.parts.recovery.syncRunningSnapshot()
      if (clearedPrefixIds.length > 0) this.core.saveIndex(clearedPrefixIds)
      // Broadcast updated `Project.lastActivityAt` before `session.summary` so lazy-archive clients
      // already hold the preserved activity timestamp before evicting the archived session.
      this.deps.projects.refreshActivity?.()
      this.core.saveRecord(sessionId)
      if (clearedAnyInterrupted) this.core.writeIndexNow()
      const excludedIds = all
        .filter((item) => this.parts.threadPages.isSearchIndexExcluded(item))
        .map((item) => item.id)
      if (excludedIds.length > 0) {
        this.deps.threads?.excludeSearchSessions?.(excludedIds)?.catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not exclude archived bot_work session(s) from search index: ${(error as Error).message}`,
          )
        })
      }
      this.deps.events.ended(all.map((item) => item.id))
    } finally {
      if (!subSessions) this.parts.switching.leavingSubSessions.delete(sessionId)
      leaveTeardown()
    }
    if (record.origin === 'bot_main' && this.deps.onBotChatArchived) {
      await this.deps.onBotChatArchived(record.id).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not sync archived Bot chat ${record.id}: ${(error as Error).message}`,
        )
      })
    }
  }

  /** Keeps which sessions a client holds an unsent draft for, whatever it said before. */
  noteDrafts(sessionIds: readonly string[], deviceId: string | null): void {
    const drafted = new Set(sessionIds)
    const by = deviceId ?? LOCAL_DRAFTS
    const changed: string[] = []
    for (const [id, record] of this.core.records) {
      const before = record.draftedOn ?? []
      if (before.includes(by) === drafted.has(id)) continue
      const next = drafted.has(id) ? [...before, by] : before.filter((item) => item !== by)
      for (const item of new Set([record, this.core.live.get(id)?.record ?? record])) {
        if (next.length > 0) item.draftedOn = next
        else delete item.draftedOn
      }
      changed.push(id)
    }
    if (changed.length > 0) this.core.saveIndex(changed)
    for (const id of changed) this.parts.compact.rescheduleIdleCompact(id)
  }

  /** Top-level sessions without activity for `idleMs` that nothing known right now holds back. */
  inactiveSessions(idleMs: number): string[] {
    return [...this.core.records.keys()].filter((id) => this.inactiveHold(id, idleMs) === null)
  }

  /** How many top-level sessions archiving after `idleMs` would take now. */
  async countInactive(idleMs: number): Promise<number> {
    const waiting = this.inactiveSessions(idleMs)
    let count = 0
    const next = async (): Promise<void> => {
      for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
        if ((await this.inactiveWorkHold(id)) === null) count++
      }
    }
    await Promise.all(Array.from({ length: INACTIVE_CHECKS }, next))
    return count
  }

  /**
   * Archives a session without activity for `idleMs`, with its sub-sessions, unless something came
   * up since it was found; resolves to what holds it, null once archived. Its worktree stays.
   */
  async archiveInactive(
    sessionId: string,
    idleMs: number,
    wanted: () => boolean = () => true,
  ): Promise<IdleArchiveHold | null> {
    const held =
      this.inactiveHold(sessionId, idleMs) ??
      (await this.inactiveWorkHold(sessionId)) ??
      // The look at its terminals and worktree took a while; nothing is awaited from here on.
      this.inactiveHold(sessionId, idleMs)
    if (held !== null) return held
    if (this.core.stopped || !wanted()) return 'gone'
    await this.archive(sessionId)
    return null
  }

  /** The sub-sessions and subagents that would go with a session, not those archived already. */
  private inactiveFamily(sessionId: string): SessionRecord[] {
    return this.core.descendants(sessionId).filter((item) => !this.core.isArchived(item))
  }

  private inactiveHold(sessionId: string, idleMs: number): IdleArchiveHold | null {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (
      !record ||
      !this.core.records.has(sessionId) ||
      this.parts.worktrees.isProjectArchived(record)
    )
      return 'gone'
    const now = this.core.now()
    // Most sessions are too recent, so their families are not looked up.
    if (now - record.updatedAt < idleMs) return 'active'
    return idleArchiveHold(record, this.inactiveFamily(sessionId), {
      now,
      idleMs,
      inUse: (item) => this.heldInUse(item),
      needsAttention: (item) => {
        const { attention, permissionCount } = this.parts.summaries.summary(item.id)
        return attention !== 'none' || permissionCount > 0
      },
    })
  }

  heldInUse(record: SessionRecord): boolean {
    const { id } = record
    if (this.parts.viewers.inFront(id) || (this.parts.viewers.watchers.get(id)?.size ?? 0) > 0)
      return true
    if (
      this.parts.release.reviving.has(id) ||
      this.parts.release.releasing.has(id) ||
      this.parts.switching.isTeardownPending(id)
    )
      return true
    if (
      this.parts.activity.familyBusy(id, true) ||
      this.parts.prepared.returned.some((item) => item.sessionId === id)
    ) {
      return true
    }
    if (this.deps.sessionInUse?.(id) === true) return true
    const live = this.core.live.get(id)
    if (!live) return false
    const { queue } = live.thread.session
    return (
      live.prepared !== null ||
      queue.length > 0 ||
      live.pendingInterSession.length > 0 ||
      this.parts.botSessions.activeSessionHoldReason(live) !== null
    )
  }

  /** What only asking elsewhere tells: open terminals, which archiving ends, and unmerged work. */
  private async inactiveWorkHold(sessionId: string): Promise<IdleArchiveHold | null> {
    const root = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!root) return 'gone'
    return this.familyWorkHold([root, ...this.inactiveFamily(sessionId)])
  }

  async familyWorkHold(family: readonly SessionRecord[]): Promise<IdleArchiveHold | null> {
    const seen = new Set<string>()
    for (const { id, worktree, agentWorktree } of family) {
      if (agentWorktree && (await isFolder(agentWorktree.path))) return 'worktree'
      // One whose record could not be read says nothing of what is on disk.
      if (worktree?.path === '') return 'worktree'
      if (!worktree || worktree.removed !== undefined || seen.has(worktree.path)) continue
      seen.add(worktree.path)
      const state = await this.parts.worktreesUnit.inspectWorktree(id).catch(() => null)
      if (!state || worktreeUnsettled(state) !== null) return 'worktree'
    }
    for (const { id, origin } of family) {
      if (origin === 'subagent') continue
      const open = await this.deps.terminalsOpen?.(id).catch(() => true)
      if (open) return 'terminal'
    }
    return null
  }

  /**
   * The sub-sessions right under a session that the list shows, reached through its subagents,
   * which belong to it: not one archived on its own, nor one a window prepared and never sent.
   */
  listedSubSessions(sessionId: string): SessionRecord[] {
    return this.core.children(sessionId).flatMap((child) => {
      if (child.origin === 'subagent') return this.listedSubSessions(child.id)
      const listed = child.archivedAt === undefined && !this.core.live.get(child.id)?.prepared
      return listed ? [child] : []
    })
  }

  /** Puts the sub-sessions a session left in the list when archived back under it. */
  takeBackSubSessions(record: SessionRecord): void {
    const left = record.leftSubSessions
    if (!left) return
    delete record.leftSubSessions
    const expectedParent = record.parentId
    for (const id of left) {
      const child = this.core.live.get(id)?.record ?? this.core.records.get(id)
      // One deleted since stays gone, and one another tree took stays there.
      if (!child || child.parentId !== expectedParent) continue
      child.parentId = record.id
      this.core.indexRecordLinks(child)
      // Only a top-level session is pinned.
      delete child.pinnedAt
      delete child.pinScope
      this.core.saveRecord(id)
    }
  }

  /** Brings back the highest archived ancestor of this session, or the session itself. */
  async unarchive(sessionId: string): Promise<void> {
    let record = this.core.recordOf(sessionId)
    if (record.archivedAt === undefined) {
      const seen = new Set<string>([record.id])
      let archived: SessionRecord | null = null
      while (
        record.parentId !== null &&
        !seen.has(record.parentId) &&
        this.core.has(record.parentId)
      ) {
        record = this.core.recordOf(record.parentId)
        seen.add(record.id)
        if (record.archivedAt !== undefined) archived = record
      }
      if (!archived) return
      record = archived
    }
    if (this.parts.switching.isTeardownPending(record.id)) {
      throw new HostError('conflict', 'Session is currently being removed')
    }
    // An archived chat of a Bot that still keeps it comes back as that chat; any other detaches
    // into a standalone scratch user session, so the Bot's folder never becomes a project.
    if (record.origin === 'bot_main') {
      refuseMovedChat(record)
      if (await this.deps.restoreBotChat?.(record.id)) {
        if (record.archivedAt !== undefined) await this.parts.botSessions.restoreBotChat(record.id)
        return
      }
      await this.syncUpstreamArchive(this.activeArchiveTree(record), false)
      await this.parts.botSessions.detachBotMainRecordToScratch(record, { unarchive: true })
      return
    }
    await this.syncUpstreamArchive(this.activeArchiveTree(record), false)
    // The sidebar lists only active projects, so restore or re-add the owning project if needed.
    const { projectPath } = record
    const { projects, platform } = this.deps
    // Never auto-register a Bot workspace or extra folder as a sidebar project on unarchive.
    const isBotNonProject =
      record.origin === 'bot_work' ||
      (record.origin === 'routine' && record.bot !== undefined) ||
      (await isInBotWorkspace(projectPath, this.deps))
    if (typeof projects.find === 'function') {
      const hasFindPrimary = typeof projects.findPrimary === 'function'
      const explicitOwner =
        hasFindPrimary && record.projectOwner !== undefined
          ? projects.findPrimary(record.projectOwner)
          : undefined
      const owner =
        (hasFindPrimary ? projects.findPrimary(projectPath) : undefined) ??
        (explicitOwner?.folders?.some((folder) => samePath(folder, projectPath, platform))
          ? explicitOwner
          : undefined) ??
        projects.find(projectPath) ??
        explicitOwner
      if (!owner && !this.parts.worktrees.isScratchRecord(record) && !isBotNonProject) {
        await this.deps.projects.add(projectPath)
      } else if (
        owner &&
        owner.archivedAt !== undefined &&
        typeof projects.unarchive === 'function'
      ) {
        projects.unarchive(owner)
      }
    } else {
      const listed = this.parts.summaries.owningProjectOf(record) !== undefined
      if (!listed && !this.parts.worktrees.isScratchRecord(record) && !isBotNonProject) {
        await this.deps.projects.add(projectPath)
      }
    }
    this.parts.pluginSessions.keep(record.id, this.parts.summaries.lastSummaries.has(record.id))
    delete record.archivedAt
    record.unarchivedAt = this.core.now()
    this.core.syncRecordWaitingDecision(record)
    this.core.syncSessionBusy(record.id)
    this.takeBackSubSessions(record)
    this.core.saveRecord(record.id)
    this.parts.summaries.emitRestoredDescendants(record.id)
    const reIncludedIds = [record, ...this.core.descendants(record.id)]
      .filter(
        (item) =>
          (item.origin === 'bot_work' || item.origin === 'subagent') &&
          !this.parts.threadPages.isSearchIndexExcluded(item),
      )
      .map((item) => item.id)
    if (reIncludedIds.length > 0) {
      this.deps.threads?.includeSearchSessions?.(reIncludedIds)?.catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not re-include unarchived session(s) in search index: ${(error as Error).message}`,
        )
      })
    }
  }

  /** Marks a session unread or read; `byUser`, the unread mark stays until they open it again. */
  markUnread(sessionId: string, unread: boolean, byUser = false): void {
    const record = this.core.recordOf(sessionId)
    if (!unread) {
      // Taking back a mark that a wait or a failure hides does not count that as seen.
      const hidden =
        record.manualUnread && this.parts.summaries.summary(sessionId).attention !== 'unread'
      this.parts.viewers.dropUnreadMark(sessionId)
      if (!hidden) this.parts.viewers.markViewed(sessionId, record)
      return
    }
    if (!this.parts.summaries.showsUnread(record)) return
    if (byUser) record.manualUnread = true
    // Earlier than any update, so it stays unread after a restart until it is shown.
    record.lastViewedAt = 0
    const live = this.core.live.get(sessionId)
    if (live) live.unread = true
    this.core.saveRecord(sessionId)
  }

  /**
   * 受控清除目标会话的未读标记（供 MCP `mark_session_read` 与跨机 `sessions.toolMarkRead` 调用）：
   * - 仅清除未读态（`attention === 'unread'` -> `'none'`），已读时幂等返回 `cleared: false`；
   * - 严禁误清除等待人工审批/输入（`permission` / `awaiting_permission`）或未查看错误（`error`）状态；
   * - 当 `deferIfRunning` 为 true 且目标会话正处于活跃轮次时，预约本轮正常结束后保持已读。
   */
  markReadFromTool(
    sessionId: string,
    options?: { deferIfRunning?: boolean; allowBotMain?: boolean },
  ): RemoteToolMarkReadResult {
    const record = this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    if (record.origin === 'subagent' || live?.prepared) {
      throw notFound(t('session.notFound'))
    }
    if (options?.allowBotMain === false && record.origin === 'bot_main') {
      throw new HostError('restricted', 'You cannot mark a Bot main conversation as read.')
    }
    const now = this.core.now()
    const status: SessionStatus = live?.thread.session.status ?? 'closed'
    const persistedDecisions =
      !live && record.archivedAt === undefined ? (record.waitingDecisions?.length ?? 0) : 0
    const permissionCount =
      (live ? this.parts.botAccess.waitingCountOf(live, now) : persistedDecisions) +
      (this.deps.cards?.waiting(record.id) ?? 0)
    if (permissionCount > 0 || status === 'awaiting_permission') {
      throw new HostError(
        'conflict',
        `"${this.parts.toolSessions.toolName(sessionId)}" is waiting for user input or permission and cannot be marked as read.`,
      )
    }
    if (this.parts.summaries.failureShown(record, live)) {
      throw new HostError(
        'restricted',
        `"${this.parts.toolSessions.toolName(sessionId)}" has an error requiring user attention and cannot be marked as read.`,
      )
    }
    if (this.parts.summaries.markedUnread(record)) {
      throw new HostError(
        'restricted',
        `The user marked "${this.parts.toolSessions.toolName(sessionId)}" as unread, which stays until they open it.`,
      )
    }
    let cleared = false
    if (this.parts.summaries.isUnread(record, live)) {
      if (live) live.unread = false
      record.lastViewedAt = Math.max(now, record.updatedAt, live?.thread.session.updatedAt ?? 0)
      if (this.core.records.has(sessionId)) this.core.saveIndex(sessionId, { delayMs: 8_000 })
      this.core.touch(sessionId)
      this.deps.events.seen(sessionId)
      cleared = true
    }
    if (options?.deferIfRunning && live?.turn && !live.turn.ended) {
      live.turn.markReadOnEnd = true
      return { cleared, attention: 'none', when: 'after_turn' }
    }
    return { cleared, attention: 'none', when: 'now' }
  }

  /** Closes the live sessions of removed and turned-off agents, keeping their index and transcript. */
  async agentsRemoved(agentIds: readonly AgentId[]): Promise<void> {
    const records = [...this.core.records.values()].filter((record) =>
      agentIds.includes(record.agentId),
    )
    for (const record of records) this.parts.limits.dropContinue(record.id)
    await Promise.all(records.map((record) => this.settled(record.id)))
    for (const live of [...this.core.live.values()]) {
      if (agentIds.includes(live.record.agentId) && live.prepared) {
        await this.parts.prepared.dropPrepared(live, { agentGone: true })
      }
    }
    await this.closeAll(records, true)
  }

  async close(sessionId: string): Promise<void> {
    const record = this.core.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.closesWithParent'))
    }
    const leaveTeardown = this.parts.switching.enterTeardown(sessionId)
    try {
      await this.settled(sessionId)
      if (!this.core.has(sessionId)) return
      await this.closeAll([...this.core.descendants(sessionId), record], true)
    } finally {
      leaveTeardown()
    }
  }

  isClosing(sessionId: string): boolean {
    return this.closing.has(sessionId)
  }

  /** The session's close in progress, if any. */
  closeRun(sessionId: string): Promise<void> | undefined {
    return this.closing.get(sessionId)
  }

  /** Waits for a revive, release, close, or exclusive history/branch/undo transition in progress. */
  async settled(sessionId: string): Promise<void> {
    while (
      this.parts.release.isReviving(sessionId) ||
      this.parts.release.isReleasing(sessionId) ||
      this.closing.has(sessionId) ||
      this.parts.rewind.isEditingHistory(sessionId) ||
      this.parts.rewind.isUndoingTurn(sessionId) ||
      this.parts.rewind.isSwitchingBranch(sessionId) ||
      this.core.live.get(sessionId)?.rewinding != null
    ) {
      await this.parts.release.reviveRun(sessionId)?.catch(() => {})
      await this.parts.release.releaseRun(sessionId)
      await this.closing.get(sessionId)
      await this.parts.rewind.historyEditRun(sessionId)
      await this.parts.rewind.turnUndoRun(sessionId)
      await this.parts.rewind.branchSwitchRun(sessionId)
      await this.core.live.get(sessionId)?.rewinding?.catch(() => {})
    }
  }

  /**
   * Closes sessions in order; none of them takes updates once this starts. Those `kept` store
   * their threads first; the others are on their way out of the index.
   */
  async closeAll(
    records: readonly SessionRecord[],
    kept: boolean,
    options?: { preserveOutsideTail?: boolean },
  ): Promise<void> {
    this.parts.sideQuestions.endSide(
      records.map((record) => record.id),
      false,
    )
    const prev = new Map<string, Promise<void>>()
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const tracked: string[] = []
    for (const record of records) {
      const existing = this.closing.get(record.id)
      if (existing) prev.set(record.id, existing)
      const live = this.core.live.get(record.id)
      if (live) {
        live.closing = true
        if (!kept) live.removing = true
      }
      if (existing || live) {
        this.closing.set(record.id, done)
        tracked.push(record.id)
      }
    }
    try {
      const replays = this.parts.replays.stop(records.map((record) => record.id))
      if (replays) await replays
      for (const record of records) {
        const prior = prev.get(record.id)
        if (prior) await prior
        await this.closeOne(record.id, kept, options)
      }
    } finally {
      for (const id of tracked) {
        if (this.closing.get(id) === done) this.closing.delete(id)
      }
      finish()
    }
  }

  private async closeOne(
    sessionId: string,
    kept: boolean,
    options?: { preserveOutsideTail?: boolean },
  ): Promise<void> {
    const live = this.core.live.get(sessionId)
    if (!live) return
    live.handoffGeneration = (live.handoffGeneration ?? 0) + 1
    const attachAbort = live.attachAbort
    live.attachAbort = null
    if (attachAbort && !attachAbort.signal.aborted) attachAbort.abort(new Error('Session closed'))
    if (live.proactiveCompact) {
      await this.parts.compact.abortProactiveCompact(live)
    }
    const connection = live.connection
    const stopped = live.turn && !live.turn.ended ? live.turn : null
    if (stopped) {
      await connection?.cancel(live.record.acpSessionId).catch(() => {})
      this.parts.turns.finishTurn(live, stopped, 'cancelled')
      this.parts.reports.reportRun(live, {
        stopReason: 'cancelled',
        error: null,
        usage: null,
        turn: stopped,
      })
    }
    this.parts.permissions.clearPermissions(live, 'cancelled')
    if (kept) this.parts.create.holdFirst(live)
    const runtime = this.deps.agents.runtime(live.connectionAgentId ?? live.record.agentId)
    if (connection) {
      // Detach before closing so no racing turn can reuse a connection that is unsubscribing.
      connection.unregister(live.record.acpSessionId, live.target)
      live.connection = null
      live.connectionAgentId = null
    }
    if (
      connection &&
      live.record.origin !== 'subagent' &&
      live.record.acpSessionId &&
      runtime?.init.capabilities.closeSession
    ) {
      await connection.closeSession(live.record.acpSessionId).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `session/close failed for ${sessionId}: ${(error as Error).message}`,
        )
      })
    }
    this.parts.cancel.endCallsRunningOn(live)
    if (kept) {
      // Refresh the JSONL tail baseline after closing a connected Codex/Pi session so Kettu's own
      // writes are never mistaken for external appends, unless closing to resync outside writes.
      if (
        !options?.preserveOutsideTail &&
        connection !== null &&
        this.parts.release.usesTailBaseline(harnessOf(live.record.agentId))
      ) {
        await this.parts.release.noteOutsideTail(live.record)
      }
      // 落盘前兜底结算任何残留的 bot_target_access 卡片，确保关闭后的持久化状态不含 outcome=null。
      this.parts.botTargets.reconcileBotTargetAccess(live, {
        force: 'ended',
        notify: false,
        persistNow: false,
      })
      // Settle any still-streaming agent/thought entries before final flush on close.
      this.parts.turns.closeOpenEntries(live)
      // A renderer still showing it keeps it, closed.
      if (live.thread.session.status !== 'closed') {
        this.core.update(live, { status: 'closed', turnStartedAt: null, turnStartUsed: null })
      }
      this.parts.refresh.clearRestartHint(live)
      if (live.saved) this.core.persist(live)
      for (let attempt = 0; attempt < 2; attempt++) {
        this.parts.checkpoints.checkpoint(live, { final: true })
        this.core.flushPatches(live)
        // Wait for all in-flight writes before releasing memory so an immediate revive sees the latest entries.
        while (live.inFlightWrites > 0) {
          const pending = live.lastWrite
          await pending.catch(() => false)
          if (live.lastWrite === pending) break
        }
        if (!this.parts.checkpoints.hasChanges(live) || !live.saved || !live.record.acpSessionId)
          break
      }
    }
    if (!live.saved) this.parts.promptPrefixes.clearPromptPrefix(live.record)
    this.parts.attach.dropLive(live)
    this.parts.recovery.releaseUpdateAutoResumeSlot(sessionId)
    this.parts.activity.updateBadge()
    // A session that never reached the index has nothing to come back to.
    if (live.saved) this.core.touch(sessionId)
    else this.forget(sessionId)
  }

  /** Non-subagent records belonging to `root`'s archive tree, skipping individually-archived subtrees. */
  activeArchiveTree(root: SessionRecord, staying?: ReadonlySet<string>): SessionRecord[] {
    const out: SessionRecord[] = []
    const walk = (parentId: string): void => {
      for (const child of this.core.children(parentId)) {
        if (staying?.has(child.id)) continue
        if (child.archivedAt !== undefined) continue
        walk(child.id)
        if (child.origin !== 'subagent') out.push(child)
      }
    }
    walk(root.id)
    out.push(root)
    return out
  }

  /** Syncs archive/unarchive state upstream for agents that declare `capabilities.archiveSession`. */
  async syncUpstreamArchive(items: readonly SessionRecord[], archive: boolean): Promise<void> {
    const targets: {
      item: SessionRecord
      agentId: AgentId
      acpSessionId: string
      runtime: AgentRuntime
    }[] = []
    for (const item of items) {
      if (item.origin === 'subagent') continue
      const owned = [
        { agentId: item.agentId, acpSessionId: item.acpSessionId },
        ...(item.earlier ?? []),
      ].filter((owner) => owner.acpSessionId !== '')
      for (const { agentId, acpSessionId } of owned) {
        if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled?.(agentId)) continue
        let runtime = this.deps.agents.runtime(agentId)
        if (
          !runtime &&
          harnessOf(agentId) === 'codex' &&
          typeof this.deps.agents.ensureReady === 'function'
        ) {
          try {
            runtime = await this.deps.agents.ensureReady(agentId)
          } catch (error) {
            this.deps.diagnostics.log(
              'warn',
              `session/${archive ? 'archive skipped' : 'unarchive failed'} for ${item.id}: ${(error as Error).message}`,
            )
            if (!archive) throw agentError(error)
            continue
          }
        }
        if (!runtime?.init.capabilities.archiveSession) continue
        const method = archive
          ? runtime.connection.archiveSession
          : runtime.connection.unarchiveSession
        if (typeof method === 'function') {
          targets.push({ item, agentId, acpSessionId, runtime })
        }
      }
    }
    const synced: typeof targets = []
    for (const target of targets) {
      try {
        if (archive) await target.runtime.connection.archiveSession!(target.acpSessionId)
        else await target.runtime.connection.unarchiveSession!(target.acpSessionId)
        synced.push(target)
      } catch (error) {
        if (error instanceof AgentRequestError && unknownSession(error)) continue
        this.deps.diagnostics.log(
          'warn',
          `session/${archive ? 'archive' : 'unarchive'} failed for ${target.item.id}: ${(error as Error).message}`,
        )
        for (const prev of [...synced].reverse()) {
          const undo = archive
            ? prev.runtime.connection.unarchiveSession
            : prev.runtime.connection.archiveSession
          await undo?.call(prev.runtime.connection, prev.acpSessionId).catch(() => {})
        }
        throw agentError(error)
      }
    }
  }

  async delete(sessionId: string): Promise<void> {
    const record = this.core.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.deletedWithParent'))
    }
    const leaveTeardown = this.parts.switching.enterTeardown(sessionId)
    try {
      await this.settled(sessionId)
      if (!this.core.has(sessionId)) return
      const all = [...this.core.descendants(sessionId), record]
      for (const item of all) {
        await this.parts.decisionsUnit.withdrawSessionDecisions(item.id)
        this.parts.limits.forget(item.id)
        this.parts.pluginRouting.turnStarted(item.id)
      }
      await this.closeAll(all, false)
      const deletingByItem = new Map<
        string,
        {
          item: SessionRecord
          agentId: AgentId
          acpSessionId: string
          runtime: AgentRuntime
        }[]
      >()
      const deletingAgents = new Set<AgentId>()
      for (const item of all) {
        if (item.origin === 'subagent') continue
        // Every agent that had the session keeps a session of its own for it.
        const owned = [
          { agentId: item.agentId, acpSessionId: item.acpSessionId },
          ...(item.earlier ?? []),
        ].filter((owner) => owner.acpSessionId !== '')
        for (const { agentId, acpSessionId } of owned) {
          if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled?.(agentId)) continue
          try {
            const runtime = await this.deps.agents.ensureReady(agentId)
            if (runtime.init.capabilities.deleteSession) {
              const list = deletingByItem.get(item.id) ?? []
              list.push({ item, agentId, acpSessionId, runtime })
              deletingByItem.set(item.id, list)
              deletingAgents.add(agentId)
            }
          } catch (error) {
            this.deleteFailed(item, error)
          }
        }
      }
      // The agent deletes the session's log too, so what it holds is counted first.
      await this.deps.usage?.syncAgents([...deletingAgents])
      const completedItems: SessionRecord[] = []
      for (const item of all) {
        const entries = deletingByItem.get(item.id) ?? []
        let itemFailed: unknown = null
        for (const { agentId, acpSessionId, runtime } of entries) {
          try {
            await runtime.connection.deleteSession(acpSessionId)
          } catch (error) {
            if (error instanceof AgentRequestError && unknownSession(error)) continue
            this.deleteFailed(item, error)
            if (harnessOf(agentId) === 'codex') {
              itemFailed = error
              break
            }
          }
        }
        if (itemFailed !== null) {
          // Keep `item` and its ancestors intact when Codex rejects deletion so Kettu never reports
          // false success or leaves an orphaned upstream thread; still drop already-deleted leaves.
          const removableIds = new Set(
            completedItems.filter((done) => done.origin !== 'subagent').map((done) => done.id),
          )
          const removable = completedItems.filter(
            (done) =>
              removableIds.has(done.id) ||
              (done.origin === 'subagent' &&
                done.parentId !== null &&
                removableIds.has(done.parentId)),
          )
          if (removable.length > 0) {
            const removedIds = removable.map((done) => done.id)
            this.deps.events.ended(removedIds)
            void this.deps.attachments?.release(queuedAttachments(removable))
            for (const done of removable) {
              void this.deps.fileAccess?.removeSessionCopies(done.id)
              this.forgetDeleted(done.id)
            }
            this.core.saveIndex([])
            this.deps.agentInbox?.removeForSessions(removedIds)
            this.removeThreads(removedIds)
          }
          throw agentError(itemFailed)
        }
        completedItems.push(item)
      }
      const deletedIds = all.map((item) => item.id)
      this.deps.events.ended(deletedIds)
      void this.deps.attachments?.release(queuedAttachments(all))
      for (const item of all) {
        void this.deps.fileAccess?.removeSessionCopies(item.id)
        this.forgetDeleted(item.id)
      }
      this.core.saveIndex([])
      this.deps.agentInbox?.removeForSessions(deletedIds)
      this.removeThreads(deletedIds)
    } finally {
      leaveTeardown()
    }
  }

  private deleteFailed(item: SessionRecord, error: unknown): void {
    this.deps.diagnostics.log(
      'warn',
      `session/delete failed for ${item.id}: ${(error as Error).message}`,
    )
  }

  removeThreads(sessionIds: string[]): void {
    if (sessionIds.length === 0) return
    for (const sessionId of sessionIds) this.deps.onThreadHistoryChanged?.(sessionId)
    this.deps.threads
      ?.remove(sessionIds)
      .then((sent) => this.deps.attachments?.sent.sessionsRemoved(sessionIds, sent ?? []))
      .catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not remove stored threads: ${(error as Error).message}`,
        )
      })
  }

  /** Forgets a deleted session, with the live one a read or a send brought back meanwhile. */
  private forgetDeleted(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (live) this.parts.attach.dropLive(live)
    this.forget(sessionId)
  }

  forget(sessionId: string, portIds?: readonly string[]): void {
    this.parts.folderQuestions.delete(sessionId)
    this.parts.sideQuestions.endSide([sessionId], true)
    void this.parts.queue.discardHeldUnqueued(sessionId)
    this.parts.queue.discardHeldEdit(sessionId)
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    const hadPrefix =
      record?.promptPrefixRef !== undefined || record?.promptPrefixSnapshot !== undefined
    const known = this.core.records.delete(sessionId) || this.parts.summaries.wasSent(sessionId)
    if (hadPrefix) this.parts.promptPrefixes.schedulePromptPrefixSweep()
    this.core.unindexRecordLinks(sessionId)
    this.core.dropSerialized(sessionId)
    this.parts.summaries.forget(sessionId)
    this.parts.viewers.forget(sessionId)
    this.parts.attach.forget(sessionId)
    this.parts.release.forget(sessionId)
    this.parts.config.forget(sessionId)
    this.parts.pullRequests.forget(sessionId)
    this.parts.titles.forget(sessionId)
    this.parts.upstreamTitles.forget(sessionId)
    this.parts.pluginSessions.removed(sessionId)
    this.parts.workViews.forget(sessionId)
    this.parts.idleCompacts.disarm(sessionId)
    this.parts.sends.forget(sessionId)
    if (record?.origin === 'routine') this.deps.routine?.current?.sessionGone(sessionId)
    if (record?.origin === 'task') this.deps.task?.current?.sessionGone(sessionId)
    this.parts.reports.resolveAutoFixTurn(sessionId, { ok: false, error: 'Session closed' })
    let rev: number | undefined
    if (known && !portIds && this.parts.summaries.isListedOrigin(record?.origin)) {
      const projectKey = record?.projectPath
        ? pathKey(record.projectPath, this.deps.platform)
        : null
      rev = this.parts.summaries.recordRemovalRevision(sessionId, projectKey)
    }
    this.deps.projects.refreshActivity?.()
    if (known) this.deps.events.removed(sessionId, portIds, rev)
  }

  /** Clears the index; the agents keep their transcripts. */
  async removeAll(): Promise<void> {
    await Promise.allSettled(this.parts.release.pendingRuns())
    await Promise.all([...this.core.live.values()].map((l) => this.parts.prepared.dropPrepared(l)))
    const live = [...this.core.live.values()]
    await this.closeAll(
      live.filter((l) => l.record.origin !== 'subagent').map((l) => l.record),
      false,
    )
    for (const item of live) if (this.core.live.has(item.id)) this.parts.attach.dropLive(item)
    const ids = new Set([...this.core.records.keys(), ...this.parts.summaries.sentIds()])
    for (const id of ids) this.forget(id)
    this.core.saveIndex([])
    this.removeThreads([...ids])
  }

  /** Whether a session belongs to the project rooted at `projectPath` under primary-path precedence. */
  private sessionBelongsToProjectRoot(
    item: {
      projectPath: string
      projectOwner?: string | null
      scratch?: boolean
    },
    primaryKey: string,
    fallbackKeys: ReadonlySet<string>,
  ): boolean {
    if (
      item.scratch === true ||
      this.parts.worktrees.isScratchRecord({ projectPath: item.projectPath })
    ) {
      return false
    }
    const owner = this.parts.summaries.owningProjectOf({
      projectPath: item.projectPath,
      ...(item.projectOwner ? { projectOwner: item.projectOwner } : {}),
    })
    if (owner) {
      return pathKey(owner.path, this.deps.platform) === primaryKey
    }
    return (
      fallbackKeys.has(pathKey(item.projectPath, this.deps.platform)) ||
      (item.projectOwner !== undefined &&
        item.projectOwner !== null &&
        pathKey(item.projectOwner, this.deps.platform) === primaryKey)
    )
  }

  /**
   * Stops live and prepared sessions belonging to a project while keeping its session index,
   * thread history, and per-session archive state intact.
   */
  async archiveProject(projectPath: string, extraFolders: readonly string[] = []): Promise<void> {
    const primaryKey = pathKey(projectPath, this.deps.platform)
    const keys = new Set([
      primaryKey,
      ...extraFolders.map((folder) => pathKey(folder, this.deps.platform)),
    ])
    const belongs = (item: {
      projectPath: string
      projectOwner?: string | null
      scratch?: boolean
    }): boolean => this.sessionBelongsToProjectRoot(item, primaryKey, keys)
    await Promise.all(
      [...this.core.live.values()]
        .filter((l) => l.prepared && belongs(l.record))
        .map((l) => this.parts.prepared.dropPrepared(l)),
    )
    const inProject = this.parts.summaries.list().filter((s) => belongs(s))
    await Promise.all(inProject.map((summary) => this.settled(summary.id)))
    const records = inProject
      .map((summary) => this.core.live.get(summary.id)?.record ?? this.core.records.get(summary.id))
      .filter((record): record is SessionRecord => record !== undefined)
    if (records.length === 0) return
    await this.closeAll(records, true)
    for (const record of records) this.parts.limits.dropContinue(record.id)
    this.deps.events.ended(records.map((record) => record.id))
  }

  /**
   * Removes a project's sessions from the index, closing all live sessions cleanly first.
   * Routine and workflow task histories are preserved because `projects.remove` does not delete
   * routines or workflow tasks, though any active live routine/task turns under the project are
   * stopped and closed with their thread histories flushed.
   */
  async removeProject(projectPath: string, extraFolders: readonly string[] = []): Promise<void> {
    const primaryKey = pathKey(projectPath, this.deps.platform)
    const keys = new Set([
      primaryKey,
      ...extraFolders.map((folder) => pathKey(folder, this.deps.platform)),
    ])
    const belongs = (item: {
      projectPath: string
      projectOwner?: string | null
      scratch?: boolean
    }): boolean => this.sessionBelongsToProjectRoot(item, primaryKey, keys)
    const resolveRoot = (record: SessionRecord): SessionRecord => {
      let current = record
      const visited = new Set<string>([current.id])
      while (current.origin === 'subagent' && current.parentId !== null) {
        if (visited.has(current.parentId)) break
        visited.add(current.parentId)
        const parent =
          this.core.live.get(current.parentId)?.record ?? this.core.records.get(current.parentId)
        if (!parent) break
        current = parent
      }
      return current
    }
    await Promise.all(
      [...this.core.live.values()]
        .filter((l) => l.prepared && belongs(l.record))
        .map((l) => this.parts.prepared.dropPrepared(l)),
    )
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    const removedRecords: SessionRecord[] = []
    const retainedRecords: SessionRecord[] = []
    for (const id of ids) {
      const live = this.core.live.get(id)
      if (live?.prepared) continue
      const record = live?.record ?? this.core.records.get(id)
      if (!record) continue
      const root = record.origin === 'subagent' ? resolveRoot(record) : record
      if (!belongs(record) && !belongs(root)) continue
      if (root.origin === 'routine' || root.origin === 'task') {
        retainedRecords.push(record)
      } else {
        removedRecords.push(record)
      }
    }
    const orderChildrenFirst = (list: readonly SessionRecord[]): SessionRecord[] => [
      ...list.filter((record) => record.origin === 'subagent'),
      ...list.filter((record) => record.origin !== 'subagent'),
    ]
    const orderedRemoved = orderChildrenFirst(removedRecords)
    const orderedRetained = orderChildrenFirst(retainedRecords)
    await Promise.all([
      ...orderedRemoved.map((record) => this.settled(record.id)),
      ...orderedRetained.map((record) => this.settled(record.id)),
    ])
    // Stop and flush live routine/task sessions (and their subagents) without deleting their history.
    const liveRetained = orderedRetained.filter((record) => this.core.live.has(record.id))
    if (liveRetained.length > 0) {
      for (const record of liveRetained) {
        await this.parts.decisionsUnit.withdrawSessionDecisions(record.id)
      }
      await this.closeAll(liveRetained, true)
      for (const record of liveRetained) this.parts.limits.dropContinue(record.id)
      this.deps.events.ended(liveRetained.map((record) => record.id))
    }
    for (const record of orderedRemoved) {
      await this.parts.decisionsUnit.withdrawSessionDecisions(record.id)
      this.parts.limits.clearContinueTimer(record.id)
      this.parts.limits.continueRetries.delete(record.id)
      this.parts.limits.endRelayChain(record.id)
      this.parts.pluginRouting.turnStarted(record.id)
      this.parts.limits.autoSwitchingLimit.delete(record.id)
      this.parts.limits.nonLimitFailedTurns.delete(record.id)
    }
    if (orderedRemoved.length > 0) {
      await this.closeAll(orderedRemoved, false)
      const removedIds = orderedRemoved.map((record) => record.id)
      this.deps.events.ended(removedIds)
      for (const record of orderedRemoved) {
        this.forgetDeleted(record.id)
      }
      this.core.saveIndex([])
      this.deps.agentInbox?.removeForSessions(removedIds)
      this.removeThreads(removedIds)
    }
  }

  /**
   * The one-time removal of the sessions New sub-session left with no message, before it opened
   * New session: `removeEmpty`, unless the index records that it ran. The renderer asks for it
   * once it has connected, with `keep`, the sessions that hold an unsent draft.
   */
  removeEmptyOnce(keep: readonly string[] = []): Promise<void> {
    // The run records itself before it removes the threads, so a caller meanwhile waits for it.
    if (!this.emptyRemoval && !this.core.emptySessionsRemoved() && !this.core.listIncomplete) {
      this.emptyRemoval = this.removeEmpty(new Set(keep))
    }
    return this.emptyRemoval ?? Promise.resolve()
  }

  /**
   * Removes from the index, with their stored threads, the sessions that were in it at launch and
   * hold no message (`mayBeEmpty`, with a stored thread that `holdsNothing`), unless one is in
   * `keep`, in use, or has a sub-session that stays. One whose thread cannot be read stays. The
   * agents' own histories are left alone: the index does not say which sessions Kettu
   * created and which it imported.
   */
  private async removeEmpty(keep: ReadonlySet<string>): Promise<void> {
    const store = this.deps.threads
    if (!store) return
    const candidates = [...this.core.records.values()].filter(
      (record) =>
        record.origin !== 'routine' && this.core.wasAtLaunch(record.id) && mayBeEmpty(record),
    )
    const empty = new Set<string>()
    await Promise.all(
      candidates.map(async (record) => {
        try {
          const page = await store.page(record.id)
          if (page && this.parts.checkpoints.isCurrent(record, page.head) && holdsNothing(page))
            empty.add(record.id)
        } catch (error) {
          this.deps.diagnostics.log(
            'warn',
            `Could not read the thread of session ${record.id}, so it stays: ${(error as Error).message}`,
          )
        }
      }),
    )
    // Checked again after the reads, which a renderer may have used to show or use one.
    const decided = new Map<string, boolean>()
    const removable = (id: string): boolean => {
      const known = decided.get(id)
      if (known !== undefined) return known
      decided.set(id, false) // a loop of parents keeps them all
      const record = this.core.records.get(id)
      const yes =
        !!record &&
        empty.has(id) &&
        mayBeEmpty(record) &&
        !keep.has(id) &&
        !this.inUse(id) &&
        this.core.children(id).every((child) => removable(child.id))
      decided.set(id, yes)
      return yes
    }
    const removed = [...empty].filter(removable)
    const records = removed.map((id) => this.core.records.get(id)!)
    for (const id of removed) this.forget(id)
    this.core.noteEmptySessionsRemoved(this.core.now())
    this.core.saveIndex([])
    // While the index on disk still lists a session, its empty thread is what lets a later run
    // remove it, so the threads go only once the index is written.
    if (!(await this.deps.file.flushWritten())) {
      // Undone, so a later write in this run does not drop them with their threads still stored.
      for (const record of records) {
        this.core.records.set(record.id, record)
        this.core.indexRecordLinks(record)
      }
      this.core.noteEmptySessionsRemoved(null)
      this.core.saveIndex()
      for (const record of records) this.core.touch(record.id)
      this.deps.diagnostics.log(
        'warn',
        `Could not write the index without ${removed.length} sessions that held no message; they stay listed and the next launch tries again`,
      )
      return
    }
    this.removeThreads(removed)
    this.deps.diagnostics.log(
      'info',
      `Removed ${removed.length} session${removed.length === 1 ? '' : 's'} that held no message; this runs once`,
    )
  }

  /** Live, shown or watched by a port, or being brought back or let go. */
  private inUse(sessionId: string): boolean {
    return (
      this.core.live.has(sessionId) ||
      this.parts.viewers.inFront(sessionId) ||
      this.parts.viewers.isWatched(sessionId) ||
      this.parts.release.isReviving(sessionId) ||
      this.parts.release.isReleasing(sessionId)
    )
  }

  /**
   * The Kettu session that already holds an external session, as its own native session, an earlier
   * agent's, or the source it was imported from (Tier A, B or C). Two sessions are the same only
   * with the same harness, config directory and native id: a profile copied to another directory
   * keeps its ids. `agentId` is the agent that owns the source directory, null when none does.
   */
  findImportedSession(lookup: {
    harnessId: HarnessId
    agentId: AgentId | null
    canonicalConfigDir: string
    nativeSessionId: string
    remoteSessionId?: string | null
    /** Only a session this agent runs counts, for "Continue with another agent". */
    targetAgentId?: AgentId
  }): ImportedLookupMatch | null {
    return this.parts.importsUnit.findImportedSession(lookup)
  }

  /** Unified Session Import 2.0 dual-channel discovery across harnesses and config directories. */
  discoverImportable(params?: DiscoverImportableParams): Promise<DiscoverImportableResult> {
    return this.parts.importsUnit.discoverImportable(params)
  }

  /** Reads on for the titles a listing left pending. */
  importableTitles(params: ImportableTitlesParams): Promise<ImportableTitlesResult> {
    return this.parts.importsUnit.importableTitles(params)
  }

  /** Ephemeral on-demand preview for a candidate session (never persisted or logged). */
  previewImportable(params: PreviewImportableParams): Promise<SessionImportPreview> {
    return this.parts.importsUnit.previewImportable(params)
  }

  /**
   * Refuses a Claude Code session that a process outside Kettu, as in a terminal, has open: two
   * processes writing one transcript tangle it.
   */
  async refuseHeld(
    agentId: AgentId,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<void> {
    if (!this.deps.outside || acpSessionId === '' || harnessOf(agentId) !== 'claude-code') return
    const holder = await this.deps.outside
      .holder(agentId, acpSessionId, configDir)
      .catch(() => null)
    if (holder)
      throw new HostError('busy', t('session.heldOutside'), { importCode: 'held_outside' })
  }
}
