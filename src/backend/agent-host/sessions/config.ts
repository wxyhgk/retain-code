// Changing a live session's model, mode and other options, one change at a time for each session,
// and whether a change is remembered for later sessions.

import { isFullAccessMode } from '@shared/agents'
import { isWorktreeUnreadable } from '@shared/git'
import { botModeAllowedByCeiling, explicitTaskPermission } from '@shared/permission-modes'
import { harnessOf, type ConfigOption, type PermissionOption } from '@shared/thread'
import { isAgyProcessLostError, mergePreservedConfig } from '../acp/agy-access'
import { isAgyPoisonedModelError } from '../acp/agy-model'
import {
  isManagedOmpModeOption,
  isOmpMode,
  supportsOmpPlanMode,
  withOmpMode,
} from '../acp/omp-access'
import {
  isValueOf,
  resolveModelChoiceValue,
  startOrder,
  resolveStartOption,
} from '../agent-config/agent-options'
import { agentError } from '../agents'
import { peerSpeedOptionId } from '../codex/config'
import { parseCodexResumeProviderError } from '../codex/connection'
import type { AgentConnection, OpenedSession } from '../connection'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { mergeConfig, modelOf, newTurnScope, SYNTHETIC_MODE_ID } from '../session-updates'
import type { SessionRecord, PendingCarry } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, PendingRequest } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { parseOmpModelRestoreError } from '../omp/session-restore'
import { RECOVERED_CARRY_ID, isTakeoverCarry, FORK_CARRY_PREFIX } from './fork-values'
import { busyError } from './notices'
import { isRanked } from '../turns/started-mode'
import { waitsForMessage, keepChoice } from './kept-choices'
import { createAgyAutoCompactState } from '../acp/agy-compact'

export class SessionConfig {
  /** Per-session serialization tail for config mutations so state and remembered values stay ordered. */
  readonly configQueues = new Map<string, Promise<void>>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agentProviders' | 'agents' | 'botChatCeiling' | 'options' | 'prepared'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'attach'
      | 'botSessions'
      | 'botTargets'
      | 'checkpoints'
      | 'compact'
      | 'connection'
      | 'create'
      | 'failures'
      | 'outsideTurns'
      | 'pages'
      | 'permissions'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'release'
      | 'startOptions'
      | 'switching'
      | 'userActions'
      | 'worktrees'
    >,
  ) {}

  /** Runs config mutations for a session strictly one at a time without blocking on prior failures. */
  serializeConfig<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.configQueues.get(sessionId)
    const result = previous ? previous.then(run) : run()
    const tail = result.then(
      () => {},
      () => {},
    )
    this.configQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (this.configQueues.get(sessionId) === tail) this.configQueues.delete(sessionId)
    })
    return result
  }

  /** The last of the session's queued config changes, which settles once all are through. */
  configRun(sessionId: string): Promise<void> | undefined {
    return this.configQueues.get(sessionId)
  }

  /** Drops the queue of a session that left the index. */
  forget(sessionId: string): void {
    this.configQueues.delete(sessionId)
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<void> {
    const before = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (before?.botOutsideOnly) {
      // Taken back before the change, so no call from outside comes in between.
      const live = await this.parts.release.revive(sessionId)
      const option = live.thread.session.config.find((item) => item.id === optionId)
      if (option?.category !== 'model' && option?.category !== 'thought_level') {
        this.parts.botSessions.noteOwnerWidened(live)
      }
    }
    await this.parts.userActions.during(sessionId, () =>
      this.setConfigOptionInternal(sessionId, optionId, value, { remember: true, byOwner: true }),
    )
    this.noteModeChosen(sessionId, optionId)
  }

  /** Remembers that the user picked an unranked session's mode, which its start policy yields to. */
  private noteModeChosen(sessionId: string, optionId: string): void {
    const live = this.core.live.get(sessionId)
    if (!live || live.record.modeChosen || isRanked(harnessOf(live.record.agentId))) return
    if (!(live.taskPermission ?? live.record.permissionPolicy)) return
    const option = live.thread.session.config.find((item) => item.id === optionId)
    if (option?.category !== 'mode') return
    live.record.modeChosen = true
    if (live.saved) this.core.save(live)
  }

  async setConfigOptionInternal(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    opts: {
      remember: boolean
      fromBotLevel?: boolean
      fromPendingSwitch?: boolean
      /** A turn is open but its prompt has not gone out, so the agent itself is idle. */
      beforePrompt?: true
      /** The owner picked it, for what they write themselves. */
      byOwner?: true
    },
  ): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    if (this.core.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noConfig'))
    }
    if (!opts.fromPendingSwitch) {
      const current = this.core.live.get(sessionId)
      if (current?.applyingPendingSwitch) {
        await current.applyingPendingSwitch.catch(() => {})
      }
    }
    return this.serializeConfig(sessionId, async () => {
      this.parts.prompts.assertRegistered(sessionId)
      let live = await this.parts.release.revive(sessionId)
      if (live.detaching) {
        await live.detaching.catch(() => {})
        if (live.closing || this.core.live.get(sessionId) !== live) return
      }
      this.parts.pages.refreshLocalizedOmpConfig(live)
      const status = live.thread.session.status
      if (
        live.opening ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.isTeardownPending(sessionId)
      ) {
        throw busyError(status)
      }
      const liveOptionFound = live.thread.session.config.find((o) => o.id === optionId)
      const cachedCodexModelOption =
        !live.connection &&
        harnessOf(live.record.agentId) === 'codex' &&
        typeof value === 'string' &&
        (!liveOptionFound ||
          (liveOptionFound.category === 'model' && !isValueOf(liveOptionFound, value)))
          ? this.deps.options
              ?.get(live.record.agentId)
              ?.config.find(
                (o) => o.id === optionId && o.category === 'model' && isValueOf(o, value),
              )
          : undefined
      const option = cachedCodexModelOption ?? liveOptionFound
      if (!option) throw invalidParams(t('session.noConfigOption', { option: optionId }))
      if (!isValueOf(option, value)) {
        throw invalidParams(t('session.notAChoice', { value: String(value), option: option.name }))
      }
      // Queue model switches made while a turn is running so they take effect after turn end.
      if (
        option.category === 'model' &&
        typeof value === 'string' &&
        !opts.fromPendingSwitch &&
        this.parts.switching.isTurnBusyForModelSwitch(live)
      ) {
        const actual = String(option.value)
        if (value === actual) {
          const baseThought = live.pendingModelSwitch?.baseThoughtLevel
          live.pendingModelSwitch = null
          this.parts.switching.syncPendingModelView(live, baseThought)
          return
        }
        const baseThoughtLevel =
          live.pendingModelSwitch?.baseThoughtLevel !== undefined
            ? live.pendingModelSwitch.baseThoughtLevel
            : (live.thread.session.config.find(
                (o) => o.category === 'thought_level' && o.type === 'select',
              ) ?? null)
        live.pendingModelSwitch = { optionId, value, remember: opts.remember, baseThoughtLevel }
        // Clear any conflicting third-party provider switch while preserving an official switch.
        if (live.pendingProviderSwitch?.provider) {
          live.pendingProviderSwitch = null
          this.core.update(live, { pendingProvider: null })
        }
        this.parts.switching.syncPendingModelView(live)
        return
      }
      // Queue effort changes targeting a pending model switch so they apply after the model switch.
      if (
        option.category === 'thought_level' &&
        typeof value === 'string' &&
        !opts.fromPendingSwitch &&
        live.pendingModelSwitch !== null &&
        this.parts.switching.isTurnBusyForModelSwitch(live)
      ) {
        live.pendingModelSwitch = {
          ...live.pendingModelSwitch,
          effort: { optionId, value, remember: opts.remember },
        }
        this.parts.switching.syncPendingModelView(live)
        return
      }
      const canRecoverCodexModel =
        !live.connection &&
        status === 'failed' &&
        option.category === 'model' &&
        typeof value === 'string' &&
        !opts.fromPendingSwitch &&
        harnessOf(live.record.agentId) === 'codex' &&
        this.parts.providers.isCodexExplicitOfficialAllowed(live.record.agentId) &&
        (this.parts.providers.isCodexProviderFailure(live) || live.record.provider !== undefined)
      const canRecoverOmpModel =
        !live.connection &&
        status === 'failed' &&
        option.category === 'model' &&
        typeof value === 'string' &&
        !opts.fromPendingSwitch &&
        harnessOf(live.record.agentId) === 'omp' &&
        parseOmpModelRestoreError(live.thread.session.error?.message) !== null
      // OMP names a model to go on with only as it opens.
      const waits = (): boolean =>
        opts.byOwner === true && !canRecoverOmpModel && waitsForMessage(live, option)
      const canRecoverModel = canRecoverCodexModel || canRecoverOmpModel || waits()
      if (!live.connection && status !== 'closed' && status !== 'ready' && !canRecoverModel) {
        throw busyError(status)
      }
      if (
        option.idleOnly &&
        !opts.beforePrompt &&
        (live.turn || (status !== 'ready' && status !== 'closed' && !canRecoverModel))
      ) {
        throw new HostError('busy', t('session.configBetweenTurns', { option: option.name }))
      }
      // 外部群聊 Bot 对话受入口权限上限强制约束，禁止通过原生模式菜单越权。
      if (
        live.record.origin === 'bot_main' &&
        live.record.bot?.sourceKind === 'channel' &&
        option.category === 'mode' &&
        typeof value === 'string'
      ) {
        const ceiling = this.deps.botChatCeiling?.(live.record.bot.botId, sessionId) ?? 'read'
        if (!botModeAllowedByCeiling(live.record.agentId, value, ceiling)) {
          throw new HostError('forbidden', t('bot.channel.levelAboveCeiling'))
        }
      }
      if (
        opts.byOwner &&
        typeof value === 'string' &&
        this.parts.outsideTurns.chooseOwn(live, optionId, value)
      ) {
        live.routineMode = null
        if (live.record.botWorkPermission) delete live.record.botWorkPermission
        live.record.botModeChosen = true
        if (live.saved) this.core.save(live)
        this.core.touch(live.id)
        if (opts.remember) this.rememberOption(live, option, value, live.thread.session.config)
        return
      }
      if (
        harnessOf(live.record.agentId) === 'antigravity' &&
        option.category === 'mode' &&
        typeof value === 'string'
      ) {
        const currentFull = typeof option.value === 'string' && isFullAccessMode(option.value)
        const targetFull = isFullAccessMode(value)
        // Entering or leaving Full access requires restarting the agy process; reject when an
        // unanswered prompt, persistent background work, or an in-flight cancel would leave the
        // switch deadlocked or pending indefinitely (cancelling a pending switch always passes).
        if (currentFull !== targetFull) {
          if (live.turn?.cancelRequested) {
            throw new HostError('busy', t('antigravity.fullAccess.cancelling'))
          }
          if (this.hasBlockingPromptForAgyAccessSwitch(live, targetFull)) {
            throw new HostError('busy', t('antigravity.fullAccess.waitingPrompt'))
          }
          if (this.hasBlockingBackgroundForAgyAccessSwitch(live)) {
            throw new HostError('busy', t('antigravity.fullAccess.backgroundRunning'))
          }
        }
      }
      // 工作树与分支均已删除且尚未附着时，发消息前修改模型/模式仅更新本地配置，不提前触发建树。
      if (
        !live.connection &&
        live.record.worktree?.removed === 'branch' &&
        !isWorktreeUnreadable(live.record.worktree)
      ) {
        return this.setOptionLocally(live, option, value, opts.remember)
      }
      // 未附着的 OMP 历史会话使用 Kettu 托管权限模式时，发消息前切换模式仅在本地更新并落盘，不提前触发 attachClosed。
      if (
        !live.connection &&
        !isWorktreeUnreadable(live.record.worktree) &&
        harnessOf(live.record.agentId) === 'omp' &&
        option.category === 'mode' &&
        typeof value === 'string' &&
        isManagedOmpModeOption(option) &&
        isOmpMode(value)
      ) {
        const next = withOmpMode(
          live.thread.session.config,
          value,
          supportsOmpPlanMode(live.thread.session.config),
        )
        this.core.update(live, { config: this.parts.switching.withPendingModel(live, next) })
        if (live.record.origin === 'task') {
          this.syncTaskModeOverride(live, value)
        } else if (!opts.fromBotLevel && live.record.origin === 'routine') {
          live.routineScope = null
          live.routineMode = null
          live.routineUserTakenOver = true
          this.syncTaskModeOverride(live, value)
        }
        if (live.saved) this.core.persist(live)
        if (
          !opts.fromBotLevel &&
          (live.record.origin === 'bot_main' ||
            (live.record.origin === 'bot_work' &&
              !this.parts.botSessions.isBotWorkReadOnly(sessionId)))
        ) {
          live.routineScope = null
          live.routineMode = null
          if (!live.record.botModeChosen) {
            live.record.botModeChosen = true
            if (live.saved) this.core.save(live)
          }
        }
        if (live.saved) await this.parts.checkpoints.flushed(live)
        this.core.touch(live.id)
        if (opts.remember) this.rememberOption(live, option, value, next)
        return
      }
      try {
        const preAttachChoice =
          option.category === 'model' && option.type === 'select' && typeof value === 'string'
            ? option.choices?.find((choice) => choice.value === value)
            : undefined
        const targetMode =
          option.category === 'mode' && typeof value === 'string' ? value : undefined
        const codexModelSwitch =
          harnessOf(live.record.agentId) === 'codex' &&
          option.category === 'model' &&
          typeof value === 'string' &&
          !opts.fromPendingSwitch &&
          this.parts.providers.isCodexExplicitOfficialAllowed(live.record.agentId)
        if (codexModelSwitch && live.record.provider && this.deps.agentProviders) {
          const bound = await this.deps.agentProviders.getProvider(live.record.provider.providerId)
          if (!bound) {
            const hasTurns =
              live.partial || live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
            await this.parts.switching.letGo(live)
            delete live.record.provider
            live.record.explicitOfficial = true
            if (!live.record.imported || hasTurns) {
              live.record.acpSessionId = ''
              this.parts.promptPrefixes.clearPromptPrefix(live.record)
              if (hasTurns) {
                live.record.carry = live.record.carry
                  ? { ...live.record.carry, fromTurn: 1 }
                  : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
              }
            }
            live.failure = null
            this.core.update(live, {
              provider: null,
              acpSessionId: live.record.acpSessionId,
              status: 'closed',
              error: null,
            })
            this.core.save(live)
          }
        } else if (
          codexModelSwitch &&
          !live.record.provider &&
          live.record.explicitOfficial !== true &&
          !live.connection &&
          status === 'failed' &&
          this.parts.providers.isCodexProviderFailure(live)
        ) {
          live.record.explicitOfficial = true
          live.failure = null
          this.core.update(live, { status: 'closed', error: null })
          this.core.save(live)
        } else if (canRecoverOmpModel) {
          live.failure = null
          this.core.update(live, { status: 'closed', error: null })
          this.core.save(live)
        }
        if (waits()) {
          keepChoice(live.record, option.id, value)
          return this.setOptionLocally(live, option, value, opts.remember)
        }
        const attachFallbackModel =
          harnessOf(live.record.agentId) === 'omp' &&
          option.category === 'model' &&
          typeof value === 'string'
            ? value
            : undefined
        let connection: AgentConnection
        try {
          connection = await this.parts.connection.attachClosed(
            live,
            targetMode,
            attachFallbackModel ? { fallbackModel: attachFallbackModel } : undefined,
          )
        } catch (attachError) {
          const missingProvider =
            codexModelSwitch &&
            !live.record.provider &&
            live.record.explicitOfficial !== true &&
            parseCodexResumeProviderError(attachError)?.kind === 'missing'
          if (!missingProvider) throw attachError
          live.record.explicitOfficial = true
          live.failure = null
          this.core.update(live, { status: 'closed', error: null })
          this.core.save(live)
          connection = await this.parts.connection.attachClosed(live, targetMode)
        }
        if (live.proactiveCompact) {
          await this.parts.compact.abortProactiveCompact(live)
          if (
            live.closing ||
            this.core.live.get(sessionId) !== live ||
            live.connection !== connection
          ) {
            return
          }
        }
        live.used = true
        if (optionId === SYNTHETIC_MODE_ID) {
          await connection.setMode(live.record.acpSessionId, value as string)
          if (live.closing || this.core.live.get(sessionId) !== live) return
          const next = live.thread.session.config.map((o): ConfigOption =>
            o.id === SYNTHETIC_MODE_ID ? { ...o, value } : o,
          )
          if (isTakeoverCarry(live.record.carry)) {
            live.record.carry = {
              ...live.record.carry,
              values: { ...live.record.carry.values, [SYNTHETIC_MODE_ID]: value },
            }
          }
          this.core.update(live, { config: this.parts.switching.withPendingModel(live, next) })
          if (live.saved) this.core.persist(live)
          if (opts.remember) this.rememberOption(live, option, value, next)
        } else {
          const previousConfig = live.thread.session.config
          const liveOption = previousConfig.find((o) => o.id === optionId)
          let effectiveValue = value
          if (
            liveOption &&
            liveOption.category === 'model' &&
            liveOption.type === 'select' &&
            typeof value === 'string' &&
            !isValueOf(liveOption, value)
          ) {
            const resolved =
              resolveModelChoiceValue(liveOption, value) ??
              (preAttachChoice?.shownAs
                ? resolveModelChoiceValue(liveOption, preAttachChoice.shownAs)
                : null) ??
              (preAttachChoice?.modelId
                ? resolveModelChoiceValue(liveOption, preAttachChoice.modelId)
                : null)
            if (resolved !== null) effectiveValue = resolved
          }
          const currentOption = liveOption ?? option
          let config: ConfigOption[]
          let recreated = false
          if (this.shouldRecreateEmptyAgyMode(live, connection, currentOption, effectiveValue)) {
            recreated = true
            config = await this.recreateEmptyAgyMode(
              live,
              connection,
              currentOption,
              effectiveValue,
            )
          } else {
            try {
              config = await connection.setConfigOption(
                live.record.acpSessionId,
                optionId,
                effectiveValue,
              )
            } catch (error) {
              if (
                isAgyProcessLostError(error) &&
                !live.closing &&
                this.core.live.get(sessionId) === live &&
                live.connection === connection
              ) {
                // Antigravity 重启与回滚均失败时底层会话子进程已在路由器中注销，主动断开本地附着并转为 closed，
                // 避免后续配置修改或发送消息继续命中失联路由而持续报 Unknown session。
                connection.unregister(live.record.acpSessionId, live.target)
                live.connection = null
                live.connectionAgentId = null
                this.parts.providers.releaseLiveBridgeLease(live)
                this.parts.release.syncIdleRelease()
                if (live.thread.session.status === 'ready') {
                  this.core.update(live, { status: 'closed' })
                  this.core.touch(live.id)
                }
                throw error
              }
              // A model its agent process did not list when it attached is new to that process.
              if (!this.parts.connection.listedAfterAttach(live, option, effectiveValue))
                throw error
              live = await this.parts.connection.attachAgain(live)
              config = await live.connection!.setConfigOption(
                live.record.acpSessionId,
                optionId,
                effectiveValue,
              )
            }
          }
          if (live.closing || this.core.live.get(sessionId) !== live) return
          const modelBefore = modelOf(previousConfig)
          const merged =
            !recreated &&
            harnessOf(live.record.agentId) === 'antigravity' &&
            option.category === 'mode'
              ? mergePreservedConfig(previousConfig, config)
              : config
          let mergedNext = mergeConfig(previousConfig, merged)
          const modelAfterRaw = modelOf(mergedNext)
          if (option.category === 'model' && modelAfterRaw !== null) {
            const reconciled = this.parts.switching.reconcileConfigForModel(
              live.record.agentId,
              mergedNext,
              modelAfterRaw,
              { previousConfig },
            )
            mergedNext = reconciled.config
            if (
              reconciled.effortSync !== null &&
              live.connection === connection &&
              !connection.isClosed
            ) {
              try {
                const synced = await connection.setConfigOption(
                  live.record.acpSessionId,
                  reconciled.effortSync.id,
                  reconciled.effortSync.value,
                )
                if (!live.closing && this.core.live.get(sessionId) === live) {
                  mergedNext = this.parts.switching.reconcileConfigForModel(
                    live.record.agentId,
                    mergeConfig(mergedNext, synced),
                    modelAfterRaw,
                    { previousConfig, pickedEffort: reconciled.effortSync.value },
                  ).config
                }
              } catch {
                // Keep locally reconciled effort if the agent rejects the follow-up effort update.
              }
            }
          }
          if (live.closing || this.core.live.get(sessionId) !== live) return
          const next = this.parts.switching.withPendingModel(live, mergedNext)
          const modelAfter = modelOf(next)
          const modelChanged =
            modelBefore !== null && modelAfter !== null && modelAfter !== modelBefore
          if (modelChanged) {
            live.contextRevision++
            live.contextOverflowCompactTried = false
            live.contextOverflowNoticeShown = false
            live.agyAutoCompact = createAgyAutoCompactState()
          }
          const syncedProvider =
            option.category === 'model'
              ? this.parts.providers.syncProviderModelFromConfig(live, next)
              : null
          this.core.update(live, {
            config: next,
            ...(syncedProvider ? { provider: syncedProvider } : {}),
            ...(modelChanged
              ? { context: { key: '', breakdown: null, loading: false, error: null } }
              : {}),
          })
          if (live.saved) {
            this.core.persist(live)
            if (syncedProvider) this.core.touch(live.id)
          }
          const appliedOption = next.find((o) => o.id === optionId) ?? liveOption ?? option
          const rememberedValue =
            appliedOption.category === 'model' && typeof appliedOption.value === 'string'
              ? appliedOption.value
              : effectiveValue
          if (isTakeoverCarry(live.record.carry)) {
            live.record.carry = {
              ...live.record.carry,
              values: { ...live.record.carry.values, [appliedOption.id]: rememberedValue },
            }
            if (live.saved) this.core.save(live)
          }
          if (opts.remember) this.rememberOption(live, appliedOption, rememberedValue, next)
        }
        // Keep persisted permissionPolicy synchronized when the user switches mode directly on a
        // workflow step or an enforced Pi delegated user sub-session.
        const isEnforcedPiUser =
          harnessOf(live.record.agentId) === 'pi' &&
          live.record.origin === 'user' &&
          (live.record.startedBy !== undefined || live.record.remoteStartedBy !== undefined)
        if (
          (live.record.origin === 'task' || isEnforcedPiUser) &&
          option.category === 'mode' &&
          typeof value === 'string'
        ) {
          this.syncTaskModeOverride(live, value)
        } else if (
          !opts.fromBotLevel &&
          live.record.origin === 'routine' &&
          option.category === 'mode' &&
          typeof value === 'string'
        ) {
          live.routineScope = null
          live.routineMode = null
          live.routineUserTakenOver = true
          this.syncTaskModeOverride(live, value)
        }
        // Bot 对话或 project 协作态 Bot 工作会话由用户主动切换原生权限模式后，解除历史 routineScope/routineMode 束缚并持久化。
        if (
          !opts.fromBotLevel &&
          (live.record.origin === 'bot_main' ||
            (live.record.origin === 'bot_work' &&
              !this.parts.botSessions.isBotWorkReadOnly(sessionId))) &&
          option.category === 'mode' &&
          typeof value === 'string'
        ) {
          live.routineScope = null
          live.routineMode = null
          if (live.outsideTurn) {
            live.outsideTurn.before = live.outsideTurn.applied = null
            delete live.record.botTurnRestore
          }
          if (live.record.botWorkPermission) delete live.record.botWorkPermission
          if (!live.record.botModeChosen) {
            live.record.botModeChosen = true
            if (live.saved) this.core.save(live)
          }
        }
        // 当模式成功切到完全访问（或已挂起切到完全访问）时，立即放行本会话及其原生子代理中
        // 正阻塞等待确认的普通非 destructive 工具权限请求，跳过 destructive 高危卡片留待用户手动确认。
        // One set for a turn of someone else's leaves what earlier work asked to its own answer.
        if (
          option.category === 'mode' &&
          typeof value === 'string' &&
          isFullAccessMode(value) &&
          !opts.beforePrompt
        ) {
          const updated = live.thread.session.config.find((o) => o.id === optionId)
          const activeOrPendingFull =
            (typeof updated?.value === 'string' && isFullAccessMode(updated.value)) ||
            (typeof updated?.pending?.value === 'string' && isFullAccessMode(updated.pending.value))
          if (activeOrPendingFull) this.parts.permissions.allowPendingForFullAccess(live)
        }
        if (live.prepared) {
          if (option.category === 'mode') live.prepared.followNativeMode = false
          // Chosen again, so whatever the notice said of it (or its peer speed option) no longer holds.
          const peer = peerSpeedOptionId(optionId)
          live.prepared.notices = live.prepared.notices.filter(
            (n) => n.optionId !== optionId && (peer === null || n.optionId !== peer),
          )
          this.core.touch(live.id)
        }
        if (live.agyPoisonedProcess && !live.turn) {
          await this.parts.failures.evictPoisonedAgySession(live, 'omitted model restore failed')
        }
      } catch (error) {
        if (
          !live.record.provider &&
          harnessOf(live.record.agentId) === 'antigravity' &&
          !live.turn &&
          (live.agyPoisonedProcess ||
            isAgyPoisonedModelError(error) ||
            live.connection?.isAgySessionPoisoned?.(live.record.acpSessionId) === true)
        ) {
          await this.parts.failures.evictPoisonedAgySession(live, 'model config error')
        }
        throw agentError(error)
      }
    })
  }

  /** Sets an option of a session its agent does not have open, which it gets as it attaches. */
  setOptionLocally(
    live: Live,
    option: ConfigOption,
    value: string | boolean,
    remember: boolean,
    from: { previousConfig?: ConfigOption[]; pickedEffort?: string | null } = {},
  ): void {
    const { previousConfig = live.thread.session.config, ...picked } = from
    const rawNext = previousConfig.map((item): ConfigOption => {
      if (item.id !== option.id) return item
      const rest = { ...item, value } as ConfigOption
      delete rest.pending
      return rest
    })
    const modelBefore = modelOf(previousConfig)
    const modelAfter = modelOf(rawNext)
    const modelChanged = modelBefore !== null && modelAfter !== null && modelAfter !== modelBefore
    const next =
      option.category === 'model' && modelAfter !== null
        ? this.parts.switching.reconcileConfigForModel(live.record.agentId, rawNext, modelAfter, {
            previousConfig,
            preferKnown: true,
            ...picked,
          }).config
        : rawNext
    if (modelChanged) {
      live.contextRevision++
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.agyAutoCompact = createAgyAutoCompactState()
    }
    const syncedProvider =
      option.category === 'model'
        ? this.parts.providers.syncProviderModelFromConfig(live, next)
        : null
    this.core.update(live, {
      config: this.parts.switching.withPendingModel(live, next),
      ...(syncedProvider ? { provider: syncedProvider } : {}),
      ...(modelChanged
        ? { context: { key: '', breakdown: null, loading: false, error: null } }
        : {}),
    })
    if (live.record.origin === 'task' && option.category === 'mode' && typeof value === 'string') {
      this.syncTaskModeOverride(live, value)
    }
    if (live.saved) this.core.persist(live)
    this.core.touch(live.id)
    if (remember) this.rememberOption(live, option, value, next)
  }

  /** Whether a manual `setConfigOption` on `live` should persist to `AgentOptionsStore.remembered`. */
  shouldRememberOption(live: Live, option: ConfigOption): boolean {
    if (live.record.provider !== undefined && option.category === 'model') return false
    if (option.category !== 'mode') return this.parts.botSessions.isOwnRecord(live.record)
    return (
      live.routineScope === null &&
      live.routineMode === null &&
      live.record.origin !== 'task' &&
      live.record.origin !== 'bot_work'
    )
  }

  /** Records a value the user set, which the next session starts with when this one is their own. */
  private rememberOption(
    live: Live,
    option: ConfigOption,
    value: string | boolean,
    config: readonly ConfigOption[],
  ): void {
    const { agentId } = live.record
    if (this.shouldRememberOption(live, option)) {
      this.deps.options?.chose(agentId, option, value, this.configForOptionRemember(live, config))
    } else if (live.record.provider === undefined) {
      this.deps.options?.seen(agentId, config)
    }
  }

  /**
   * Remembers the model and level a takeover the user asked for started with, as a new session's
   * are, so the next one goes on with them too.
   */
  rememberTakeover(live: Live, carry: PendingCarry): void {
    const { record } = live
    if (!live.userTurn || record.provider !== undefined || carry.maxRank !== undefined) return
    if (!this.parts.botSessions.isOwnRecord(record)) return
    const { config } = live.thread.session
    const asked = { ...carry.fallbackValues, ...carry.values }
    for (const id of startOrder(config, Object.keys(asked))) {
      const option = resolveStartOption(config, id, asked[id]!)?.option
      if (!option || option.category === 'mode' || option.category === 'other') continue
      if (this.deps.options?.rememberedOf(record.agentId)[option.id] === option.value) continue
      this.deps.options?.chose(record.agentId, option, option.value, config)
    }
  }

  /** Strips provider-session model entries when recording non-model remembered choices. */
  configForOptionRemember(live: Live, config: readonly ConfigOption[]): ConfigOption[] {
    if (live.record.provider === undefined) return [...config]
    return config.filter((option) => option.category !== 'model')
  }

  /** Syncs `taskPermission` and `permissionPolicy` after a user manually changes a step's mode. */
  private syncTaskModeOverride(live: Live, mode: string): void {
    const updated = explicitTaskPermission({ agentId: live.record.agentId, mode })
    live.taskPermission = updated ? { ...updated } : null
    if (updated) live.record.permissionPolicy = { ...updated }
    else delete live.record.permissionPolicy
    if (harnessOf(live.record.agentId) === 'pi') {
      if (isFullAccessMode(mode)) {
        live.sessionAlwaysAllow = true
        live.record.sessionAlwaysAllow = true
      } else {
        live.sessionAlwaysAllow = false
        delete live.record.sessionAlwaysAllow
      }
    }
    if (live.saved) this.core.save(live)
  }

  /**
   * Returns whether `record.carry` points to a freshly created native session that has never
   * received a prompt yet (fork carry, fresh takeover, or missing-history renewal).
   */
  private isUnpromptedCarry(record: SessionRecord): boolean {
    const carry = record.carry
    if (!carry) return false
    if (carry.entryId.startsWith(FORK_CARRY_PREFIX)) return true
    if (carry.fromTurn !== 1) return false
    const resumedEarlier = Boolean(
      record.acpSessionId &&
      record.earlier?.some(
        (item) => item.agentId === record.agentId && item.acpSessionId === record.acpSessionId,
      ),
    )
    return !resumedEarlier
  }

  /**
   * Returns whether switching approval mode across the Full access boundary on an unprompted
   * Antigravity session (prepared, empty new, forked, or freshly taken-over) should recreate the
   * session via `session/new` rather than calling `session/resume` on an unpersisted id.
   */
  shouldRecreateEmptyAgyMode(
    live: Live,
    connection: AgentConnection,
    option: ConfigOption,
    value: string | boolean,
  ): value is string {
    const unpromptedCarry = this.isUnpromptedCarry(live.record)
    const unprompted = (live.thread.order.length === 0 && !live.record.imported) || unpromptedCarry
    if (
      live.turn !== null ||
      !unprompted ||
      (!unpromptedCarry && (live.setAside ?? []).length > 0) ||
      (!live.prepared && live.thread.session.status !== 'ready') ||
      !live.connection
    ) {
      return false
    }
    if (harnessOf(live.record.agentId) !== 'antigravity') return false
    if (option.category !== 'mode' || typeof value !== 'string') return false
    if (connection.offersFullAccess?.() !== true) return false
    const currentFull = typeof option.value === 'string' && isFullAccessMode(option.value)
    return isFullAccessMode(value) !== currentFull
  }

  /**
   * 在空 Antigravity 会话进出完全访问时，以干净的 `session/new` 替换旧会话，
   * 关闭旧会话并重新应用既有的模型、思考力度等配置项，避免对未落盘会话发起 `session/resume`。
   */
  async recreateEmptyAgyMode(
    live: Live,
    connection: AgentConnection,
    modeOption: ConfigOption,
    targetMode: string,
  ): Promise<ConfigOption[]> {
    const { agentId } = live.record
    const oldAcpSessionId = live.record.acpSessionId
    const beforeConfig = live.thread.session.config
    const wantFull = isFullAccessMode(targetMode)
    const wasPrepared = live.prepared !== null
    const gone = (): boolean =>
      live.closing || (wasPrepared && !live.prepared) || this.core.live.get(live.id) !== live
    const runtime =
      this.deps.agents.runtime(agentId) ?? (await this.deps.agents.ensureReady(agentId))
    const activeConnection = runtime.connection
    if (gone()) return beforeConfig

    this.core.update(live, {
      config: beforeConfig.map((item) =>
        item.id === modeOption.id
          ? { ...item, pending: { value: targetMode, wait: 'restarting' } }
          : item,
      ),
    })

    const cwd = await this.parts.worktrees.cwdOf(live)
    if (gone()) return beforeConfig
    let attach = await this.parts.attach.attachOptions(live.id, live.record, runtime, {
      freshPrefix: true,
    })
    if (wantFull) attach = { ...attach, fullAccess: true }
    if (gone()) {
      attach.providerLaunch?.bridgeLease?.release()
      return beforeConfig
    }

    let setup: OpenedSession
    try {
      setup = await activeConnection.newSession(cwd, attach)
    } catch (error) {
      attach.providerLaunch?.bridgeLease?.release()
      if (!gone()) this.core.update(live, { config: beforeConfig })
      throw error
    }

    if (gone()) {
      attach.providerLaunch?.bridgeLease?.release()
      await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
      return beforeConfig
    }

    // `AcpConnection.newSession` 在 agy 拒绝完全访问参数时会回退为普通会话；
    // 用户显式切入完全访问时必须拒绝该静默回退并保留原会话。
    const openedMode = setup.config.find((item) => item.id === modeOption.id)?.value
    if (wantFull && !(typeof openedMode === 'string' && isFullAccessMode(openedMode))) {
      attach.providerLaunch?.bridgeLease?.release()
      await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
      if (!gone()) this.core.update(live, { config: beforeConfig })
      throw new HostError('agent_error', t('antigravity.fullAccess.enterFailed'))
    }

    if (live.prepared) {
      live.prepared.fullAccess = wantFull
      live.prepared.followNativeMode = false
      this.deps.prepared?.add({ agentId, acpSessionId: setup.sessionId, cwd })
    }
    if (oldAcpSessionId) {
      connection.unregister(oldAcpSessionId, live.target)
    }
    live.record.acpSessionId = setup.sessionId
    delete live.record.folderMoved
    live.startOver = false
    delete live.record.outsideTail
    delete live.record.codexStuckCompactionModel
    live.codexLastCompletedModel = null
    live.scope = newTurnScope()
    this.parts.connection.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
    this.parts.connection.stampConfig(live.record)
    this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
    this.parts.attach.attach(live, activeConnection)
    this.parts.release.attachedOn(live, setup.harnessVersion, false)
    this.core.update(live, { acpSessionId: setup.sessionId })
    if (live.saved) this.core.save(live)

    if (oldAcpSessionId && oldAcpSessionId !== setup.sessionId) {
      await this.parts.create.removeUnlisted(live.id, runtime, oldAcpSessionId)
      if (wasPrepared) {
        this.deps.prepared?.remove(agentId, oldAcpSessionId)
      }
    }

    if (gone()) return beforeConfig

    const restoreValues: Record<string, string | boolean> = {}
    for (const item of beforeConfig) {
      if (item.id === modeOption.id) continue
      restoreValues[item.id] = item.value
    }
    if (!wantFull) {
      restoreValues[modeOption.id] = targetMode
    }

    return this.parts.startOptions.applyStartOptions(live, activeConnection, restoreValues, {
      restore: true,
      remember: false,
      from: setup.config,
      stop: () => gone() || activeConnection.isClosed,
    })
  }

  /** 判断原生子代理会话是否沿 `parentId` 链路隶属于指定父会话（不包含独立 `user` 子会话）。 */
  private subagentBelongsTo(candidate: Live, rootId: string): boolean {
    if (candidate.record.origin !== 'subagent') return false
    let current: SessionRecord | undefined = candidate.record
    const seen = new Set<string>()
    while (current && current.origin === 'subagent' && current.parentId !== null) {
      if (seen.has(current.id)) return false
      seen.add(current.id)
      if (current.parentId === rootId) return true
      current =
        this.core.live.get(current.parentId)?.record ?? this.core.records.get(current.parentId)
    }
    return false
  }

  /** Returns `root` together with all live native subagents belonging to it (excluding user sub-sessions). */
  fullAccessTargets(root: Live): Live[] {
    const targets: Live[] = [root]
    for (const candidate of this.core.live.values()) {
      if (candidate !== root && this.subagentBelongsTo(candidate, root.id)) {
        targets.push(candidate)
      }
    }
    return targets
  }

  /**
   * 返回完全访问可自动放行的普通阻塞式工具权限请求的 `allow_once` 选项；
   * 提问、计划、MCP 表单/链接、非阻塞卡片、回合外请求以及标为 `destructive` 或命中启发式高危判据的
   * 待审批卡片均返回 `null`，留待用户手动确认。
   */
  autoAllowOptionForFullAccess(target: Live, pending: PendingRequest): PermissionOption | null {
    if (
      pending.questions ||
      pending.plan ||
      pending.elicitation ||
      pending.nonBlocking ||
      pending.outsideTurn ||
      pending.heuristicRisky
    ) {
      return null
    }
    const entry = target.thread.byId[pending.toolEntryId]
    if (entry?.kind === 'tool' && entry.question !== undefined) return null
    if (entry?.kind === 'tool' && entry.permission?.risk === 'destructive') return null
    if (this.parts.permissions.isOutsideStepAllowedPaths(target, entry)) return null
    return pending.options.find((o) => o.kind === 'allow_once') ?? null
  }

  /**
   * 判断 Antigravity 会话及其原生子代理是否存在会阻塞完全访问切换的未处理卡片。
   * 回合中进入完全访问会自动放行普通非 `destructive` 工具权限请求，因此仅需用户手动处理的卡片
   * （提问、计划、MCP 表单/链接、Kettu 审批卡、回合外请求及 `destructive` 高危命令卡）会阻塞进入；
   * 退出完全访问时任意阻塞式卡片均不允许切换。
   */
  private hasBlockingPromptForAgyAccessSwitch(root: Live, enteringFullAccess: boolean): boolean {
    const canAutoAllowToolRequests = enteringFullAccess && root.turn !== null && !root.turn.ended
    for (const target of this.fullAccessTargets(root)) {
      this.parts.botTargets.reconcileBotTargetAccess(target)
      const blockingOrigins = Math.max(0, target.origins.size - target.lateCards.size)
      if (
        blockingOrigins > 0 ||
        target.apps.size > 0 ||
        target.setups.size > 0 ||
        target.ask !== null
      ) {
        return true
      }
      for (const pending of target.permissions.values()) {
        if (pending.nonBlocking) continue
        if (
          !canAutoAllowToolRequests ||
          pending.outsideTurn ||
          this.autoAllowOptionForFullAccess(target, pending) === null
        ) {
          return true
        }
      }
      if (
        target.thread.session.status === 'awaiting_permission' &&
        (!canAutoAllowToolRequests || target.permissions.size === 0)
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Returns whether an Antigravity session has active background commands, scheduled jobs, or
   * running subagents that would keep a full-access restart pending indefinitely.
   */
  private hasBlockingBackgroundForAgyAccessSwitch(live: Live): boolean {
    if (this.parts.activity.stillRunning(live) !== null) return true
    if (live.background || live.scheduled > 0) return true
    if (live.thread.session.waitingBackground === true) return true
    if ((live.thread.session.background ?? []).some((task) => task.status === 'running')) {
      return true
    }
    return this.parts.activity.workingSubagents(live).length > 0
  }
}
