// What happens when a turn runs into a plan's limit: the switch to a backup account, or the
// continuation once the limit resets. The timers are in memory; `lastTurn.continuesAt` in the
// record says when, so a restart plans them again.

import type { AgentStatus, LastTurnLimit, PlanLimit } from '@shared/agent-host'
import { isWorktreeUnreadable } from '@shared/git'
import {
  selectLimitBackupAccount,
  type SelectedLimitBackupAccount,
} from '@shared/limit-account-fallback'
import { isNonLimitTurnError, windowParts } from '@shared/plan-limits'
import { reachedLimit } from '@shared/session-groups'
import {
  failedAfterTurnEnd,
  retryableTurn,
  type AgentId,
  type ConfigOption,
  type SessionView,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import type { CancelledLimitWindow, SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import { canSend, MINUTE, stepLimit } from './records'
import {
  CONTINUE_AFTER_RESET_MS,
  lastTurnLimit,
  limitWindowOf,
  sameLimitWindow,
} from './thread-entries'
import { agentAddedNothing, RETRY_CONTINUE_PROMPT, retryContinueFrom } from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

/** How long a continuation waits before it reads the limits again while a window still reads reached. */
const CONTINUE_RETRY_MS = MINUTE

/** How many times it reads again before it leaves the session to the user. */
const CONTINUE_RETRIES = 5

/** Minimum idle duration since the limit-stopped turn ended before treating the prompt cache as expired. */
export const CONTINUE_COLD_CACHE_IDLE_MS = 10 * MINUTE

/** Minimum context size (tokens) at which an expired prompt cache pauses automatic continue after a limit reset. */
export const CONTINUE_COLD_CACHE_MIN_CONTEXT_TOKENS = 150_000

/** Minimum spacing between scheduled limit-reset continuations for sessions sharing the same agent. */
export const CONTINUE_STAGGER_MS = 5_000

/** What a session is sent to carry on once the window that stopped it has reset. */
const CONTINUE_PROMPT =
  'The plan limit that stopped your last turn has reset. Continue the work from where you left off.'

/** The window that stopped a turn, as its summary names it. */
const MAX_LIMIT_AUTO_SWITCHES = 8

function formatLimitWindowName(limit: Pick<PlanLimit, 'window' | 'label'>): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const say = (table: 'planWindow' | 'planWindowInText'): string => {
    const key = `${table}.${parts.kind}`
    return parts.count === null
      ? (t as (key: string) => string)(key)
      : (t as (key: string, params: { count: number }) => string)(key, { count: parts.count })
  }
  if (parts.scope) {
    return t('planWindowInText.scoped', { scope: parts.scope, window: say('planWindowInText') })
  }
  return parts.provider ? `${parts.provider} · ${say('planWindow')}` : say('planWindow')
}

export class SessionLimits {
  /** The timers that carry sessions on once the window that stopped them resets, by session. */
  private readonly continues = new Map<string, ReturnType<typeof setTimeout>>()
  /** Scheduled wake-up timestamps (epoch ms) for active continuation timers, by session. */
  private readonly continueDue = new Map<string, number>()
  /** How many times a continuation re-armed because its window still read reached. */
  readonly continueRetries = new Map<string, number>()
  /** 会话当前正在执行限额自动切号接力的并发防重入锁。 */
  readonly autoSwitchingLimit = new Set<string>()
  /** 当前连续限额接力链中已尝试过的账号集合（防 A -> B -> A 循环互切）。 */
  readonly limitRelayChain = new Map<string, Set<AgentId>>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'botWorkSuperseded' | 'diagnostics' | 'events' | 'options' | 'settings' | 'task'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botSessions'
      | 'checkpoints'
      | 'create'
      | 'interSession'
      | 'prompts'
      | 'queue'
      | 'release'
      | 'removal'
      | 'reports'
      | 'rewind'
      | 'switching'
      | 'turns'
      | 'viewers'
    >,
  ) {}

  /**
   * A used-up window was noticed just after a session's turn failed: the window stopped it.
   * Upgrades a `failed` turn, or enriches an inferred `limit` turn that lacked a reset time,
   * while no turn has started since.
   */
  turnLimited(sessionId: string, status: AgentStatus, limit: PlanLimit): void {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    const last = record?.lastTurn
    const canUpgrade =
      last?.reason === 'failed' ||
      (last?.reason === 'limit' &&
        last.limit?.resetsAt == null &&
        last.continuesAt === undefined &&
        limit.resetsAt !== null)
    if (
      !record ||
      !last ||
      live?.thread.session.status === 'auth_required' ||
      !canUpgrade ||
      isNonLimitTurnError(last.error) ||
      live?.turn
    ) {
      return
    }
    record.lastTurn = { ...last, reason: 'limit', limit: lastTurnLimit(status, limit) }
    const backup = this.selectAutoSwitchBackup(
      record,
      live?.thread.session.config ?? this.deps.options?.get(record.agentId)?.config,
      live?.thread.session.heldOutside === true,
    )
    if (backup) {
      if (live) this.core.persist(live)
      else this.core.saveIndex(sessionId)
      this.core.touch(sessionId)
      void this.runDelayedAutoSwitchOnLimit(sessionId, backup, record.lastTurn.limit ?? null)
      return
    }
    this.planContinue(record)
    if (live) this.core.persist(live)
    else this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    this.tellStepLimit(record)
  }

  /**
   * Evaluates whether a session stopped by a plan limit may automatically hand off to a ready,
   * same-harness, same-canonical-model backup account under the opt-in `autoSwitchAccountOnLimit`
   * setting, respecting per-session loop prevention (`limitRelayChain`) and concurrency locks.
   */
  selectAutoSwitchBackup(
    record: SessionRecord,
    config: readonly ConfigOption[] | undefined,
    heldOutside: boolean,
  ): SelectedLimitBackupAccount | null {
    if (this.core.stopped || this.deps.settings().autoSwitchAccountOnLimit !== true) return null
    if (record.origin === 'subagent' || record.origin === 'bot_work') return null
    if (this.core.isArchived(record) || record.provider || heldOutside) return null
    if (record.worktree && isWorktreeUnreadable(record.worktree)) return null
    if (this.autoSwitchingLimit.has(record.id)) return null
    if (typeof this.deps.agents.statuses !== 'function') return null

    const tried = this.limitRelayChain.get(record.id)
    if (tried && tried.size >= MAX_LIMIT_AUTO_SWITCHES) return null
    const excludeAgentIds = new Set<AgentId>(tried ?? [])
    excludeAgentIds.add(record.agentId)

    const taskHooks = record.origin === 'task' ? this.deps.task?.current : null
    const checkTaskPool = taskHooks?.allowsAutoFallback
      ? (agentId: AgentId, model: string) =>
          taskHooks.allowsAutoFallback!(record.id, agentId, model)
      : null
    const candidates = this.deps.agents.statuses().map((status) => {
      const opts = this.deps.options?.get(status.id)
      const filteredConfig =
        checkTaskPool && opts?.config
          ? opts.config.map((option) => {
              if (option.category !== 'model' || option.type !== 'select') return option
              if (option.choices && option.choices.length > 0) {
                const choices = option.choices.filter((choice) =>
                  checkTaskPool(status.id, choice.value),
                )
                const value =
                  typeof option.value === 'string' && checkTaskPool(status.id, option.value)
                    ? option.value
                    : ''
                return { ...option, choices, value }
              }
              if (typeof option.value === 'string' && !checkTaskPool(status.id, option.value)) {
                return { ...option, value: '' }
              }
              return option
            })
          : opts?.config
      return {
        id: status.id,
        name: status.name,
        state: status.state,
        registered: status.registered,
        disabled: status.disabled,
        hidden: status.hidden,
        uninstalled: status.uninstalled,
        signIn: status.signIn,
        credentialExpired: status.credentialExpired,
        startable: status.cli?.installed?.problem?.kind !== 'too-old',
        config: filteredConfig,
        levels: opts?.levels,
        limits: status.limits,
      }
    })
    const selected = selectLimitBackupAccount({
      currentAgentId: record.agentId,
      sourceConfig: config,
      summaryModel: record.model,
      candidates,
      now: this.core.now(),
      excludeAgentIds,
    })
    if (selected && checkTaskPool && !checkTaskPool(selected.agentId, selected.modelValue)) {
      return null
    }
    return selected
  }

  /** Appends a transparent info notice in the thread explaining an automatic limit account handoff. */
  private emitLimitAutoSwitchNotice(
    live: Live,
    fromName: string,
    backup: SelectedLimitBackupAccount,
    limit: LastTurnLimit | null,
  ): void {
    const limitLabel = limit ? formatLimitWindowName(limit) : ''
    const description = limitLabel
      ? t('notice.limitAutoSwitched.description', {
          from: fromName,
          to: backup.name,
          limit: limitLabel,
          model: backup.modelName,
        })
      : t('notice.limitAutoSwitched.descriptionNoLimit', {
          from: fromName,
          to: backup.name,
          model: backup.modelName,
        })
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.limitAutoSwitched.title', { to: backup.name }),
          description,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /**
   * Executes an automatic same-harness, same-model backup handoff immediately after `failTurn`
   * hit a plan limit. Falls back to the regular limit failure notice + `planContinue` if the
   * handoff cannot complete.
   */
  async runInlineAutoSwitchOnLimit(
    live: Live,
    backup: SelectedLimitBackupAccount,
    ctx: {
      turn: Turn
      canReplayDirect: boolean
      limit: LastTurnLimit | null
      mapped: { message: string; detail?: string }
      cutNotice: { title: string; description?: string; cause: 'agent_stopped' } | null
    },
  ): Promise<void> {
    const sessionId = live.id
    if (this.autoSwitchingLimit.has(sessionId)) return
    const fromAgentId = live.record.agentId
    const fromName = this.deps.agents.name(fromAgentId)
    this.autoSwitchingLimit.add(sessionId)
    const chain = this.limitRelayChain.get(sessionId) ?? new Set<AgentId>()
    chain.add(fromAgentId)
    chain.add(backup.agentId)
    this.limitRelayChain.set(sessionId, chain)
    let handedOver = false
    let activeHandoff: { token: symbol; generation: number } | null = null
    try {
      if (
        this.core.stopped ||
        live.closing ||
        live.removing ||
        this.core.live.get(sessionId) !== live ||
        live.turn ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId) ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        this.deps.settings().autoSwitchAccountOnLimit !== true ||
        !this.deps.agents.has(backup.agentId) ||
        this.deps.agents.isDisabled(backup.agentId)
      ) {
        throw new Error('auto-switch preconditions no longer met')
      }
      activeHandoff = this.parts.switching.beginHandoff(live)
      this.emitLimitAutoSwitchNotice(live, fromName, backup, ctx.limit)
      if (live.record.rewound) {
        await this.parts.rewind.applyRewind(live)
        if (
          !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
        ) {
          throw new Error('auto-switch preconditions no longer met')
        }
      }
      await this.parts.switching.handOver(
        live,
        backup.agentId,
        backup.options,
        false,
        null,
        activeHandoff,
      )
      if (
        !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
      ) {
        throw new Error('auto-switch preconditions no longer met')
      }
      this.parts.botSessions.applyBotChatLevelToTakeover(live)
      live.failure = null
      handedOver = true
      if (!this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
        return
      if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
      live.used = true
      delete live.record.cancelledLimit
      if (ctx.canReplayDirect && ctx.turn.entryId !== null) {
        this.parts.turns.startTurn(
          live,
          ctx.turn.content,
          this.core.now(),
          ctx.turn.entryId,
          ctx.turn.portId,
          ctx.turn.interSession,
        )
      } else {
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          ctx.turn.portId ?? undefined,
          undefined,
          undefined,
          true,
        )
      }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Auto-switch backup handoff for session ${sessionId} (${fromAgentId} -> ${backup.agentId}) fell back: ${(error as Error).message}`,
      )
      if (!handedOver && !live.closing && this.core.live.get(sessionId) === live && !live.turn) {
        const noticeDetails = ctx.cutNotice ?? {
          title: t('notice.turnFailed'),
          description: ctx.mapped.message,
          ...(ctx.turn.byAgent ? {} : { cause: 'turn_failed' as const }),
        }
        this.core.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.core.nextId(live),
              severity: 'error',
              ...noticeDetails,
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        this.planContinue(live.record)
        this.parts.queue.pauseQueue(live)
        this.parts.activity.cancelInterSessionTimer(live)
        this.core.persist(live)
        this.core.touch(live.id)
        if (ctx.canReplayDirect) this.parts.turns.giveBack(live, ctx.turn)
        const runError = ctx.cutNotice
          ? {
              message: ctx.cutNotice.title,
              ...(ctx.cutNotice.description ? { detail: ctx.cutNotice.description } : {}),
            }
          : ctx.mapped
        const stepError =
          'detail' in runError && runError.detail
            ? `${runError.message}: ${runError.detail}`
            : runError.message
        const routineTurn =
          this.parts.reports.reportRun(live, {
            stopReason: null,
            error: runError,
            usage: null,
            turn: ctx.turn,
          }) || this.parts.reports.reportStep(live, ctx.turn, false, stepError)
        this.parts.reports.resolveAutoFixTurn(live.id, { ok: false, error: runError.message })
        if (!routineTurn) {
          this.deps.events.attention(
            live.id,
            'error',
            this.core.titleOf(live),
            ctx.cutNotice?.description ?? ctx.cutNotice?.title ?? ctx.mapped.message,
          )
        }
      }
    } finally {
      if (activeHandoff && live.handoff === activeHandoff.token) live.handoff = null
      if (this.parts.switching.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.parts.switching.resumeDeferredDispatch(live)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  /**
   * Executes an automatic backup handoff when a plan limit is confirmed after `failTurn` already
   * settled (via `turnLimited` or `failConnect`). Falls back to `planContinue` on any error.
   */
  async runDelayedAutoSwitchOnLimit(
    sessionId: string,
    backup: SelectedLimitBackupAccount,
    limit: LastTurnLimit | null,
  ): Promise<void> {
    if (this.autoSwitchingLimit.has(sessionId)) return
    const initialRecord = this.core.records.get(sessionId)
    if (!initialRecord) return
    const fromAgentId = initialRecord.agentId
    const fromName = this.deps.agents.name(fromAgentId)
    this.autoSwitchingLimit.add(sessionId)
    const chain = this.limitRelayChain.get(sessionId) ?? new Set<AgentId>()
    chain.add(fromAgentId)
    chain.add(backup.agentId)
    this.limitRelayChain.set(sessionId, chain)
    let handedOver = false
    let handoffLive: Live | null = null
    let activeHandoff: { token: symbol; generation: number } | null = null
    try {
      const live = this.core.live.get(sessionId) ?? (await this.parts.release.revive(sessionId))
      if (
        this.core.stopped ||
        live.closing ||
        live.removing ||
        this.core.live.get(sessionId) !== live ||
        live.turn ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId) ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        live.record.lastTurn?.reason !== 'limit' ||
        this.deps.settings().autoSwitchAccountOnLimit !== true ||
        !this.deps.agents.has(backup.agentId) ||
        this.deps.agents.isDisabled(backup.agentId)
      ) {
        throw new Error('delayed auto-switch preconditions no longer met')
      }
      const status = live.thread.session.status
      if (!canSend(status) && status !== 'failed') {
        throw new Error(`session status ${status} cannot auto-switch`)
      }
      const failed = canSend(status) ? retryableTurn(live.thread) : null
      const failedAfterEnd = failed ? failedAfterTurnEnd(live.thread, failed) : false
      const prevFailure = live.failure
      const hadNoAgentOutput = failed
        ? agentAddedNothing(live.thread, failed.prompt.id)
        : prevFailure?.action === 'prompt'
          ? agentAddedNothing(live.thread, prevFailure.entryId)
          : false
      const isInterSession = failed
        ? this.parts.interSession.isInterSessionEntry(live.thread, failed.prompt)
        : prevFailure?.action === 'prompt'
          ? prevFailure.interSession === true
          : false

      handoffLive = live
      activeHandoff = this.parts.switching.beginHandoff(live)
      this.emitLimitAutoSwitchNotice(live, fromName, backup, limit)
      if (live.record.rewound) {
        await this.parts.rewind.applyRewind(live)
        if (
          !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
        ) {
          throw new Error('delayed auto-switch preconditions no longer met')
        }
      }
      await this.parts.switching.handOver(
        live,
        backup.agentId,
        backup.options,
        false,
        null,
        activeHandoff,
      )
      if (
        !this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)
      ) {
        throw new Error('delayed auto-switch preconditions no longer met')
      }
      this.parts.botSessions.applyBotChatLevelToTakeover(live)
      live.failure = null
      handedOver = true
      if (!this.parts.switching.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
        return
      if (live.thread.session.queuePaused) this.core.update(live, { queuePaused: false })
      live.used = true
      delete live.record.cancelledLimit
      if (failed && hadNoAgentOutput && !failedAfterEnd) {
        this.parts.turns.startTurn(
          live,
          failed.prompt.content,
          this.core.now(),
          failed.prompt.id,
          null,
          isInterSession,
        )
      } else if (prevFailure?.action === 'prompt' && hadNoAgentOutput) {
        this.parts.turns.startTurn(
          live,
          prevFailure.content,
          this.core.now(),
          prevFailure.entryId,
          null,
          isInterSession,
        )
      } else {
        this.parts.prompts.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          undefined,
          undefined,
          undefined,
          true,
        )
      }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Delayed auto-switch backup handoff for session ${sessionId} (${fromAgentId} -> ${backup.agentId}) fell back: ${(error as Error).message}`,
      )
      if (!handedOver) {
        const live = this.core.live.get(sessionId)
        const record = live?.record ?? this.core.records.get(sessionId)
        if (record && record.lastTurn?.reason === 'limit') {
          this.planContinue(record)
          if (live) this.core.persist(live)
          else this.core.saveIndex(sessionId)
          this.core.touch(sessionId)
          this.tellStepLimit(record)
        }
      }
    } finally {
      if (handoffLive && activeHandoff && handoffLive.handoff === activeHandoff.token) {
        handoffLive.handoff = null
      }
      if (handoffLive && this.parts.switching.isLiveCurrent(sessionId, handoffLive)) {
        this.parts.release.refreshRelease(handoffLive)
        this.parts.switching.resumeDeferredDispatch(handoffLive)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  /**
   * Plans to carry the session on when the window that stopped its last turn resets, unless the
   * user turned that off, the window gives no reset, or the session is a subagent's.
   */
  planContinue(record: SessionRecord): void {
    const turn = record.lastTurn
    if (turn?.reason !== 'limit' || !turn.limit?.resetsAt) return
    const currentWindow: CancelledLimitWindow = {
      window: turn.limit.window,
      resetsAt: turn.limit.resetsAt,
    }
    if (record.cancelledLimit) {
      if (sameLimitWindow(record.cancelledLimit, currentWindow)) {
        // 同一限额窗口已被用户主动取消自动继续：保持 continuesAt: null，不重新排期。
        if (record.origin !== 'subagent' && !this.core.isArchived(record)) {
          turn.continuesAt = null
        }
        this.clearContinue(record.id)
        return
      }
      // 限额窗口已变更（进入新周期或切换到其他窗口）：清除旧取消态，按常规流程评估自动继续。
      delete record.cancelledLimit
    }
    if (
      record.origin === 'subagent' ||
      this.core.isArchived(record) ||
      (record.origin === 'bot_work' && this.deps.botWorkSuperseded?.(record.id))
    ) {
      if (record.origin === 'bot_work') {
        turn.continuesAt = null
        this.clearContinue(record.id)
      }
      return
    }
    if (!this.deps.settings().continueAfterLimit) return
    turn.continuesAt = turn.limit.resetsAt
    this.continueRetries.delete(record.id)
    this.scheduleContinue(record.id, turn.limit.resetsAt + CONTINUE_AFTER_RESET_MS)
  }

  scheduleContinue(sessionId: string, at: number): void {
    this.clearContinueTimer(sessionId)
    if (this.core.stopped) return
    const record = this.core.records.get(sessionId)
    const scheduledAt = record ? this.staggerContinueAt(sessionId, record.agentId, at) : at
    const delay = Math.min(Math.max(scheduledAt - this.core.now(), 0), 2 ** 31 - 1)
    const timer = setTimeout(() => {
      this.continues.delete(sessionId)
      this.continueDue.delete(sessionId)
      void this.continueSession(sessionId)
    }, delay)
    timer.unref?.()
    this.continues.set(sessionId, timer)
    this.continueDue.set(sessionId, scheduledAt)
  }

  /**
   * Staggers continuation wake-ups for sessions sharing the same `agentId` so multiple waiting
   * sessions never cold-start simultaneously at the exact quota reset second.
   */
  private staggerContinueAt(sessionId: string, agentId: AgentId, baseAt: number): number {
    const existing: number[] = []
    for (const [otherId, dueAt] of this.continueDue) {
      if (otherId === sessionId) continue
      if (this.core.records.get(otherId)?.agentId === agentId) existing.push(dueAt)
    }
    if (existing.length === 0) return baseAt
    existing.sort((a, b) => a - b)
    let candidate = Math.max(baseAt, this.core.now())
    for (const otherDue of existing) {
      if (
        candidate >= otherDue - CONTINUE_STAGGER_MS &&
        candidate < otherDue + CONTINUE_STAGGER_MS
      ) {
        candidate = otherDue + CONTINUE_STAGGER_MS
      }
    }
    return candidate
  }

  /**
   * Returns true when a waiting session has both an expired prompt cache (idle at least
   * `CONTINUE_COLD_CACHE_IDLE_MS` and past any known cache TTL) and a heavy context
   * (`>= CONTINUE_COLD_CACHE_MIN_CONTEXT_TOKENS`), so automatic resume pauses instead of
   * burning fresh quota on a cold-cache rewrite.
   */
  private shouldPauseContinueForColdCache(
    live: Live,
    lastTurnEndedAt: number,
    usage: SessionView['usage'] | undefined,
    now: number,
  ): boolean {
    const contextUsed = usage?.used ?? 0
    if (contextUsed < CONTINUE_COLD_CACHE_MIN_CONTEXT_TOKENS) return false
    const idleMs = now - lastTurnEndedAt
    if (idleMs < CONTINUE_COLD_CACHE_IDLE_MS) return false
    const cache = usage?.cache ?? live.record.cache ?? null
    if (cache && typeof cache.ttl === 'number' && cache.ttl > 0) {
      return now >= cache.lastRequestAt + cache.ttl
    }
    return true
  }

  /**
   * Clears a session's planned continuation and how often it was tried, as something else takes
   * over. What the last turn's record says of it stays; `dropContinue` changes that too.
   */
  clearContinue(sessionId: string): void {
    this.clearContinueTimer(sessionId)
    this.continueRetries.delete(sessionId)
  }

  /** The accounts tried so far count no more: the next limit may switch to any of them. */
  endRelayChain(sessionId: string): void {
    this.limitRelayChain.delete(sessionId)
  }

  forget(sessionId: string): void {
    this.clearContinue(sessionId)
    this.limitRelayChain.delete(sessionId)
    this.autoSwitchingLimit.delete(sessionId)
  }

  shutdown(): void {
    for (const timer of this.continues.values()) clearTimeout(timer)
    this.continues.clear()
    this.continueDue.clear()
    this.continueRetries.clear()
  }

  clearContinueTimer(sessionId: string): void {
    const timer = this.continues.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.continues.delete(sessionId)
    }
    this.continueDue.delete(sessionId)
  }

  /**
   * Carries a session on once the window that stopped its last turn has reset. A window that still
   * holds the model, such as the weekly one behind the 5-hour one, is waited for instead.
   */
  private async continueSession(sessionId: string): Promise<void> {
    const record = this.core.records.get(sessionId)
    const turn = record?.lastTurn
    if (!record || turn?.reason !== 'limit' || typeof turn.continuesAt !== 'number') return
    if (
      !this.deps.settings().continueAfterLimit ||
      this.core.isArchived(record) ||
      (record.origin === 'bot_work' && this.deps.botWorkSuperseded?.(sessionId))
    ) {
      this.dropContinue(sessionId)
      return
    }
    const { agentId } = record
    if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled(agentId)) {
      this.dropContinue(sessionId)
      return
    }
    // Reading the limits costs no model call, and the reading decides whether it can run now.
    await this.deps.agents.refreshLimits(agentId).catch(() => {})
    if (!this.deps.agents.has(agentId)) return
    const page = await this.parts.checkpoints.readPage(record, (store) =>
      store.page(sessionId, null, null, 'refs'),
    )
    const model = this.parts.turns.modelOptionOf(page?.session.config ?? [], record.model)
    const held = reachedLimit(this.deps.agents.status(agentId), model, this.core.now())
    if (held) {
      if (held.resetsAt !== null && held.resetsAt > this.core.now()) {
        this.setContinue(sessionId, held.resetsAt)
        return
      }
      // The reset has passed but the reading has not caught up with it; look again shortly.
      const tried = (this.continueRetries.get(sessionId) ?? 0) + 1
      if (tried <= CONTINUE_RETRIES) {
        this.continueRetries.set(sessionId, tried)
        this.scheduleContinue(sessionId, this.core.now() + CONTINUE_RETRY_MS)
        return
      }
      this.dropContinue(sessionId)
      return
    }
    let live: Live
    try {
      live = await this.parts.release.revive(sessionId)
    } catch {
      this.dropContinue(sessionId)
      return
    }
    const current = live.record.lastTurn
    if (current?.reason !== 'limit' || current.continuesAt !== turn.continuesAt) return
    if (live.record.origin === 'bot_work' && this.deps.botWorkSuperseded?.(sessionId)) {
      this.dropContinue(sessionId)
      return
    }
    const { status, queue, queuePaused } = live.thread.session
    if (!canSend(status)) {
      this.dropContinue(sessionId)
      return
    }
    const usage = live.thread.session.usage ?? page?.session.usage ?? null
    if (this.shouldPauseContinueForColdCache(live, current.endedAt, usage, this.core.now())) {
      const contextUsed = usage?.used ?? 0
      const contextK = `${Math.round(contextUsed / 1_000)}k`
      if (queue.length > 0 && !queuePaused) {
        this.core.update(live, { queuePaused: true })
      }
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.core.nextId(live),
            severity: 'warning',
            title: t('notice.continueColdCachePaused.title'),
            description: t('notice.continueColdCachePaused.description', { tokens: contextK }),
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      this.dropContinue(sessionId)
      if (!this.parts.viewers.inFrontForUnread(live.id, live.sender)) {
        this.parts.removal.markUnread(live.id, true)
      }
      return
    }
    // What waited in the queue goes first, such as what the user typed during the wait.
    if (queue.length > 0) {
      if (queuePaused) this.core.update(live, { queuePaused: false })
      this.parts.queue.drainQueue(live)
      if (live.turn) return
    }
    try {
      await this.parts.create.sendFromKettu(sessionId, CONTINUE_PROMPT)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not carry session ${sessionId} on: ${(error as Error).message}`,
      )
      this.dropContinue(sessionId)
    }
  }

  /** Moves a session's continuation to a window that resets later, said to clients. */
  private setContinue(sessionId: string, resetsAt: number): void {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record?.lastTurn || record.lastTurn.reason !== 'limit') return
    record.lastTurn = { ...record.lastTurn, continuesAt: resetsAt }
    if (live) this.core.persist(live)
    else this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    this.continueRetries.delete(sessionId)
    this.scheduleContinue(sessionId, resetsAt + CONTINUE_AFTER_RESET_MS)
    this.tellStepLimit(record)
  }

  /**
   * Stops a session's continuation, leaving the last turn's ending as it was: clients show that
   * it will not carry on by itself.
   */
  dropContinue(sessionId: string): void {
    this.clearContinue(sessionId)
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record?.lastTurn || record.lastTurn.continuesAt == null) return
    record.lastTurn = { ...record.lastTurn, continuesAt: null }
    if (live) this.core.persist(live)
    else this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    this.tellStepLimit(record)
  }

  /** Drops the continuation planned for a session, as its Don't continue line asks. */
  async cancelContinue(sessionId: string): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (record) {
      // 记录用户主动取消自动继续的限额窗口签名；若点击瞬间恰逢后台唤醒回合刚清掉 lastTurn，则从 priorLimit 兜底捕获。
      const cancelled =
        limitWindowOf(record.lastTurn) ??
        (live?.turn?.byAgent && typeof live.turn.priorLimit?.resetsAt === 'number'
          ? {
              window: live.turn.priorLimit.window,
              resetsAt: live.turn.priorLimit.resetsAt,
            }
          : null)
      const needsRecord =
        cancelled !== null &&
        (!record.cancelledLimit || !sameLimitWindow(record.cancelledLimit, cancelled))
      if (needsRecord) record.cancelledLimit = cancelled
      const hadPlanned = record.lastTurn?.continuesAt != null
      this.dropContinue(sessionId)
      if (needsRecord && !hadPlanned) {
        if (live) this.core.persist(live)
        else this.core.saveIndex(sessionId)
      }
      return
    }
    this.dropContinue(sessionId)
  }

  /** The setting that carries sessions on was turned off: none waits to continue any more. */
  continueSettingChanged(on: boolean): void {
    if (on) return
    let changed = false
    for (const record of this.core.records.values()) {
      if (record.lastTurn?.continuesAt == null) continue
      record.lastTurn = { ...record.lastTurn, continuesAt: null }
      this.clearContinue(record.id)
      const live = this.core.live.get(record.id)
      if (live) this.core.persist(live)
      else changed = true
      this.core.touch(record.id)
      this.tellStepLimit(record)
    }
    if (changed) this.core.saveIndex()
  }

  /** Tells the task engine how a step session's last turn stands against a plan limit now. */
  tellStepLimit(record: SessionRecord): void {
    if (record.origin !== 'task') return
    this.deps.task?.current?.turnLimit(record.id, stepLimit(record))
  }
}
