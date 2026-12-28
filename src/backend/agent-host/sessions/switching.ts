// Moving a session to another model, provider or agent, with its conversation carried over. Also
// the locks that keep such a move, a rewind, a branch switch and a teardown of one session apart,
// which other parts ask before they act on it.

import type { AtLimitTakeoverDetails } from '@shared/at-limit'
import {
  harnessOf,
  type AgentId,
  type ConfigOption,
  type FromDevice,
  type SessionProviderView,
  type UserContent,
} from '@shared/thread'
import { isValueOf } from '../agent-config/agent-options'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { ProtocolConversionError } from '../bridge'
import { carriedContext, type CarriedContext } from '../turns/carried-context'
import type { AgentConnection, PromptBlock } from '../connection'
import { HostError, invalidParams, notFound, SESSION_CLOSING } from '../errors'
import { t } from '../i18n'
import { roleBlock } from '../roles/format'
import type { FoundRole } from '../roles/service'
import { newTurnScope } from '../session-updates'
import type { EarlierAgent, PendingCarry, SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { reconcileThoughtLevelForModelSwitch } from '@shared/effort'
import { forkCarryNoticeId, turnsBefore } from './fork-values'
import { joinNeeds, kettuAhead, sessionRole } from './session-values'
import { canSend } from './agent-tasks'
import { busyError } from './notices'
import type { SessionManager } from '../sessions'
import type { RetrySwitchAgentParams } from '@shared/agent-host'
import type { ModeRank } from '@shared/permission-modes'
import { providerName, type SwitchTarget, carriedProvider } from './provider-line'
import { createAgyAutoCompactState } from '../acp/agy-compact'

export class SessionSwitching {
  /** Active teardown waiters (`archive`, `delete`, `close`) serialized through `settled()`. */
  private readonly teardownPending = new Map<string, number>()

  /** Called once no archive, close or delete of the session is under way any more. */
  private readonly teardownWaiters = new Map<string, (() => void)[]>()

  /** Sessions being archived without their sub-sessions, which stay in the list. */
  readonly leavingSubSessions = new Set<string>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentProviders'
      | 'agents'
      | 'commands'
      | 'diagnostics'
      | 'mcp'
      | 'options'
      | 'protocolBridge'
      | 'roles'
      | 'task'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'botContext'
      | 'botSessions'
      | 'cancel'
      | 'checkpoints'
      | 'compact'
      | 'config'
      | 'connection'
      | 'context'
      | 'interSession'
      | 'limits'
      | 'projects'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'refresh'
      | 'release'
      | 'removal'
      | 'replays'
      | 'reports'
      | 'rewind'
      | 'sideQuestions'
      | 'startOptions'
      | 'suggestions'
      | 'userActions'
      | 'worktrees'
    >,
  ) {}

  /** 判断会话当前是否处于回合运行中（需将兼容模型/同协议服务商切换预约至本轮结束后生效）。 */
  isTurnBusyForModelSwitch(live: Live): boolean {
    const { status } = live.thread.session
    return live.turn !== null || status === 'running' || status === 'awaiting_permission'
  }

  restoreBaseThoughtLevel(
    config: readonly ConfigOption[],
    baseThoughtLevel: ConfigOption | null | undefined,
  ): ConfigOption[] {
    if (baseThoughtLevel === undefined) return [...config]
    const idx = config.findIndex(
      (option) => option.category === 'thought_level' && option.type === 'select',
    )
    if (baseThoughtLevel === null) {
      return idx >= 0 ? config.filter((_, i) => i !== idx) : [...config]
    }
    if (idx >= 0) {
      return config.map((option, i) => (i === idx ? baseThoughtLevel : option))
    }
    const out = [...config]
    const modelIdx = out.findIndex((option) => option.category === 'model')
    out.splice(modelIdx >= 0 ? modelIdx + 1 : out.length, 0, baseThoughtLevel)
    return out
  }

  reconcileConfigForModel(
    agentId: AgentId,
    config: readonly ConfigOption[],
    targetModel: string,
    options: {
      previousConfig?: readonly ConfigOption[]
      preferKnown?: boolean
      pickedEffort?: string | null
    } = {},
  ): { config: ConfigOption[]; effortSync: { id: string; value: string } | null } {
    const cached = this.deps.options?.get(agentId)
    return reconcileThoughtLevelForModelSwitch({
      config,
      targetModel,
      previousConfig: options.previousConfig,
      knownLevels: cached?.levels,
      noLevels: cached?.noLevels,
      preferKnown: options.preferKnown,
      pickedEffort: options.pickedEffort,
    })
  }

  /** Overlays an in-flight queued model switch (and its reconciled effort options) onto `config`. */
  withPendingModel(
    live: Live,
    config: ConfigOption[],
    options: { preserveBase?: boolean } = {},
  ): ConfigOption[] {
    const pending = live.pendingModelSwitch
    if (!pending) return config
    let matched = false
    let cleared = false
    const next = config.map((option) => {
      if (option.id !== pending.optionId) return option
      matched = true
      if (String(option.value) === pending.value || !isValueOf(option, pending.value)) {
        cleared = true
        if (option.pending === undefined) return option
        const rest = { ...option }
        delete rest.pending
        return rest
      }
      if (option.pending?.value === pending.value && option.pending.wait === 'turn') return option
      return { ...option, pending: { value: pending.value, wait: 'turn' as const } }
    })
    if (cleared || !matched) {
      live.pendingModelSwitch = null
      return next
    }
    if (!options.preserveBase) {
      pending.baseThoughtLevel =
        config.find((option) => option.category === 'thought_level' && option.type === 'select') ??
        null
    }
    const baseConfig = this.restoreBaseThoughtLevel(next, pending.baseThoughtLevel)
    return this.reconcileConfigForModel(live.record.agentId, baseConfig, pending.value, {
      previousConfig: baseConfig,
      preferKnown: true,
      pickedEffort: pending.effort?.value ?? null,
    }).config
  }

  /** Syncs or clears the queued model switch badge and reconciled effort options on `live`. */
  syncPendingModelView(live: Live, restoredBaseThoughtLevel?: ConfigOption | null): void {
    const prev = live.thread.session.config
    const pending = live.pendingModelSwitch
    if (!pending) {
      const stripped = prev.map((option) => {
        if (option.category === 'model' && option.pending !== undefined) {
          const rest = { ...option }
          delete rest.pending
          return rest
        }
        return option
      })
      const next = this.restoreBaseThoughtLevel(stripped, restoredBaseThoughtLevel)
      if (JSON.stringify(next) !== JSON.stringify(prev)) this.core.update(live, { config: next })
      return
    }
    if (pending.baseThoughtLevel === undefined) {
      pending.baseThoughtLevel =
        prev.find((option) => option.category === 'thought_level' && option.type === 'select') ??
        null
    }
    const base = this.restoreBaseThoughtLevel(prev, pending.baseThoughtLevel)
    const next = this.withPendingModel(live, base, { preserveBase: true })
    if (JSON.stringify(next) !== JSON.stringify(prev)) this.core.update(live, { config: next })
  }

  /**
   * 在回合结束后自动落地运行中预约的模型 / 同协议服务商切换；
   * 若无预约则返回 false（调用方沿原同步路径继续）；有预约则异步落地后再执行 `afterApply`（如出队排队消息）。
   * 若落地失败则暂停队列并发出明确错误提示，绝不静默沿用旧模型发送排队消息。
   */
  applyPendingSwitchAfterTurn(live: Live, afterApply?: () => void): boolean {
    const pendingProvider = live.pendingProviderSwitch
    const pendingModel = live.pendingModelSwitch
    if (!pendingProvider && !pendingModel) return false
    live.pendingProviderSwitch = null
    live.pendingModelSwitch = null
    const run = Promise.resolve().then(async () => {
      let succeeded = true
      try {
        if (pendingProvider) {
          await this.parts.providers.applyProviderSwitch(
            live,
            pendingProvider.provider,
            pendingProvider.sameProtocol,
          )
        }
        if (live.closing || this.core.live.get(live.id) !== live) return
        if (pendingModel) {
          const option = live.thread.session.config.find((o) => o.id === pendingModel.optionId)
          if (!option || !isValueOf(option, pendingModel.value)) {
            this.syncPendingModelView(live, pendingModel.baseThoughtLevel)
          } else if (live.connection) {
            await this.parts.config.setConfigOptionInternal(
              live.id,
              pendingModel.optionId,
              pendingModel.value,
              {
                remember: pendingModel.remember,
                fromPendingSwitch: true,
              },
            )
            if (pendingModel.effort && !live.closing && this.core.live.get(live.id) === live) {
              const effortOpt =
                live.thread.session.config.find((o) => o.id === pendingModel.effort!.optionId) ??
                live.thread.session.config.find(
                  (o) => o.category === 'thought_level' && o.type === 'select',
                )
              if (
                effortOpt &&
                isValueOf(effortOpt, pendingModel.effort.value) &&
                String(effortOpt.value) !== pendingModel.effort.value
              ) {
                await this.parts.config.setConfigOptionInternal(
                  live.id,
                  effortOpt.id,
                  pendingModel.effort.value,
                  {
                    remember: pendingModel.effort.remember,
                    fromPendingSwitch: true,
                  },
                )
              }
            }
          } else {
            // Connection detached (e.g. provider switch or process exit): update local config for next attach.
            this.parts.config.setOptionLocally(
              live,
              option,
              pendingModel.value,
              pendingModel.remember,
              {
                previousConfig: this.restoreBaseThoughtLevel(
                  live.thread.session.config,
                  pendingModel.baseThoughtLevel,
                ),
                pickedEffort: pendingModel.effort?.value ?? null,
              },
            )
          }
        }
      } catch (error) {
        succeeded = false
        const failureDetail = agentError(error).message
        if (!live.closing && this.core.live.get(live.id) === live) {
          if (live.thread.session.pendingProvider) {
            this.core.update(live, { pendingProvider: null })
          }
          this.syncPendingModelView(live, pendingModel?.baseThoughtLevel)
          this.parts.queue.pauseQueue(live)
          this.core.emit(live, [
            {
              op: 'entry.add',
              entry: {
                kind: 'notice',
                id: this.core.nextId(live),
                severity: 'error',
                title: t('notice.pendingModelSwitchFailed.title'),
                description: t('notice.pendingModelSwitchFailed.description', {
                  detail: failureDetail,
                }),
                after: agentEntryBefore(live.thread),
              },
            },
          ])
          this.core.persist(live)
          this.core.touch(live.id)
        }
      } finally {
        if (live.applyingPendingSwitch === run) live.applyingPendingSwitch = null
        this.parts.refresh.restartSoon(live)
      }
      if (succeeded && !live.closing && this.core.live.get(live.id) === live && !live.turn) {
        afterApply?.()
      }
    })
    live.applyingPendingSwitch = run
    return true
  }

  beginExclusiveReservation(map: Map<string, Promise<void>>, sessionId: string): () => void {
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    map.set(sessionId, done)
    let released = false
    return () => {
      if (released) return
      released = true
      if (map.get(sessionId) === done) map.delete(sessionId)
      finish()
    }
  }

  enterTeardown(sessionId: string): () => void {
    this.teardownPending.set(sessionId, (this.teardownPending.get(sessionId) ?? 0) + 1)
    void this.parts.replays.stop([sessionId])
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.teardownPending.get(sessionId) ?? 0) - 1
      if (next > 0) {
        this.teardownPending.set(sessionId, next)
        return
      }
      this.teardownPending.delete(sessionId)
      const waiters = this.teardownWaiters.get(sessionId) ?? []
      this.teardownWaiters.delete(sessionId)
      for (const wake of waiters) wake()
    }
  }

  /** The session, or the ancestor whose teardown takes it along, being archived, closed or deleted. */
  teardownOver(sessionId: string): string | null {
    const seen = new Set<string>()
    let id: string | null = sessionId
    while (id !== null && !seen.has(id)) {
      if (this.isTeardownPending(id) && !this.staysBehind(id, seen)) return id
      seen.add(id)
      id = (this.core.live.get(id)?.record ?? this.core.records.get(id))?.parentId ?? null
    }
    return null
  }

  /** Whether the only teardown of `ancestorId` leaves the sub-session among `path` in the list. */
  private staysBehind(ancestorId: string, path: ReadonlySet<string>): boolean {
    return (
      this.leavingSubSessions.has(ancestorId) &&
      this.teardownPending.get(ancestorId) === 1 &&
      this.parts.removal.listedSubSessions(ancestorId).some((child) => path.has(child.id))
    )
  }

  /** Refuses a message to a session on its way out, which would be lost with it. */
  refuseIfClosing(sessionId: string): void {
    if (this.teardownOver(sessionId) === null) return
    const status = this.core.live.get(sessionId)?.thread.session.status ?? 'closed'
    throw new HostError('busy', t('session.closing'), { status, reason: SESSION_CLOSING })
  }

  teardownEnd(sessionId: string): Promise<void> {
    return new Promise((resolve) => {
      const waiters = this.teardownWaiters.get(sessionId)
      if (waiters) waiters.push(resolve)
      else this.teardownWaiters.set(sessionId, [resolve])
    })
  }

  isTeardownPending(sessionId: string): boolean {
    return (this.teardownPending.get(sessionId) ?? 0) > 0
  }

  /** Whether `live` is still the registered, non-closing, non-removing instance for `sessionId`. */
  isLiveCurrent(sessionId: string, live: Live): boolean {
    return (
      !this.core.stopped &&
      !live.closing &&
      !live.removing &&
      this.core.live.get(sessionId) === live &&
      (!live.saved || this.core.records.has(sessionId))
    )
  }

  /**
   * Shared session lifecycle transition check coordinating handoffs, deferred rewind cuts,
   * active rewind/put-back edits, native branch switches, and turn undos.
   */
  hasActiveTransition(
    live: Live,
    options?: {
      ignoreHandoff?: boolean
      ignoreRewinding?: boolean
      ignoreHistoryEdit?: boolean
      ignoreTurnUndo?: boolean
      ignoreBranchSwitch?: boolean
    },
  ): boolean {
    if (!options?.ignoreHandoff && live.handoff !== null) return true
    if (!options?.ignoreRewinding && live.rewinding !== null) return true
    if (!options?.ignoreHistoryEdit && this.parts.rewind.isEditingHistory(live.id)) return true
    if (!options?.ignoreTurnUndo && this.parts.rewind.isUndoingTurn(live.id)) return true
    if (
      !options?.ignoreBranchSwitch &&
      (live.switchingBranch === true || this.parts.rewind.isSwitchingBranch(live.id))
    ) {
      return true
    }
    return false
  }

  /** Resumes deferred user queue or inter-session delivery after an exclusive transition ends. */
  resumeDeferredDispatch(live: Live): void {
    if (
      this.core.stopped ||
      !this.isLiveCurrent(live.id, live) ||
      this.core.isArchived(live.record) ||
      this.hasActiveTransition(live) ||
      this.isTeardownPending(live.id) ||
      live.turn !== null ||
      live.applyingPendingSwitch !== null
    ) {
      return
    }
    if (!canSend(live.thread.session.status) || this.parts.worktrees.waitsForWorktree(live)) return
    this.parts.interSession.drainNextAfterTurn(live)
    if (
      live.pendingInterSession.length > 0 &&
      this.parts.interSession.canSteerInterSession(live) &&
      !this.parts.interSession.shouldPrioritizeUserQueueOverInterSession(live)
    ) {
      this.parts.interSession.scheduleInterSessionDelivery(live, true)
    }
  }

  rewindAbortedError(sessionId: string, live: Live): HostError {
    if (live.removing || (live.saved && !this.core.records.has(sessionId))) {
      return notFound(`Session ${sessionId} was not found.`)
    }
    if (this.core.isArchived(live.record)) {
      return new HostError('restricted', t('rewind.archived'))
    }
    return busyError(live.thread.session.status)
  }

  beginHandoff(live: Live): { token: symbol; generation: number } {
    const token = Symbol('handoff')
    live.handoff = token
    const generation = (live.handoffGeneration = (live.handoffGeneration ?? 0) + 1)
    return { token, generation }
  }

  isHandoffOwned(live: Live, token: symbol, generation: number): boolean {
    return (
      !this.core.stopped &&
      !live.closing &&
      !live.removing &&
      this.core.live.get(live.id) === live &&
      live.handoff === token &&
      (live.handoffGeneration ?? 0) === generation &&
      !live.turn &&
      !live.opening
    )
  }

  /**
   * Hands the session to another agent between turns and sends `content` as its first turn: the
   * current agent lets its own session go, and the new one starts a session of its own, or resumes
   * the one it had, given the conversation it has not seen.
   */
  switchAgent(...args: Parameters<SessionManager['switchAgentNow']>): Promise<void> {
    return this.parts.userActions.during(args[0].sessionId, () => this.switchAgentNow(...args))
  }

  async switchAgentNow(
    params: RetrySwitchAgentParams & { sessionId: string; content: UserContent[] },
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    const { sessionId, agentId } = params
    // Not the current agent's checks: a session whose agent was removed or turned off goes on so.
    if (this.core.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.parts.worktrees.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    if (!this.deps.agents.has(agentId)) throw invalidParams(t('agent.unknown', { agent: agentId }))
    this.deps.agents.assertEnabled(agentId)
    this.parts.reports.resumeReports(sessionId)
    this.parts.limits.clearRelayChain(sessionId)
    const hydrated = this.parts.prompts.hydrate(params.content)
    const live = await this.parts.release.reviveForSend(sessionId)
    if (live.closing || live.removing || this.core.live.get(sessionId) !== live) {
      throw busyError(live.thread.session.status)
    }
    if (live.applyingPendingSwitch) {
      await live.applyingPendingSwitch.catch(() => {})
      if (live.closing || live.removing || this.core.live.get(sessionId) !== live) {
        throw busyError(live.thread.session.status)
      }
    }
    const roleTransition = await this.parts.startOptions.resolveRoleTransition(
      live.record,
      params.role,
    )
    const { status } = live.thread.session
    const provider = this.providerFor(live.record, params)
    const providerChanged =
      provider !== undefined &&
      ((live.record.provider?.providerId ?? null) !== (provider?.providerId ?? null) ||
        (live.record.provider?.model ?? null) !== (provider?.model ?? null))
    const switching =
      live.record.agentId !== agentId ||
      Boolean(live.record.carry) ||
      providerChanged ||
      roleTransition !== undefined
    const canTakeOver =
      canSend(status) || (switching && (status === 'failed' || status === 'auth_required'))
    if (
      !this.isLiveCurrent(sessionId, live) ||
      !canTakeOver ||
      live.opening ||
      live.turn ||
      this.hasActiveTransition(live) ||
      this.teardownOver(sessionId) !== null ||
      this.parts.compact.blockingWaitingCount(live) > 0
    ) {
      throw busyError(status)
    }
    const activeHandoff = this.beginHandoff(live)
    try {
      // The agent it had keeps its session cut where the edit went back to, should it come back.
      if (
        (live.record.agentId !== agentId || providerChanged || roleTransition !== undefined) &&
        live.record.rewound
      ) {
        await this.parts.rewind.applyRewind(live).catch((error: unknown) => {
          throw agentError(error)
        })
        if (!this.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
          throw busyError(live.thread.session.status)
        }
      }
      if (switching) {
        await this.handOver(
          live,
          agentId,
          params.options ?? {},
          params.summarize === true,
          provider,
          activeHandoff,
          roleTransition,
        )
        if (!this.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
          throw busyError(live.thread.session.status)
        }
        this.parts.botSessions.applyBotChatLevelToTakeover(live)
      }
      if (!this.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
        throw busyError(live.thread.session.status)
      }
      this.parts.prompts.sendPrompt(
        live,
        hydrated,
        undefined,
        portId,
        device,
        undefined,
        undefined,
        undefined,
        params.language,
      )
    } finally {
      if (live.handoff === activeHandoff.token) live.handoff = null
      if (this.isLiveCurrent(sessionId, live)) {
        this.parts.release.refreshRelease(live)
        this.resumeDeferredDispatch(live)
      }
    }
  }

  /**
   * The session's agent becomes `agentId`: its subagents and its own session close, the thread
   * marks the takeover, and what the new agent is to be given waits for its first turn.
   */
  async handOver(
    live: Live,
    agentId: AgentId,
    values: Record<string, string | boolean>,
    summarize: boolean,
    provider?: SessionProviderView | null,
    handoff?: { token: symbol; generation: number },
    roleTransition?: { kind: 'set'; role: FoundRole } | { kind: 'clear'; previousTitle: string },
    maxRank?: ModeRank,
    atLimit?: AtLimitTakeoverDetails,
  ): Promise<void> {
    this.parts.botSessions.noteOwnerWidened(live)
    const ownsLock = handoff === undefined
    let active: { token: symbol; generation: number }
    if (ownsLock) {
      if (
        !this.isLiveCurrent(live.id, live) ||
        this.hasActiveTransition(live) ||
        this.isTeardownPending(live.id) ||
        live.turn ||
        live.opening
      ) {
        throw busyError(live.thread.session.status)
      }
      active = this.beginHandoff(live)
    } else {
      active = handoff
      if (!this.isHandoffOwned(live, active.token, active.generation)) {
        throw busyError(live.thread.session.status)
      }
    }
    const assertOwned = (): void => {
      if (!this.isHandoffOwned(live, active.token, active.generation)) {
        throw busyError(live.thread.session.status)
      }
    }
    try {
      const { record } = live
      await this.parts.checkpoints.ensureWhole(live)
      assertOwned()
      const from = record.agentId
      const isProviderHandoff = provider !== undefined
      const isRoleHandoff = roleTransition !== undefined
      const prevConfig = live.thread.session.config
      const prevRecordConfig = record.config
      const prevConfigValues: Record<string, string | boolean> =
        from === agentId && provider === undefined
          ? prevConfig.length > 0
            ? Object.fromEntries(prevConfig.map((option) => [option.id, option.value]))
            : { ...(prevRecordConfig ?? {}) }
          : {}
      const fallbackValues = this.parts.connection.sameHarnessTakeoverFallback(
        live,
        from,
        agentId,
        prevConfig,
        prevRecordConfig,
      )
      let effectiveValues: Record<string, string | boolean> =
        from === agentId && provider === undefined
          ? { ...prevConfigValues, ...values }
          : { ...values }
      await this.parts.removal.closeAll(this.core.descendants(live.id, 'subagent'), true)
      assertOwned()
      await this.letGo(live)
      assertOwned()
      if (live.connection !== null) {
        throw busyError(live.thread.session.status)
      }
      // Ensure any prior agent's MCP grant is revoked even when the session was already released,
      // and re-arm the Antigravity MCP-blocked warning for the incoming agent.
      this.deps.mcp?.detached(live.id)
      live.agyMcpNoticeAgentId = null
      live.failure = null
      delete record.carried
      delete record.codexStuckCompactionModel
      live.codexLastCompletedModel = null
      delete record.noRewind
      delete record.noForkRewind
      delete record.cancelledLimit
      delete record.manualContinue
      // A manual, tool, or plugin switch makes the chosen agent the session's new home.
      if (!atLimit && from !== agentId) delete record.home
      this.parts.limits.clearTimer(live.id)
      this.parts.limits.nonLimitFailedTurns.delete(live.id)
      // A takeover whose turn never went keeps its line in the thread, now for this agent.
      const pending = record.carry
      const entryId =
        pending && live.thread.byId[pending.entryId]?.kind === 'takeover'
          ? pending.entryId
          : this.core.nextId(live)
      const earlier: EarlierAgent[] = (record.earlier ?? []).map((item) =>
        isRoleHandoff ? { ...item, acpSessionId: '' } : item,
      )
      // Another account of the same harness that keeps its sessions where this one does resumes
      // the agent's own session: nothing is carried, and the account it leaves has nothing of its
      // own to take back.
      const continues =
        !isProviderHandoff &&
        !isRoleHandoff &&
        from !== agentId &&
        record.acpSessionId !== '' &&
        this.deps.agents.sharesHistory(from, agentId)
      // An agent taken back whose turn never went is listed still, with what it saw.
      const listed = earlier.some(
        (item) => item.agentId === from && item.acpSessionId === record.acpSessionId,
      )
      if (record.acpSessionId !== '' && !listed && !continues) {
        earlier.push({
          agentId: from,
          // Role changes invalidate every prior native session's system prompt, so none may resume.
          acpSessionId: isRoleHandoff ? '' : record.acpSessionId,
          ...(record.configDir && !isRoleHandoff ? { configDir: record.configDir } : {}),
          provider: record.provider ? { ...record.provider } : null,
          endedAt: entryId,
        })
      }
      let nextProvider: SessionProviderView | null
      let nextExplicitOfficial: boolean
      if (provider !== undefined) {
        if (provider === null) {
          nextProvider = null
          nextExplicitOfficial =
            harnessOf(agentId) === 'codex'
              ? this.parts.providers.isCodexExplicitOfficialAllowed(agentId)
              : this.parts.providers.shouldIsolateOfficial(agentId)
          effectiveValues = this.parts.providers.resolveInitialProvider(
            agentId,
            null,
            effectiveValues,
          ).options
        } else {
          const resolved = this.parts.providers.resolveInitialProvider(
            agentId,
            provider,
            effectiveValues,
          )
          nextProvider = resolved.provider ?? { ...provider }
          effectiveValues = resolved.options
          if (from === agentId && nextProvider.model?.trim()) {
            for (const option of prevConfig) {
              if (option.category === 'model' && option.id in effectiveValues) {
                delete effectiveValues[option.id]
              }
            }
          }
          nextExplicitOfficial = false
        }
      } else if (from !== agentId) {
        const def = this.parts.providers.resolveInitialProvider(agentId, undefined, effectiveValues)
        effectiveValues = def.options
        nextProvider = def.provider
        nextExplicitOfficial = def.provider ? false : def.explicitOfficial
      } else {
        nextProvider = record.provider ?? null
        nextExplicitOfficial = record.explicitOfficial === true
      }
      const targetProviderId = nextProvider?.providerId ?? null
      const defaultProviderId =
        isProviderHandoff || isRoleHandoff
          ? null
          : (this.parts.providers.resolveInitialProvider(agentId, undefined).provider?.providerId ??
            null)
      // Cross-protocol, provider, and role handoffs always start a fresh native session.
      // An earlier native session may only resume when it ran under the same provider; legacy
      // entries without a recorded provider resume only when the target is the agent's default.
      const back =
        isProviderHandoff || isRoleHandoff || continues
          ? undefined
          : earlier.findLast(
              (item) =>
                item.agentId === agentId &&
                item.acpSessionId !== '' &&
                (item.provider === undefined
                  ? targetProviderId === defaultProviderId
                  : (item.provider?.providerId ?? null) === targetProviderId),
            )
      let fromTurn = 1
      if (continues) {
        fromTurn = turnsBefore(live.thread, entryId) + 1
        const folder = this.deps.agents.chosenFolder(agentId)
        if (folder) record.configDir = folder
        else delete record.configDir
      } else if (back) {
        fromTurn = turnsBefore(live.thread, back.endedAt) + 1
        record.acpSessionId = back.acpSessionId
        if (back.configDir) record.configDir = back.configDir
        else delete record.configDir
      } else {
        record.acpSessionId = ''
        delete record.configDir
        delete record.memorySentTo
        delete record.systemPromptSentTo
      }
      this.parts.promptPrefixes.clearPromptPrefix(record)
      delete record.outsideTail
      record.agentId = agentId
      if (roleTransition?.kind === 'set') {
        record.role = sessionRole(roleTransition.role)
        const roleTools = this.deps.commands?.extra(agentId, roleTransition.role.needs)
        const keptTools = joinNeeds(record.commandTools, roleTools)
        if (keptTools) record.commandTools = keptTools
      } else if (roleTransition?.kind === 'clear') {
        delete record.role
      } else if (record.role && from !== agentId) {
        // Keep the active role across agent switches and attach its extra dependencies for the new agent.
        const keptRole = (await this.deps.roles?.find?.(record.role.name).catch(() => null)) ?? null
        if (keptRole) {
          const roleTools = this.deps.commands?.extra(agentId, keptRole.needs)
          const keptTools = joinNeeds(record.commandTools, roleTools)
          if (keptTools) record.commandTools = keptTools
        }
      }
      const runsOn =
        record.provider || nextProvider
          ? { provider: providerName(this.deps.agentProviders, nextProvider) }
          : {}
      if (nextProvider) {
        record.provider = nextProvider
        delete record.explicitOfficial
      } else {
        delete record.provider
        if (nextExplicitOfficial) record.explicitOfficial = true
        else delete record.explicitOfficial
      }
      delete record.suggestRoute
      if (earlier.length > 0) record.earlier = earlier
      record.carry = {
        entryId,
        fromTurn,
        ...(summarize ? { summarize: true } : {}),
        ...(Object.keys(effectiveValues).length > 0 ? { values: effectiveValues } : {}),
        ...(Object.keys(fallbackValues).length > 0 ? { fallbackValues } : {}),
        ...(maxRank !== undefined ? { maxRank } : {}),
      }
      // As a fork does: a title of its own, so one the new agent gives its session does not replace it.
      const title = record.customTitle ?? live.thread.session.title
      if (title !== null && record.customTitle === undefined) record.customTitle = title
      delete record.cache
      delete record.model
      delete record.effort
      delete record.config
      const usage = live.thread.session.usage
      const cached =
        from === agentId && provider === undefined && prevConfig.length > 0
          ? prevConfig
          : (this.deps.options?.get(agentId)?.config ?? [])
      const roleTitle = roleTransition?.kind === 'set' ? roleTransition.role.title : undefined
      const clearedRoleTitle =
        roleTransition?.kind === 'clear' ? roleTransition.previousTitle : undefined
      this.core.emit(live, [
        pending && live.thread.byId[entryId]?.kind === 'takeover'
          ? {
              op: 'entry.update',
              id: entryId,
              changes: {
                agentId,
                summarize,
                roleTitle,
                clearedRoleTitle,
                ...(atLimit ? { atLimit } : {}),
                ...runsOn,
              },
            }
          : {
              op: 'entry.add',
              entry: {
                kind: 'takeover',
                id: entryId,
                agentId,
                turns: 0,
                omitted: 0,
                carried: '',
                ...(summarize ? { summarize: true } : {}),
                ...(roleTitle !== undefined ? { roleTitle } : {}),
                ...(clearedRoleTitle !== undefined ? { clearedRoleTitle } : {}),
                ...(atLimit ? { atLimit } : {}),
                ...runsOn,
                after: agentEntryBefore(live.thread),
              },
            },
      ])
      this.parts.suggestions.stopSuggesting(live.id)
      live.historyGeneration++
      live.scope = newTurnScope()
      live.lastCacheSample = null
      live.compactedSinceBaseline = false
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.agyAutoCompact = createAgyAutoCompactState()
      live.lastBreakdown = null
      delete live.record.cache
      this.core.update(live, {
        agentId,
        acpSessionId: record.acpSessionId,
        role: record.role ? { name: record.role.name, title: record.role.title } : null,
        provider: record.provider ? { ...record.provider } : null,
        config: this.parts.connection.previewTakeoverConfig(agentId, cached, record.carry),
        commands: [],
        // The totals stay the session's; the context is the new agent's, unknown until it reports.
        usage: usage ? { used: 0, size: 0, cost: usage.cost, tokens: usage.tokens } : null,
        context: undefined,
        // The new agent says whether it reports background tasks once it attaches.
        background: undefined,
        waitingBackground: undefined,
        modelWait: null,
        // Speed is the old agent's model; the new one may not be timed at all.
        speed: undefined,
        lastRequest: undefined,
        turnCache: undefined,
        cacheDrop: null,
        suggestion: null,
        extensionUi: null,
        ...(live.thread.session.noRewind ? { noRewind: false } : {}),
        ...(live.thread.session.noForkRewind ? { noForkRewind: false } : {}),
        // The side chat stays; the new agent answers it its own way.
        ...(live.thread.session.sideChat
          ? {
              sideChat: {
                ...live.thread.session.sideChat,
                route: this.parts.sideQuestions.sideRouteOf(agentId),
              },
            }
          : {}),
        status: 'closed',
        error: null,
      })
      this.core.save(live)
      this.core.touch(live.id)
      if (record.origin === 'task') {
        // Notify the workflow engine so the step updates its agent and quota state.
        this.deps.task?.current?.sessionAgentChanged?.(live.id, agentId, values)
      }
      this.deps.agents.sessionsChanged(from)
      this.deps.agents.sessionsChanged(agentId)
      this.deps.diagnostics.event(agentId, 'session taken over', `${live.id} from ${from}`)
    } finally {
      if (ownsLock) {
        if (live.handoff === active.token) live.handoff = null
        if (this.isLiveCurrent(live.id, live)) {
          this.parts.release.refreshRelease(live)
          this.resumeDeferredDispatch(live)
        }
      }
    }
  }

  /** The provider a switch names, or else the session's own when the other agent can use it. */
  providerFor(record: SessionRecord, to: Pick<RetrySwitchAgentParams, SwitchTarget>) {
    const modelIds = this.parts.providers.modelOptionIdsOf(to.agentId)
    return carriedProvider(this.deps.agentProviders, record, to, modelIds)
  }

  /** Resolves a protocol conversion failure from either a thrown error or a recorded sidecar event. */
  resolveConversionFailure(
    live: Live,
    error: unknown,
  ): { statusCode: number | null; detail: string; stage: string | null } | null {
    if (error instanceof ProtocolConversionError) {
      return { statusCode: error.statusCode, detail: error.message, stage: error.stage }
    }
    if (live.lastBridgeToken) {
      const recorded = this.deps.protocolBridge?.consumeConversionError(live.lastBridgeToken)
      if (recorded) {
        return { statusCode: recorded.statusCode, detail: recorded.detail, stage: recorded.stage }
      }
    }
    return null
  }

  conversionFailureTitle(failure: { stage: string | null }): string {
    if (failure.stage === 'download') return t('notice.protocolBridgeDownloadFailed')
    if (failure.stage === 'upstream') return t('notice.protocolBridgeUpstreamFailed')
    return t('notice.protocolConversionFailed')
  }

  formatConversionFailureDescription(failure: {
    statusCode: number | null
    detail: string
    stage?: string | null
  }): string {
    const detail = failure.detail.trim()
    const fallback =
      failure.stage === 'upstream'
        ? t('notice.protocolBridgeUpstreamFallback')
        : t('notice.protocolConversionFallback')
    if (failure.statusCode !== null) {
      return t('notice.protocolConversionDetailWithStatus', {
        status: failure.statusCode,
        detail: detail || fallback,
      })
    }
    return detail || fallback
  }

  /** Closes the agent's own session of a live session that stays, as a release would. */
  async letGo(live: Live, restarting = false): Promise<void> {
    const attachAbort = live.attachAbort
    if (attachAbort && !attachAbort.signal.aborted) {
      live.attachAbort = null
      attachAbort.abort(new Error('Session detached'))
    }
    if (live.attaching) {
      await live.attaching.catch(() => {})
    }
    if (live.proactiveCompact) {
      await this.parts.compact.abortProactiveCompact(live)
    }
    const { connection } = live
    const agentId = live.connectionAgentId ?? live.record.agentId
    const { acpSessionId } = live.record
    this.parts.context.dropReads(live)
    this.parts.cancel.endBackground(live)
    this.parts.cancel.clearExtensionUi(live)
    this.parts.cancel.clearPendingConfig(live)
    live.agentTurn = false
    live.agyPoisonedProcess = false
    live.agyCompletedSubagentIds.clear()
    this.parts.refresh.clearRestartHint(live)
    if (!connection) {
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      return
    }
    connection.unregister(acpSessionId, live.target)
    live.connection = null
    live.connectionAgentId = null
    this.parts.release.syncIdleRelease()
    this.deps.mcp?.detached(live.id)
    const runtime = this.deps.agents.runtime(agentId)
    try {
      if (acpSessionId && runtime?.init.capabilities.closeSession && !connection.isClosed) {
        const timedOut = restarting
          ? await this.parts.refresh
              .closeForRestart(live, connection, acpSessionId)
              .then(() => false)
          : await this.closeSessionBounded(live, connection, acpSessionId)
        if (timedOut) {
          void this.deps.agents
            .probeUnresponsive?.(agentId, `closeSession timed out for ${live.id}`)
            ?.catch(() => {})
        }
      }
      if (this.parts.release.usesTailBaseline(harnessOf(live.record.agentId))) {
        await this.parts.release.noteOutsideTail(live.record)
      }
    } finally {
      this.parts.providers.releaseLiveBridgeLease(live)
    }
  }

  /**
   * Awaits `connection.closeSession()` up to `closeSessionTimeoutMs` so an unresponsive shared
   * process never traps `live.detaching` in `session held: detach`. Returns `true` on timeout.
   */
  private async closeSessionBounded(
    live: Live,
    connection: AgentConnection,
    acpSessionId: string,
  ): Promise<boolean> {
    const closing = connection.closeSession(acpSessionId).then(
      () => false,
      (error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `session/close failed for ${live.id}: ${(error as Error).message}`,
        )
        return false
      },
    )
    const timeoutMs = this.core.timings.closeSessionTimeoutMs
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return closing
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const timedOut = await Promise.race([
        closing,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), timeoutMs)
          timer.unref?.()
        }),
      ])
      if (timedOut) {
        this.deps.diagnostics.log(
          'warn',
          `session/close timed out after ${timeoutMs}ms for ${live.id}`,
        )
      }
      return timedOut
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** What the session's new agent is given with its first turn, from the thread before it took over. */
  private carriedFor(
    live: Live,
    carry: PendingCarry,
    stopAtEntryId: string | null = null,
  ): CarriedContext | null {
    const { order, byId } = live.thread
    const markerId = forkCarryNoticeId(carry) ?? carry.entryId
    let end = order.indexOf(markerId)
    // A missing-history recovery carry has no takeover entry in the thread, and a retry after
    // handOver replays a user prompt that predates the takeover marker; stop right before the
    // prompt being sent so the current user message is never duplicated into earlier_conversation.
    if (stopAtEntryId) {
      const stopIdx = order.indexOf(stopAtEntryId)
      if (stopIdx >= 0 && (end < 0 || stopIdx < end)) end = stopIdx
    }
    const entries = (end < 0 ? order : order.slice(0, end)).flatMap((id) => {
      const entry = byId[id]
      return entry ? [entry] : []
    })
    return carriedContext(entries, {
      firstAgent: this.parts.botSessions.firstAgentOf(live.record),
      agentName: (id) => this.deps.agents.name(id),
      fromTurn: carry.fromTurn,
      summarize: carry.summarize === true,
      historyTool: !this.deps.mcp?.builtinsOff?.(live.id),
    })
  }

  /**
   * The first turn of a takeover's agent: the conversation it missed goes into its history where
   * its agent takes one, else in front of the prompt, and the takeover's line says what went.
   */
  async withCarried(
    live: Live,
    connection: AgentConnection,
    carry: PendingCarry,
    wire: PromptBlock[],
    entryId: string | null,
  ): Promise<PromptBlock[]> {
    const { record } = live
    await this.parts.checkpoints.ensureWhole(live)
    const carried = this.carriedFor(live, carry, entryId)
    let out = wire
    if (carried) {
      let injected = false
      if (connection.injectHistory) {
        injected = await connection
          .injectHistory(record.acpSessionId, carried.messages)
          .catch((error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `Could not add the earlier conversation to ${live.id}: ${agentError(error).message}`,
            )
            return false
          })
      }
      if (!injected) out = [{ type: 'text', text: `${carried.text}\n\n` }, ...wire]
      if (live.thread.byId[carry.entryId]?.kind === 'takeover') {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: carry.entryId,
            changes: { turns: carried.turns, omitted: carried.omitted, carried: carried.text },
          },
        ])
      }
    }
    this.parts.config.rememberTakeover(live, carry)
    delete record.carry
    // An edit from this message gives the conversation to the agent again with the next one.
    if (entryId) record.carried = { entryId, carry }
    else delete record.carried
    // The session it had is its current one now, no longer an earlier agent's to take back.
    record.earlier = record.earlier?.map((item) =>
      item.agentId === record.agentId && item.acpSessionId === record.acpSessionId
        ? { ...item, acpSessionId: '' }
        : item,
    )
    this.core.save(live)
    return out
  }

  /**
   * What goes ahead of the prompt, before anything carried, for an agent that takes no
   * instructions of the session's own: Kettu's guide while the session reaches Kettu's server,
   * Kettu's memory while it is on, and the instructions of the role it started as. With the first
   * prompt its own session gets, and again after its context was compacted; the thread shows the
   * message as the user wrote it.
   */
  async aheadText(live: Live, connection: AgentConnection): Promise<string | null> {
    const { record } = live
    // Swarm Worker 直连私信保持轻量，不注入主会话的 Kettu 指南、记忆或角色前置块。
    if (record.origin === 'subagent') return null
    const own = connection.ownInstructions && !record.instructionsAhead
    if (own || record.memorySentTo === record.acpSessionId) return null
    // Its creation carried them in its system prompt, which it keeps through a compaction.
    if (record.systemPromptSentTo === record.acpSessionId) return null
    const runtime = this.deps.agents.runtime(record.agentId)
    const servers = this.parts.attach.kettuServers(live.id, record, runtime)
    const tools = servers.length > 0
    // What the session's own instructions would hold, the plan paragraph with the guide.
    const text = record.instructionsAhead
      ? servers
          .flatMap((server) => (server.type === 'stdio' ? [] : (server.prompt ?? [])))
          .join('\n\n')
      : (this.deps.mcp?.guide(
          record.agentId,
          this.parts.suggestions.suggestModeFor(record, runtime),
          this.parts.attach.usesPlanTool(record, runtime),
          record,
          live.id,
        ) ?? '')
    const memory = (await this.parts.attach.memoryFor(live.id, record, tools))?.text ?? null
    const role = record.role ? roleBlock(record.role.title, record.role.instructions) : null
    const workspacePrompt = this.parts.projects.workspacePromptFor(record, runtime)
    const botContext = await this.parts.botContext.botMainContextFor(live.id, record)
    return kettuAhead(
      tools && this.deps.mcp && text ? text : null,
      memory,
      role,
      workspacePrompt,
      botContext,
    )
  }
}
