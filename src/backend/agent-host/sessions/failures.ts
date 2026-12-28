// An agent that exited, failed to connect, or lost or changed its sign-in: what its sessions show
// and let go of, and Retry. Also giving up an Antigravity process whose model table is broken, so
// that the next try starts a new one.

import { isQuotaLimitLastTurn } from '@shared/at-limit'
import { retractEntries } from './retract-entries'
import type { RetrySwitchAgentParams, LastTurn } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import { isNonLimitTurnError, classifyTurnError } from '@shared/plan-limits'
import {
  failedAfterTurnEnd,
  harnessOf,
  hasTrailingRetryableNotice,
  retryableTurn,
  threadFromSnapshot,
  trailingRetryableNotice,
  type AgentId,
  type ConfigOption,
  type ThreadEntry,
  type InterSessionKind,
} from '@shared/thread'
import { pathKey } from '../../../common/node/paths'
import { mergePreservedConfig } from '../acp/agy-access'
import {
  agyModelOptionOf,
  isAgyPoisonedModelError,
  isValidAgyModelId,
  pickFallbackAgyModel,
} from '../acp/agy-model'
import type { ExitInfo } from '../system/agent-process'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { type AgentConnection, type SessionOptions, AgentRequestError } from '../connection'
import { isContextOverflowError } from '../turns/context-overflow'
import { HostError, invalidParams } from '../errors'
import type { AgentExitDetail } from '../turns/exit-reason'
import { t } from '../i18n'
import { isOutOfCredit } from '../turns/out-of-credit'
import { newTurnScope } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isCodexLimitRejectionError } from '../codex/account'
import { canSend } from './agent-tasks'
import { CONNECTED, ACCOUNT_CHANGED_REASON } from './constants'
import { agentAddedNothing } from './thread-activity'
import { busyError, stoppedNotice, normalizeTransientAuthError } from './notices'
import { RETRY_CONTINUE_PROMPT, retryContinueFrom } from './resume'
import { classifySessionFailure } from '../session-failure'
import type { PreSendAccountSwitchReason } from '@shared/limit-account-fallback'

export class SessionFailures {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'diagnostics' | 'events' | 'options' | 'platform'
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
      | 'connection'
      | 'create'
      | 'decisionsUnit'
      | 'effects'
      | 'interSession'
      | 'limits'
      | 'models'
      | 'permissions'
      | 'prepared'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'release'
      | 'removal'
      | 'reports'
      | 'restoreConfig'
      | 'rewind'
      | 'startOptions'
      | 'subagents'
      | 'switching'
      | 'turns'
      | 'upstreamTitles'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  exitDetailOf(agentId: AgentId, info?: ExitInfo | null, errorMessage?: string): AgentExitDetail {
    const ctx = this.deps.agents.exitContext?.(agentId)
    const stderr = ctx ? ctx.stderr : this.deps.diagnostics.stderrText(agentId).toString()
    return {
      info: info ?? ctx?.info ?? null,
      stderr,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      diskFull: this.parts.checkpoints.isDiskFull,
    }
  }

  /**
   * The agent exited unexpectedly: a running turn ends with a notice, and every session it held
   * goes back to closed with its thread stored, to attach again when it is used. Nothing restarts
   * the agent, so a crash never brings back sessions no one is using.
   */
  agentExited(agentId: AgentId, info?: ExitInfo): void {
    this.parts.effects.invalidateCommandProbeCache(agentId)
    const name = this.deps.agents.name(agentId)
    const notice = stoppedNotice(name, this.exitDetailOf(agentId, info))
    const held: SessionRecord[] = []
    for (const live of [...this.core.live.values()]) {
      if (live.record.agentId !== agentId) continue
      // New session prepares another once it needs one.
      if (live.prepared) {
        void this.parts.prepared.dropPrepared(live, { agentGone: true })
        continue
      }
      // A session takes its connection only once it has attached, so its turn was never sent.
      const attaching = live.connection === null
      live.connection = null
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      // Its background work and ephemeral extension UI ended with its process.
      this.parts.cancel.endBackground(live)
      this.parts.cancel.clearExtensionUi(live)
      this.parts.cancel.clearPendingConfig(live)
      live.agentTurn = false
      const status = live.thread.session.status
      if (!CONNECTED.has(status) || status === 'starting' || status === 'auth_required') {
        // 即使会话处于 auth_required/failed/closed 等非活跃态，若仍有未决目标授权卡片，连接断开后须立即结算。
        if (status === 'starting') continue
        this.parts.botTargets.reconcileBotTargetAccess(live, { force: 'ended' })
        if (this.parts.botAccess.waitingCountOf(live) > 0)
          this.parts.permissions.clearPermissions(live, 'withdrawn')
        continue
      }
      const turn = live.turn?.ended === false ? live.turn : null
      // Its attach fails with the exit and ends the turn as a failed attach does, so Retry sends
      // the prompt that never went out, and only once that attach has settled.
      if (turn && attaching) continue
      const cut = turn !== null && !turn.cancelRequested
      if (turn && !cut) {
        // The user had stopped it, so it ends stopped rather than cut short. The session closes
        // with its agent, so a prompt Send now chose waits first in the paused queue.
        live.sendNext = false
        live.sendNextInterSession = false
        this.parts.turns.endTurn(live, turn, 'cancelled', null)
      } else if (turn) {
        const givenBack = agentAddedNothing(live.thread, turn.entryId)
        if (givenBack) turn.attachments = []
        this.parts.turns.finishTurn(live, turn, null, null, { reason: 'agent_stopped' })
        live.cutNoticeId = null
        this.core.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.core.nextId(live),
              severity: 'error',
              ...notice,
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        this.parts.checkpoints.checkpoint(live, { final: true })
        if (givenBack) this.parts.turns.giveBack(live, turn)
      } else if (live.cutNoticeId !== null) {
        // failTurn won the race against the exit event; enrich its notice now that exit info arrived.
        const cutNoticeId = live.cutNoticeId
        live.cutNoticeId = null
        const existing = live.thread.byId[cutNoticeId]
        if (
          notice.description &&
          existing?.kind === 'notice' &&
          existing.cause === 'agent_stopped' &&
          existing.description !== notice.description
        ) {
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: cutNoticeId,
              changes: { description: notice.description },
            },
          ])
          this.parts.checkpoints.checkpoint(live, { final: true })
          if (live.record.lastTurn?.reason === 'failed') {
            live.record.lastTurn = this.parts.turns.failedTurn(
              live,
              `${notice.title}: ${notice.description}`,
              this.core.now(),
            )
            this.core.persist(live)
          }
        }
      }
      this.parts.permissions.clearPermissions(live, 'withdrawn')
      if (live.record.origin === 'subagent' && !turn) {
        this.parts.subagents.convergeStoppedSubagent(live, { notifyEnded: true })
      } else {
        live.childRunning = false
      }
      if (cut) {
        const now = this.core.now()
        this.core.update(live, { updatedAt: now })
        if (this.parts.viewers.inFront(live.id)) live.record.lastViewedAt = now
        const stopped: { message: string; detail?: string } = {
          message: notice.title,
          ...(notice.description ? { detail: notice.description } : {}),
        }
        if (turn) {
          const cutLastTurn = this.parts.turns.failedTurn(
            live,
            notice.description ? `${notice.title}: ${notice.description}` : notice.title,
            now,
          )
          const cutFailure = classifySessionFailure({
            lastTurn: cutLastTurn,
            agentStopped: true,
            now,
          })
          live.record.lastTurn = cutFailure
            ? {
                ...cutLastTurn,
                failureReason: cutFailure.reason,
                ...(cutFailure.retryAt !== undefined ? { retryAt: cutFailure.retryAt } : {}),
              }
            : cutLastTurn
          this.parts.limits.planContinue(live.record)
        }
        this.core.persist(live)
        const cutError = notice.description
          ? `${notice.title}: ${notice.description}`
          : notice.title
        const routineTurn =
          (turn
            ? this.parts.reports.reportRun(live, {
                stopReason: null,
                error: stopped,
                usage: null,
                turn,
              })
            : false) || this.parts.reports.reportStep(live, turn, false, cutError)
        this.parts.reports.resolveAutoFixTurn(live.id, { ok: false, error: stopped.message })
        if (!routineTurn) {
          this.deps.events.attention(
            live.id,
            'error',
            this.core.titleOf(live),
            notice.description ?? notice.title,
          )
        }
      }
      held.push(live.record)
    }
    this.parts.release.syncIdleRelease()
    // With no connection, closing waits for nothing, so no request comes in between.
    this.parts.removal.closeAll(held, true).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Could not close sessions of ${agentId}: ${(error as Error).message}`,
      )
    })
    this.parts.activity.updateBadge()
  }

  /**
   * The agent's sign-in or account changed: drops prepared sessions, releases every idle live
   * session of `agentId` so its next turn starts a fresh process with the new credentials, and
   * defers release of busy or held sessions until they become idle.
   */
  async accountChanged(agentId: AgentId): Promise<void> {
    this.parts.models.clearModelsRefreshed(agentId)
    this.deps.agents.refusedLightModels?.clear(agentId)
    this.parts.effects.invalidateCommandProbeCache(agentId)
    const waits: Promise<void>[] = []
    for (const live of [...this.core.live.values()]) {
      if (live.record.agentId !== agentId || live.record.origin === 'subagent') continue
      if (live.prepared) {
        waits.push(this.parts.prepared.dropPrepared(live).catch(() => {}))
        continue
      }
      const releasing = this.parts.release.releaseRun(live.id)
      if (releasing) {
        waits.push(releasing)
        continue
      }
      if (live.closing) continue
      if (!live.connection && !live.opening && !live.attaching) continue
      if (!this.canReopen(live)) continue
      if (
        live.thread.session.status === 'auth_required' &&
        !live.turn &&
        !live.agentTurn &&
        !live.opening &&
        !live.attaching &&
        !live.rewinding &&
        !live.handoff &&
        !live.background &&
        live.scheduled === 0 &&
        this.parts.botAccess.waitingCountOf(live) === 0 &&
        this.parts.activity.workingSubagents(live).length === 0
      ) {
        // Detach the stale connection while keeping the auth_required failure so retry reconnects.
        waits.push(this.detachStale(live))
        continue
      }
      if (live.saved && this.parts.release.holdReason(live) === null) {
        live.releaseAfterIdle = null
        const run = this.parts.release.startRelease(live, ACCOUNT_CHANGED_REASON)
        if (run) waits.push(run)
        continue
      }
      live.releaseAfterIdle = ACCOUNT_CHANGED_REASON
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Whether releasing this session lets the next turn attach a fresh process and continue it. */
  canReopen(live: Live): boolean {
    if (live.record.acpSessionId === '') return true
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime) return true
    const { resumeSession, loadSession } = runtime.init.capabilities
    return resumeSession || loadSession
  }

  /** Closes a stale connection on a live session that stays in memory (e.g. awaiting retry). */
  async detachStale(live: Live): Promise<void> {
    live.releaseAfterIdle = null
    if (!live.connection) {
      if (live.detaching) await live.detaching.catch(() => {})
      return
    }
    const prev = live.detaching
    const parent = this.parts.switching.letGo(live)
    const tracked = (async () => {
      if (prev) await prev.catch(() => {})
      const children = this.core.descendants(live.id, 'subagent')
      if (children.length > 0) await this.parts.removal.closeAll(children, true).catch(() => {})
      await parent
      this.deps.agents.sessionsChanged(live.record.agentId)
    })()
    live.detaching = tracked
    try {
      await tracked
    } finally {
      if (live.detaching === tracked) live.detaching = null
      this.parts.release.refreshRelease(live)
    }
  }

  /**
   * 回收因启动模型表为空或模型查找失败而毒化的 Antigravity（`agy acp`）子进程连接：
   * 仅在当前无活跃后台工作/子代理时断开并关闭底层会话子进程，确保下次发送或重试拉起全新进程。
   */
  /** Returns true when a poisoned native Antigravity connection can be evicted right now. */
  canEvictPoisonedAgyNow(live: Live): boolean {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return false
    if (!this.canReopen(live)) return false
    return (
      !live.background &&
      live.scheduled === 0 &&
      this.parts.activity.workingSubagents(live).length === 0
    )
  }

  /**
   * Returns true when a native Antigravity connection is confirmed poisoned before prompting.
   * Distinguishes confirmed poison (connection poison signal, broken model option, or a poisoned
   * reattach from `attachStored`) from minimal connections returning an empty config on `newSession`.
   */
  hasConfirmedPrePromptAgyPoison(
    live: Live,
    connection: AgentConnection,
    hadConnectionBeforeConnect: boolean,
  ): boolean {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return false
    if (!live.agyPoisonedProcess) return false
    if (!hadConnectionBeforeConnect) return true
    if (connection.isAgySessionPoisoned?.(live.record.acpSessionId) === true) return true
    const modelOption = agyModelOptionOf(live.thread.session.config)
    return (
      modelOption !== undefined &&
      !isValidAgyModelId(modelOption.value) &&
      pickFallbackAgyModel(modelOption) === null
    )
  }

  /** Returns true when a native Antigravity session hit a poisoned model table error. */
  isPoisonedAgyTurnError(live: Live, error: unknown): boolean {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return false
    const mapped = agentError(error)
    if (mapped.code === 'auth_required' || mapped.code === 'agent_unavailable') return false
    if (isOutOfCredit(mapped) || isContextOverflowError(mapped) || isContextOverflowError(error)) {
      return false
    }
    return (
      live.agyPoisonedProcess ||
      isAgyPoisonedModelError(error) ||
      isAgyPoisonedModelError(mapped.message) ||
      live.connection?.isAgySessionPoisoned?.(live.record.acpSessionId) === true
    )
  }

  /** Clears any active poisoned-process backoff timer on `turn`. */
  abortAgyPoisonRetryWait(turn: Turn): void {
    const abort = turn.agyPoisonRetryAbort
    if (!abort) return
    turn.agyPoisonRetryAbort = null
    abort()
  }

  /**
   * Waits for `delayMs` before retrying a turn whose poisoned Antigravity process was evicted.
   * Resolves to `false` immediately if the turn is cancelled, ended, closed, or the host stops.
   */
  waitForAgyPoisonRetry(live: Live, turn: Turn, delayMs: number): Promise<boolean> {
    if (
      this.core.stopped ||
      turn.ended ||
      turn.cancelRequested ||
      live.closing ||
      live.removing ||
      live.turn !== turn
    ) {
      return Promise.resolve(false)
    }
    if (delayMs <= 0) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (turn.agyPoisonRetryAbort === abort) turn.agyPoisonRetryAbort = null
        resolve(ok)
      }
      const abort = (): void => finish(false)
      const timer = setTimeout(() => finish(true), delayMs)
      timer.unref?.()
      turn.agyPoisonRetryAbort = abort
    })
  }

  /**
   * Removes an intermediate error notice attached to a retried poisoned-process turn error so
   * auto-retry leaves no stale error card when a subsequent attempt succeeds.
   */
  clearAgyPoisonRetryNotice(live: Live, turn: Turn, error: unknown): void {
    const noticeId = error instanceof AgentRequestError ? error.noticeId : null
    if (!noticeId) return
    const entry = live.thread.byId[noticeId]
    if (entry?.kind !== 'notice' || entry.severity !== 'error') return
    const noticeIdx = live.thread.order.indexOf(noticeId)
    if (noticeIdx < 0) return
    if (turn.entryId !== null) {
      const turnIdx = live.thread.order.indexOf(turn.entryId)
      if (turnIdx >= 0 && noticeIdx <= turnIdx) return
    }
    this.retract(live, [noticeId])
  }

  /** Takes entries the agent gave up off the thread; what came after them stays. */
  retract(live: Live, entryIds: readonly string[]): void {
    retractEntries(
      live,
      entryIds,
      (to, patches) => this.core.emit(to, patches),
      (to, pos) => this.parts.checkpoints.rewriteFrom(to, pos),
    )
  }

  async evictPoisonedAgySession(live: Live, reason: string): Promise<void> {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return
    live.agyPoisonedProcess = false
    if (!this.canReopen(live)) return
    const canDetachNow =
      !live.background &&
      live.scheduled === 0 &&
      this.parts.activity.workingSubagents(live).length === 0
    if (!canDetachNow) {
      if (live.connection) live.releaseAfterIdle = reason
      return
    }
    const agentId = live.record.agentId
    const runtime = this.deps.agents.runtime(agentId)
    const hadCloseSession = runtime?.init.capabilities.closeSession === true
    if (live.connection) {
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} (${agentId}): evicting poisoned agy acp connection (${reason})`,
      )
      this.deps.diagnostics.event(agentId, 'agy poisoned process evicted', `${live.id}: ${reason}`)
      await this.detachStale(live)
    } else if (live.detaching) {
      await live.detaching.catch(() => {})
    }
    if (!hadCloseSession) {
      await this.deps.agents.recycleUnhealthy?.(agentId, reason).catch(() => {})
    }
  }

  agentSignedIn(agentId: AgentId): void {
    this.deps.agents.refusedLightModels?.clear(agentId)
    this.parts.effects.invalidateCommandProbeCache(agentId)
    for (const live of [...this.core.live.values()]) {
      if (live.record.agentId !== agentId) continue
      this.settleSignInNotices(live)
      if (live.record.origin !== 'subagent' && live.thread.session.status === 'auth_required') {
        void this.retry(live.id).catch(() => {})
      }
    }
    this.parts.prepared.retryRefused(agentId)
  }

  /** The thread's sign-in notices say the agent is signed in now, instead of asking for it. */
  private settleSignInNotices(live: Live): void {
    const ids = live.signInNotices.filter((id) => live.thread.byId[id]?.kind === 'notice')
    live.signInNotices = []
    if (ids.length === 0) return
    const agent = this.deps.agents.name(live.record.agentId)
    const changes = {
      severity: 'info' as const,
      title: t('notice.signedIn.title', { agent }),
      // A description is replaced rather than dropped, since a patch sent as JSON drops undefined.
      description: t('notice.signedIn.description'),
    }
    this.core.emit(
      live,
      ids.map((id) => ({ op: 'entry.update', id, changes })),
    )
  }

  /**
   * Re-runs what failed: the sign-in retry, a resume, a load after a failed resume, or the latest
   * turn of a message, failed or refused by the model provider for want of credit. When
   * `switchAgent` is provided (from a staged bottom-bar account switch or the limit card's backup
   * retry button), hands the session over to that agent/account first before re-running the turn.
   */
  async retry(
    sessionId: string,
    portId?: string,
    switchAgent?: RetrySwitchAgentParams,
  ): Promise<void> {
    await this.retryInternal(sessionId, portId, switchAgent ? { switchAgent } : undefined)
  }

  /**
   * Goes on in a new conversation of the agent, given the saved one, where the agent did not take a
   * session up after its project got another folder and did not say why. The agent's own session
   * stays the record's until the new one is open.
   */
  async startOver(sessionId: string, portId?: string): Promise<void> {
    this.parts.worktrees.refuseWhileHeld()
    this.parts.prompts.assertRegistered(sessionId)
    const live = this.core.live.get(sessionId)
    if (
      !live?.record.folderMoved ||
      live.record.origin === 'subagent' ||
      live.thread.session.status !== 'failed' ||
      live.opening ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(live?.thread.session.status ?? 'closed')
    }
    live.startOver = true
    if (live.failure?.action === 'prompt') return this.retry(sessionId, portId)
    // Nothing waits to be sent, so the next message opens the new conversation.
    live.failure = null
    this.core.update(live, { status: 'closed', error: null })
    this.core.touch(sessionId)
  }

  /**
   * Retries a failed turn on a `bot_work` session in place, allowing recovery of a clean worktree
   * removed on failure. Returns true when a retry turn or reopen actually started.
   */
  async retryBotWork(sessionId: string, portId?: string): Promise<boolean> {
    return this.retryInternal(sessionId, portId, { recoverGoneWorktree: true })
  }

  private async retryInternal(
    sessionId: string,
    portId?: string,
    options?: { recoverGoneWorktree?: boolean; switchAgent?: RetrySwitchAgentParams },
  ): Promise<boolean> {
    this.parts.worktrees.refuseWhileHeld()
    const switchAgent = options?.switchAgent
    if (switchAgent) {
      this.parts.prompts.assertRegistered(sessionId)
    } else {
      this.parts.limits.assertRegisteredOrPreSendRescuable(sessionId)
    }
    // A subagent recovers with its parent; its own failures are the agent's to retry.
    if (this.core.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noRetry'))
    }
    this.parts.limits.clearRelayChain(sessionId)
    if (switchAgent) {
      return this.retryWithSwitchAgent(sessionId, switchAgent, portId, options?.recoverGoneWorktree)
    }
    let live = this.core.live.get(sessionId)
    if (!live) {
      const snapshot = await this.parts.connection.open(sessionId)
      const reopened = this.core.live.get(sessionId)
      if (reopened) {
        live = reopened
        // open() already attempted runOpening(); only continue to resend a retryable turn.
        if (
          !canSend(live.thread.session.status) ||
          (!retryableTurn(live.thread) && !trailingRetryableNotice(live.thread))
        ) {
          return false
        }
      } else {
        // A failed turn is sent again after a restart too, from its stored thread. If the latest
        // page was cut at PAGE_LIMIT before the turn's user prompt, revive the full thread first.
        const thread = threadFromSnapshot(snapshot)
        if (
          !retryableTurn(thread) &&
          !(snapshot.older !== null && hasTrailingRetryableNotice(thread))
        ) {
          return false
        }
        live = await this.parts.release.revive(sessionId)
      }
    }
    if (live.opening) {
      await live.opening
      return true
    }
    if (
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(live.thread.session.status)
    }
    const status = live.thread.session.status
    const failed = canSend(status) ? retryableTurn(live.thread) : null
    const hasTrailing = !failed && canSend(status) && trailingRetryableNotice(live.thread) !== null
    const hadLimitLastTurn = live.record.lastTurn?.reason === 'limit'
    const prevFailure = live.failure
    if (
      failed ||
      hasTrailing ||
      hadLimitLastTurn ||
      status === 'failed' ||
      status === 'auth_required'
    ) {
      const prevFailedAfterEnd = failed ? failedAfterTurnEnd(live.thread, failed) : false
      const prevHadNoAgentOutput = failed
        ? agentAddedNothing(live.thread, failed.prompt.id)
        : prevFailure?.action === 'prompt'
          ? agentAddedNothing(live.thread, prevFailure.entryId)
          : false
      const prevIsInterSession: false | InterSessionKind = failed
        ? this.parts.interSession.interSessionKindOfEntry(live.thread, failed.prompt)
        : prevFailure?.action === 'prompt'
          ? (prevFailure.interSession ?? false)
          : false
      const preSwitched = await this.parts.limits.tryPreSendAutoSwitch(live)
      if (preSwitched) {
        if (
          !this.parts.switching.isLiveCurrent(sessionId, live) ||
          live.opening ||
          this.parts.switching.hasActiveTransition(live) ||
          this.parts.switching.isTeardownPending(sessionId)
        ) {
          return false
        }
        if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        if (failed) {
          if (prevHadNoAgentOutput && !prevFailedAfterEnd) {
            this.parts.prepared.clearReturnedForRetry(sessionId, failed.prompt.content)
            this.parts.turns.startTurn(
              live,
              failed.prompt.content,
              this.core.now(),
              failed.prompt.id,
              portId,
              prevIsInterSession,
              options?.recoverGoneWorktree,
            )
            return true
          }
          this.parts.prompts.sendPrompt(
            live,
            [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
            retryContinueFrom(),
            portId,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            undefined,
            options?.recoverGoneWorktree,
          )
          return true
        }
        if (hasTrailing || hadLimitLastTurn) {
          this.parts.prompts.sendPrompt(
            live,
            [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
            retryContinueFrom(),
            portId,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            undefined,
            options?.recoverGoneWorktree,
          )
          return true
        }
        if (prevFailure?.action === 'prompt') {
          if (prevHadNoAgentOutput) {
            this.parts.prepared.clearReturnedForRetry(sessionId, prevFailure.content)
            this.parts.turns.startTurn(
              live,
              prevFailure.content,
              this.core.now(),
              prevFailure.entryId,
              portId,
              prevIsInterSession,
              options?.recoverGoneWorktree,
            )
            return true
          }
          this.parts.prompts.sendPrompt(
            live,
            [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
            retryContinueFrom(),
            portId,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            undefined,
            options?.recoverGoneWorktree,
          )
          return true
        }
        if (!live.record.acpSessionId) {
          this.core.update(live, { status: 'starting', error: null })
          this.core.touch(live.id)
          await this.parts.create.startNew(live).catch(() => {})
        } else {
          await this.parts.connection.runOpening(live)
        }
        return true
      }
      this.deps.agents.assertEnabled(live.record.agentId)
    }
    if (failed) {
      await this.recoverMissingStartOptionsForRetry(live)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        live.opening ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId)
      ) {
        return false
      }
      if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
      live.used = true
      // 用户主动点击重试开启新一轮尝试，清除先前针对该限额窗口的取消自动继续标记。
      delete live.record.cancelledLimit
      if (failedAfterTurnEnd(live.thread, failed)) {
        // The opening user prompt already settled before a background wakeup failed; resume in
        // place instead of resending a stale prompt from an earlier turn segment. Because the
        // original prompt is not resent here, preserve any returned composer draft and attachments.
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          undefined,
          undefined,
          options?.recoverGoneWorktree,
        )
        return true
      }
      this.parts.prepared.clearReturnedForRetry(sessionId, failed.prompt.content)
      // The same prompt again, under its own entry; the turn attaches the session if it has to.
      this.parts.turns.startTurn(
        live,
        failed.prompt.content,
        this.core.now(),
        failed.prompt.id,
        portId,
        this.parts.interSession.interSessionKindOfEntry(live.thread, failed.prompt),
        options?.recoverGoneWorktree,
        failed.notice.cause === 'turn_failed' ? failed.notice.id : null,
      )
      return true
    }
    if (canSend(status) && trailingRetryableNotice(live.thread)) {
      await this.recoverMissingStartOptionsForRetry(live)
      if (
        !this.parts.switching.isLiveCurrent(sessionId, live) ||
        live.opening ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId)
      ) {
        return false
      }
      if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
      live.used = true
      // 用户主动重试截断页末尾的失败回合时，同样清除已取消的限额窗口标记。
      delete live.record.cancelledLimit
      this.parts.prompts.sendPrompt(
        live,
        [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
        retryContinueFrom(),
        portId,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        options?.recoverGoneWorktree,
      )
      return true
    }
    const failure = live.failure
    if (status !== 'failed' && status !== 'auth_required') return false
    if (this.deps.agents.status(live.record.agentId).state === 'failed') {
      await this.deps.agents.retry(live.record.agentId).catch(() => {})
      // A retry that came in meanwhile took the session: it sends what is left, once.
      const taken = live.thread.session.status
      if ((taken !== 'failed' && taken !== 'auth_required') || live.failure !== failure) {
        return false
      }
    }
    delete live.record.cancelledLimit
    switch (failure?.action) {
      case 'create':
        this.core.update(live, { status: 'starting', error: null })
        this.core.touch(live.id)
        await this.parts.create.startNew(live).catch(() => {})
        return true
      case 'prompt':
        // The turn attaches the session again if it has to.
        await this.recoverMissingStartOptionsForRetry(live)
        if (live.closing || this.core.live.get(sessionId) !== live || live.opening) return false
        if (
          !live.startOver &&
          this.parts.release.sharedOutside(live.record) &&
          (await this.parts.release.writtenOutside(live.record))
        ) {
          await this.parts.connection.runOpening(live)
          if (live.closing || this.core.live.get(sessionId) !== live) return false
          if (live.thread.session.status !== 'ready') {
            live.failure = failure
            return true
          }
          this.parts.prepared.clearReturnedForRetry(sessionId, failure.content)
          if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
          // Sent again as the message it was, so it keeps who wrote it and what they may do.
          const failed = failure.entryId ? live.thread.byId[failure.entryId] : undefined
          const sent = failed?.kind === 'user' ? failed : undefined
          this.parts.prompts.sendPrompt(
            live,
            failure.content,
            sent?.from,
            portId,
            sent?.device,
            sent?.approval,
            sent?.kettu,
            failure.interSession || undefined,
            undefined,
            sent?.channel,
            options?.recoverGoneWorktree,
          )
          return true
        }
        this.parts.prepared.clearReturnedForRetry(sessionId, failure.content)
        this.core.update(live, {
          status: 'ready',
          error: null,
          ...(live.thread.session.queuePaused ? { queuePaused: false } : {}),
        })
        this.parts.turns.startTurn(
          live,
          failure.content,
          this.core.now(),
          failure.entryId,
          portId,
          failure.interSession ?? false,
          options?.recoverGoneWorktree,
        )
        return true
      case 'load':
      case 'resume':
        // "Reopen": a resume that failed falls back to replaying the history.
        await this.parts.connection.runOpening(live)
        return true
      default:
        if (!live.record.acpSessionId) {
          this.core.update(live, { status: 'starting', error: null })
          this.core.touch(live.id)
          await this.parts.create.startNew(live).catch(() => {})
        } else {
          await this.parts.connection.runOpening(live)
        }
        return true
    }
  }

  /**
   * Retries a failed or limit-stopped session after handing it over to `switchAgent`:
   * consumes a staged bottom-bar account switch or the limit card's one-click backup action,
   * preserving earlier conversation context without duplicating the retried prompt.
   */
  private async retryWithSwitchAgent(
    sessionId: string,
    switchAgent: RetrySwitchAgentParams,
    portId?: string,
    recoverGoneWorktree?: boolean,
  ): Promise<boolean> {
    this.parts.worktrees.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    if (!this.deps.agents.has(switchAgent.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: switchAgent.agentId }))
    }
    this.deps.agents.assertEnabled(switchAgent.agentId)
    this.parts.reports.resumeReports(sessionId)

    const live = this.core.live.get(sessionId) ?? (await this.parts.release.revive(sessionId))
    if (live.opening) await live.opening
    if (live.closing || this.core.live.get(sessionId) !== live) return false

    const prevStatus = live.thread.session.status
    if (
      live.turn ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(sessionId) ||
      this.parts.compact.blockingWaitingCount(live) > 0 ||
      (!canSend(prevStatus) && prevStatus !== 'failed' && prevStatus !== 'auth_required')
    ) {
      throw busyError(prevStatus)
    }

    const failed = canSend(prevStatus) ? retryableTurn(live.thread) : null
    const hasTrailing =
      !failed && canSend(prevStatus) && trailingRetryableNotice(live.thread) !== null
    const hadLimitLastTurn = live.record.lastTurn?.reason === 'limit'
    const prevFailure = live.failure
    if (
      !failed &&
      !hasTrailing &&
      !hadLimitLastTurn &&
      prevStatus !== 'failed' &&
      prevStatus !== 'auth_required'
    ) {
      return false
    }

    const failedAfterEnd = failed ? failedAfterTurnEnd(live.thread, failed) : false
    const hadNoAgentOutput = failed
      ? agentAddedNothing(live.thread, failed.prompt.id)
      : prevFailure?.action === 'prompt'
        ? agentAddedNothing(live.thread, prevFailure.entryId)
        : false
    const isInterSession: false | InterSessionKind = failed
      ? this.parts.interSession.interSessionKindOfEntry(live.thread, failed.prompt)
      : prevFailure?.action === 'prompt'
        ? (prevFailure.interSession ?? false)
        : false

    const roleTransition = await this.parts.startOptions.resolveRoleTransition(
      live.record,
      switchAgent.role,
    )
    if (
      !this.parts.switching.isLiveCurrent(sessionId, live) ||
      live.turn ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(live.thread.session.status)
    }
    const providerChanged =
      switchAgent.provider !== undefined &&
      ((live.record.provider?.providerId ?? null) !== (switchAgent.provider?.providerId ?? null) ||
        (live.record.provider?.model ?? null) !== (switchAgent.provider?.model ?? null))

    const activeHandoff = this.parts.switching.beginHandoff(live)
    try {
      if (
        (live.record.agentId !== switchAgent.agentId ||
          providerChanged ||
          roleTransition !== undefined) &&
        live.record.rewound
      ) {
        await this.parts.rewind.applyRewind(live).catch((error: unknown) => {
          throw agentError(error)
        })
        if (
          !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
        )
          return false
      }
      if (
        live.record.agentId !== switchAgent.agentId ||
        live.record.carry ||
        providerChanged ||
        roleTransition !== undefined
      ) {
        await this.parts.switching.handOver(
          live,
          switchAgent.agentId,
          switchAgent.options ?? {},
          switchAgent.summarize === true,
          switchAgent.provider,
          activeHandoff,
          roleTransition,
        )
        if (
          !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
        )
          return false
        this.parts.botSessions.applyBotChatLevelToTakeover(live)
        live.failure = null
      }
      if (!this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
        return false

      if (failed) {
        if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        if (hadNoAgentOutput && !failedAfterEnd) {
          this.parts.prepared.clearReturnedForRetry(sessionId, failed.prompt.content)
          this.parts.turns.startTurn(
            live,
            failed.prompt.content,
            this.core.now(),
            failed.prompt.id,
            portId,
            isInterSession,
            recoverGoneWorktree,
          )
          return true
        }
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          switchAgent.language,
          undefined,
          recoverGoneWorktree,
        )
        return true
      }

      if (hasTrailing || hadLimitLastTurn) {
        if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          switchAgent.language,
          undefined,
          recoverGoneWorktree,
        )
        return true
      }

      if (prevFailure?.action === 'prompt') {
        if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        if (hadNoAgentOutput) {
          this.parts.prepared.clearReturnedForRetry(sessionId, prevFailure.content)
          this.parts.turns.startTurn(
            live,
            prevFailure.content,
            this.core.now(),
            prevFailure.entryId,
            portId,
            isInterSession,
            recoverGoneWorktree,
          )
          return true
        }
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          switchAgent.language,
          undefined,
          recoverGoneWorktree,
        )
        return true
      }

      delete live.record.cancelledLimit
      if (!live.record.acpSessionId) {
        this.core.update(live, { status: 'starting', error: null })
        this.core.touch(live.id)
        await this.parts.create.startNew(live).catch(() => {})
      } else {
        await this.parts.connection.runOpening(live)
      }
      return true
    } finally {
      if (live.handoff === activeHandoff.token) live.handoff = null
      if (this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
    }
  }

  /** 判断会话当前是否已持有有效的非空模型配置（Antigravity 同时排除哨兵值与未解析占位枚举）。 */
  private hasConfiguredModel(live: Live): boolean {
    const isAgy = harnessOf(live.record.agentId) === 'antigravity'
    const isValid = (value: unknown): boolean =>
      isAgy ? isValidAgyModelId(value) : typeof value === 'string' && value.trim() !== ''
    const configModel = live.thread.session.config.find((option) => option.category === 'model')
    if (isValid(configModel?.value)) return true
    return isValid(live.record.model)
  }

  /** 判断会话是否从未收到过任何智能体回复内容（首轮即失败，可安全重建底层空会话）。 */
  hasNeverAnswered(live: Live): boolean {
    const answered = (entry: ThreadEntry | undefined): boolean =>
      entry !== undefined &&
      (entry.kind === 'agent' ||
        entry.kind === 'thought' ||
        entry.kind === 'tool' ||
        (entry.kind === 'turn_end' && entry.stopReason !== 'cancelled'))
    // 已被分页截断的旧条目属于历史对话，不算作从未回复。
    return (
      this.parts.checkpoints.leftOut(live) === 0 &&
      !live.thread.order.some((id) => answered(live.thread.byId[id])) &&
      !(live.setAside ?? []).some(({ entry }) => answered(entry))
    )
  }

  /** 检查会话最近一次失败报错或末尾失败提示是否属于缺少有效模型/执行器配置。 */
  private hasMissingModelFailure(live: Live): boolean {
    const missingModelRe =
      /plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model|(?:plan\s+)?model\s+not\s+specified|no\s+model\s+specified|missing\s+model|invalid\s+model|unknown\s+model\s+(?:key|id)\b|could\s+not\s+restore\s+omitted\s+model|failed\s+to\s+construct\s+executor|尚未指定有效模型|未指定有效模型|缺少有效模型|模型参数无效/i
    if (
      typeof live.record.lastTurn?.error === 'string' &&
      missingModelRe.test(live.record.lastTurn.error)
    ) {
      return true
    }
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (!entry) continue
      if (entry.kind === 'notice' && entry.severity === 'error') {
        const text = `${entry.title}\n${entry.description ?? ''}`
        return missingModelRe.test(text)
      }
      if (entry.kind === 'user' || entry.kind === 'turn_end') break
    }
    return false
  }

  /**
   * 重试失败回合前，若会话因先前断网启动而缺失模型/启动选项，先重刷启动选项并补齐模型配置：
   * - 首轮尚未收到任何答复且底层支持 `newSession` 时，原子重建干净会话以拿到恢复网络后的完整选项列表，并重新应用期望启动选项；
   * - 已有历史答复或无法重建会话时，通过 `readConfig`/`readOptions` 重刷选项列表后向当前会话下发模型配置。
   */
  private async recoverMissingStartOptionsForRetry(live: Live): Promise<void> {
    if (live.record.provider) return
    const { agentId } = live.record
    const isAgy = harnessOf(agentId) === 'antigravity'
    if (isAgy) {
      if (live.detaching) await live.detaching.catch(() => {})
      if (
        live.connection !== null &&
        (live.agyPoisonedProcess ||
          this.hasMissingModelFailure(live) ||
          live.connection.isAgySessionPoisoned?.(live.record.acpSessionId) === true)
      ) {
        await this.evictPoisonedAgySession(live, 'retry poisoned agy process')
      }
      if (live.closing || this.core.live.get(live.id) !== live) return
    }
    if (this.hasConfiguredModel(live)) return
    const remembered = this.deps.options?.rememberedOf(agentId) ?? {}
    const cachedConfig = this.deps.options?.get(agentId)?.config ?? []
    const hasModelSignal =
      Object.keys(live.startValues).length > 0 ||
      (live.record.config !== undefined && Object.keys(live.record.config).length > 0) ||
      Object.keys(remembered).length > 0 ||
      cachedConfig.some((option) => option.category === 'model') ||
      this.hasMissingModelFailure(live)
    if (!hasModelSignal) return

    const gone = (): boolean => live.closing || this.core.live.get(live.id) !== live
    const targetValues: Record<string, string | boolean> = {
      ...remembered,
      ...live.record.config,
      ...live.startValues,
    }
    if (isAgy) {
      for (const [key, value] of Object.entries(targetValues)) {
        const isModelKey =
          key === 'model' ||
          cachedConfig.some((option) => option.id === key && option.category === 'model') ||
          live.thread.session.config.some(
            (option) => option.id === key && option.category === 'model',
          )
        if (isModelKey && !isValidAgyModelId(value)) delete targetValues[key]
      }
    }
    const cwd = await this.parts.worktrees.cwdOf(live).catch(() => live.record.projectPath)

    // 首轮尚未产出任何答复的残缺会话可直接重建底层 session，确保拿到恢复网络后的最新模型列表。
    if (this.hasNeverAnswered(live)) {
      const runtime = await this.deps.agents.ensureReady(agentId).catch(() => null)
      if (gone()) return
      if (
        runtime &&
        !runtime.connection.isClosed &&
        typeof runtime.connection.newSession === 'function'
      ) {
        let attach: SessionOptions | undefined
        let adopted = false
        try {
          attach = await this.parts.attach.attachOptions(live.id, live.record, runtime, {
            freshPrefix: true,
          })
          const savedMode = this.parts.restoreConfig.savedModeOf(live, live.thread.session.config)
          if (
            this.parts.startOptions.startsInFullAccess(live, targetValues) ||
            (typeof savedMode === 'string' && isFullAccessMode(savedMode))
          ) {
            attach = { ...attach, fullAccess: true }
          }
          const rebuildInitialMode = await this.parts.startOptions.explicitInitialMode(
            live,
            targetValues,
            cwd,
          )
          if (rebuildInitialMode !== undefined) {
            attach = { ...attach, initialMode: rebuildInitialMode }
          }
          const setup = await runtime.connection.newSession(cwd, attach)
          if (gone()) {
            attach.providerLaunch?.bridgeLease?.release()
            await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
            return
          }
          const setupHasModel = setup.config.some(
            (option) =>
              option.category === 'model' &&
              ((isAgy
                ? isValidAgyModelId(option.value)
                : typeof option.value === 'string' && option.value.trim() !== '') ||
                (isAgy
                  ? pickFallbackAgyModel(option) !== null
                  : (option.choices?.length ?? 0) > 0)),
          )
          const poisonedAgyRebuild =
            isAgy &&
            (!setupHasModel || runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
          if (poisonedAgyRebuild || (!setupHasModel && setup.config.length === 0)) {
            attach.providerLaunch?.bridgeLease?.release()
            await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
            if (poisonedAgyRebuild && !runtime.init.capabilities.closeSession) {
              await this.deps.agents
                .recycleUnhealthy?.(agentId, 'empty model table on retry rebuild')
                .catch(() => {})
            }
            return
          }
          const oldAcpSessionId = live.record.acpSessionId
          const oldConnection = live.connection
          if (oldAcpSessionId && oldConnection) {
            oldConnection.unregister(oldAcpSessionId, live.target)
          }
          live.record.acpSessionId = setup.sessionId
          live.scope = newTurnScope()
          this.parts.connection.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
          this.parts.connection.stampConfig(live.record)
          this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
          adopted = true
          this.parts.attach.attach(live, runtime.connection)
          this.parts.release.attachedOn(live, setup.harnessVersion, false)
          live.sessionDirty = true
          if (live.record.provider === undefined) {
            const cachedForRebuild = this.deps.options?.get(agentId)?.config ?? []
            const rebuildCacheConfig =
              attach.fullAccess || attach.initialMode !== undefined
                ? this.parts.startOptions.defaultConfigForCache(
                    agentId,
                    setup.config,
                    cachedForRebuild,
                    {
                      explicitMode: attach.initialMode !== undefined,
                    },
                  )
                : setup.config
            this.deps.options?.started(
              agentId,
              rebuildCacheConfig,
              pathKey(live.record.projectPath, this.deps.platform),
              setup.modelLevels,
              setup.modelSpeeds,
            )
            if (setup.config.length > 0) {
              void this.deps.agents.noteOptionsObserved?.(agentId, live.record.projectPath)
            }
          }
          this.core.update(live, {
            acpSessionId: setup.sessionId,
            config: setup.config,
            error: null,
          })
          this.core.save(live)
          this.parts.upstreamTitles.syncInitialUpstreamTitle(live, { includeAgent: true })
          if (oldAcpSessionId && oldAcpSessionId !== setup.sessionId) {
            await this.parts.create.removeUnlisted(live.id, runtime, oldAcpSessionId)
          }
          if (gone() || runtime.connection.isClosed) return
          if (Object.keys(targetValues).length > 0) {
            await this.parts.startOptions.applyStartOptions(
              live,
              runtime.connection,
              targetValues,
              {
                restore: false,
                remember: false,
                stop: () => gone() || runtime.connection.isClosed,
              },
            )
          }
          if (!gone()) this.core.persist(live)
          return
        } catch (error) {
          if (!adopted) attach?.providerLaunch?.bridgeLease?.release()
          this.deps.diagnostics.log(
            'warn',
            `Session ${live.id} (${agentId}): could not rebuild missing start options on retry: ${agentError(error).message}`,
          )
        }
      }
    }

    if (gone()) return
    // 已有历史对话或不支持重建会话时，重刷选项列表并向当前会话补发模型配置。
    let freshConfig: ConfigOption[] | null = null
    if (typeof this.deps.agents.readConfig === 'function') {
      freshConfig = await this.deps.agents.readConfig(agentId, cwd).catch(() => null)
    }
    if (
      (!freshConfig || freshConfig.length === 0) &&
      typeof this.deps.agents.readOptions === 'function'
    ) {
      await this.deps.agents.readOptions(agentId, cwd).catch(() => {})
      freshConfig = this.deps.options?.get(agentId)?.config ?? null
    }
    if (!freshConfig || freshConfig.length === 0) {
      freshConfig = cachedConfig.length > 0 ? cachedConfig : null
    }
    if (gone() || !freshConfig || freshConfig.length === 0) return

    const validCurrent = live.thread.session.config.filter(
      (option) =>
        option.category !== 'model' ||
        (isAgy
          ? isValidAgyModelId(option.value)
          : typeof option.value === 'string' && option.value.trim() !== ''),
    )
    const mergedConfig = mergePreservedConfig(freshConfig, validCurrent)
    const freshModel = mergedConfig.find((option) => option.category === 'model')
    if (!freshModel) return

    const valuesToApply: Record<string, string | boolean> = { ...targetValues }
    const hasWantedModel = Object.keys(valuesToApply).some(
      (id) => id === freshModel.id || id === 'model',
    )
    if (!hasWantedModel) {
      const candidate = isAgy
        ? isValidAgyModelId(freshModel.value)
          ? freshModel.value
          : pickFallbackAgyModel(freshModel)
        : typeof freshModel.value === 'string' && freshModel.value.trim() !== ''
          ? freshModel.value
          : null
      if (candidate !== null) valuesToApply[freshModel.id] = candidate
    }
    const connection =
      live.connection ?? (await this.parts.connection.connect(live).catch(() => null))
    if (gone() || !connection || connection.isClosed) return
    if (typeof connection.setConfigOption !== 'function') return

    const applied = await this.parts.startOptions.applyStartOptions(
      live,
      connection,
      valuesToApply,
      {
        restore: true,
        remember: false,
        from: mergedConfig,
        stop: () => gone() || connection.isClosed,
        resend: new Set([freshModel.id]),
      },
    )
    if (!gone()) {
      this.core.update(live, { config: applied })
      this.core.persist(live)
    }
  }

  /** The session could not attach for the turn: it fails as a start does, and Retry sends again. */
  failConnect(live: Live, turn: Turn, error: unknown): void {
    const conversionFailure = this.parts.switching.resolveConversionFailure(live, error)
    if (conversionFailure) {
      // Sidecar startup failure ends this turn with the dedicated protocol conversion notice
      // without disturbing directly connected sessions or locking agent sign-in.
      const now = this.core.now()
      const description = this.parts.switching.formatConversionFailureDescription(conversionFailure)
      const title = this.parts.switching.conversionFailureTitle(conversionFailure)
      this.parts.turns.finishTurn(live, turn, null)
      live.failure = null
      live.record.lastTurn = this.parts.turns.failedTurn(live, `${title}: ${description}`, now, {
        allowLimit: false,
      })
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.core.nextId(live),
            severity: 'error',
            title,
            description,
            cause: 'protocol_conversion_failed',
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      const pendingRewound = this.parts.rewind.pendingRewoundView(live)
      this.core.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        error: { message: description },
        ...(pendingRewound ? { rewound: pendingRewound } : {}),
      })
      this.parts.cancel.logCancelCompleted(live, turn, 'failed')
      this.parts.queue.pauseQueue(live)
      this.parts.activity.cancelInterSessionTimer(live)
      this.parts.switching.applyPendingSwitchAfterTurn(live)
      this.core.persist(live)
      this.core.touch(live.id)
      this.parts.checkpoints.checkpoint(live)
      const runError = { message: title, detail: description }
      const routineTurn =
        this.parts.reports.reportRun(live, {
          stopReason: null,
          error: runError,
          usage: null,
          turn,
        }) || this.parts.reports.reportStep(live, turn, false, `${title}: ${description}`)
      this.parts.reports.resolveAutoFixTurn(live.id, {
        ok: false,
        error: `${title}: ${description}`,
      })
      if (!routineTurn) {
        this.deps.events.attention(live.id, 'error', this.core.titleOf(live), description)
      }
      this.parts.decisionsUnit.maybeEmitAutoTurnFailedInbox(live, turn, {
        title,
        description,
        error: `${title}: ${description}`,
        retryable: false,
      })
      return
    }
    this.deps.agents.noteNetworkError?.(live.record.agentId, error)
    const mappedConnect = normalizeTransientAuthError(
      live.record.agentId,
      error,
      agentError(error),
      this.deps.agents.isProxyUnreachable?.(live.record.agentId) === true,
    )
    const rawConnectError = error instanceof Error ? error.message : undefined
    const connectErrorClass = classifyTurnError({
      message: mappedConnect.message,
      code: mappedConnect.code,
      data: mappedConnect.data ?? (error instanceof AgentRequestError ? error.data : undefined),
      rawMessage: rawConnectError,
    })
    const allowLimit =
      mappedConnect.code !== 'auth_required' &&
      connectErrorClass.kind !== 'content_restricted' &&
      connectErrorClass.kind !== 'concurrency_limit' &&
      connectErrorClass.kind !== 'account_disabled_or_revoked' &&
      !isNonLimitTurnError(mappedConnect.message) &&
      !(rawConnectError !== undefined && isNonLimitTurnError(rawConnectError))
    const failedAt = this.core.now()
    if (allowLimit && !live.record.provider && isCodexLimitRejectionError(error, mappedConnect)) {
      const harness = harnessOf(live.record.agentId)
      if (harness === 'codex') {
        this.deps.agents.noteCodexLimitRejected?.(live.record.agentId, failedAt)
      } else if (harness === 'cursor') {
        this.deps.agents.noteCursorLimitRejected?.(live.record.agentId, failedAt)
      }
    }
    const rawConnectLastTurn = this.parts.turns.failedTurn(live, mappedConnect.message, failedAt, {
      allowLimit,
    })
    const connectFailure = classifySessionFailure({
      error,
      mapped: mappedConnect,
      lastTurn: rawConnectLastTurn,
      agentStopped: mappedConnect.code === 'agent_unavailable',
      now: failedAt,
    })
    const nextConnectLastTurn: LastTurn = connectFailure
      ? {
          ...rawConnectLastTurn,
          failureReason: connectFailure.reason,
          ...(connectFailure.retryAt !== undefined ? { retryAt: connectFailure.retryAt } : {}),
        }
      : rawConnectLastTurn
    this.parts.turns.finishTurn(live, turn, null, null, connectFailure)
    const pendingRewound = this.parts.rewind.pendingRewoundView(live)
    this.core.update(live, {
      turnStartedAt: null,
      turnStartUsed: null,
      ...(pendingRewound ? { rewound: pendingRewound } : {}),
    })
    this.parts.queue.pauseQueue(live)
    this.parts.activity.cancelInterSessionTimer(live)
    const failure = this.parts.connection.failStart(live, error, {
      action: 'prompt',
      content: turn.content,
      entryId: turn.entryId,
      ...(turn.interSession ? { interSession: turn.interSession } : {}),
    })
    live.record.lastTurn = nextConnectLastTurn
    if (!allowLimit) this.parts.limits.nonLimitFailedTurns.add(live.id)
    const connectSwitchReason: PreSendAccountSwitchReason | null = turn.cancelRequested
      ? null
      : isQuotaLimitLastTurn(live.record.lastTurn)
        ? 'limit'
        : !live.record.provider && connectErrorClass.kind === 'account_disabled_or_revoked'
          ? (connectErrorClass.accountIssue ??
            (failure.code === 'auth_required' ? 'revoked' : 'disabled'))
          : null
    const connectTakeover =
      connectSwitchReason !== null
        ? this.parts.limits.selectTakeover(
            live.record,
            live.thread.session.config,
            live.thread.session.heldOutside === true,
          )
        : null
    if (connectTakeover?.target && connectSwitchReason !== null) {
      this.core.touch(live.id)
      this.core.persist(live)
      this.parts.checkpoints.checkpoint(live)
      void this.parts.limits.runDelayedAutoSwitchOnLimit(
        live.id,
        connectTakeover.target,
        connectTakeover.skipped,
        connectTakeover.home,
        {
          reason: connectSwitchReason,
          limit: live.record.lastTurn.limit ?? null,
        },
      )
      return
    }
    this.parts.limits.planContinue(live.record, { notify: true })
    this.core.touch(live.id)
    this.parts.reports.reportRun(live, { stopReason: null, error: failure, usage: null, turn })
    this.parts.decisionsUnit.maybeEmitAutoTurnFailedInbox(live, turn, {
      title: t('notice.turnFailed'),
      description: failure.message,
      error: failure.message,
      retryable: failure.code !== 'auth_required',
    })
    this.core.persist(live)
    this.parts.checkpoints.checkpoint(live)
  }
}
