// Turns: the prompt and what it used, the messages steered into a running turn, and cancellation
// with its timings.

import {
  type ContentBlock,
  methods,
  type PromptResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import type { TokenTotals } from '@shared/thread'
import {
  AgentRequestError,
  type ModelTokens,
  type PromptBlock,
  type PromptResult,
  type SessionTarget,
} from '../../connection'
import { base64Size, fileBaseName } from '../../turns/replayed-content'
import { addTokenTotals, isStopReason, sanitizeModelRetryError } from '../../session-updates'
import { parseAntigravityAcpUsage } from '../../vendor-usage/antigravity'
import { compactsAgy, sentCompact } from '../agy-compact'
import { isAgyPoisonedModelError } from '../agy-model'
import {
  AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT,
  AgyNotFoundRetryState,
  isAgyTransientNotFound,
} from '../agy-not-found-retry'
import { plansAgy } from '../agy-plan'
import { addModels, type ChainAnswer, PromptChain, steersAgy } from '../agy-steering'
import { chunkTokens, gooseCallUsage, mapModelUsage, mapTokenTotals } from '../mapper'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** Whether a user prompt is a standalone `/usage` slash command for `agy acp`. */
function isAgyUsagePrompt(prompt: readonly PromptBlock[]): boolean {
  if (prompt.length !== 1 || prompt[0]?.type !== 'text') return false
  return /^\/usage(?:\s|$)/i.test(prompt[0].text.trim())
}

/** 单个会话取消链路的关键时间点（单调时钟毫秒），用于定位取消卡顿阶段。 */
export interface AcpCancelTrace {
  startedAt: number
  notifiedAt: number | null
  responseAt: number | null
}

/** Per-prompt cancellation guard covering all async preparation before `session/prompt` is dispatched. */
export interface PendingPrompt {
  cancelled: boolean
  settled: boolean
  waitingConfig: boolean
  cancelledWhileWaitingConfig: boolean
  cancelTrace: AcpCancelTrace | null
  cancel(trace?: AcpCancelTrace | null): void
  reject(error: unknown): void
}

function elapsedMs(start: number, end: number): number {
  return Math.max(0, Math.round(end - start))
}

/** Kettu's prompt blocks as ACP content blocks. */
function contentBlocks(prompt: readonly PromptBlock[], agy = false): ContentBlock[] {
  return prompt.map((block): ContentBlock => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text }
      case 'image':
        return {
          type: 'image',
          mimeType: block.mimeType,
          data: block.data,
          ...(block.uri !== undefined ? { uri: block.uri } : {}),
        }
      case 'audio':
        return {
          type: 'audio',
          mimeType: block.mimeType,
          data: block.data,
        }
      case 'resource_link':
        return {
          type: 'resource_link',
          uri: block.uri,
          name: block.name,
          ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
          ...(block.size !== undefined ? { size: block.size } : {}),
        }
      case 'resource':
        if ('text' in block.resource) {
          return {
            type: 'resource',
            resource: {
              uri: block.resource.uri,
              mimeType: block.resource.mimeType,
              text: block.resource.text,
            },
          }
        }
        // Downgrade binary blob resources (e.g. PDF/video) to resource links for agy so
        // OpenAI-wire-protocol models do not reject inline data and poison the session history.
        if (agy && block.resource.uri !== '') {
          return {
            type: 'resource_link',
            uri: block.resource.uri,
            name: fileBaseName(block.resource.uri),
            ...(block.resource.mimeType ? { mimeType: block.resource.mimeType } : {}),
            size: base64Size(block.resource.blob),
          }
        }
        return {
          type: 'resource',
          resource: {
            uri: block.resource.uri,
            mimeType: block.resource.mimeType,
            blob: block.resource.blob,
          },
        }
    }
  })
}

export class AcpTurns {
  /** The prompts of each agy turn running, for an agy that takes a message into one. */
  private readonly chains = new Map<string, PromptChain>()
  /** The tokens of the model calls of each prompt in flight, as its message chunks carried them. */
  private readonly chunkUsage = new Map<string, TokenTotals>()
  /** goose's model calls of each prompt in flight, from its own notifications, by message id. */
  private readonly gooseCalls = new Map<string, { tokens: TokenTotals | null; ids: Set<string> }>()
  /** 当前会话进行中的取消耗时追踪记录（按 sessionId 索引），供退出 prompt 时输出结构化日志。 */
  readonly cancelTraces = new Map<string, AcpCancelTrace>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      | 'access'
      | 'agyModels'
      | 'commands'
      | 'config'
      | 'hidden'
      | 'metrics'
      | 'plans'
      | 'replies'
      | 'stores'
      | 'subagents'
      | 'updates'
      | 'usage'
      | 'waits'
    >,
  ) {}

  /** Adds a model call's tokens that a chunk of a turn in flight carries, never a replayed one's. */
  countChunk(sessionId: string, update: SessionUpdate, target?: SessionTarget): void {
    if (!this.core.prompting.has(sessionId) || target?.context().replaying) return
    const tokens = chunkTokens(update)
    if (!tokens) return
    this.chunkUsage.set(sessionId, addTokenTotals(this.chunkUsage.get(sessionId) ?? null, tokens))
    this.parts.metrics.onStepTokens(sessionId, tokens)
  }

  /** Adds a model call of a goose turn in flight, each message once, never a replayed one's. */
  countGooseCall(params: unknown): void {
    const sessionId = (params as { sessionId?: unknown } | null | undefined)?.sessionId
    if (typeof sessionId !== 'string' || !this.core.prompting.has(sessionId)) return
    if (this.core.targets.get(sessionId)?.context().replaying) return
    const call = gooseCallUsage(params)
    if (!call) return
    const turn = this.gooseCalls.get(sessionId) ?? { tokens: null, ids: new Set<string>() }
    if (call.messageId !== null) {
      if (turn.ids.has(call.messageId)) return
      turn.ids.add(call.messageId)
    }
    const tokens = mapTokenTotals(call.usage)
    if (tokens) {
      turn.tokens = addTokenTotals(turn.tokens, tokens)
      this.parts.metrics.onStepTokens(sessionId, tokens)
    }
    this.gooseCalls.set(sessionId, turn)
  }

  async prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    // Prompted, it would stay in the agent's history after its removal.
    if (this.parts.hidden.isUnprompted(sessionId)) {
      throw new Error(`${this.deps.hooks.name ?? 'The agent'}'s hidden sessions are never prompted`)
    }
    if (this.core.isClosed) {
      throw new AgentRequestError('closed', 'The agent connection closed')
    }
    this.parts.hidden.markPrompted(sessionId)
    const { pending, settled, finish } = this.parts.stores.beginPendingPrompt(sessionId)
    const cancelledBeforePrompt = (): PromptResult => {
      finish()
      this.logCancelTiming(
        sessionId,
        {
          stopReason: 'cancelled',
          failed: false,
          pendingSwitch: false,
          ...(pending.cancelledWhileWaitingConfig ? { cancelledWhileWaitingConfig: true } : {}),
        },
        pending.cancelTrace,
      )
      return { stopReason: 'cancelled', tokens: null, models: [] }
    }
    const runPrePrompt = async (): Promise<'ready' | 'cancelled'> => {
      pending.waitingConfig = true
      const configReady = await this.parts.config.waitForPendingConfig(sessionId, pending, settled)
      if (!configReady || pending.cancelled) return 'cancelled'
      pending.waitingConfig = false
      if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      await this.parts.agyModels.ensureAgyModelBeforePrompt(sessionId, () => pending.settled)
      if (pending.cancelled) return 'cancelled'
      if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      if (this.core.codebuddy && this.parts.config.codebuddyUnsyncedModels.has(sessionId)) {
        pending.waitingConfig = true
        const synced = await this.parts.config.ensureCodebuddyModelBeforePrompt(
          sessionId,
          pending,
          settled,
        )
        if (!synced || pending.cancelled) return 'cancelled'
        pending.waitingConfig = false
      }
      if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      await this.parts.metrics.preparePrompt(sessionId, () => pending.settled)
      if (pending.cancelled) return 'cancelled'
      if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      if (
        this.parts.config.configQueues.has(sessionId) ||
        this.parts.access.agyAccess.get(sessionId)?.restarting
      ) {
        pending.waitingConfig = true
        const configReadyAfterMetrics = await this.parts.config.waitForPendingConfig(
          sessionId,
          pending,
          settled,
        )
        if (!configReadyAfterMetrics || pending.cancelled) return 'cancelled'
        pending.waitingConfig = false
        if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
        await this.parts.metrics.preparePrompt(sessionId, () => pending.settled)
        if (pending.cancelled) return 'cancelled'
        if (this.core.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      }
      return 'ready'
    }
    try {
      const prep = runPrePrompt()
      // Avoid unhandled rejections if cancellation or connection close settles before in-flight prep fails.
      prep.catch(() => {})
      const outcome = await Promise.race([prep, settled])
      if (outcome !== 'ready' || pending.cancelled) {
        return cancelledBeforePrompt()
      }
    } catch (error) {
      finish()
      if (pending.cancelled) {
        return cancelledBeforePrompt()
      }
      throw error
    }
    // Hand off synchronously to `this.core.prompting` and `this.sendPrompt` with no await gap so
    // `cancel()` always sees either `pendingPrompts` or `prompting`.
    finish()
    if (pending.cancelled) {
      return cancelledBeforePrompt()
    }
    if (this.core.isClosed) {
      throw new AgentRequestError('closed', 'The agent connection closed')
    }
    this.cancelTraces.delete(sessionId)
    const planning =
      this.core.agy && plansAgy(this.core.version) && this.core.targets.has(sessionId)
    if (planning) {
      this.parts.plans.startPlanTurn(sessionId)
    }
    if (this.core.agy) {
      this.parts.replies.dropTurnNotice(sessionId)
      const state = this.parts.replies.agySuggestionOf(sessionId)
      state.systemMessageStripper.reset()
      state.stripper.reset()
      state.messageId = null
      state.pendingMarker = null
      state.hadReplyText = false
      const isCompact = sentCompact(prompt)
      state.isCompact = isCompact
      if (isCompact) this.parts.replies.notePendingCompact(sessionId)
      else this.parts.replies.takePendingCompact(sessionId)
      if (this.parts.usage.acpUsageSupported() && isAgyUsagePrompt(prompt)) {
        this.parts.usage.startCapture(sessionId)
      } else {
        this.parts.usage.stopCapture(sessionId)
      }
    }
    const promptToken = Symbol('prompt')
    this.core.prompting.set(sessionId, promptToken)
    this.parts.subagents.onPromptStart(sessionId)
    const agyRetry = this.core.agy
      ? new AgyNotFoundRetryState(
          this.deps.hooks.agyNotFoundRetryDelaysMs,
          this.deps.hooks.agyNotFoundMaxRetriesPerTurn,
        )
      : null
    if (agyRetry) this.parts.replies.trackNotFoundRetry(sessionId, agyRetry)
    this.parts.waits.onPromptStart(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
    this.parts.metrics.acpMetrics?.onPromptStart(sessionId)
    let answer: ChainAnswer | null = null
    let markerSuggestion: PromptResult['markerSuggestion']
    let chunked: TokenTotals | null = null
    let called: TokenTotals | null = null
    let failed = false
    let ranCompact = false
    let capturedUsageText: string | null = null
    let pendingSwitch = false
    let totalTokens: TokenTotals | null = null
    let totalModels: ModelTokens[] = []
    let nextPrompt: readonly PromptBlock[] = prompt
    const resetForAgyRetry = (): void => {
      this.parts.replies.dropTurnNotice(sessionId)
      const state = this.parts.replies.agySuggestionOf(sessionId)
      state.systemMessageStripper.reset()
      state.stripper.reset()
      state.messageId = null
      state.pendingMarker = null
    }
    try {
      this.parts.metrics.onPromptStart(sessionId)
      for (;;) {
        let attempt: ChainAnswer
        try {
          const sent = this.sendPrompt(sessionId, nextPrompt)
          if (this.core.agy && steersAgy(this.core.version)) {
            const chain = new PromptChain(sent)
            this.chains.set(sessionId, chain)
            try {
              attempt = await chain.settle()
            } finally {
              if (this.chains.get(sessionId) === chain) this.chains.delete(sessionId)
            }
          } else {
            const response = await sent
            attempt = {
              response,
              tokens: mapTokenTotals(response.usage),
              models: mapModelUsage(response._meta),
            }
          }
          const activeCancel = this.cancelTraces.get(sessionId)
          if (activeCancel && activeCancel.responseAt === null) {
            activeCancel.responseAt = performance.now()
          }
        } catch (attemptError) {
          const activeCancel = this.cancelTraces.get(sessionId)
          if (activeCancel && activeCancel.responseAt === null) {
            activeCancel.responseAt = performance.now()
          }
          const currentPrompt = this.core.prompting.get(sessionId) === promptToken
          if (
            this.core.agy &&
            agyRetry &&
            currentPrompt &&
            !this.core.isClosed &&
            attemptError instanceof Error &&
            isAgyTransientNotFound(attemptError.message)
          ) {
            const delay = agyRetry.nextDelayMs()
            if (delay !== null) {
              this.deps.hooks.log(
                'warn',
                `agy session ${sessionId}: transient 404 (${attemptError.message}), retrying in ${delay}ms`,
              )
              const observedAt = Date.now()
              this.core.deliverModelRetry(sessionId, {
                kind: 'modelRetry',
                attempt: agyRetry.attempts,
                maxAttempts: agyRetry.maxConsecutive,
                error: sanitizeModelRetryError(attemptError.message),
                nextRetryAt: observedAt + delay,
                observedAt,
              })
              this.parts.waits.onAgySteered(sessionId)
              const proceed = await agyRetry.wait(delay)
              if (!proceed) {
                if (agyRetry.cancelled) {
                  answer = {
                    response: { stopReason: 'cancelled' },
                    tokens: totalTokens,
                    models: totalModels,
                  }
                  break
                }
                throw attemptError
              }
              if (this.core.isClosed || this.core.prompting.get(sessionId) !== promptToken) {
                throw attemptError
              }
              resetForAgyRetry()
              nextPrompt = [{ type: 'text', text: AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT }]
              continue
            }
          }
          throw attemptError
        }
        if (attempt.tokens) totalTokens = addTokenTotals(totalTokens, attempt.tokens)
        if (attempt.models.length > 0) totalModels = addModels(totalModels, attempt.models)
        const resolvedStop = isStopReason(attempt.response.stopReason)
          ? attempt.response.stopReason
          : 'end_turn'
        const currentPrompt = this.core.prompting.get(sessionId) === promptToken
        const trailingNotice =
          this.core.agy && currentPrompt
            ? (this.parts.replies.turnNoticeOf(sessionId) ?? null)
            : null
        if (currentPrompt) this.parts.replies.dropTurnNotice(sessionId)
        if (resolvedStop === 'end_turn' && trailingNotice) {
          if (agyRetry && !this.core.isClosed && isAgyTransientNotFound(trailingNotice.message)) {
            const delay = agyRetry.nextDelayMs()
            if (delay !== null) {
              this.deps.hooks.log(
                'warn',
                `agy session ${sessionId}: transient 404 (${trailingNotice.message}), retrying in ${delay}ms`,
              )
              const observedAt = Date.now()
              this.core.deliverModelRetry(sessionId, {
                kind: 'modelRetry',
                attempt: agyRetry.attempts,
                maxAttempts: agyRetry.maxConsecutive,
                error: sanitizeModelRetryError(trailingNotice.message),
                nextRetryAt: observedAt + delay,
                observedAt,
              })
              this.parts.waits.onAgySteered(sessionId)
              const proceed = await agyRetry.wait(delay)
              if (!proceed) {
                if (agyRetry.cancelled) {
                  answer = {
                    response: { ...attempt.response, stopReason: 'cancelled' },
                    tokens: totalTokens,
                    models: totalModels,
                  }
                  break
                }
                throw new AgentRequestError(
                  'agent_error',
                  trailingNotice.message,
                  null,
                  undefined,
                  trailingNotice.id ?? undefined,
                )
              }
              if (this.core.isClosed || this.core.prompting.get(sessionId) !== promptToken) {
                throw new AgentRequestError(
                  'agent_error',
                  trailingNotice.message,
                  null,
                  undefined,
                  trailingNotice.id ?? undefined,
                )
              }
              resetForAgyRetry()
              nextPrompt = [{ type: 'text', text: AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT }]
              continue
            }
          }
          this.parts.replies.finishAgySuggestion(
            sessionId,
            this.core.targets.get(sessionId),
            'abort',
          )
          throw new AgentRequestError(
            'agent_error',
            trailingNotice.message,
            null,
            undefined,
            trailingNotice.id ?? undefined,
          )
        }
        answer = { response: attempt.response, tokens: totalTokens, models: totalModels }
        if (currentPrompt) {
          if (resolvedStop === 'end_turn') {
            markerSuggestion = this.parts.replies.finishAgySuggestion(
              sessionId,
              this.core.targets.get(sessionId),
              'end',
            )
          } else {
            this.parts.replies.finishAgySuggestion(
              sessionId,
              this.core.targets.get(sessionId),
              'abort',
            )
          }
        }
        break
      }
    } catch (error) {
      failed = true
      if (this.core.agy && isAgyPoisonedModelError(error)) {
        this.parts.agyModels.markAgyPoisoned(sessionId)
      }
      if (this.core.prompting.get(sessionId) === promptToken) {
        this.parts.replies.finishAgySuggestion(sessionId, this.core.targets.get(sessionId), 'abort')
      }
      throw error
    } finally {
      if (this.core.prompting.get(sessionId) === promptToken) {
        ranCompact = this.parts.replies.takePendingCompact(sessionId)
        const usageChunks = this.parts.usage.takeCapture(sessionId)
        if (usageChunks && usageChunks.length > 0) capturedUsageText = usageChunks.join('')
        this.parts.replies.dropTurnNotice(sessionId)
        this.parts.replies.endNotFoundRetry(sessionId)
        this.parts.replies.clearAgyCleanResume(sessionId)
        this.core.prompting.delete(sessionId)
        const aborted = failed || answer?.response.stopReason === 'cancelled'
        this.parts.waits.onPromptEnd(sessionId, aborted)
        chunked = this.chunkUsage.get(sessionId) ?? null
        this.chunkUsage.delete(sessionId)
        called = this.gooseCalls.get(sessionId)?.tokens ?? null
        this.gooseCalls.delete(sessionId)
        this.parts.commands.carryCommands(sessionId, aborted)
        this.parts.subagents.onPromptEnd(sessionId)
        // 同步占位后异步执行挂起的完全访问切换，避免重启进程阻塞 prompt() 退出与 cancel 收敛。
        pendingSwitch = this.parts.access.triggerSwitchPending(sessionId, { aborted })
        if (failed) {
          this.parts.metrics.acpMetrics?.onPromptEnd(sessionId, 'error', null)
          this.logCancelTiming(sessionId, {
            stopReason: null,
            failed: true,
            pendingSwitch,
          })
        }
      }
    }
    const { response, tokens, models } = answer!
    const result: PromptResult = {
      stopReason: isStopReason(response.stopReason) ? response.stopReason : 'end_turn',
      // What the response reports wins, so a call is never counted from both; goose's response
      // holds only its latest call, so the sum of its calls wins there.
      tokens: (this.core.goose ? called : null) ?? tokens ?? (models.length === 0 ? chunked : null),
      models,
      ...(markerSuggestion ? { markerSuggestion } : {}),
    }
    this.parts.metrics.onPromptEnd(sessionId, result.stopReason, result.tokens)
    if (planning && result.stopReason === 'end_turn') await this.parts.plans.showPlan(sessionId)
    if (this.core.agy && result.stopReason === 'end_turn' && compactsAgy(this.core.version)) {
      if (ranCompact) this.parts.replies.showCompaction(sessionId)
    }
    if (this.core.agy && result.stopReason === 'end_turn' && capturedUsageText) {
      const observedAt = Date.now()
      const parsed = parseAntigravityAcpUsage(capturedUsageText, observedAt)
      if (parsed) {
        if (parsed.usage.balances.length > 0) {
          this.deps.hooks.balances?.(parsed.usage.balances)
        }
        if (parsed.usage.limits.length > 0) {
          this.deps.hooks.limitsObserved?.(parsed.usage.limits, observedAt)
        } else if (parsed.adminManaged) {
          this.deps.hooks.limitsAdminManaged?.(observedAt)
        }
        const target = this.core.targets.get(sessionId)
        if (parsed.context && target) {
          target.apply(
            this.parts.access.withAccess(
              sessionId,
              this.parts.updates.map(
                sessionId,
                {
                  sessionUpdate: 'usage_update',
                  used: parsed.context.used,
                  size: parsed.context.size,
                },
                target.context(),
              ),
            ),
          )
        }
      }
    }
    this.logCancelTiming(sessionId, {
      stopReason: result.stopReason,
      failed: false,
      pendingSwitch,
    })
    return result
  }

  sendPrompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResponse> {
    return this.core.call(() =>
      this.core.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: contentBlocks(prompt, this.core.agy),
      }),
    )
  }

  /**
   * `_session/steering`: sends a message into the running turn. With `promptRequired`, an agent
   * with no turn running answers so instead of starting one, and the message stays Kettu's.
   */
  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
  ): Promise<'injected' | 'promptRequired'> {
    if (this.core.agy && steersAgy(this.core.version)) {
      // agy takes the message as a prompt of its own, which ends the one before it.
      const chain = this.chains.get(sessionId)
      if (!chain) return 'promptRequired'
      this.parts.replies.flushAgySuggestionBoundary(
        sessionId,
        this.core.targets.get(sessionId),
        false,
      )
      const before = this.parts.waits.agyGenerationOf(sessionId)
      const outcome = await chain.steer(() => this.sendPrompt(sessionId, prompt))
      if (outcome === 'injected') {
        const isCompact = sentCompact(prompt)
        this.parts.replies.dropTurnNotice(sessionId)
        this.parts.replies.notFoundRetryProgressed(sessionId)
        this.parts.waits.onAgySteered(sessionId, before, { compact: isCompact })
        this.parts.waits.onStreamActivity(sessionId)
        const state = this.parts.replies.peekAgySuggestion(sessionId)
        if (isCompact) {
          this.parts.replies.notePendingCompact(sessionId)
          if (state) state.isCompact = true
        } else {
          if (this.parts.replies.takePendingCompact(sessionId) && compactsAgy(this.core.version)) {
            this.parts.replies.showCompaction(sessionId)
          }
          if (state) state.isCompact = false
        }
      }
      return outcome
    }
    const before = this.parts.waits.ompGenerationOf(sessionId)
    const response = await this.core.call(() =>
      this.core.connection.agent.request<{ outcome?: unknown }>('_session/steering', {
        sessionId,
        prompt: contentBlocks(prompt, this.core.agy),
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      }),
    )
    if (response?.outcome === 'injected') {
      this.parts.waits.onOmpSteered(sessionId, before)
      return response.outcome
    }
    if (response?.outcome === 'promptRequired') {
      return response.outcome
    }
    throw new AgentRequestError(
      'agent_error',
      `Unexpected steering outcome ${JSON.stringify(response?.outcome)}`,
    )
  }

  /** 输出 ACP 取消链路的关键阶段耗时打点（cancel 下发、ACP 响应、prompt 退出与收尾耗时）。 */
  private logCancelTiming(
    sessionId: string,
    outcome: {
      stopReason: PromptResult['stopReason'] | null
      failed: boolean
      pendingSwitch: boolean
      cancelledWhileWaitingConfig?: boolean
    },
    traceOverride?: AcpCancelTrace | null,
  ): void {
    const trace = traceOverride !== undefined ? traceOverride : this.cancelTraces.get(sessionId)
    if (!trace) return
    if (traceOverride === undefined) {
      this.cancelTraces.delete(sessionId)
    }
    const exitAt = performance.now()
    const cancelNotifyMs =
      trace.notifiedAt !== null ? elapsedMs(trace.startedAt, trace.notifiedAt) : null
    const acpResponseMs =
      trace.responseAt !== null ? elapsedMs(trace.startedAt, trace.responseAt) : null
    const promptExitMs = elapsedMs(trace.startedAt, exitAt)
    const postResponseMs = trace.responseAt !== null ? elapsedMs(trace.responseAt, exitAt) : null
    this.deps.hooks.log('info', 'acp cancel timing', {
      sessionId,
      cancelNotifyMs,
      acpResponseMs,
      promptExitMs,
      postResponseMs,
      stopReason: outcome.stopReason,
      failed: outcome.failed,
      pendingSwitch: outcome.pendingSwitch,
      ...(outcome.cancelledWhileWaitingConfig ? { cancelledWhileWaitingConfig: true } : {}),
    })
  }

  async cancel(sessionId: string): Promise<void> {
    this.parts.plans.clearAgyPlanTimer(sessionId)
    const collector = this.parts.hidden.collectorOf(sessionId)
    if (collector) collector.cancelled = true
    const startedAt = performance.now()
    if (this.core.agy) {
      this.parts.replies.takePendingCompact(sessionId)
      this.parts.replies.cancelNotFoundRetry(sessionId)
      this.parts.replies.finishAgySuggestion(sessionId, this.core.targets.get(sessionId), 'abort')
    }
    const isPrompting = this.core.prompting.has(sessionId)
    // 若当前没有已发出的 prompt，仅存在前置准备中的待发送 prompt，直接取消等待而不向后端提前发无效 cancel。
    if (!isPrompting && this.parts.config.pendingPrompts.has(sessionId)) {
      const doneAt = performance.now()
      this.parts.config.cancelPendingPrompts(sessionId, {
        startedAt,
        notifiedAt: doneAt,
        responseAt: doneAt,
      })
      this.cancelTraces.delete(sessionId)
      return
    }
    if (this.parts.config.pendingPrompts.has(sessionId)) {
      const doneAt = performance.now()
      this.parts.config.cancelPendingPrompts(sessionId, {
        startedAt,
        notifiedAt: doneAt,
        responseAt: doneAt,
      })
    }
    const trace: AcpCancelTrace = {
      startedAt,
      notifiedAt: null,
      responseAt: null,
    }
    if (isPrompting) {
      this.cancelTraces.set(sessionId, trace)
    }
    await this.core.call(() =>
      this.core.connection.agent.notify(methods.agent.session.cancel, { sessionId }),
    )
    trace.notifiedAt = performance.now()
  }

  /** Forgets the cancel a session Kettu let go of was timing. */
  dropCancelTrace(sessionId: string): void {
    this.cancelTraces.delete(sessionId)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.cancelTraces.delete(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
  }

  close(): void {
    this.cancelTraces.clear()
  }
}
