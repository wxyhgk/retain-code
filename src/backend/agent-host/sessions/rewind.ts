// Going back in a conversation. Edit from a message: the turns from it leave the thread at once
// and are set aside, kept on disk, until the next message cuts the agent's own session there and
// drops them, or Put back returns them. Also undoing a turn's file changes, and switching between
// the branches an agent such as Pi keeps inside one session.

import { shouldPreservePendingRewind } from './rewind-failure'
import type { SessionBranchesResult } from '@shared/agent-host'
import {
  isEditablePrompt,
  hasAgentOutput,
  promptLine,
  promptOccurrence,
  turnsFrom,
  usedAtEnd,
} from '@shared/rewind'
import {
  type Attachment,
  type ContentRef,
  type Patch,
  type ThreadEntry,
  type ToolEntry,
  type UserContent,
  harnessOf,
  type SessionView,
} from '@shared/thread'
import type { TurnUndoFileDigest, TurnUndoPreview, TurnUndoResult } from '@shared/turn-undo'
import { fileURLToPath } from 'node:url'
import { agentError } from '../agents'
import {
  RewindPointMissingError,
  type AgentConnection,
  type RewindPoint,
  type RewoundSession,
  type SessionOptions,
  RewindUnsupportedError,
} from '../connection'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { newTurnScope } from '../session-updates'
import type { RewoundRecord, SessionRecord } from '../storage'
import type { PositionedEntry } from '../threads/model'
import { applyTurnUndo, previewTurnUndo } from '../turns/turn-undo'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { rewindForkAnchor, rewindSessionStart } from './fork-values'
import { workDir } from './worktree-records'
import { attachmentIds } from './stored-entries'
import { busyError } from './notices'
import { asWritten } from './plugin-messages'
import { createAgyAutoCompactState } from '../acp/agy-compact'
import type { BeforeReplay, Replays } from './replays'

export class SessionRewind {
  /** Sessions currently executing rewind or put-back, distinct from deferred `live.rewinding`. */
  private readonly historyEdits = new Map<string, Promise<void>>()
  /** Sessions currently executing a native branch switch (`switchBranch`). */
  private readonly branchSwitches = new Map<string, Promise<void>>()
  /** Sessions currently applying a turn undo, preventing concurrent dispatch or teardown. */
  private readonly turnUndos = new Map<string, Promise<void>>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agentInbox' | 'agents' | 'applyTurnUndo' | 'attachments' | 'diagnostics' | 'platform'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'cancel'
      | 'checkpoints'
      | 'compact'
      | 'connection'
      | 'decisionsUnit'
      | 'limits'
      | 'permissions'
      | 'projects'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'release'
      | 'removal'
      | 'replays'
      | 'suggestions'
      | 'switching'
      | 'toolSessions'
      | 'worktrees'
    >,
  ) {}

  isEditingHistory(sessionId: string): boolean {
    return this.historyEdits.has(sessionId)
  }

  isSwitchingBranch(sessionId: string): boolean {
    return this.branchSwitches.has(sessionId)
  }

  isUndoingTurn(sessionId: string): boolean {
    return this.turnUndos.has(sessionId)
  }

  /** The session's rewind or put-back in progress, if any. */
  historyEditRun(sessionId: string): Promise<void> | undefined {
    return this.historyEdits.get(sessionId)
  }

  /** The session's branch switch in progress, if any. */
  branchSwitchRun(sessionId: string): Promise<void> | undefined {
    return this.branchSwitches.get(sessionId)
  }

  /** The session's turn undo in progress, if any. */
  turnUndoRun(sessionId: string): Promise<void> | undefined {
    return this.turnUndos.get(sessionId)
  }

  /** Resolves and validates the completed tool entries belonging to a single turn. */
  private resolveTurnToolEntries(
    live: Live,
    toolIds: readonly string[],
  ): { entries: ToolEntry[]; undoableEntryIds: string[]; alreadyUndone: boolean } {
    const uniqueIds = [...new Set(toolIds)]
    const positioned: { index: number; entry: ToolEntry }[] = []
    for (const id of uniqueIds) {
      const index = live.thread.order.indexOf(id)
      const entry = index >= 0 ? live.thread.byId[id] : undefined
      if (!entry || entry.kind !== 'tool') {
        throw notFound(t('turnUndo.noEntries'))
      }
      positioned.push({ index, entry })
    }
    positioned.sort((a, b) => a.index - b.index)

    if (positioned.length > 1) {
      const firstIndex = positioned[0]!.index
      const lastIndex = positioned[positioned.length - 1]!.index
      for (let i = firstIndex + 1; i < lastIndex; i++) {
        const between = live.thread.byId[live.thread.order[i]!]
        if (between?.kind === 'user' && !between.steered) {
          throw invalidParams(t('turnUndo.crossTurn'))
        }
      }
    }

    const entries = positioned.map(({ entry }) => entry)
    const diffTools = entries.filter(
      (entry) =>
        entry.status === 'completed' &&
        (entry.content.some((item) => item.type === 'diff') ||
          entry.toolKind === 'delete' ||
          entry.toolKind === 'move'),
    )
    const undoableEntryIds = diffTools.map((entry) => entry.id)
    const alreadyUndone = diffTools.length > 0 && diffTools.every((entry) => entry.undone === true)
    return { entries, undoableEntryIds, alreadyUndone }
  }

  private assertReadyForTurnUndo(sessionId: string): { workDir: string } {
    const record = this.core.recordOf(sessionId)
    if (this.core.isArchived(record)) {
      throw new HostError('restricted', t('turnUndo.archived'))
    }
    const workDir = this.parts.toolSessions.workFolder(sessionId)
    if (!workDir) {
      throw notFound(t('turnUndo.noWorkspace'))
    }
    return { workDir }
  }

  private assertIdleForTurnUndo(live: Live, options?: { ignoreTurnUndo?: boolean }): void {
    const { status } = live.thread.session
    if (
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      this.parts.switching.isTeardownPending(live.id) ||
      live.turn !== null ||
      status === 'running' ||
      status === 'awaiting_permission' ||
      status === 'starting' ||
      this.parts.switching.hasActiveTransition(live, options)
    ) {
      throw busyError(status)
    }
  }

  /** Previews reversing one turn's file edits against current disk files without writing anything. */
  async previewUndoTurn(sessionId: string, toolIds: string[]): Promise<TurnUndoPreview> {
    const { workDir } = this.assertReadyForTurnUndo(sessionId)
    if (this.turnUndos.has(sessionId)) {
      throw new HostError('busy', t('turnUndo.busy'))
    }
    const live = await this.parts.release.revive(sessionId)
    this.assertIdleForTurnUndo(live)
    if (toolIds.some((id) => !(id in live.thread.byId)))
      await this.parts.checkpoints.ensureWhole(live)
    const { entries, alreadyUndone } = this.resolveTurnToolEntries(live, toolIds)
    const additionalRoots = await this.parts.projects.turnUndoAdditionalRoots(live.record)
    try {
      return await previewTurnUndo({
        workRoot: workDir,
        ...(additionalRoots.length > 0 ? { additionalRoots } : {}),
        entries,
        platform: this.deps.platform,
        alreadyUndone,
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw notFound(t('turnUndo.noWorkspace'))
      }
      throw error
    }
  }

  /**
   * Re-verifies current disk files against `expectedDigests` and applies one turn's reverse edits
   * all-or-nothing, marking its tool entries undone only after disk writes succeed.
   */
  async undoTurn(
    sessionId: string,
    toolIds: string[],
    expectedDigests: TurnUndoFileDigest[],
  ): Promise<{ result: TurnUndoResult; workDir: string }> {
    const { workDir } = this.assertReadyForTurnUndo(sessionId)
    if (this.turnUndos.has(sessionId)) {
      throw new HostError('busy', t('turnUndo.busy'))
    }
    if (
      this.historyEdits.has(sessionId) ||
      this.branchSwitches.has(sessionId) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(this.core.live.get(sessionId)?.thread.session.status ?? 'closed')
    }
    const existingLive = this.core.live.get(sessionId)
    if (existingLive) {
      this.assertIdleForTurnUndo(existingLive)
    }
    let live: Live | null = null
    const releaseTurnUndo = this.parts.switching.beginExclusiveReservation(
      this.turnUndos,
      sessionId,
    )
    try {
      const current = await this.parts.release.revive(sessionId)
      live = current
      this.assertIdleForTurnUndo(current, { ignoreTurnUndo: true })
      if (this.core.isArchived(current.record)) {
        throw new HostError('restricted', t('turnUndo.archived'))
      }
      this.parts.release.refreshRelease(current)
      if (toolIds.some((id) => !(id in current.thread.byId)))
        await this.parts.checkpoints.ensureWhole(current)
      this.assertIdleForTurnUndo(current, { ignoreTurnUndo: true })
      if (this.core.isArchived(current.record)) {
        throw new HostError('restricted', t('turnUndo.archived'))
      }
      const { entries, undoableEntryIds, alreadyUndone } = this.resolveTurnToolEntries(
        current,
        toolIds,
      )
      const additionalRoots = await this.parts.projects.turnUndoAdditionalRoots(current.record)
      this.assertIdleForTurnUndo(current, { ignoreTurnUndo: true })
      if (this.core.isArchived(current.record)) {
        throw new HostError('restricted', t('turnUndo.archived'))
      }
      let result: TurnUndoResult
      const runTurnUndo = this.deps.applyTurnUndo ?? applyTurnUndo
      try {
        result = await runTurnUndo({
          workRoot: workDir,
          ...(additionalRoots.length > 0 ? { additionalRoots } : {}),
          entries,
          expectedDigests,
          platform: this.deps.platform,
          alreadyUndone,
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw notFound(t('turnUndo.noWorkspace'))
        }
        throw error
      }
      if (
        result.status === 'applied' &&
        undoableEntryIds.length > 0 &&
        this.parts.switching.isLiveCurrent(sessionId, live) &&
        !this.core.isArchived(live.record)
      ) {
        live.historyGeneration++
        this.core.emit(
          live,
          undoableEntryIds.map((id): Patch => ({
            op: 'entry.update',
            id,
            changes: { undone: true },
          })),
        )
        this.parts.checkpoints.checkpoint(live)
      }
      return { result, workDir }
    } finally {
      releaseTurnUndo()
      if (live && this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
    }
  }

  /**
   * Takes the turns from `entryId` on out of the thread and hands back the message for the
   * composer, its attachments as new records; `draft` is what the composer held, for Put back.
   * What runs stops first, as for an agent switch: the turn, its subagents and background work.
   */
  async rewind(
    sessionId: string,
    entryId: string,
    draft: UserContent[],
  ): Promise<{ content: UserContent[] }> {
    this.parts.prompts.assertRegistered(sessionId)
    const record = this.core.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    if (this.core.isArchived(record)) throw new HostError('restricted', t('rewind.archived'))
    if (
      this.historyEdits.has(sessionId) ||
      this.turnUndos.has(sessionId) ||
      this.branchSwitches.has(sessionId) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw new HostError('busy', t('rewind.starting'))
    }
    const existingLive = this.core.live.get(sessionId)
    if (
      existingLive &&
      (existingLive.prepared ||
        existingLive.first ||
        existingLive.heldFirst ||
        existingLive.closing ||
        existingLive.removing ||
        this.parts.switching.hasActiveTransition(existingLive))
    ) {
      throw new HostError('busy', t('rewind.starting'))
    }
    let live: Live | null = null
    const releaseHistoryEdit = this.parts.switching.beginExclusiveReservation(
      this.historyEdits,
      sessionId,
    )
    try {
      live = await this.parts.release.revive(sessionId)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw this.parts.switching.rewindAbortedError(sessionId, live)
      }
      this.parts.release.refreshRelease(live)
      await this.parts.checkpoints.ensureWhole(live)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw this.parts.switching.rewindAbortedError(sessionId, live)
      }
      if (
        live.prepared ||
        live.first ||
        live.heldFirst ||
        this.parts.switching.hasActiveTransition(live, { ignoreHistoryEdit: true })
      ) {
        throw new HostError('busy', t('rewind.starting'))
      }
      const agent = this.deps.agents.name(live.record.agentId)
      if (!this.deps.agents.status(live.record.agentId).capabilities.rewind) {
        throw new HostError('restricted', t('rewind.unsupported', { agent }))
      }
      if (live.record.noRewind) throw new HostError('restricted', t('rewind.olderThread'))
      const isAgy = harnessOf(live.record.agentId) === 'antigravity'
      const editable = (): boolean => {
        const at = live!.thread.order.indexOf(entryId)
        return at >= 0 && isEditablePrompt(live!.thread, at)
      }
      if (!editable()) throw new HostError('restricted', t('rewind.notEligible'))
      const guardAgySubagentFork = async (): Promise<void> => {
        if (!isAgy) return
        const idx = live!.thread.order.indexOf(entryId)
        if (idx < 0) return
        const anchor = rewindForkAnchor(live!.thread, live!.record, idx)
        if (anchor.isFirst) return
        const sessionStart = rewindSessionStart(live!.thread, live!.record, idx)
        if (!(await this.isAgyForkRewindBlocked(live!, sessionStart))) return
        this.markNoForkRewind(live!)
        throw new HostError('restricted', t('rewind.agySubagentUnsupported', { agent }))
      }
      await guardAgySubagentFork()
      this.parts.limits.clearRelayChain(sessionId)
      await this.stopForRewind(live)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw this.parts.switching.rewindAbortedError(sessionId, live)
      }
      const { status } = live.thread.session
      if (status === 'starting' || status === 'auth_required') throw busyError(status)
      if (!editable()) throw new HostError('restricted', t('rewind.notEligible'))
      await guardAgySubagentFork()
      const entry = live.thread.byId[entryId] as Extract<ThreadEntry, { kind: 'user' }>
      const at = live.thread.order.indexOf(entryId)
      const anchor = rewindForkAnchor(live.thread, live.record, at)
      const point: RewindPoint = {
        ref: entry.agentRef ?? null,
        text: promptLine(entry.content),
        occurrence: promptOccurrence(live.thread, at),
        isFirst: anchor.isFirst,
        previousForkPoint: anchor.previousForkPoint,
      }
      const suffixAt = (): PositionedEntry[] =>
        live!.thread.order.slice(at).flatMap((id) => {
          const item = live!.thread.byId[id]
          const pos = live!.positions.get(id)
          return item && pos !== undefined ? [{ pos, entry: item }] : []
        })
      const previewAside = suffixAt()
      const priorBefore = live.record.rewound
      const priorCutBefore = live.setAside?.[0]?.pos
      const afterPriorBefore =
        priorBefore !== undefined &&
        priorCutBefore !== undefined &&
        previewAside[0] !== undefined &&
        previewAside[0].pos >= priorCutBefore
      // When rewinding an entry added after an already-pending cut (e.g. a failed send while
      // rewound), keep the earlier staged cut instead of trying to stage an unsent prompt.
      if (!afterPriorBefore) {
        await this.stageRewind(
          live,
          point,
          previewAside.map(({ entry: item }) => item),
        )
        if (
          !this.parts.switching.isLiveCurrent(sessionId, live) ||
          this.core.isArchived(live.record)
        ) {
          throw this.parts.switching.rewindAbortedError(sessionId, live)
        }
      }
      // One plugins changed is edited as the user wrote it.
      const typed = entry.rewritten ? asWritten(entry.content, entry.rewritten) : entry.content
      const content = await this.composerCopy(live, typed)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        const copiedIds = attachmentIds(content)
        if (copiedIds.length > 0) void this.deps.attachments?.release(copiedIds)
        throw this.parts.switching.rewindAbortedError(sessionId, live)
      }
      if (
        live.thread.order.indexOf(entryId) !== at ||
        live.thread.byId[entryId] !== entry ||
        !editable()
      ) {
        const copiedIds = attachmentIds(content)
        if (copiedIds.length > 0) void this.deps.attachments?.release(copiedIds)
        throw new HostError('restricted', t('rewind.notEligible'))
      }
      const aside = suffixAt()
      const prior = live.record.rewound
      const priorCutPos = live.setAside?.[0]?.pos
      const afterPrior =
        prior !== undefined &&
        priorCutPos !== undefined &&
        aside[0] !== undefined &&
        aside[0].pos >= priorCutPos
      const carried = live.record.carried
      const carry =
        carried && aside.some((item) => item.entry.id === carried.entryId)
          ? carried.carry
          : prior?.carry
      // Put back restores the ending, not a continuation planned before the edit.
      const lastTurn = prior ? prior.lastTurn : live.record.lastTurn
      const stowed = lastTurn ? { ...lastTurn } : undefined
      if (stowed) {
        delete stowed.continuesAt
        delete stowed.continuesBy
        delete stowed.continuePaused
      }
      const currentUsage = live.thread.session.usage
      live.record.rewound = {
        entryId: afterPrior ? prior.entryId : entryId,
        turns: turnsFrom(live.thread, at) + (prior?.turns ?? 0),
        draft: prior?.draft ?? draft,
        used: prior ? prior.used : currentUsage && !currentUsage.pending ? currentUsage.used : null,
        point: afterPrior ? prior.point : point,
        ...(carry ? { carry } : {}),
        ...(stowed ? { lastTurn: stowed } : {}),
      }
      delete live.record.lastTurn
      this.parts.limits.clearTimer(live.id)
      live.setAside = [...aside, ...(live.setAside ?? [])].sort((a, b) => a.pos - b.pos)
      live.setAsideDirty = true
      if (aside[0]) live.cutAt = Math.min(live.cutAt ?? aside[0].pos, aside[0].pos)
      live.failure = null
      live.historyGeneration++
      this.core.emit(live, [{ op: 'thread.truncate', id: entryId }])
      const used = usedAtEnd(live.thread)
      const usage = live.thread.session.usage
      const nextUsage =
        usage && used !== null
          ? {
              used,
              size: usage.size,
              ...(usage.autoCompactWindow !== undefined
                ? { autoCompactWindow: usage.autoCompactWindow }
                : {}),
              cost: usage.cost,
              tokens: usage.tokens,
              ...(usage.cache ? { cache: usage.cache } : {}),
            }
          : null
      if (nextUsage) live.usageVersion++
      live.lastBreakdown = null
      live.contextRevision++
      this.parts.suggestions.stopSuggesting(live.id)
      this.deps.agentInbox?.resolveOpenForSessions?.([live.id], {
        kinds: ['report', 'failed'],
        label: 'Handled in session',
        outcome: 'Rewound in session',
      })
      this.parts.decisionsUnit.resolveBotWorkAutoInboxForContinuation(live.id, {
        label: 'Handled in session',
        outcome: 'Rewound in session',
      })
      this.core.update(live, {
        ...(live.thread.session.status === 'failed' ? { status: 'closed' } : {}),
        rewound: { turns: live.record.rewound.turns },
        ...(nextUsage ? { usage: nextUsage } : {}),
        ...(live.thread.session.suggestion ? { suggestion: null } : {}),
        ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
        context: undefined,
        error: null,
        updatedAt: this.core.now(),
      })
      this.core.persist(live)
      this.core.touch(live.id)
      this.parts.checkpoints.checkpoint(live)
      this.deps.diagnostics.event(live.record.agentId, 'session rewound', live.id)
      return { content }
    } finally {
      releaseHistoryEdit()
      if (live && this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
    }
  }

  /** Stops what runs in a session an edit goes back in: its turn, subagents and its agent's session. */
  private async stopForRewind(live: Live): Promise<void> {
    this.parts.queue.pauseQueue(live)
    const turn = live.turn
    if (turn && !turn.ended) {
      const ended = new Promise<void>((resolve) => turn.ends.push(resolve))
      await this.parts.cancel.cancel(live.id)
      await ended
    }
    this.parts.permissions.clearPermissions(live, 'cancelled')
    await this.parts.removal.closeAll(this.core.descendants(live.id, 'subagent'), true)
    await this.parts.switching.letGo(live)
    if (live.detaching) await live.detaching.catch(() => {})
    if (live.thread.session.status === 'ready') this.core.update(live, { status: 'closed' })
  }

  /**
   * The message an edit gives back, with each attachment as a record of its own: the thread's
   * copy goes once the next message is sent. A file or folder is added again from where it is;
   * one that is no longer there is left out.
   */
  private async composerCopy(live: Live, content: readonly UserContent[]): Promise<UserContent[]> {
    const out: UserContent[] = []
    let images = 0
    for (const item of content) {
      if (item.type === 'text') {
        out.push(item)
        continue
      }
      const copy = await this.attachmentCopy(live, item.ref, () => ++images).catch(
        (error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not give back an attachment of session ${live.id}: ${(error as Error).message}`,
          )
          return null
        },
      )
      if (copy) out.push({ type: 'ref', ref: { kind: 'attachment', attachment: copy } })
    }
    return out
  }

  private async attachmentCopy(
    live: Live,
    ref: ContentRef,
    nextImage: () => number,
  ): Promise<Attachment | null> {
    const store = this.deps.attachments
    if (!store) return null
    const bytes = async (hash: string | null): Promise<ArrayBuffer | null> => {
      const stored = hash ? await this.parts.prompts.storedBlob(live.id, hash) : null
      return stored ? new Uint8Array(stored.data).slice().buffer : null
    }
    if (ref.kind === 'image') {
      const data =
        'data' in ref
          ? new Uint8Array(Buffer.from(ref.data, 'base64')).buffer
          : await bytes(ref.blob)
      if (!data) return null
      const name = t('content.image', { number: nextImage() })
      return store.add({ bytes: data, mimeType: ref.mimeType, name }, null)
    }
    if (ref.kind !== 'attachment') return null
    const { attachment } = ref
    // Not sent, as a message held back before it went: its record is still the one it names.
    if (!attachment.sent) return store.held([attachment.id]).length > 0 ? attachment : null
    if (attachment.blob) {
      const data = await bytes(attachment.blob)
      if (data) {
        const mimeType = attachment.mimeType ?? 'application/octet-stream'
        return store.add({ bytes: data, mimeType, name: attachment.name }, attachment.thumb)
      }
    }
    if (!attachment.uri) return null
    const kind = attachment.type === 'folder' ? 'folder' : 'file'
    return store.addPath(fileURLToPath(attachment.uri), kind, attachment.thumb)
  }

  /**
   * Put back: the turns an edit set aside return where they were, with the context and the last
   * turn's ending they had; what the composer held before is handed back.
   */
  async putBack(sessionId: string): Promise<{ draft: UserContent[] }> {
    this.parts.prompts.assertRegistered(sessionId)
    const record = this.core.recordOf(sessionId)
    if (this.core.isArchived(record)) throw new HostError('restricted', t('rewind.archived'))
    if (
      this.historyEdits.has(sessionId) ||
      this.turnUndos.has(sessionId) ||
      this.branchSwitches.has(sessionId) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(this.core.live.get(sessionId)?.thread.session.status ?? 'closed')
    }
    const existingLive = this.core.live.get(sessionId)
    if (
      existingLive &&
      (existingLive.closing ||
        existingLive.removing ||
        this.parts.switching.hasActiveTransition(existingLive) ||
        (existingLive.turn && !existingLive.turn.ended))
    ) {
      throw busyError(existingLive.thread.session.status)
    }
    let live: Live | null = null
    const releaseHistoryEdit = this.parts.switching.beginExclusiveReservation(
      this.historyEdits,
      sessionId,
    )
    try {
      live = await this.parts.release.revive(sessionId)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw this.parts.switching.rewindAbortedError(sessionId, live)
      }
      this.parts.release.refreshRelease(live)
      await this.parts.checkpoints.ensureWhole(live)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw this.parts.switching.rewindAbortedError(sessionId, live)
      }
      const rewound = live.record.rewound
      const aside = live.setAside
      if (!rewound || !aside) throw new HostError('restricted', t('rewind.nothing'))
      if (
        this.parts.switching.hasActiveTransition(live, { ignoreHistoryEdit: true }) ||
        (live.turn && !live.turn.ended)
      ) {
        throw busyError(live.thread.session.status)
      }
      await this.unstageRewind(live)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw this.parts.switching.rewindAbortedError(sessionId, live)
      }
      if (live.record.rewound !== rewound || live.setAside !== aside) {
        throw new HostError('restricted', t('rewind.nothing'))
      }
      this.restoreRewoundState(live, rewound)
      const held = new Set(this.deps.attachments?.held(attachmentIds(rewound.draft)) ?? [])
      const draft = rewound.draft.filter(
        (item) =>
          item.type !== 'ref' || item.ref.kind !== 'attachment' || held.has(item.ref.attachment.id),
      )
      return { draft }
    } finally {
      releaseHistoryEdit()
      if (live && this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
    }
  }

  /**
   * 撤销挂起的回退态：将 `live.setAside` 中被暂存的对话条目按原位置放回，
   * 清除 `record.rewound` 与暂存状态，并恢复用量与上一轮结局。
   */
  private restoreRewoundState(live: Live, rewound: RewoundRecord): void {
    const aside = live.setAside ?? []
    if (aside.length > 0) {
      const from = aside[0]?.pos ?? live.nextPos
      // Entries added since, as a notice or failed prompt, follow the returned ones as they followed the cut.
      const later = live.thread.order.flatMap((id) => {
        const entry = live.thread.byId[id]
        const pos = live.positions.get(id)
        return entry && pos !== undefined && pos > from ? [{ pos, entry }] : []
      })
      if (later[0]) this.core.emit(live, [{ op: 'thread.truncate', id: later[0].entry.id }])
      const back = [...aside, ...later].sort((a, b) => a.pos - b.pos)
      for (const { pos, entry } of back) live.positions.set(entry.id, pos)
      this.core.emit(
        live,
        back.map(({ entry }): Patch => ({ op: 'entry.add', entry })),
      )
      live.cutAt = Math.min(live.cutAt ?? from, from)
    }
    live.setAside = null
    live.setAsideDirty = true
    delete live.record.rewound
    live.historyGeneration++
    if (rewound.lastTurn) live.record.lastTurn = rewound.lastTurn
    const usage = live.thread.session.usage
    const nextUsage =
      usage && rewound.used !== null
        ? {
            used: rewound.used,
            size: usage.size,
            ...(usage.autoCompactWindow !== undefined
              ? { autoCompactWindow: usage.autoCompactWindow }
              : {}),
            cost: usage.cost,
            tokens: usage.tokens,
            ...(usage.cache ? { cache: usage.cache } : {}),
          }
        : null
    if (nextUsage) live.usageVersion++
    live.lastBreakdown = null
    live.contextRevision++
    this.core.update(live, {
      rewound: null,
      ...(nextUsage ? { usage: nextUsage } : {}),
      context: undefined,
      updatedAt: this.core.now(),
    })
    this.core.persist(live)
    this.core.touch(live.id)
    this.parts.checkpoints.checkpoint(live)
  }

  /**
   * 当底层智能体历史确认缺失目标回退点时，自动撤销已损坏的回退挂起态并放回原对话，
   * 避免后续每一轮发送都重复命中同一错误而卡死会话。
   */
  private async restoreFailedRewind(
    live: Live,
    record: SessionRecord,
    rewound: RewoundRecord,
  ): Promise<void> {
    await this.unstageRewind(live).catch(() => {})
    if (
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      live.record !== record ||
      record.rewound !== rewound
    ) {
      return
    }
    this.restoreRewoundState(live, rewound)
  }

  pendingRewoundView(live: Live): NonNullable<SessionView['rewound']> | null {
    return live.record.rewound && !live.rewinding ? { turns: live.record.rewound.turns } : null
  }

  /**
   * Re-exposes a preserved pending rewind on the session view once no turn or rewind cut is
   * active (for example after `applyRewind` fails transiently), keeping view and record aligned.
   */
  syncPendingRewoundView(live: Live): void {
    if (!this.parts.switching.isLiveCurrent(live.id, live) || (live.turn && !live.turn.ended))
      return
    const expected = this.pendingRewoundView(live)
    const current = live.thread.session.rewound ?? null
    if (current?.turns === expected?.turns && Boolean(current) === Boolean(expected)) return
    this.core.update(live, { rewound: expected })
  }

  /**
   * An agent whose cut takes back the files stages it as the edit goes back, so the files go back
   * with the turns; when that fails nothing has changed.
   */
  private async stageRewind(
    live: Live,
    point: RewindPoint,
    suffix: readonly ThreadEntry[],
  ): Promise<void> {
    const connection = await this.fileRewinder(live)
    if (!connection) return
    try {
      await connection.stageRewind!(
        live.record.acpSessionId,
        await this.parts.worktrees.cwdOf(live),
        point,
      )
    } catch (error) {
      // A trailing turn that failed before reaching the agent has no agent history or file edits.
      if (
        error instanceof RewindPointMissingError &&
        suffix.length > 0 &&
        !hasAgentOutput(suffix) &&
        !live.record.rewound
      ) {
        return
      }
      throw agentError(error)
    }
  }

  /** Put back clears what the edit staged, so the files it took back return with the turns. */
  private async unstageRewind(live: Live): Promise<void> {
    const connection = await this.fileRewinder(live)
    if (!connection) return
    try {
      await connection.unstageRewind!(
        live.record.acpSessionId,
        await this.parts.worktrees.cwdOf(live),
      )
    } catch (error) {
      throw agentError(error)
    }
  }

  /** The connection of an agent whose cut takes back the files, for a session it holds. */
  private async fileRewinder(live: Live): Promise<AgentConnection | null> {
    const { record } = live
    if (record.acpSessionId === '') return null
    if (!this.deps.agents.status(record.agentId).capabilities.rewindFiles) return null
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    const { connection } = runtime
    if (
      !runtime.init.capabilities.rewindFiles ||
      !connection.stageRewind ||
      !connection.unstageRewind
    ) {
      const agent = this.deps.agents.name(record.agentId)
      throw new HostError('restricted', t('rewind.unsupported', { agent }))
    }
    return connection
  }

  /** Cuts the agent's own session where an edit went back to, once, before anything else reaches it. */
  applyRewind(live: Live, options?: { deferDrain?: boolean }): Promise<void> {
    if (!live.record.rewound) return Promise.resolve()
    live.rewinding ??= this.cutAgentSession(live).finally(() => {
      live.rewinding = null
      if (this.parts.switching.isLiveCurrent(live.id, live)) {
        this.parts.release.refreshRelease(live)
        if (!options?.deferDrain) this.parts.switching.resumeDeferredDispatch(live)
      }
    })
    return live.rewinding
  }

  /**
   * The agent's session is cut before the edited message, the same one or a new one carrying on
   * with what came before; only then are the set-aside entries dropped. Transient failures keep
   * the pending rewind for Put back or another try; non-transient failures restore the set-aside
   * turns and clear the pending rewind so subsequent sends are not stuck.
   */
  private async cutAgentSession(live: Live): Promise<void> {
    await this.parts.checkpoints.ensureWhole(live)
    const { record } = live
    const rewound = record.rewound
    if (!rewound) return
    const agent = this.deps.agents.name(record.agentId)
    let from = record.acpSessionId
    let cut: RewoundSession = { sessionId: from }
    if (from !== '') {
      const runtime = await this.deps.agents.ensureReady(record.agentId)
      const { connection } = runtime
      if (!runtime.init.capabilities.rewind || !connection.rewindSession) {
        if (live.record === record && record.rewound === rewound) {
          await this.restoreFailedRewind(live, record, rewound)
        }
        throw new HostError(
          'restricted',
          t('rewind.failedMissing', { reason: t('rewind.unsupported', { agent }) }),
        )
      }
      if (connection.rewindsOpen) {
        await this.parts.connection.connect(live)
        from = record.acpSessionId
        cut = { sessionId: from }
      }
      if (from !== '') {
        if (live.proactiveCompact) {
          await this.parts.compact.abortProactiveCompact(live)
        }
        try {
          cut = await connection.rewindSession(
            from,
            await this.parts.worktrees.cwdOf(live),
            rewound.point,
            record.customTitle ?? live.thread.session.title,
          )
        } catch (error) {
          const asideEntries = (live.setAside ?? []).map(({ entry }) => entry)
          // Cutting before the very first prompt always starts from a fresh empty session, so a
          // missing transcript (e.g. a first turn cancelled or hung before flushing) can cut cleanly.
          // Measure prior turns against the cut position when available so an already-cancelled
          // follow-up prompt (with `live.turn === null`) is not miscounted as a prior turn.
          const cutPos = live.setAside?.[0]?.pos
          const priorIds =
            cutPos !== undefined
              ? live.thread.order.filter((id) => (live.positions.get(id) ?? Infinity) < cutPos)
              : (() => {
                  const currentAt = live.turn?.entryId
                    ? live.thread.order.indexOf(live.turn.entryId)
                    : -1
                  return currentAt >= 0 ? live.thread.order.slice(0, currentAt) : live.thread.order
                })()
          const hasPriorTurns = priorIds.some((id) => live.thread.byId[id]?.kind === 'user')
          if (error instanceof RewindPointMissingError && !hasPriorTurns) {
            cut = { sessionId: '' }
          } else if (
            // Only treat a missing rewind point as "agent is already before this cut" when the
            // set-aside suffix has no agent-recorded output (e.g. a trailing turn that failed before
            // entering the agent's own history).
            error instanceof RewindPointMissingError &&
            asideEntries.length > 0 &&
            !hasAgentOutput(asideEntries)
          ) {
            cut = { sessionId: from }
          } else if (error instanceof RewindUnsupportedError) {
            if (
              error.reason === 'subagent' &&
              this.parts.switching.isLiveCurrent(live.id, live) &&
              live.record === record &&
              record.acpSessionId === from
            ) {
              this.markNoForkRewind(live)
            }
            if (live.record === record && record.rewound === rewound) {
              await this.restoreFailedRewind(live, record, rewound)
            }
            const mapped = agentError(error)
            throw new HostError(
              mapped.code,
              t('rewind.failedMissing', { reason: mapped.message }),
              mapped.data,
            )
          } else {
            const mapped = agentError(error)
            const preserve = shouldPreservePendingRewind(error, mapped)
            if (!preserve && live.record === record && record.rewound === rewound) {
              await this.restoreFailedRewind(live, record, rewound)
            }
            throw new HostError(
              mapped.code,
              t(preserve ? 'rewind.failed' : 'rewind.failedMissing', { reason: mapped.message }),
              mapped.data,
            )
          }
        }
      }
    }
    if (
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      live.record !== record ||
      record.rewound !== rewound
    ) {
      return
    }
    const aside = new Set((live.setAside ?? []).map(({ entry }) => entry.id))
    if (record.memorySentAt && aside.has(record.memorySentAt)) {
      delete record.memorySentTo
      delete record.memorySentAt
    }
    if (cut.sessionId !== from) {
      await this.parts.switching.letGo(live)
      record.acpSessionId = cut.sessionId
      live.scope = newTurnScope()
      delete record.branchLeafId
      // The copy keeps what the session was started with, as its system prompt.
      if (cut.sessionId === '') {
        delete record.systemPromptSentTo
        delete record.memorySentTo
        delete record.suggestRoute
        delete record.noForkRewind
        this.parts.promptPrefixes.clearPromptPrefix(record)
      } else {
        if (record.systemPromptSentTo === from) record.systemPromptSentTo = cut.sessionId
        if (record.memorySentTo === from) record.memorySentTo = cut.sessionId
        if (record.promptPrefixRef?.acpSessionId === from) {
          record.promptPrefixRef = {
            ...record.promptPrefixRef,
            acpSessionId: cut.sessionId,
          }
          delete record.promptPrefixSnapshot
        } else {
          this.parts.promptPrefixes.clearPromptPrefix(record)
        }
      }
      const renamed = Object.entries(cut.refs ?? {})
      const refs = new Map(renamed)
      const patches = live.thread.order.flatMap((id): Patch[] => {
        const entry = live.thread.byId[id]
        const ref = entry?.kind === 'user' && entry.agentRef ? refs.get(entry.agentRef) : undefined
        return ref ? [{ op: 'entry.update', id, changes: { agentRef: ref } }] : []
      })
      if (patches.length > 0) this.core.emit(live, patches)
      this.core.update(live, {
        acpSessionId: cut.sessionId || null,
        ...(cut.sessionId === '' && live.thread.session.noForkRewind
          ? { noForkRewind: false }
          : {}),
        ...(live.thread.session.status === 'ready' ? { status: 'closed' } : {}),
      })
    }
    if (rewound.carry) record.carry = rewound.carry
    delete record.rewound
    live.historyGeneration++
    live.setAside = null
    live.setAsideDirty = true
    live.lastCacheSample = null
    live.compactedSinceBaseline = false
    live.contextOverflowCompactTried = false
    live.contextOverflowNoticeShown = false
    live.agyAutoCompact = createAgyAutoCompactState()
    this.core.update(live, { rewound: null, cacheDrop: null })
    if (record.acpSessionId === '') {
      delete record.outsideTail
    } else if (this.parts.release.usesTailBaseline(harnessOf(record.agentId))) {
      await this.parts.release.noteOutsideTail(record)
    }
    this.core.save(live)
    // A session cut to nothing gets its new one as the turn attaches, which writes it whole.
    if (record.acpSessionId) this.parts.checkpoints.checkpoint(live)
    this.deps.diagnostics.event(record.agentId, 'session cut for an edit', live.id)
  }

  /** Reads the native branch tree of a session, whether currently live or closed on disk. */
  async branches(sessionId: string): Promise<SessionBranchesResult> {
    this.parts.prompts.assertRegistered(sessionId)
    const record = this.core.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('branch.subagent'))
    }
    const agent = this.deps.agents.name(record.agentId)
    if (!this.deps.agents.status(record.agentId).capabilities.branches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    if (record.acpSessionId === '') {
      return { activeLeafId: null, branchCount: 0, hasBranches: false, nodes: [] }
    }
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    const { connection } = runtime
    if (!runtime.init.capabilities.branches || !connection.listBranches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    try {
      return await connection.listBranches(
        record.acpSessionId,
        workDir(record),
        record.branchLeafId,
      )
    } catch (error) {
      throw agentError(error)
    }
  }

  /**
   * Switches a session's active native branch to `branchId`, rebuilds Kettu's thread history from
   * the newly active root-to-leaf path, persists the selection for future reopen/reconnect, and
   * broadcasts the updated thread to all connected clients. Strictly blocked while running or busy.
   */
  async switchBranch(sessionId: string, branchId: string): Promise<SessionBranchesResult> {
    this.parts.prompts.assertRegistered(sessionId)
    const record = this.core.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('branch.subagent'))
    }
    if (this.core.isArchived(record)) {
      throw new HostError('restricted', t('branch.archived'))
    }
    const agent = this.deps.agents.name(record.agentId)
    if (!this.deps.agents.status(record.agentId).capabilities.branches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    if (this.branchSwitches.has(sessionId) || this.core.live.get(sessionId)?.switchingBranch) {
      throw new HostError('busy', t('branch.switching'))
    }
    if (
      this.historyEdits.has(sessionId) ||
      this.turnUndos.has(sessionId) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw new HostError('busy', t('branch.starting'))
    }
    const existingLive = this.core.live.get(sessionId)
    if (
      existingLive &&
      (existingLive.closing ||
        existingLive.removing ||
        existingLive.prepared ||
        existingLive.first ||
        existingLive.heldFirst ||
        this.parts.switching.hasActiveTransition(existingLive))
    ) {
      throw new HostError('busy', t('branch.starting'))
    }

    let live: Live | null = null
    let before: BeforeReplay | null = null
    let replay: ReturnType<Replays['begin']> | undefined
    let attach: SessionOptions | undefined
    const releaseBranchSwitch = this.parts.switching.beginExclusiveReservation(
      this.branchSwitches,
      sessionId,
    )
    try {
      live = await this.parts.release.revive(sessionId)
      if (!this.parts.switching.isLiveCurrent(sessionId, live)) {
        throw busyError(live.thread.session.status)
      }
      if (this.core.isArchived(live.record)) {
        throw new HostError('restricted', t('branch.archived'))
      }
      if (live.switchingBranch) {
        throw new HostError('busy', t('branch.switching'))
      }
      if (
        live.prepared ||
        live.first ||
        live.heldFirst ||
        this.parts.switching.hasActiveTransition(live, { ignoreBranchSwitch: true })
      ) {
        throw new HostError('busy', t('branch.starting'))
      }
      if (live.record.rewound) {
        throw new HostError('restricted', t('branch.rewound'))
      }
      const status = live.thread.session.status
      if (
        (live.turn && !live.turn.ended) ||
        status === 'running' ||
        status === 'awaiting_permission' ||
        status === 'starting' ||
        live.permissions.size > 0
      ) {
        throw new HostError('busy', t('branch.running'))
      }
      if (status === 'auth_required') throw busyError(status)
      if (live.record.acpSessionId === '') {
        throw new HostError('restricted', t('branch.starting'))
      }

      live.switchingBranch = true
      this.parts.release.refreshRelease(live)
      const runtime = await this.deps.agents.ensureReady(live.record.agentId)
      const { connection } = runtime
      if (!runtime.init.capabilities.branches || !connection.switchBranch) {
        throw new HostError('restricted', t('branch.unsupported', { agent }))
      }
      const cwd = await this.parts.worktrees.cwdOf(live)
      attach = await this.parts.attach.attachOptions(live.id, live.record, runtime)
      const keptOrigins = await this.parts.prompts.keptOrigins(live.id)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw busyError(live.thread.session.status)
      }
      if (live.connection !== connection) this.parts.attach.attach(live, connection)
      replay = this.parts.replays.begin(live)
      attach = { ...attach, signal: replay.signal }
      const { setup, branches } = await connection.switchBranch(
        live.record.acpSessionId,
        cwd,
        branchId,
        attach,
        () => {
          if (!live || !this.parts.switching.isLiveCurrent(sessionId, live)) return
          before = this.parts.replays.remember(live)
          // Drop prior replay keeper so Kettu-only entries from the previous branch are not grafted
          // onto the newly active branch.
          live.keeper = null
          live.replayWorkflowResults = null
          live.replayPlanItems = null
          this.core.update(live, { lastRequest: null })
          this.parts.replays.prepare(live, connection)
        },
      )
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        this.core.isArchived(live.record)
      ) {
        throw busyError(live.thread.session.status)
      }
      this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
      this.parts.replays.finish(live, true, keptOrigins)
      before = null
      this.parts.connection.opened(live, setup.config)
      live.record.branchLeafId = branches.activeLeafId
      live.historyGeneration++
      delete live.record.lastTurn
      delete live.record.memorySentTo
      delete live.record.memorySentAt
      live.lastCacheSample = null
      live.compactedSinceBaseline = false
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.agyAutoCompact = createAgyAutoCompactState()
      live.lastBreakdown = null
      live.failure = null
      this.parts.suggestions.stopSuggesting(live.id)
      this.core.update(live, {
        status: 'ready',
        error: null,
        suggestion: null,
        cacheDrop: null,
        context: undefined,
        updatedAt: this.core.now(),
      })
      this.core.flushPatches(live)
      this.core.persist(live)
      this.core.touch(live.id)
      this.parts.checkpoints.checkpoint(live)
      this.deps.diagnostics.event(live.record.agentId, 'session branch switched', live.id)
      return branches
    } catch (error) {
      attach?.providerLaunch?.bridgeLease?.release()
      if (live && before) this.parts.replays.abandon(live, before)
      if (error instanceof HostError) throw error
      const mapped = agentError(error)
      throw new HostError(mapped.code, t('branch.failed', { reason: mapped.message }), mapped.data)
    } finally {
      if (live) live.switchingBranch = false
      replay?.end()
      releaseBranchSwitch()
      if (live && this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
    }
  }

  markNoForkRewind(live: Live): void {
    if (live.record.noForkRewind) return
    live.record.noForkRewind = true
    this.core.persist(live)
    this.core.update(live, { noForkRewind: true })
  }

  private async isAgyForkRewindBlocked(live: Live, sessionStart: number): Promise<boolean> {
    const id = live.record.acpSessionId
    if (id === '') return false
    if (live.record.noForkRewind) return true
    for (let i = sessionStart; i < live.thread.order.length; i++) {
      if (live.thread.byId[live.thread.order[i]!]?.kind === 'subagent') return true
    }
    if (live.setAside?.some(({ entry }) => entry.kind === 'subagent')) return true
    const connection = live.connection ?? this.deps.agents.runtime(live.record.agentId)?.connection
    if (connection?.canForkRewind) {
      const can = await this.parts.worktrees
        .cwdOf(live)
        .then((cwd) => connection.canForkRewind!(id, cwd))
        .catch(() => true)
      if (!can) return true
    }
    return false
  }

  /** An agent that cannot cut every session it has says which, as for an older Codex thread. */
  checkRewind(live: Live, connection: AgentConnection): void {
    const { record } = live
    const id = record.acpSessionId
    if (id === '' || record.origin === 'subagent') return
    if (connection.canRewind && !record.noRewind) {
      void this.parts.worktrees
        .cwdOf(live)
        .then((cwd) => connection.canRewind!(id, cwd))
        .then(
          (can) => {
            if (can || record.acpSessionId !== id || this.core.live.get(live.id) !== live) return
            record.noRewind = true
            this.core.persist(live)
            this.core.update(live, { noRewind: true })
          },
          (error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `Could not ask whether session ${live.id} can be cut: ${(error as Error).message}`,
            )
          },
        )
    }
    if (connection.canForkRewind && !record.noForkRewind) {
      void this.parts.worktrees
        .cwdOf(live)
        .then((cwd) => connection.canForkRewind!(id, cwd))
        .then(
          (can) => {
            if (can || record.acpSessionId !== id || this.core.live.get(live.id) !== live) return
            this.markNoForkRewind(live)
          },
          (error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `Could not ask whether session ${live.id} can fork-rewind: ${(error as Error).message}`,
            )
          },
        )
    }
  }
}
