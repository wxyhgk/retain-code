// Permission requests from Bot work sessions: answered by the Bot, escalated to the user,
// forwarded, and settled.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import { hasBotMcpToolGrant } from '@shared/bot-grants'
import { resolveBotMcpToolTarget } from '@shared/bot-mcp-grants'
import {
  BOT_TERMINAL_STATUSES,
  botDefaultWorkVisibility,
  type BotRequest,
  type BotWorkPermissionAnswer,
  type BotWorkVisibility,
} from '@shared/bots'
import { KETTU_ALLOW_BOT_MCP_OPTION_ID } from '@shared/permission-modes'
import {
  FROM_EVENT_LABEL_CHARS,
  type FromDevice,
  type FromKettuEvent,
  type FromSession,
  type FromWorkAsk,
  type ThreadEntry,
  type ToolEntry,
} from '@shared/thread'
import { HostError, invalidParams, notFound } from '../../errors'
import { t } from '../../i18n'
import type { BotWorkPermissionReason, BotWorkPermissionSnapshot } from '../../sessions'
import { isReleased } from './approvals'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

export interface TrackedWorkPermission {
  botId: string
  botRequestId: string
  workSessionId: string
  workSessionTitle: string
  targetHostId: string | null
  targetHostName: string
  projectPath: string
  projectName: string
  snapshot: BotWorkPermissionSnapshot
  state: 'handling' | 'escalated'
  /** The chat that handed the work out, which is woken for it and shows its card. */
  chatSessionId: string | null
  /** Where the card was added, which can be the main chat after its own chat was archived. */
  escalatedSessionId: string | null
  escalatedEntryId: string | null
  waitingTitle: string | null
  wakeDispatched: boolean
}

function workPermissionKey(workSessionId: string, requestId: string): string {
  return `${workSessionId}:${requestId}`
}

function defaultWorkWaitingTitle(
  snapshot: BotWorkPermissionSnapshot,
  fallbackTitle: string,
): string {
  const firstQuestion = snapshot.permission.questions?.[0]
  if (firstQuestion?.header?.trim()) return firstQuestion.header.trim().slice(0, 120)
  if (firstQuestion?.question?.trim()) return firstQuestion.question.trim().slice(0, 120)
  if (snapshot.permission.plan !== undefined) return `Review plan · ${fallbackTitle}`.slice(0, 120)
  if (snapshot.permission.elicitation) {
    return `${snapshot.permission.elicitation.server} · ${snapshot.toolTitle}`.slice(0, 120)
  }
  if (snapshot.toolTitle.trim()) return snapshot.toolTitle.trim().slice(0, 120)
  return fallbackTitle.slice(0, 120)
}

/** What a work session's request asks, drawn as an event line in the chat it wakes. */
function workAskEvent(snapshot: BotWorkPermissionSnapshot): FromKettuEvent {
  const { permission } = snapshot
  let ask: FromWorkAsk = 'permission'
  let label = snapshot.toolTitle
  if (permission.questions && permission.questions.length > 0) {
    ask = 'question'
    label = permission.questions[0]!.question
  } else if (permission.plan !== undefined) {
    ask = 'plan'
    label = ''
  } else if (permission.elicitation) {
    ask = 'elicitation'
    label = permission.elicitation.message
  }
  return { kind: 'work_asks', ask, label: label.trim().slice(0, FROM_EVENT_LABEL_CHARS) }
}

function formatWorkPermissionWakeup(tracked: TrackedWorkPermission): string {
  const { snapshot } = tracked
  const { permission } = snapshot
  const lines: string[] = [
    `[Work session request] "${tracked.workSessionTitle}" (sessionId=${tracked.workSessionId}, project=${tracked.projectName}, requestId=${snapshot.requestId}) paused and needs a decision.`,
    `Kind: ${snapshot.reason} | Tool: ${snapshot.toolTitle} (${snapshot.toolKind})`,
  ]
  if (snapshot.locations.length > 0) {
    lines.push(`Locations: ${snapshot.locations.map((loc) => loc.path).join(', ')}`)
  }
  if (permission.questions && permission.questions.length > 0) {
    lines.push('Questions:')
    permission.questions.forEach((q, idx) => {
      const opts = q.options.map((o, i) => `[${i}] ${o.label}`).join(', ')
      lines.push(`  Q${idx} (${q.header}): ${q.question}${opts ? ` — options: ${opts}` : ''}`)
    })
  } else if (permission.plan !== undefined) {
    const preview = permission.plan.markdown.slice(0, 1200)
    lines.push(`Plan:\n${preview}${permission.plan.markdown.length > 1200 ? '\n…' : ''}`)
  } else if (permission.elicitation) {
    lines.push(
      `MCP elicitation from ${permission.elicitation.server} (${permission.elicitation.kind}): ${permission.elicitation.message}`,
    )
  }
  if (permission.options.length > 0) {
    const opts = permission.options.map((o) => `${o.id} (${o.kind}: ${o.name})`).join(', ')
    lines.push(`Options: ${opts}`)
  }
  if (snapshot.requiresUser) {
    lines.push(
      'This request requires explicit user approval (you cannot approve it yourself). ' +
        'Either reject it with answer_work_request if unnecessary, or write one brief sentence explaining why it needs the user and call escalate_work_request(sessionId, requestId, title).',
    )
  } else {
    lines.push(
      'If you can answer confidently based on the goal and your role, call answer_work_request(sessionId, requestId, ...). ' +
        'Otherwise write one brief sentence explaining why it needs the user and call escalate_work_request(sessionId, requestId, title).',
    )
  }
  return lines.join('\n')
}

function remoteToolEntryToSnapshot(
  request: BotRequest,
  entry: ToolEntry,
): BotWorkPermissionSnapshot {
  const permission = entry.permission!
  let reason: BotWorkPermissionReason
  let requiresUser: boolean
  if (permission.questions && permission.questions.length > 0) {
    reason = 'question'
    requiresUser = false
  } else if (permission.plan !== undefined) {
    reason = 'plan'
    requiresUser = false
  } else if (permission.elicitation) {
    reason = 'elicitation'
    requiresUser = true
  } else if (permission.risky || (permission.risk && permission.risk !== 'safe')) {
    reason = 'risky'
    requiresUser = true
  } else {
    reason = 'above_grant'
    requiresUser = true
  }
  return {
    workSessionId: request.sessionId!,
    botId: request.botId,
    requestId: permission.requestId,
    toolEntryId: entry.id,
    toolTitle: entry.title,
    toolKind: entry.toolKind,
    agentId: request.agentId,
    hostId: request.targetHostId,
    hostName: request.targetHostName,
    projectPath: request.projectPath,
    locations: entry.locations,
    ...(entry.rawInput !== undefined ? { rawInput: entry.rawInput } : {}),
    permission,
    reason,
    requiresUser,
  }
}

export class BotWorkPermissions {
  /** Tracked pending permission/question/plan/elicitation requests from Bot work sessions. */
  private readonly workPermissions = new Map<string, TrackedWorkPermission>()
  /** Index of escalated work-session requests by permission requestId for fast answer routing. */
  private readonly escalatedByRequestId = new Map<string, TrackedWorkPermission>()
  /** 正在处理中的工作会话审批请求（按 requestId 索引），防止跨端/主对话与工作会话并发重复提交。 */
  private readonly answeringWorkPermissions = new Map<string, FromDevice | null>()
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
      | 'queries'
      | 'queue'
      | 'records'
      | 'reports'
      | 'restarts'
      | 'targets'
      | 'views'
      | 'workComputer'
    >,
  ) {}

  /** Called when a local or remote Bot work session pauses on a permission, question, plan, or elicitation. */
  async onWorkPermissionRequested(snapshot: BotWorkPermissionSnapshot): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(snapshot.botId)
    if (!bot) return
    const req =
      (snapshot.botRequestId ? this.core.requests.get(snapshot.botRequestId) : undefined) ??
      this.parts.queries.findRequestBySession(snapshot.workSessionId) ??
      [...this.core.requests.values()].find((r) => r.sessionId === snapshot.workSessionId)
    if (!req) return
    if (!req.sessionId) req.sessionId = snapshot.workSessionId
    const key = workPermissionKey(snapshot.workSessionId, snapshot.requestId)
    if (this.workPermissions.has(key)) return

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

    // Auto-approve plain tool permission requests when the work session itself or its owning
    // personal Bot chat is running in Full access mode (questions, plans, and elicitations stay interactive).
    const isPlainToolPermission =
      !snapshot.permission.elicitation &&
      !snapshot.permission.questions &&
      snapshot.permission.plan === undefined
    const ownerChatId = tracked.chatSessionId ?? bot.mainSessionId
    const ownerChatFullAccess =
      ownerChatId !== null &&
      !this.parts.levels.outsideChatOf(bot, ownerChatId) &&
      !this.parts.queue.isRequestFromOutside(req) &&
      this.parts.levels.safeStarterRank(ownerChatId) === 4
    if (isPlainToolPermission && (req.level === 'full' || ownerChatFullAccess)) {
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
          this.deps.log(
            'warn',
            `Could not auto-approve Full access work permission ${snapshot.requestId} for Bot ${bot.id}: ${String(error)}`,
          )
        }
      }
    }

    // Check live Bot MCP tool grants for remote (or uncached) work sessions before waking or escalating.
    const mcpTarget =
      !snapshot.permission.elicitation &&
      !snapshot.permission.questions &&
      snapshot.permission.plan === undefined &&
      snapshot.permission.risk !== 'destructive'
        ? (snapshot.mcpTool ??
          resolveBotMcpToolTarget({
            title: snapshot.toolTitle,
            toolKind: snapshot.toolKind,
            rawInput: snapshot.rawInput,
          }))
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
          this.deps.log(
            'warn',
            `Could not auto-approve granted MCP tool ${mcpTarget.server} · ${mcpTarget.tool} for Bot ${bot.id}: ${String(error)}`,
          )
        }
      }
    }

    this.workPermissions.set(key, tracked)

    const rounds = this.parts.reports.unattendedRoundsOf(bot.id)
    if (
      bot.paused ||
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
      await this.escalateTrackedPermission(tracked)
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
        await this.escalateTrackedPermission(tracked)
        return
      }
      tracked.wakeDispatched = true
      if (chatSessionId === this.core.bots.get(bot.id)?.mainSessionId)
        this.parts.reports.armMainTurn(bot.id)
      this.parts.reports.setUnattendedRounds(bot.id, rounds + 1)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not wake Bot ${bot.id} for work request ${snapshot.requestId}; escalating directly: ${String(error)}`,
      )
      await this.escalateTrackedPermission(tracked)
    } finally {
      releaseOpening?.()
    }
  }

  /** Called by the Bot's `answer_work_request` MCP tool to answer or reject a pending work request. */
  async answerWorkRequestFromBot(params: {
    botId: string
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
        const chatId = tracked.chatSessionId ?? bot?.mainSessionId ?? null
        const botFullAccess =
          bot !== undefined &&
          chatId !== null &&
          !this.parts.levels.outsideChatOf(bot, chatId) &&
          this.parts.levels.safeStarterRank(chatId) === 4
        if (
          !isRejection &&
          tracked.snapshot.requiresUser &&
          !(botFullAccess && !permission.elicitation)
        ) {
          throw new HostError('restricted', t('session.botWork.cannotSelfApprove'))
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

      const result = await this.forwardWorkPermissionAnswer(tracked, params.answer)
      await this.onWorkPermissionSettled(params.workSessionId, params.requestId, result)
      return {
        message: `Answered request ${params.requestId} in work session ${params.workSessionId}.`,
        data: { sessionId: params.workSessionId, requestId: params.requestId },
      }
    } finally {
      this.answeringWorkPermissions.delete(params.requestId)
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
        if (answer.optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID) {
          await this.parts.grants.persistBotMcpGrantFromWorkSnapshot(tracked)
        }
        const result: NonNullable<ToolEntry['permissionResult']> = {
          optionId: answer.optionId,
          kind: opt.kind,
          ...(answer.note ? { note: answer.note } : {}),
          ...(device ? { device } : {}),
        }
        this.parts.approvals.holdAnswer(req.id, {
          requestId,
          answer,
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
    if (
      'optionId' in answer &&
      answer.optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID &&
      tracked.targetHostId !== null
    ) {
      await this.parts.grants.persistBotMcpGrantFromWorkSnapshot(tracked)
    }
    const result = await this.forwardWorkPermissionAnswer(tracked, answer, device)
    await this.onWorkPermissionSettled(tracked.workSessionId, requestId, result)
    return result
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
        throw notFound(t('session.waiting.permission.gone'))
      }
      return await this.answerTrackedPermission(tracked, answer, device)
    } finally {
      this.answeringWorkPermissions.delete(requestId)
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
      this.answeringWorkPermissions.delete(requestId)
    }
  }

  /** Called when a pending permission request in a Bot work session settles. */
  async onWorkPermissionSettled(
    workSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): Promise<void> {
    const key = workPermissionKey(workSessionId, requestId)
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
        if (bot) {
          this.parts.deliveries.syncMainDispatchCard(bot, req)
          this.parts.views.emitRequest(req)
          await this.parts.views.emitBotChanged(bot)
        } else {
          this.parts.views.emitRequest(req)
        }
      }
    })().finally(() => {
      if (this.settlingWorkPermissions.get(key) === run) {
        this.settlingWorkPermissions.delete(key)
      }
    })
    this.settlingWorkPermissions.set(key, run)
    return run
  }

  clearTrackedWorkPermissionsSync(
    workSessionId: string,
    result: 'cancelled' | 'withdrawn',
  ): boolean {
    const matching = [...this.workPermissions.values()].filter(
      (item) => item.workSessionId === workSessionId,
    )
    if (matching.length === 0) return false
    for (const tracked of matching) {
      this.workPermissions.delete(workPermissionKey(workSessionId, tracked.snapshot.requestId))
      if (this.escalatedByRequestId.get(tracked.snapshot.requestId) === tracked) {
        this.escalatedByRequestId.delete(tracked.snapshot.requestId)
      }
      if (tracked.state === 'escalated' && tracked.escalatedSessionId) {
        this.deps.sessions.settleBotWorkRequestEntry?.(
          tracked.escalatedSessionId,
          tracked.snapshot.requestId,
          result,
        )
      }
    }
    return true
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
    if (tracked.state === 'escalated' && tracked.escalatedEntryId) return
    const bot = this.core.bots.get(tracked.botId)
    const req = this.core.requests.get(tracked.botRequestId)
    if (!bot || !req) return
    // The chat that handed the work out shows the card; once archived, the main chat does.
    let mainSessionId = this.parts.chats.openChatOf(bot, tracked.chatSessionId)
      ? tracked.chatSessionId
      : bot.mainSessionId
    if (!mainSessionId) {
      try {
        mainSessionId = await this.parts.mainSession.ensureMainSession(bot.id)
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not create main session while escalating work request ${tracked.snapshot.requestId}: ${String(error)}`,
        )
        mainSessionId = null
      }
    }
    const waitingTitle =
      options?.title?.trim().slice(0, 120) ||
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
      : null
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
      throw new HostError('unavailable', res.message)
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
        if (tracked.workSessionId === workSessionId && !activeIds.has(tracked.snapshot.requestId)) {
          await this.onWorkPermissionSettled(workSessionId, tracked.snapshot.requestId, 'withdrawn')
        }
      }
    } finally {
      this.remoteRequestSyncs.delete(workSessionId)
    }
  }

  dispose(): void {
    this.answeringWorkPermissions.clear()
    this.settlingWorkPermissions.clear()
  }

  /** The permission requests tracked from Bot work sessions, as they are now. */
  tracked(): IterableIterator<TrackedWorkPermission> {
    return this.workPermissions.values()
  }

  /** Cards and wake-ups of an archived chat's work move to the main chat. */
  async moveChatCardsToMain(botId: string, chatSessionId: string): Promise<void> {
    for (const tracked of this.tracked()) {
      if (tracked.botId !== botId) continue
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
