// Permission requests from Bot work sessions: answered by the Bot, escalated to the user,
// forwarded, and settled.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import { hasBotMcpToolGrant, minGrantLevel } from '@shared/bot-grants'
import {
  BOT_TERMINAL_STATUSES,
  botDefaultWorkVisibility,
  type BotRequest,
  type BotWorkPermissionAnswer,
  type BotWorkVisibility,
} from '@shared/bots'
import { KETTU_ALLOW_BOT_MCP_OPTION_ID } from '@shared/permission-modes'
import type { FromDevice, FromSession, ThreadEntry, ToolEntry } from '@shared/thread'
import { HostError, invalidParams, notFound } from '../../errors'
import { t } from '../../i18n'
import type { BotWorkPermissionSnapshot } from '../../sessions'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { isReleased } from '../resume-order'
import type { BotManagerDeps } from '../manager-deps'
import {
  type TrackedWorkPermission,
  workPermissionKey,
  isSafeWithinWorkCeiling,
  isWorkPermissionAlreadySettledError,
  titleMcpToolTarget,
  formatWorkPermissionWakeup,
  workAskEvent,
  defaultWorkWaitingTitle,
} from '../work-permissions'
import { cutText } from '@shared/whole-text'
import { remoteToolEntryToSnapshot } from '../remote-work'

export class BotWorkPermissions {
  /** Tracked pending permission/question/plan/elicitation requests from Bot work sessions. */
  readonly workPermissions = new Map<string, TrackedWorkPermission>()

  /** In-flight `onWorkPermissionRequested` calls keyed by workPermissionKey to prevent double entry across `await this.parts.lifecycle.load()`. */
  private readonly inFlightWorkPermissions = new Map<
    string,
    { workSessionId: string; promise: Promise<void> }
  >()

  /** Bounded LRU set of recently settled work-permission keys so late duplicates never re-enter auto-approval or phantom wakeups. */
  readonly settledWorkPermissions = new Set<string>()
  /** Index of escalated work-session requests by permission requestId for fast answer routing. */
  private readonly escalatedByRequestId = new Map<string, TrackedWorkPermission>()
  /** 正在处理中的工作会话审批请求（按 requestId 索引），防止跨端/主对话与工作会话并发重复提交。 */
  readonly answeringWorkPermissions = new Map<string, FromDevice | null>()

  /**
   * Withdrawals/cancellations observed while an answer RPC is in flight (keyed by
   * `workPermissionKey`), deferred so out-of-order `session_update` or `read_work_requests`
   * signals never overwrite a real decision with `'withdrawn'` yet still settle on RPC failure.
   */
  private readonly deferredWorkPermissionSettlements = new Map<
    string,
    { workSessionId: string; requestId: string; result: 'cancelled' | 'withdrawn' }
  >()
  /** 正在收口落盘中的工作会话权限结算任务（按 workPermissionKey 索引），确保重复调用共享同一次等待。 */
  private readonly settlingWorkPermissions = new Map<string, Promise<void>>()
  /** Prevents overlapping remote `sessions.requests` polls for the same work session. */
  private readonly remoteRequestSyncs = new Set<string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'chats'
      | 'deliveries'
      | 'grants'
      | 'handoffState'
      | 'handoffs'
      | 'levels'
      | 'lifecycle'
      | 'mainSession'
      | 'mainTurns'
      | 'queries'
      | 'queue'
      | 'records'
      | 'reports'
      | 'restarts'
      | 'targets'
      | 'transfer'
      | 'views'
      | 'waits'
      | 'workComputer'
      | 'workStall'
    >,
  ) {}

  /** Called when a local or remote Bot work session pauses on a permission, question, plan, or elicitation. */
  onWorkPermissionRequested(snapshot: BotWorkPermissionSnapshot): Promise<void> {
    const key = workPermissionKey(snapshot.workSessionId, snapshot.requestId)
    if (this.settledWorkPermissions.has(key) || this.workPermissions.has(key)) {
      return Promise.resolve()
    }
    const existing = this.inFlightWorkPermissions.get(key)
    if (existing) return existing.promise

    const run = this.handleWorkPermissionRequested(snapshot, key).finally(() => {
      const current = this.inFlightWorkPermissions.get(key)
      if (current?.promise === run) this.inFlightWorkPermissions.delete(key)
    })
    this.inFlightWorkPermissions.set(key, {
      workSessionId: snapshot.workSessionId,
      promise: run,
    })
    return run
  }

  private async handleWorkPermissionRequested(
    snapshot: BotWorkPermissionSnapshot,
    key: string,
  ): Promise<void> {
    await this.parts.lifecycle.load()
    if (this.settledWorkPermissions.has(key) || this.workPermissions.has(key)) return
    const bot = this.core.bots.get(snapshot.botId)
    if (!bot) return
    const req =
      (snapshot.botRequestId ? this.core.requests.get(snapshot.botRequestId) : undefined) ??
      this.parts.queries.findRequestBySession(snapshot.workSessionId) ??
      [...this.core.requests.values()].find((r) => r.sessionId === snapshot.workSessionId)
    if (!req) return
    if (!req.sessionId) req.sessionId = snapshot.workSessionId

    const tracked: TrackedWorkPermission = {
      botId: bot.id,
      botRequestId: req.id,
      workSessionId: snapshot.workSessionId,
      workSessionTitle: req.title,
      targetHostId: req.targetHostId,
      targetHostName: req.targetHostName,
      projectPath: req.projectPath,
      projectName: req.projectName,
      snapshot: {
        ...snapshot,
        hostId: req.targetHostId,
        hostName: req.targetHostName,
      },
      state: 'handling',
      chatSessionId: this.parts.chats.chatSessionOfRequest(bot, req),
      escalatedSessionId: null,
      escalatedEntryId: null,
      waitingTitle: null,
      wakeDispatched: false,
    }

    // Auto-approve plain tool permission requests only within the work session's declared ceiling:
    // Full access work auto-approves all plain tools, while narrowed work sessions (e.g.
    // mode: "read-only") under a Full access owner chat only auto-approve safe in-grant calls
    // within their ceiling (questions, plans, and elicitations always stay interactive).
    const isPlainToolPermission =
      !snapshot.permission.elicitation &&
      !snapshot.permission.questions &&
      snapshot.permission.plan === undefined
    // A turn of someone who may only ask waits for the owner, in the owner's own work as well.
    const asked = this.parts.transfer.askedTurn(req)
    const workCeiling = minGrantLevel(this.parts.transfer.workPermissionCeiling(req), asked)
    const ownerChatFullAccess =
      asked === null &&
      this.parts.transfer.isOwnerChatFullAccessForWork(bot, req, tracked.chatSessionId)
    const canAutoApproveByPolicy =
      isPlainToolPermission &&
      (workCeiling === 'full' ||
        (ownerChatFullAccess && isSafeWithinWorkCeiling(snapshot, workCeiling)))
    if (canAutoApproveByPolicy) {
      const allowOption =
        snapshot.permission.options.find((o) => o.kind === 'allow_once') ??
        snapshot.permission.options.find((o) => o.kind === 'allow_always')
      if (allowOption) {
        this.workPermissions.set(key, tracked)
        try {
          const result = await this.forwardWorkPermissionAnswer(tracked, {
            optionId: allowOption.id,
          })
          await this.onWorkPermissionSettled(snapshot.workSessionId, snapshot.requestId, result)
          return
        } catch (error) {
          this.workPermissions.delete(key)
          if (isWorkPermissionAlreadySettledError(error)) {
            this.parts.transfer.rememberSettledWorkPermission(key)
            return
          }
          this.deps.log(
            'warn',
            `Could not auto-approve Full access work permission ${snapshot.requestId} for Bot ${bot.id}: ${String(error)}`,
          )
        }
      }
    }

    // Check live Bot MCP tool grants for remote (or uncached) work sessions before waking or escalating.
    const mcpTarget =
      isPlainToolPermission &&
      !snapshot.permission.mustAsk &&
      snapshot.permission.risk !== 'destructive'
        ? (snapshot.mcpTool ?? snapshot.permission.mcpTool ?? titleMcpToolTarget(snapshot))
        : null
    if (mcpTarget && hasBotMcpToolGrant(bot.grants, mcpTarget.server, mcpTarget.tool)) {
      const allowOnce = snapshot.permission.options.find((o) => o.kind === 'allow_once')
      if (allowOnce) {
        this.workPermissions.set(key, tracked)
        try {
          const result = await this.forwardWorkPermissionAnswer(tracked, {
            optionId: allowOnce.id,
          })
          await this.onWorkPermissionSettled(snapshot.workSessionId, snapshot.requestId, result)
          return
        } catch (error) {
          this.workPermissions.delete(key)
          if (isWorkPermissionAlreadySettledError(error)) {
            this.parts.transfer.rememberSettledWorkPermission(key)
            return
          }
          this.deps.log(
            'warn',
            `Could not auto-approve granted MCP tool ${mcpTarget.server} · ${mcpTarget.tool} for Bot ${bot.id}: ${String(error)}`,
          )
        }
      }
    }

    if (this.settledWorkPermissions.has(key)) return
    this.workPermissions.set(key, tracked)
    this.parts.workStall.syncWorkStallMonitor(req)

    const rounds = this.parts.reports.unattendedRounds.get(bot.id) ?? 0
    if (
      bot.paused ||
      // The owner answers a webhook's work in its own session; no chat hears of it.
      req.source.kind === 'webhook' ||
      this.parts.handoffs.isWorkHandoffRequest(req) ||
      (bot.limits.maxUnattendedRounds !== null && rounds >= bot.limits.maxUnattendedRounds)
    ) {
      await this.escalateTrackedPermission(tracked)
      return
    }

    let chatSessionId: string
    let releaseOpening: (() => void) | null = null
    try {
      if (tracked.chatSessionId) {
        chatSessionId = tracked.chatSessionId
        if (this.deps.sessions.holdOpening?.(chatSessionId)) {
          releaseOpening = this.parts.mainSession.makeOpeningRelease(chatSessionId)
        }
      } else {
        const opened = await this.parts.mainSession.ensureMainSessionForSend(bot.id)
        chatSessionId = opened.sessionId
        releaseOpening = opened.release
      }
      tracked.chatSessionId = chatSessionId
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not open main chat for Bot ${bot.id} to handle work request ${snapshot.requestId}: ${String(error)}`,
      )
      if (this.workPermissions.get(key) === tracked) {
        await this.escalateTrackedPermission(tracked)
      }
      return
    }

    if (this.workPermissions.get(key) !== tracked) {
      releaseOpening?.()
      return
    }

    const wakeupText = formatWorkPermissionWakeup(tracked)
    // The chat answers through the permission tools, so the work session gets no turn report.
    const from: FromSession = {
      sessionId: tracked.workSessionId,
      title: tracked.workSessionTitle,
      ...(tracked.targetHostId !== null
        ? { hostId: tracked.targetHostId, hostName: tracked.targetHostName }
        : {}),
      report: false,
      event: workAskEvent(snapshot),
      ...this.parts.levels.outsideMark(this.core.requests.get(tracked.botRequestId)),
    }
    try {
      let delivered = true
      if (this.deps.sessions.deliverReport) {
        const res = await this.deps.sessions.deliverReport(chatSessionId, wakeupText, from)
        if (res === false) delivered = false
      } else {
        await this.deps.sessions.sendMessage(chatSessionId, [{ type: 'text', text: wakeupText }], {
          kettu: true,
          from,
        })
      }
      if (!delivered) {
        if (this.workPermissions.get(key) === tracked) {
          await this.escalateTrackedPermission(tracked)
        }
        return
      }
      tracked.wakeDispatched = true
      if (chatSessionId === this.core.bots.get(bot.id)?.mainSessionId)
        this.parts.mainTurns.arm(chatSessionId)
      this.parts.reports.unattendedRounds.set(bot.id, rounds + 1)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not wake Bot ${bot.id} for work request ${snapshot.requestId}; escalating directly: ${String(error)}`,
      )
      if (this.workPermissions.get(key) === tracked) {
        await this.escalateTrackedPermission(tracked)
      }
    } finally {
      releaseOpening?.()
    }
  }

  /** Called by the Bot's `answer_work_request` MCP tool to answer or reject a pending work request. */
  async answerWorkRequestFromBot(params: {
    botId: string
    /** The session whose turn answers. */
    callerSessionId?: string
    workSessionId: string
    requestId: string
    answer: BotWorkPermissionAnswer
  }): Promise<{ message: string; data?: Record<string, unknown> }> {
    if (this.answeringWorkPermissions.has(params.requestId)) {
      throw notFound(`Pending work request ${params.requestId} was not found for this Bot.`)
    }
    this.answeringWorkPermissions.set(params.requestId, null)
    try {
      await this.parts.lifecycle.load()
      const key = workPermissionKey(params.workSessionId, params.requestId)
      const tracked = this.workPermissions.get(key)
      if (!tracked || tracked.botId !== params.botId) {
        throw notFound(`Pending work request ${params.requestId} was not found for this Bot.`)
      }
      const { permission } = tracked.snapshot
      const { answer } = params
      let forwardedAnswer: BotWorkPermissionAnswer = answer
      let droppedRejectionNote = false
      if ('optionId' in answer) {
        if (answer.optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID) {
          throw new HostError('restricted', t('session.botWork.cannotSelfApprove'))
        }
        const option = permission.options.find((o) => o.id === answer.optionId)
        if (!option) {
          throw invalidParams(
            `${answer.optionId} is not a valid option for request ${params.requestId}.`,
          )
        }
        const isRejection = option.kind === 'reject_once' || option.kind === 'reject_always'
        const bot = this.core.bots.get(params.botId)
        const req = this.core.requests.get(tracked.botRequestId)
        // Whoever may only ask cannot have the Bot approve what they may not do.
        const caller = params.callerSessionId
        if (!isRejection && caller && this.parts.queries.outsideLevelOf(caller) === 'read') {
          throw new HostError('restricted', t('session.botWork.cannotSelfApprove'))
        }
        const canSelfApproveFullAccess =
          bot !== undefined &&
          req !== undefined &&
          this.parts.transfer.askedTurn(req) === null &&
          this.parts.transfer.workPermissionCeiling(req) === 'full' &&
          this.parts.transfer.isOwnerChatFullAccessForWork(bot, req, tracked.chatSessionId) &&
          !permission.elicitation
        if (!isRejection && tracked.snapshot.requiresUser && !canSelfApproveFullAccess) {
          throw new HostError('restricted', t('session.botWork.cannotSelfApprove'))
        }
        if (isRejection && answer.note !== undefined && !option.note) {
          droppedRejectionNote = answer.note.trim().length > 0
          forwardedAnswer = { optionId: answer.optionId }
        }
      } else if ('values' in answer) {
        if (tracked.snapshot.requiresUser) {
          throw new HostError('restricted', t('session.botWork.cannotSelfApprove'))
        }
      } else if ('answers' in answer) {
        if (!permission.questions || permission.questions.length === 0) {
          throw invalidParams(`Request ${params.requestId} asks no questions.`)
        }
      }

      await this.forwardAndSettleWorkPermissionAnswer(tracked, forwardedAnswer)
      return {
        message: droppedRejectionNote
          ? `Rejected request ${params.requestId} in work session ${params.workSessionId} (note omitted because option ${'optionId' in forwardedAnswer ? forwardedAnswer.optionId : ''} takes no note; use send_message if you need to give extra guidance).`
          : `Answered request ${params.requestId} in work session ${params.workSessionId}.`,
        data: { sessionId: params.workSessionId, requestId: params.requestId },
      }
    } finally {
      await this.finishAnsweringWorkPermission(params.requestId)
    }
  }

  /** Called by the Bot's `escalate_work_request` MCP tool to show a work request card in main chat. */
  async escalateWorkRequestFromBot(params: {
    botId: string
    workSessionId: string
    requestId: string
    title?: string
    reason?: string
  }): Promise<{ entryId: string; title: string }> {
    await this.parts.lifecycle.load()
    const key = workPermissionKey(params.workSessionId, params.requestId)
    const tracked = this.workPermissions.get(key)
    if (!tracked || tracked.botId !== params.botId) {
      throw notFound(`Pending work request ${params.requestId} was not found for this Bot.`)
    }
    await this.escalateTrackedPermission(tracked, {
      title: params.title,
      reason: params.reason,
    })
    return {
      entryId: tracked.escalatedEntryId ?? '',
      title:
        tracked.waitingTitle ?? defaultWorkWaitingTitle(tracked.snapshot, tracked.workSessionTitle),
    }
  }

  /** 构造携带抢先处理设备信息的重复审批幂等错误。 */
  private alreadyAnsweredError(device: FromDevice | null): HostError {
    return new HostError('not_found', t('session.waiting.permission.answered'), {
      reason: ALREADY_ANSWERED,
      device,
    })
  }

  /** 统一执行被追踪工作权限的用户审批：维护并发槽位、heldAnswers、转发执行与全端双向消卡。 */
  private async answerTrackedPermission(
    tracked: TrackedWorkPermission,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    const requestId = tracked.snapshot.requestId
    const bot = this.core.bots.get(tracked.botId)
    const req = this.core.requests.get(tracked.botRequestId)
    if (req && isReleased(req)) {
      const existingHeld = this.parts.approvals.heldAnswerOf(req.id)
      if (existingHeld) {
        throw this.alreadyAnsweredError(existingHeld.device ?? null)
      }
      // 审批响应在槽位占满或 Bot 暂停时排队等待槽位；问答回复立即放行，由底层会话生成回答结果。
      if (
        'optionId' in answer &&
        bot &&
        (bot.paused || !this.parts.queue.hasConcurrencySlot(bot))
      ) {
        const opt = tracked.snapshot.permission.options.find((o) => o.id === answer.optionId)
        if (!opt) {
          throw invalidParams(`${answer.optionId} is not an option of request ${requestId}`)
        }
        let heldAnswer: BotWorkPermissionAnswer = answer
        let settledOpt = opt
        if (answer.optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID) {
          const persisted = await this.parts.grants.persistBotMcpGrantFromWorkSnapshot(tracked)
          if (!persisted) {
            const allowOnce = tracked.snapshot.permission.options.find(
              (o) => o.kind === 'allow_once',
            )
            if (allowOnce) {
              heldAnswer = { optionId: allowOnce.id }
              settledOpt = allowOnce
            }
          }
        }
        const result: NonNullable<ToolEntry['permissionResult']> = {
          optionId: settledOpt.id,
          kind: settledOpt.kind,
          ...(answer.note && settledOpt.note ? { note: answer.note } : {}),
          ...(device ? { device } : {}),
        }
        this.parts.approvals.heldAnswers.set(req.id, {
          requestId,
          answer: heldAnswer,
          ...(device ? { device } : {}),
        })
        if (tracked.state === 'escalated' && tracked.escalatedSessionId) {
          this.deps.sessions.settleBotWorkRequestEntry?.(
            tracked.escalatedSessionId,
            requestId,
            result,
          )
        }
        if (req.status !== 'queued') await this.parts.restarts.queueAgain(bot, req)
        return result
      }
      delete req.releasedAt
      req.status = 'waiting_user'
      req.waitingUserSince = this.core.now()
      req.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      this.parts.views.emitRequest(req)
    }
    let effectiveAnswer: BotWorkPermissionAnswer = answer
    if ('optionId' in answer && answer.optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID) {
      // Persist the Bot-level MCP grant on the Home Host BEFORE forwarding so both local and
      // remote work settlements always observe the saved grant in `this.core.bots` and `bot.json`.
      const persisted = await this.parts.grants.persistBotMcpGrantFromWorkSnapshot(tracked)
      if (!persisted) {
        const allowOnce = tracked.snapshot.permission.options.find((o) => o.kind === 'allow_once')
        if (allowOnce) effectiveAnswer = { optionId: allowOnce.id }
      }
    }
    return this.forwardAndSettleWorkPermissionAnswer(tracked, effectiveAnswer, device)
  }

  /** Forwards a user's answer from an escalated `bot_work_request` card in main chat back to its work session. */
  async answerEscalatedWorkRequest(
    chatSessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    if (this.answeringWorkPermissions.has(requestId)) {
      throw this.alreadyAnsweredError(this.answeringWorkPermissions.get(requestId) ?? null)
    }
    this.answeringWorkPermissions.set(requestId, device ?? null)
    try {
      await this.parts.lifecycle.load()
      const tracked = this.escalatedByRequestId.get(requestId)
      const bot = tracked ? this.core.bots.get(tracked.botId) : undefined
      if (!tracked || !bot || tracked.escalatedSessionId !== chatSessionId) {
        const held = this.parts.approvals.findHeldAnswerByRequestId(requestId)
        if (held) throw this.alreadyAnsweredError(held.device ?? null)
        // Nobody waits for it any more, so its card must not stay with buttons that do nothing.
        this.deps.sessions.settleBotWorkRequestEntry?.(chatSessionId, requestId, 'withdrawn')
        throw notFound(t('session.waiting.permission.gone'))
      }
      return await this.answerTrackedPermission(tracked, answer, device)
    } finally {
      await this.finishAnsweringWorkPermission(requestId)
    }
  }

  /**
   * 受理用户直接从 `bot_work` 工作会话内发出的权限审批响应，与主对话上报卡共享同一份幂等锁、
   * 并发槽位保护与双向消卡链路。若本机未追踪该请求，返回 `null` 交由会话层兜底处理。
   */
  async answerWorkPermissionFromUser(
    workSessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']> | null> {
    if (this.answeringWorkPermissions.has(requestId)) {
      throw this.alreadyAnsweredError(this.answeringWorkPermissions.get(requestId) ?? null)
    }
    this.answeringWorkPermissions.set(requestId, device ?? null)
    try {
      await this.parts.lifecycle.load()
      const tracked = this.workPermissions.get(workPermissionKey(workSessionId, requestId))
      if (!tracked) {
        const held = this.parts.approvals.findHeldAnswerByRequestId(requestId)
        if (held) throw this.alreadyAnsweredError(held.device ?? null)
        return null
      }
      return await this.answerTrackedPermission(tracked, answer, device)
    } finally {
      await this.finishAnsweringWorkPermission(requestId)
    }
  }

  /** Called when a pending permission request in a Bot work session settles. */
  async onWorkPermissionSettled(
    workSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): Promise<void> {
    const key = workPermissionKey(workSessionId, requestId)
    this.deferredWorkPermissionSettlements.delete(key)
    this.parts.transfer.rememberSettledWorkPermission(key)
    const inFlight = this.settlingWorkPermissions.get(key)
    if (inFlight) return inFlight
    const tracked = this.workPermissions.get(key)
    if (!tracked) return
    const run = (async () => {
      this.workPermissions.delete(key)
      if (this.escalatedByRequestId.get(requestId) === tracked) {
        this.escalatedByRequestId.delete(requestId)
      }
      const bot = this.core.bots.get(tracked.botId)
      if (tracked.state === 'escalated' && tracked.escalatedSessionId) {
        this.deps.sessions.settleBotWorkRequestEntry?.(
          tracked.escalatedSessionId,
          requestId,
          result,
        )
      }
      const req = this.core.requests.get(tracked.botRequestId)
      if (!req) return
      const nextEscalated = [...this.workPermissions.values()].find(
        (item) => item.workSessionId === workSessionId && item.state === 'escalated',
      )
      let changed = false
      if (nextEscalated) {
        if (req.waitingTitle !== nextEscalated.waitingTitle) {
          req.waitingTitle = nextEscalated.waitingTitle
          changed = true
        }
        if (req.escalatedEntryId !== nextEscalated.escalatedEntryId) {
          req.escalatedEntryId = nextEscalated.escalatedEntryId
          req.escalatedSessionId = nextEscalated.escalatedSessionId
          changed = true
        }
      } else {
        if (req.waitingTitle) {
          req.waitingTitle = null
          changed = true
        }
        if (req.escalatedEntryId) {
          req.escalatedEntryId = null
          req.escalatedSessionId = null
          changed = true
        }
        if (
          (req.status === 'waiting_user' || req.status === 'approval_timeout') &&
          !BOT_TERMINAL_STATUSES.has(req.status)
        ) {
          delete req.releasedAt
          req.status = 'running'
          changed = true
        }
      }
      if (changed) {
        req.updatedAt = this.core.now()
        await this.parts.records.persistRequests()
        const latestBot = this.core.bots.get(tracked.botId) ?? bot
        if (latestBot) {
          this.parts.deliveries.syncMainDispatchCard(latestBot, req)
          this.parts.views.emitRequest(req)
          await this.parts.views.emitBotChanged(latestBot)
        } else {
          this.parts.views.emitRequest(req)
        }
      } else {
        this.parts.workStall.syncWorkStallMonitor(req)
      }
    })().finally(() => {
      if (this.settlingWorkPermissions.get(key) === run) {
        this.settlingWorkPermissions.delete(key)
      }
    })
    this.settlingWorkPermissions.set(key, run)
    return run
  }

  private recordDeferredWorkPermissionSettlement(
    workSessionId: string,
    requestId: string,
    result: 'cancelled' | 'withdrawn',
  ): void {
    const key = workPermissionKey(workSessionId, requestId)
    const existing = this.deferredWorkPermissionSettlements.get(key)
    if (existing?.result === 'cancelled') return
    this.deferredWorkPermissionSettlements.set(key, { workSessionId, requestId, result })
  }

  private async reconcileDeferredWorkPermission(requestId: string): Promise<void> {
    for (const [key, deferred] of [...this.deferredWorkPermissionSettlements.entries()]) {
      if (deferred.requestId !== requestId) continue
      this.deferredWorkPermissionSettlements.delete(key)
      if (!this.workPermissions.has(key)) continue
      await this.onWorkPermissionSettled(
        deferred.workSessionId,
        deferred.requestId,
        deferred.result,
      )
    }
  }

  async finishAnsweringWorkPermission(requestId: string): Promise<void> {
    try {
      await this.reconcileDeferredWorkPermission(requestId)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not reconcile deferred work permission ${requestId}: ${String(error)}`,
      )
    } finally {
      this.answeringWorkPermissions.delete(requestId)
    }
  }

  async forwardAndSettleWorkPermissionAnswer(
    tracked: TrackedWorkPermission,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    const requestId = tracked.snapshot.requestId
    let result: NonNullable<ToolEntry['permissionResult']>
    try {
      result = await this.forwardWorkPermissionAnswer(tracked, answer, device)
    } catch (error) {
      if (isWorkPermissionAlreadySettledError(error)) {
        const key = workPermissionKey(tracked.workSessionId, requestId)
        const deferred = this.deferredWorkPermissionSettlements.get(key)
        this.deferredWorkPermissionSettlements.delete(key)
        await this.onWorkPermissionSettled(
          tracked.workSessionId,
          requestId,
          deferred?.result ?? 'withdrawn',
        )
      }
      throw error
    }
    await this.onWorkPermissionSettled(tracked.workSessionId, requestId, result)
    return result
  }

  firstEscalatedWorkPermission(workSessionId: string): TrackedWorkPermission | undefined {
    for (const item of this.workPermissions.values()) {
      if (item.workSessionId === workSessionId && item.state === 'escalated') return item
    }
    return undefined
  }

  hasAnsweringWorkPermission(workSessionId: string | null): boolean {
    if (!workSessionId) return false
    for (const item of this.workPermissions.values()) {
      if (
        item.workSessionId === workSessionId &&
        this.answeringWorkPermissions.has(item.snapshot.requestId)
      ) {
        return true
      }
    }
    return false
  }

  clearTrackedWorkPermissionsSync(
    workSessionId: string,
    result: 'cancelled' | 'withdrawn',
  ): boolean {
    const matching = [...this.workPermissions.values()].filter(
      (item) => item.workSessionId === workSessionId,
    )
    if (matching.length === 0) return false
    let cleared = false
    for (const tracked of matching) {
      const requestId = tracked.snapshot.requestId
      if (this.answeringWorkPermissions.has(requestId)) {
        this.recordDeferredWorkPermissionSettlement(workSessionId, requestId, result)
        continue
      }
      cleared = true
      const key = workPermissionKey(workSessionId, requestId)
      this.deferredWorkPermissionSettlements.delete(key)
      this.parts.transfer.rememberSettledWorkPermission(key)
      this.workPermissions.delete(key)
      if (this.escalatedByRequestId.get(requestId) === tracked) {
        this.escalatedByRequestId.delete(requestId)
      }
      if (tracked.state === 'escalated' && tracked.escalatedSessionId) {
        this.deps.sessions.settleBotWorkRequestEntry?.(
          tracked.escalatedSessionId,
          requestId,
          result,
        )
      }
    }
    return cleared
  }

  async settleAllWorkPermissions(
    workSessionId: string,
    result: 'cancelled' | 'withdrawn',
  ): Promise<void> {
    const matching = [...this.workPermissions.values()].filter(
      (item) => item.workSessionId === workSessionId,
    )
    for (const item of matching) {
      await this.onWorkPermissionSettled(workSessionId, item.snapshot.requestId, result)
    }
  }

  hasHandlingWorkPermission(workSessionId: string | null): boolean {
    if (!workSessionId) return false
    for (const item of this.workPermissions.values()) {
      if (item.workSessionId === workSessionId && item.state === 'handling') return true
    }
    for (const pending of this.inFlightWorkPermissions.values()) {
      if (pending.workSessionId === workSessionId) return true
    }
    return false
  }

  hasEscalatedWorkPermission(workSessionId: string | null): boolean {
    if (!workSessionId) return false
    for (const item of this.workPermissions.values()) {
      if (item.workSessionId === workSessionId && item.state === 'escalated') return true
    }
    for (const item of this.parts.workComputer.asking()) {
      if (item.workSessionId === workSessionId) return true
    }
    return false
  }

  /** Returns the default work-session visibility configured for a Bot (`bot_private` unless opted in). */
  defaultWorkVisibility(botId: string): BotWorkVisibility {
    return botDefaultWorkVisibility(this.core.bots.get(botId))
  }

  /** Keeps the Bot ledger's `visibility` field in sync when a work session toggles visibility in place. */
  onWorkVisibilityChanged(sessionId: string, visibility: BotWorkVisibility): void {
    const req = this.parts.queries.findLatestRequestForSession(null, sessionId)
    if (!req || req.visibility === visibility) return
    req.visibility = visibility
    req.updatedAt = this.core.now()
    void this.parts.records.persistRequests()
    this.parts.views.emitRequest(req)
  }

  async escalateTrackedPermission(
    tracked: TrackedWorkPermission,
    options?: { title?: string; reason?: string },
  ): Promise<void> {
    const key = workPermissionKey(tracked.workSessionId, tracked.snapshot.requestId)
    if (this.workPermissions.get(key) !== tracked) return
    if (tracked.state === 'escalated' && tracked.escalatedEntryId) return
    const bot = this.core.bots.get(tracked.botId)
    const req = this.core.requests.get(tracked.botRequestId)
    if (!bot || !req) return
    // The chat that handed the work out shows the card; once archived, the main chat does. A
    // webhook's work shows it in its own session alone.
    const inWork = req.source.kind === 'webhook'
    let mainSessionId = inWork
      ? null
      : this.parts.chats.openChatOf(bot, tracked.chatSessionId)
        ? tracked.chatSessionId
        : bot.mainSessionId
    if (!mainSessionId && !inWork) {
      try {
        mainSessionId = await this.parts.mainSession.ensureMainSession(bot.id)
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not create main session while escalating work request ${tracked.snapshot.requestId}: ${String(error)}`,
        )
        mainSessionId = null
      }
      if (this.workPermissions.get(key) !== tracked) return
    }
    const waitingTitle =
      cutText(options?.title?.trim() ?? '', 120) ||
      defaultWorkWaitingTitle(tracked.snapshot, tracked.workSessionTitle)
    const entryId = mainSessionId
      ? ((await this.deps.sessions.addBotWorkRequestEntry?.(mainSessionId, {
          kind: 'bot_work_request',
          workSessionId: tracked.workSessionId,
          workSessionTitle: tracked.workSessionTitle,
          workAgentId: tracked.snapshot.agentId,
          workHostId: tracked.targetHostId,
          workHostName: tracked.targetHostName,
          toolTitle: tracked.snapshot.toolTitle,
          toolKind: tracked.snapshot.toolKind,
          locations: tracked.snapshot.locations,
          ...(tracked.snapshot.rawInput !== undefined
            ? { rawInput: tracked.snapshot.rawInput }
            : {}),
          permission: tracked.snapshot.permission,
          permissionResult: null,
          ...(options?.reason ? { reason: options.reason } : {}),
        })) ?? null)
      : inWork
        ? tracked.snapshot.requestId
        : null
    if (this.workPermissions.get(key) !== tracked) {
      if (mainSessionId && entryId) {
        this.deps.sessions.settleBotWorkRequestEntry?.(
          mainSessionId,
          tracked.snapshot.requestId,
          'withdrawn',
        )
      }
      return
    }
    tracked.state = 'escalated'
    tracked.escalatedSessionId = mainSessionId
    tracked.escalatedEntryId = entryId
    tracked.waitingTitle = waitingTitle
    this.escalatedByRequestId.set(tracked.snapshot.requestId, tracked)

    const prevStatus = req.status
    req.status = 'waiting_user'
    req.waitingTitle = waitingTitle
    req.escalatedEntryId = entryId
    req.escalatedSessionId = mainSessionId
    req.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, req)
    this.parts.views.emitRequest(req)
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
    if (prevStatus !== 'waiting_user') {
      void this.core.channels.notifyWaitingApproval(req)
      if (inWork) {
        const name = req.source.channelTitle ?? req.title
        const opens = this.parts.chats.noticeSessionOf(bot, req)
        this.parts.waits.notifyBot(
          bot,
          'waiting',
          t('bot.webhook.waitingTitle', { name }),
          waitingTitle,
          opens,
        )
      }
    }
    if (prevStatus !== req.status) {
      await this.parts.handoffState.reconcileHandoffsForRequest(req, { allowSettle: false })
    }
  }

  async forwardWorkPermissionAnswer(
    tracked: TrackedWorkPermission,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    if (tracked.targetHostId === null) {
      if (!this.deps.sessions.respondWorkPermission) {
        throw new HostError('unavailable', 'Work session permission forwarding is unavailable.')
      }
      return this.deps.sessions.respondWorkPermission(
        tracked.workSessionId,
        tracked.snapshot.requestId,
        answer,
        device,
      )
    }
    const res = await this.parts.targets.callRemote({
      kind: 'respond_permission',
      hostId: tracked.targetHostId,
      sessionId: tracked.workSessionId,
      requestId: tracked.snapshot.requestId,
      answer,
    })
    if (!res.ok) {
      throw new HostError(res.code === 'not_found' ? 'not_found' : 'unavailable', res.message)
    }
    if (res.data && typeof res.data === 'object' && 'permissionResult' in res.data) {
      return (res.data as { permissionResult: NonNullable<ToolEntry['permissionResult']> })
        .permissionResult
    }
    if ('optionId' in answer) {
      const opt = tracked.snapshot.permission.options.find((o) => o.id === answer.optionId)
      return {
        optionId: answer.optionId,
        kind: opt?.kind ?? 'allow_once',
        ...(answer.note ? { note: answer.note } : {}),
        ...(device ? { device } : {}),
      }
    }
    return 'cancelled'
  }

  /** Polls a remote work session's waiting requests and routes them into the Bot permission pipeline. */
  async syncRemoteWorkPermissions(request: BotRequest): Promise<void> {
    if (!request.sessionId || request.targetHostId === null) return
    const workSessionId = request.sessionId
    if (this.remoteRequestSyncs.has(workSessionId)) return
    this.remoteRequestSyncs.add(workSessionId)
    try {
      const res = await this.parts.targets.callRemote({
        kind: 'read_work_requests',
        hostId: request.targetHostId,
        sessionId: workSessionId,
      })
      if (!res.ok || !Array.isArray(res.data)) {
        if (!res.ok) {
          this.deps.log(
            'warn',
            `Could not read remote work requests for ${request.id} on ${request.targetHostName} (${res.code}): ${res.message}`,
          )
        }
        // Older remote host or transient read failure: surface waiting_user directly so work never stalls silently.
        if (request.status === 'running') {
          request.status = 'waiting_user'
          request.updatedAt = this.core.now()
          await this.parts.records.persistRequests()
          const bot = this.core.bots.get(request.botId)
          if (bot) {
            this.parts.deliveries.syncMainDispatchCard(bot, request)
            this.parts.views.emitRequest(request)
            await this.parts.views.emitBotChanged(bot)
            void this.core.channels.notifyWaitingApproval(request)
          }
        }
        return
      }
      const entries = res.data as ThreadEntry[]
      const activeIds = new Set<string>()
      for (const entry of entries) {
        if (entry.kind !== 'tool' || !entry.permission) continue
        activeIds.add(entry.permission.requestId)
        const snapshot = remoteToolEntryToSnapshot(request, entry)
        await this.onWorkPermissionRequested(snapshot)
      }
      for (const tracked of [...this.workPermissions.values()]) {
        if (tracked.workSessionId !== workSessionId) continue
        const requestId = tracked.snapshot.requestId
        if (activeIds.has(requestId)) continue
        if (this.answeringWorkPermissions.has(requestId)) {
          this.recordDeferredWorkPermissionSettlement(workSessionId, requestId, 'withdrawn')
          continue
        }
        await this.onWorkPermissionSettled(workSessionId, requestId, 'withdrawn')
      }
    } finally {
      this.remoteRequestSyncs.delete(workSessionId)
    }
  }

  dispose(): void {
    this.answeringWorkPermissions.clear()
    this.deferredWorkPermissionSettlements.clear()
    this.settlingWorkPermissions.clear()
    this.inFlightWorkPermissions.clear()
    this.settledWorkPermissions.clear()
  }

  /** The permission requests tracked from Bot work sessions, as they are now. */
  tracked(): IterableIterator<TrackedWorkPermission> {
    return this.workPermissions.values()
  }

  /** Cards and wake-ups of an archived chat's work move to the main chat. */
  async moveChatCardsToMain(botId: string, chatSessionId: string): Promise<void> {
    for (const tracked of this.tracked()) {
      if (tracked.botId !== botId) continue
      if (this.answeringWorkPermissions.has(tracked.snapshot.requestId)) continue
      if (tracked.state === 'escalated' && tracked.escalatedSessionId === chatSessionId) {
        this.deps.sessions.settleBotWorkRequestEntry?.(
          chatSessionId,
          tracked.snapshot.requestId,
          'withdrawn',
        )
        if (this.escalatedByRequestId.get(tracked.snapshot.requestId) === tracked) {
          this.escalatedByRequestId.delete(tracked.snapshot.requestId)
        }
        tracked.state = 'handling'
        tracked.escalatedEntryId = null
        tracked.escalatedSessionId = null
        tracked.chatSessionId = null
        await this.escalateTrackedPermission(tracked, {
          ...(tracked.waitingTitle ? { title: tracked.waitingTitle } : {}),
        })
      } else if (tracked.state === 'handling' && tracked.chatSessionId === chatSessionId) {
        tracked.chatSessionId = null
        await this.escalateTrackedPermission(tracked)
      }
    }
  }
}
