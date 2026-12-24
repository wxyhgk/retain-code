import { isOutsideStepAllowedPaths as checkOutsideStepAllowedPaths } from '../routines/scope'
// An agent's permission requests: answered by the rules of a Bot, routine or workflow step, refused
// by a plugin, or asked of the user and settled here. When a turn or a session ends, everything
// that waits in it ends here too, each card by the part that asked.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import { scopeOfLevel } from '@shared/bot-grants'
import { resolveBotMcpToolTarget } from '@shared/bot-mcp-grants'
import {
  effectiveModeOf,
  effectiveTaskPermissionLevel,
  KETTU_ALLOW_BOT_MCP_OPTION_ID,
  KETTU_ALLOW_SESSION_OPTION_ID,
  resolveSessionAlwaysAllowAction,
} from '@shared/permission-modes'
import type { PermissionRelay } from '@shared/plugin-channels'
import type { PermissionScope } from '@shared/routines'
import {
  harnessOf,
  type FormValues,
  type FromDevice,
  type PermissionOption,
  type QuestionAnswer,
  type SessionStatus,
  type ToolEntry,
  type UserContent,
  type ThreadEntry,
  type QuestionEnd,
  type Patch,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { agentError } from '../agents'
import {
  allowOnceOption,
  liveQuickOptions,
  permissionDiffCounts,
  requestText,
} from '../turns/attention'
import { hasSettledAnswersPayload } from '../turns/carried-context'
import { riskyRequest } from '../turns/command-safety'
import type { PermissionAnswer, PermissionRequest } from '../connection'
import { answeredFields, checkedValues } from '../turns/elicitation'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { planRevision, reachesApprovedPlan, type PlanRevision } from '../turns/plan-revision'
import { requestFacts } from '../plugin-runtime/hooks'
import { questionsResult } from '../turns/question-answers'
import { resolvedScopeAnswer, withinResolvedScope } from '../routines/scope'
import { isRanked, modeRank } from '../turns/started-mode'
import type { PendingSessionRequest } from '../workflow/engine'
import type { BotWorkPermissionReason, BotWorkPermissionSnapshot, SessionManagerDeps } from './deps'
import type { Live, PendingRequest } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { ANSWERS_KEPT, STEP_SCOPE } from './constants'
import { canSend } from './agent-tasks'
import { workDir } from './worktree-records'
import type { SessionRecord } from '../storage'
import { isPersistentHarnessAlwaysOption } from './config-values'
import { endOfAborted, questionEndChange, endOfAll } from './question-ends'

export class SessionPermissions {
  private requestCounter = 0
  // A notification outlives the host that asked, so its answer must not fit the next run's ids.
  private readonly requestPrefix = `p${randomUUID().slice(0, 8)}-`

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'botChatCeiling'
      | 'botHasMcpToolGrant'
      | 'botMainServingHandoff'
      | 'botReadRoots'
      | 'botWorkPermissionRequested'
      | 'botWorkPermissionSettled'
      | 'botWorkRequestAnswered'
      | 'botWriteRoots'
      | 'diagnostics'
      | 'events'
      | 'grantBotMcpTool'
      | 'hostId'
      | 'platform'
      | 'routine'
      | 'settings'
      | 'task'
      | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'asks'
      | 'botAccess'
      | 'botEntries'
      | 'botSessions'
      | 'botTargets'
      | 'cards'
      | 'checkpoints'
      | 'compact'
      | 'computer'
      | 'config'
      | 'decisions'
      | 'decisionsUnit'
      | 'effects'
      | 'interSession'
      | 'outsideTurns'
      | 'pluginRequests'
      | 'prompts'
      | 'queue'
      | 'release'
      | 'replays'
      | 'reports'
      | 'sideChat'
      | 'ssh'
      | 'startOptions'
      | 'switching'
      | 'toolSessions'
      | 'waits'
      | 'worktrees'
    >,
  ) {}

  /** Returns snapshots of all currently pending permission requests in a local Bot work session. */
  pendingWorkPermissions(sessionId: string): BotWorkPermissionSnapshot[] {
    const live = this.core.live.get(sessionId)
    if (!live || live.record.origin !== 'bot_work' || !live.record.bot) return []
    const out: BotWorkPermissionSnapshot[] = []
    for (const [requestId, pending] of live.permissions) {
      const entry = live.thread.byId[pending.toolEntryId]
      if (entry?.kind !== 'tool' || !entry.permission) continue
      const mcpTool = pending.botMcpAllow
        ? { server: pending.botMcpAllow.server, tool: pending.botMcpAllow.tool }
        : undefined
      const snapshot = this.buildBotWorkPermissionSnapshot(
        live,
        requestId,
        entry,
        entry.permission,
        mcpTool,
      )
      if (snapshot) out.push(snapshot)
    }
    return out
  }

  /** Whether a standalone full-access routine currently permits outside reads/searches. */
  private routineAllowsOutsideReads(live: Live): boolean {
    return (
      this.parts.sideChat.routineRunActive(live) &&
      !live.record.bot &&
      live.record.permissionPolicy?.level === 'full-access'
    )
  }

  /** Extra readable and writable roots configured for a routine or Bot session. */
  private scopeExtraRoots(live: Live): { readRoots: string[]; writeRoots: string[] } {
    const bot = live.record.bot
    const readRoots = bot
      ? (this.deps.botReadRoots?.(bot.botId, live.id) ?? [])
      : live.routineReadRoots
    const writeRoots = bot ? (this.deps.botWriteRoots?.(bot.botId, live.id) ?? []) : []
    return { readRoots: [...new Set(readRoots)], writeRoots: [...new Set(writeRoots)] }
  }

  /** The `allow_once` option the run's scope allows, or null when the request waits. */
  private routineAnswer(
    live: Live,
    scope: PermissionScope,
    request: PermissionRequest,
  ): string | null {
    // A plan, user question and an MCP server's request are the user's to answer, whatever the scope.
    if (request.plan !== undefined || request.elicitation || request.questions) return null
    const entry = live.thread.byId[request.toolEntryId]
    if (entry?.kind !== 'tool') return null
    if (live.record.origin === 'bot_work' && request.risk === 'destructive') {
      return null
    }
    const { readRoots, writeRoots } = this.scopeExtraRoots(live)
    const allowOutsideReads = this.routineAllowsOutsideReads(live)
    return resolvedScopeAnswer(
      scope,
      workDir(live.record),
      {
        toolKind: entry.toolKind,
        locations: entry.locations.map((location) => location.path),
        options: request.options,
      },
      this.deps.platform,
      readRoots,
      {
        ...(allowOutsideReads ? { allowOutsideReads: true } : {}),
        ...(writeRoots.length > 0 ? { writeRoots } : {}),
      },
    )
  }

  /** Classifies a pending Bot work session request and whether the Bot is forbidden to self-approve it. */
  private buildBotWorkPermissionSnapshot(
    live: Live,
    requestId: string,
    tool: ToolEntry | undefined,
    permission: NonNullable<ToolEntry['permission']>,
    mcpTool?: { server: string; tool: string } | null,
  ): BotWorkPermissionSnapshot | null {
    const bot = live.record.bot
    if (!bot) return null
    const toolKind = tool?.toolKind ?? 'other'
    const locations = tool?.locations ?? []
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
      const policyLevel = live.record.permissionPolicy?.level ?? null
      const effectiveScope =
        live.routineScope ??
        (policyLevel !== null
          ? scopeOfLevel(
              policyLevel === 'full-access' || policyLevel === 'auto'
                ? 'commands'
                : policyLevel === 'accept-edits'
                  ? 'write'
                  : 'read',
            )
          : null)
      const { readRoots, writeRoots } = this.scopeExtraRoots(live)
      const scopeOptions = writeRoots.length > 0 ? { writeRoots } : undefined
      const inGrant =
        effectiveScope !== null &&
        withinResolvedScope(
          effectiveScope,
          workDir(live.record),
          { toolKind, locations: locations.map((loc) => loc.path) },
          this.deps.platform,
          readRoots,
          scopeOptions,
        )
      if (!inGrant) {
        const outsidePath =
          locations.length > 0 &&
          effectiveScope !== null &&
          withinResolvedScope(
            { ...effectiveScope, level: 'commands', web: true },
            workDir(live.record),
            { toolKind, locations: locations.map((loc) => loc.path) },
            this.deps.platform,
            readRoots,
            scopeOptions,
          ) === false
        reason = outsidePath ? 'outside_scope' : 'above_grant'
        requiresUser = true
      } else {
        reason = 'other'
        requiresUser = false
      }
    }
    return {
      workSessionId: live.id,
      botId: bot.botId,
      ...(bot.requestId ? { botRequestId: bot.requestId } : {}),
      requestId,
      toolEntryId: tool?.id ?? '',
      toolTitle: tool?.title ?? t('attention.permission'),
      toolKind,
      agentId: live.record.agentId,
      hostId: this.deps.hostId ?? null,
      hostName: null,
      projectPath: live.record.projectPath,
      locations,
      ...(tool?.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
      permission,
      reason,
      requiresUser,
      ...(mcpTool ? { mcpTool } : {}),
    }
  }

  /**
   * Resolves the automatic `allow_once` answer for a workflow step (or policy-governed unranked
   * sub/remote session) according to its unified `WorkflowPermissionMode`:
   * - `full-access`: auto-approves all plain tool requests across every harness.
   * - `auto`: auto-approves non-risky in-workspace edits, commands and web fetches only when the
   *   harness is unranked or clamped below rank 3; native rank-3 harnesses keep their own boundary.
   * - `accept-edits`: auto-approves non-risky in-workspace reads/edits only when the harness is
   *   unranked or clamped below rank 2; never auto-approves shell commands.
   * - `ask`: never auto-approves; always prompts the user.
   * - `null` (legacy task without a policy): falls back to non-risky in-workspace `STEP_SCOPE`.
   */
  private stepAnswer(live: Live, request: PermissionRequest): string | null {
    if (
      request.plan !== undefined ||
      request.elicitation ||
      request.questions ||
      request.nonBlocking
    ) {
      return null
    }
    const entry = live.thread.byId[request.toolEntryId]
    if (entry?.kind === 'tool' && entry.question !== undefined) return null
    const policy = live.taskPermission ?? live.record.permissionPolicy ?? null
    const level = effectiveTaskPermissionLevel({
      agentId: live.record.agentId,
      config: live.thread.session.config,
      policy,
    })
    if (level === 'full-access') {
      return request.options.find((option) => option.kind === 'allow_once')?.id ?? null
    }
    if (level === 'ask') return null
    if (entry?.kind !== 'tool') return null
    const heuristicRisky = riskyRequest(entry.toolKind, entry.rawInput, request.shell)
    if (request.risk === 'destructive' || request.risk === 'risky' || heuristicRisky) {
      return null
    }
    const harness = harnessOf(live.record.agentId)
    const liveEffective = effectiveModeOf(live.record.agentId, live.thread.session.config)
    const liveRank =
      isRanked(harness) && liveEffective && !liveEffective.planning
        ? modeRank(harness, liveEffective.value)
        : null
    if (level === 'auto') {
      if (liveRank !== null && liveRank >= 3) return null
      return resolvedScopeAnswer(
        { level: 'commands', web: true },
        workDir(live.record),
        {
          toolKind: entry.toolKind,
          locations: entry.locations.map((location) => location.path),
          options: request.options,
        },
        this.deps.platform,
      )
    }
    if (level === 'accept-edits') {
      if (liveRank !== null && liveRank >= 2) return null
      return resolvedScopeAnswer(
        { level: 'edit', web: false },
        workDir(live.record),
        {
          toolKind: entry.toolKind,
          locations: entry.locations.map((location) => location.path),
          options: request.options,
        },
        this.deps.platform,
      )
    }
    if (live.record.origin !== 'task' || !this.deps.task?.current?.working(live.id)) {
      return null
    }
    return resolvedScopeAnswer(
      STEP_SCOPE,
      workDir(live.record),
      {
        toolKind: entry.toolKind,
        locations: entry.locations.map((location) => location.path),
        options: request.options,
      },
      this.deps.platform,
    )
  }

  requestPermission(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    this.parts.effects.applyOutput(live, request.output)
    if (live.turn && !live.turn.ended) this.parts.waits.noteTurnStreamActivity(live.turn)
    // The user already stopped this turn or closed the session: the request is moot.
    if (live.closing || live.turn?.cancelRequested) return Promise.resolve('cancelled')
    if (request.pluginChecked || !this.parts.pluginRequests.listening(live)) {
      return this.askPermission(live, request, signal)
    }
    return this.parts.pluginRequests
      .check(live, request, signal)
      .then((denied) => denied ?? this.askPermission(live, request, signal))
  }

  /**
   * A plan's revision counts the plans back to the last one approved, which may lie before what the
   * window holds: they are read from the store, and the card is corrected if it counted wrong.
   */
  private async recountPlan(
    live: Live,
    toolEntryId: string,
    requestId: string,
    shown: PlanRevision,
  ): Promise<void> {
    const stored = await this.deps.threads?.byKind(live.id, 'tool').catch(() => null)
    if (!stored || this.core.live.get(live.id) !== live || !live.permissions.has(requestId)) return
    const order = [...live.thread.order]
    const byId = { ...live.thread.byId }
    for (const { pos, entry } of stored.entries) {
      if (entry.kind !== 'tool' || entry.planVersion === undefined) continue
      if (entry.id in byId || live.positions.get(entry.id) !== pos) continue
      byId[entry.id] = entry
      order.push(entry.id)
    }
    order.sort((a, b) => (live.positions.get(a) ?? 0) - (live.positions.get(b) ?? 0))
    const counted = planRevision({ ...live.thread, order, byId }, toolEntryId)
    const asked = live.thread.byId[toolEntryId]
    if (asked?.kind !== 'tool' || !asked.permission?.plan) return
    if (counted.version === shown.version && counted.previous === shown.previous) return
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: toolEntryId,
        changes: {
          planVersion: counted.version,
          permission: {
            ...asked.permission,
            plan: { ...asked.permission.plan, previous: counted.previous },
          },
        },
      },
    ])
  }

  /** Effective workflow `allowed_paths` on `live`, inheriting from parent for native subagents. */
  effectiveStepAllowedPaths(live: Live): readonly string[] | undefined {
    if (live.stepAllowedPaths && live.stepAllowedPaths.length > 0) return live.stepAllowedPaths
    if (live.record.origin !== 'subagent') return undefined
    let current: SessionRecord | undefined = live.record
    const seen = new Set<string>()
    while (current && current.origin === 'subagent' && current.parentId !== null) {
      if (seen.has(current.id)) return undefined
      seen.add(current.id)
      const parentLive = this.core.live.get(current.parentId)
      if (parentLive?.stepAllowedPaths && parentLive.stepAllowedPaths.length > 0) {
        return parentLive.stepAllowedPaths
      }
      const parentRecord: SessionRecord | undefined =
        parentLive?.record ?? this.core.records.get(current.parentId)
      if (parentRecord?.stepAllowedPaths && parentRecord.stepAllowedPaths.length > 0) {
        return parentRecord.stepAllowedPaths
      }
      current = parentRecord
    }
    return undefined
  }

  /** Whether a workflow step's `allowed_paths` constraint blocks auto-approving this tool write. */
  isOutsideStepAllowedPaths(live: Live, entry: ThreadEntry | undefined): boolean {
    const allowed = this.effectiveStepAllowedPaths(live)
    if (!allowed || allowed.length === 0) return false
    // Fail closed when the tool entry is missing or unclassifiable under an active allowlist.
    if (entry?.kind !== 'tool') return true
    return checkOutsideStepAllowedPaths({
      allowedPaths: allowed,
      projectPath: workDir(live.record),
      toolKind: entry.toolKind,
      locations: entry.locations,
      platform: this.deps.platform,
    })
  }

  /**
   * Returns a plain-text fallback reason when `live` is currently running a non-interactive or
   * unattended turn where no human user is present to answer an interactive question card.
   *
   * Interactive owner sessions (`user`, personal `bot_main` main and sibling chats, and
   * owner-typed turns in a channel chat), standalone user `routine` sessions, `bot_work` sessions
   * (which route questions through BotManager for Bot answering or escalation), and workflow
   * `task` sessions return `null`.
   */
  private unattendedQuestionReason(live: Live): string | null {
    if (this.parts.reports.autoFixSessions.has(live.id)) {
      return 'Interactive question cards are unavailable in headless AutoFix sessions; proceed autonomously or explain what is needed in plain text.'
    }
    if (live.channelTurn) {
      return 'Interactive question cards are unavailable for external channel messages; ask your clarifying questions directly in plain text in your reply.'
    }
    if (
      this.parts.sideChat.routineRunActive(live) &&
      live.record.bot !== undefined &&
      !live.userTurn
    ) {
      return 'Interactive question cards are unavailable during unattended Bot routine runs; proceed autonomously or include any questions in your plain-text report.'
    }
    if (live.record.origin === 'bot_main') {
      if (this.deps.botMainServingHandoff?.(live.id) === true) {
        return 'Interactive question cards are unavailable while answering a hand-off; include any questions in plain text in your reply.'
      }
      if (live.turn !== null && !live.userTurn) {
        return 'Interactive question cards are unavailable during unattended Bot turns; include any questions in plain text in your reply or escalate work requests via escalate_work_request.'
      }
    }
    return null
  }

  private askPermission(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    const gateEntry = live.thread.byId[request.toolEntryId]
    const isStructuredQuestion =
      Boolean(request.questions) || (gateEntry?.kind === 'tool' && gateEntry.question !== undefined)
    const unattendedQuestion = isStructuredQuestion ? this.unattendedQuestionReason(live) : null
    if (unattendedQuestion !== null) {
      this.deps.diagnostics.log(
        'info',
        `Session ${live.id} (${live.record.origin}): rejecting interactive question card on unattended turn`,
      )
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: null,
            permissionResult: 'withdrawn',
          },
        },
      ])
      this.core.touch(live.id)
      return Promise.resolve({ unsupported: unattendedQuestion })
    }
    const blockedByStepPaths = this.isOutsideStepAllowedPaths(live, gateEntry)
    const isPlainToolGate =
      !blockedByStepPaths &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      !request.nonBlocking &&
      !request.askedByPlugin &&
      !(gateEntry?.kind === 'tool' && gateEntry.question !== undefined)
    // Full access auto-approves every plain tool permission request across all harnesses without
    // blocking on risk/destructive heuristics (questions, plans, and MCP elicitations still wait).
    if (isPlainToolGate && this.parts.toolSessions.surfaceAccessOf(live.id).fullAccess) {
      const allowOption =
        request.options.find((option) => option.kind === 'allow_once') ??
        request.options.find((option) => option.kind === 'allow_always')
      if (allowOption) {
        const by =
          live.record.origin === 'routine'
            ? 'routine'
            : live.record.origin === 'bot_work' || live.record.origin === 'bot_main' || live.botTurn
              ? 'bot'
              : live.record.origin === 'task'
                ? 'task'
                : undefined
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: {
                optionId: allowOption.id,
                kind: allowOption.kind,
                ...(by ? { by } : {}),
              },
            },
          },
        ])
        this.core.touch(live.id)
        return Promise.resolve({ optionId: allowOption.id })
      }
    }
    // Scoped sessions (a Routine's unattended run and background continuations, a Bot's sessions,
    // a task's) answer within their scope; anything outside it waits for the user.
    const scopeActive =
      !blockedByStepPaths &&
      live.routineScope !== null &&
      (live.record.origin !== 'routine' || this.parts.sideChat.routineRunActive(live))
    if (scopeActive) {
      const optionId = this.routineAnswer(live, live.routineScope!, request)
      if (optionId !== null) {
        // A Bot's sessions, and its turn in one of the user's own, run within the Bot's level;
        // a task's sessions, AutoFix's included, within the task's.
        const by =
          live.record.origin === 'bot_work' || live.record.origin === 'bot_main' || live.botTurn
            ? 'bot'
            : live.record.origin === 'task'
              ? 'task'
              : 'routine'
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId, kind: 'allow_once', by },
            },
          },
        ])
        this.core.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // Standalone routines with an explicit permissionMode still allow declared readRoots and
    // outside reads under full-access throughout the unattended run and background continuations.
    if (
      this.parts.sideChat.routineRunActive(live) &&
      !live.record.bot &&
      live.routineScope === null &&
      (this.routineAllowsOutsideReads(live) || live.routineReadRoots.length > 0)
    ) {
      const optionId = this.routineAnswer(live, { level: 'read', web: false }, request)
      if (optionId !== null) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId, kind: 'allow_once', by: 'routine' },
            },
          },
        ])
        this.core.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // Bot 会话在原生模式（routineScope 为 null，如 Antigravity auto / full-access）下访问已授权
    // 外部文件夹或其子目录时，仅对工作区之外且落在已授权 readRoots / writeRoots 内的非高危操作自动放行，
    // 绝不绕过工作区内部原有的敏感文件或用户 ask 规则。
    if (
      !blockedByStepPaths &&
      live.record.bot &&
      live.routineScope === null &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      request.risk !== 'destructive'
    ) {
      const entry = live.thread.byId[request.toolEntryId]
      if (
        entry?.kind === 'tool' &&
        entry.locations.length > 0 &&
        !riskyRequest(entry.toolKind, entry.rawInput, request.shell)
      ) {
        const { readRoots, writeRoots } = this.scopeExtraRoots(live)
        if (readRoots.length > 0 || writeRoots.length > 0) {
          const cwd = workDir(live.record)
          const locations = entry.locations.map((loc) => loc.path)
          const insideCwdOnly = withinResolvedScope(
            { level: 'commands', web: true },
            cwd,
            { toolKind: entry.toolKind, locations },
            this.deps.platform,
          )
          if (!insideCwdOnly) {
            const ceiling =
              live.record.origin === 'bot_main'
                ? (this.deps.botChatCeiling?.(live.record.bot.botId, live.id) ?? 'full')
                : 'full'
            const rank =
              live.record.origin === 'bot_main'
                ? this.parts.toolSessions.starterRank(live.id)
                : null
            const workPolicyLevel =
              live.record.origin === 'bot_work' || live.record.origin === 'routine'
                ? (live.record.permissionPolicy?.level ?? null)
                : null
            const effectiveLevel: PermissionScope['level'] =
              ceiling === 'read' ||
              rank === 1 ||
              workPolicyLevel === 'ask' ||
              ((live.record.origin === 'bot_work' || live.record.origin === 'routine') &&
                this.parts.toolSessions.isReadOnlyOrPlanMode(live.id))
                ? 'read'
                : ceiling === 'write' || rank === 2 || workPolicyLevel === 'accept-edits'
                  ? 'edit'
                  : 'commands'
            const optionId = resolvedScopeAnswer(
              { level: effectiveLevel, web: false },
              cwd,
              { toolKind: entry.toolKind, locations, options: request.options },
              this.deps.platform,
              readRoots,
              writeRoots.length > 0 ? { writeRoots } : undefined,
            )
            if (optionId !== null) {
              this.core.emit(live, [
                {
                  op: 'entry.update',
                  id: request.toolEntryId,
                  changes: {
                    permission: null,
                    permissionResult: { optionId, kind: 'allow_once', by: 'bot' },
                  },
                },
              ])
              this.core.touch(live.id)
              return Promise.resolve({ optionId })
            }
          }
        }
      }
    }
    // Workflow step sessions (and policy-governed unranked sub/remote sessions) apply their
    // unified permission level before prompting the user.
    const policyForGate = live.taskPermission ?? live.record.permissionPolicy ?? null
    const held = this.parts.outsideTurns.isHeld(live)
    const hasPolicyGate =
      !blockedByStepPaths &&
      !held &&
      !request.askedByPlugin &&
      live.routineScope === null &&
      !this.parts.reports.isAutoFix(live.id) &&
      (live.record.origin === 'task' ||
        ((live.record.startedBy !== undefined || live.record.remoteStartedBy !== undefined) &&
          !isRanked(harnessOf(live.record.agentId)) &&
          policyForGate?.level != null &&
          !this.parts.toolSessions.policyReplacedByMode(live.id)))
    if (hasPolicyGate) {
      const optionId = this.stepAnswer(live, request)
      if (optionId !== null) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: {
                optionId,
                kind: 'allow_once',
                ...(live.record.origin === 'task' ? { by: 'task' as const } : {}),
              },
            },
          },
        ])
        this.core.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // Session-scoped auto-allow for Kettu-gated Pi workflow step and full-access routine sessions
    // (enabled via Full access or clicking "Always allow in this session"). Never auto-approves
    // plans, questions, MCP elicitations, non-blocking cards, or destructive requests.
    const isBotSession = Boolean(
      live.record.bot &&
      (live.record.origin === 'bot_main' ||
        live.record.origin === 'bot_work' ||
        live.record.origin === 'routine'),
    )
    // Only the Bot's Home Host owns persistent MCP tool grants in `bot.json`. A worker host running
    // a remote-dispatched `bot_work` session (`homeHostId != null`) must never read or write a
    // local/replica Bot with the same ID.
    const isLocalBotOwner = Boolean(live.record.bot && live.record.bot.homeHostId == null)
    // Bot-level persistent MCP tool grant check (#4605): checks live Bot grants before prompting
    // across open/new sessions and agent switches. Elicitations, opaque code-exec, and destructive
    // requests are never auto-approved.
    const botMcpTool =
      isBotSession && isPlainToolGate && !request.mustAsk
        ? resolveBotMcpToolTarget({
            ...(request.mcpTool !== undefined ? { mcpTool: request.mcpTool } : {}),
            ...(gateEntry?.kind === 'tool'
              ? {
                  title: gateEntry.title,
                  toolKind: gateEntry.toolKind,
                  rawInput: gateEntry.rawInput,
                }
              : {}),
          })
        : null
    const ownerDirectRelaxedBotMcp =
      this.deps.settings().strictPermissions !== true &&
      this.parts.botSessions.isOwnerDirectBotMain(live.id) &&
      !this.parts.toolSessions.isReadOnlyOrPlanMode(live.id)
    if (
      botMcpTool &&
      live.record.bot &&
      request.risk !== 'destructive' &&
      (ownerDirectRelaxedBotMcp ||
        (isLocalBotOwner &&
          this.deps.botHasMcpToolGrant?.(
            live.record.bot.botId,
            botMcpTool.server,
            botMcpTool.tool,
          )))
    ) {
      const allowOnce = request.options.find((option) => option.kind === 'allow_once')
      if (allowOnce) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId: allowOnce.id, kind: 'allow_once', by: 'bot' },
            },
          },
        ])
        this.core.touch(live.id)
        return Promise.resolve({ optionId: allowOnce.id })
      }
    }
    const isEnforcedPiUserSubsession =
      harnessOf(live.record.agentId) === 'pi' &&
      live.record.origin === 'user' &&
      (live.record.startedBy !== undefined || live.record.remoteStartedBy !== undefined)
    const userGateRiskSafe =
      !isEnforcedPiUserSubsession ||
      (request.risk !== 'risky' &&
        !(
          gateEntry?.kind === 'tool' &&
          riskyRequest(gateEntry.toolKind, gateEntry.rawInput, request.shell)
        ))
    if (
      !blockedByStepPaths &&
      !held &&
      live.sessionAlwaysAllow &&
      !request.mustAsk &&
      live.routineScope === null &&
      (live.record.origin === 'task' ||
        live.record.origin === 'bot_work' ||
        live.record.origin === 'bot_main' ||
        (isEnforcedPiUserSubsession && !this.parts.toolSessions.isReadOnlyOrPlanMode(live.id)) ||
        this.parts.sideChat.routineRunActive(live)) &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      !request.nonBlocking &&
      !(gateEntry?.kind === 'tool' && gateEntry.question !== undefined) &&
      request.risk !== 'destructive' &&
      userGateRiskSafe
    ) {
      const allowOnce = request.options.find((option) => option.kind === 'allow_once')
      if (allowOnce) {
        const by =
          live.record.origin === 'routine'
            ? 'routine'
            : live.record.origin === 'bot_work' || live.record.origin === 'bot_main'
              ? 'bot'
              : live.record.origin === 'task'
                ? 'task'
                : undefined
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: {
                optionId: allowOnce.id,
                kind: 'allow_once',
                ...(by ? { by } : {}),
              },
            },
          },
        ])
        this.core.touch(live.id)
        return Promise.resolve({ optionId: allowOnce.id })
      }
    }
    // Headless AutoFix sessions have no interactive UI prompt; anything outside their workspace
    // permission scope must be rejected immediately rather than hanging indefinitely.
    if (this.parts.reports.isAutoFix(live.id)) {
      const deny = request.options.find((option) => option.kind === 'reject_once')
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: null,
            permissionResult: deny
              ? { optionId: deny.id, kind: 'reject_once', by: 'task' }
              : 'cancelled',
          },
        },
      ])
      this.core.touch(live.id)
      return Promise.resolve(deny ? { optionId: deny.id } : 'cancelled')
    }
    // Nothing answered it so far, so it is the user's, unless a plugin they let approve did.
    const approvedByPlugin = this.parts.pluginRequests.approval(live, request)
    if (approvedByPlugin) return Promise.resolve(approvedByPlugin)
    const requestId = `${this.requestPrefix}${++this.requestCounter}`
    const { elicitation } = request
    const plan = request.plan === undefined ? null : planRevision(live.thread, request.toolEntryId)
    const asked = live.thread.byId[request.toolEntryId]
    const heuristicRisky =
      asked?.kind === 'tool' && riskyRequest(asked.toolKind, asked.rawInput, request.shell)
    const computedRisk = request.risk ?? (heuristicRisky ? 'risky' : 'safe')
    const risky = computedRisk !== 'safe'
    const isPlainToolRequest =
      !request.questions &&
      plan === null &&
      !elicitation &&
      !request.nonBlocking &&
      !(asked?.kind === 'tool' && asked.question !== undefined)
    const sessionAllowAction =
      blockedByStepPaths || request.mustAsk
        ? null
        : resolveSessionAlwaysAllowAction({
            agentId: live.record.agentId,
            origin: live.record.origin,
            config: live.thread.session.config,
            hasRoutineScope: scopeActive,
            routineTurnEnded: live.routineTurnEnded && !this.parts.sideChat.routineRunActive(live),
            isAutoFix: this.parts.reports.isAutoFix(live.id),
            isPlainToolRequest,
            toolKind: asked?.kind === 'tool' ? asked.toolKind : undefined,
            risk: computedRisk,
            heuristicRisky,
            options: request.options,
            allowFullAccess: this.parts.startOptions.allowsAgentFullAccess(live.record.agentId),
            ...(isEnforcedPiUserSubsession ? { hasEnforcedGate: true } : {}),
          })
    const allowOnceForSession = sessionAllowAction
      ? (request.options.find((option) => option.kind === 'allow_once') ?? null)
      : null
    let options = request.options
    if (sessionAllowAction && allowOnceForSession) {
      const modeChoiceName =
        sessionAllowAction.kind === 'mode'
          ? (live.thread.session.config
              .find((o) => o.id === sessionAllowAction.optionId)
              ?.choices?.find((c) => c.value === sessionAllowAction.value)?.name ??
            sessionAllowAction.value)
          : null
      const sessionOption: PermissionOption = {
        id: KETTU_ALLOW_SESSION_OPTION_ID,
        name: t('permission.allowSession'),
        kind: 'allow_always',
        description:
          modeChoiceName !== null
            ? t('permission.allowSessionMode', { mode: modeChoiceName })
            : t('permission.allowSessionDescription'),
      }
      const nextOptions = [...request.options]
      const allowIdx = nextOptions.findIndex((option) => option.kind === 'allow_once')
      if (allowIdx >= 0) nextOptions.splice(allowIdx + 1, 0, sessionOption)
      else nextOptions.unshift(sessionOption)
      options = nextOptions
    }
    const allowOnceForBotMcp =
      botMcpTool && live.record.bot && computedRisk !== 'destructive'
        ? (request.options.find((option) => option.kind === 'allow_once') ?? null)
        : null
    const offerBotMcpAllow = Boolean(botMcpTool && live.record.bot && allowOnceForBotMcp)
    if (botMcpTool && live.record.bot && allowOnceForBotMcp) {
      const botMcpOption: PermissionOption = {
        id: KETTU_ALLOW_BOT_MCP_OPTION_ID,
        name: t('permission.allowBotMcp'),
        kind: 'allow_always',
        description: t('permission.allowBotMcpDescription', {
          server: botMcpTool.server,
          tool: botMcpTool.tool,
        }),
      }
      // Drop persistent harness-side `allow_always` options on Bot MCP requests so persistent
      // authorization always routes through Kettu's revocable Bot grants instead of writing
      // unrevocable rules to external agent config files.
      const harness = harnessOf(live.record.agentId)
      const nextOptions = options.filter(
        (option) => !isPersistentHarnessAlwaysOption(harness, option),
      )
      const allowIdx = nextOptions.findIndex((option) => option.kind === 'allow_once')
      if (allowIdx >= 0) nextOptions.splice(allowIdx + 1, 0, botMcpOption)
      else nextOptions.unshift(botMcpOption)
      options = nextOptions
    }
    return new Promise<PermissionAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        this.settlePermission(live, requestId, 'withdrawn', endOfAborted(live, this.core.stopped))
        this.core.touch(live.id)
        reject(signal.reason)
      }
      const pending: PendingRequest = {
        requestId,
        toolEntryId: request.toolEntryId,
        options,
        ...(request.questions ? { questions: request.questions } : {}),
        plan: plan !== null,
        ...(elicitation ? { elicitation } : {}),
        outsideTurn: live.turn === null && !live.childRunning && !request.nonBlocking,
        nonBlocking: request.nonBlocking === true,
        heuristicRisky,
        ...(sessionAllowAction && allowOnceForSession
          ? { sessionAllow: { allowOnceId: allowOnceForSession.id, action: sessionAllowAction } }
          : {}),
        ...(botMcpTool && live.record.bot && allowOnceForBotMcp
          ? {
              botMcpAllow: {
                botId: live.record.bot.botId,
                server: botMcpTool.server,
                tool: botMcpTool.tool,
                allowOnceId: allowOnceForBotMcp.id,
              },
            }
          : {}),
        answer: (answer) => {
          signal.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      }
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      live.permissions.set(requestId, pending)
      const before = live.thread.byId[request.toolEntryId]
      const asksAgain = before?.kind === 'tool' && Boolean(before.questionEnd)
      if (
        plan &&
        this.parts.checkpoints.leftOut(live) > 0 &&
        !reachesApprovedPlan(live.thread, request.toolEntryId)
      ) {
        void this.recountPlan(live, request.toolEntryId, requestId, plan)
      }
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: {
              requestId,
              options,
              ...(request.questions ? { questions: request.questions } : {}),
              ...(request.questionsTogether ? { questionsTogether: true as const } : {}),
              ...(request.mustAsk ? { mustAsk: true as const } : {}),
              ...(plan ? { plan: { markdown: request.plan!, previous: plan.previous } } : {}),
              ...(elicitation ? { elicitation } : {}),
              risky,
              ...(request.risk ? { risk: request.risk } : {}),
              ...(request.reason ? { reason: request.reason } : {}),
              ...(request.autoReview ? { autoReview: request.autoReview } : {}),
              ...(offerBotMcpAllow && botMcpTool
                ? { mcpTool: { server: botMcpTool.server, tool: botMcpTool.tool } }
                : {}),
            },
            permissionResult: null,
            ...(asksAgain ? { questionEnd: null } : {}),
            ...(request.autoReview ? { autoReview: request.autoReview } : {}),
            ...(plan ? { planVersion: plan.version } : {}),
            ...(elicitation
              ? {
                  elicitation: {
                    server: elicitation.server,
                    kind: elicitation.kind,
                    ...(elicitation.kind === 'url' ? { url: elicitation.url } : {}),
                  },
                }
              : {}),
          },
        },
      ])
      const status = live.thread.session.status
      if (!request.nonBlocking && (status === 'running' || status === 'ready')) {
        this.core.update(live, {
          status: 'awaiting_permission',
          ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
        })
      }
      const entry = live.thread.byId[request.toolEntryId]
      const tool = entry?.kind === 'tool' ? entry : undefined
      if (live.record.origin === 'bot_work') {
        // Notify the owning Bot before broadcasting the summary so BotManager tracks the
        // permission synchronously before `onLocalSessionUpdate` observes `awaiting_permission`.
        const createdPermission = tool?.permission
        if (createdPermission) {
          const snapshot = this.buildBotWorkPermissionSnapshot(
            live,
            requestId,
            tool,
            createdPermission,
            botMcpTool,
          )
          if (snapshot) this.deps.botWorkPermissionRequested?.(snapshot)
        }
      }
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
      if (live.record.origin === 'routine' && !live.routineTurnEnded) {
        this.deps.routine?.current?.waiting(
          live.id,
          true,
          tool ? tool.title : t('attention.permission'),
        )
      } else if (live.record.origin === 'task' && this.deps.task?.current) {
        // A step's request needs the user as its task does, which says so once.
        this.deps.task.current.waiting(live.id, true)
      } else if (live.record.origin !== 'bot_work') {
        const optionId = allowOnceOption(tool, options)
        const allow = options.find((option) => option.id === optionId)
        const deny = options.find((option) => option.kind === 'reject_once')
        const quick = liveQuickOptions(tool, options, request.questions, risky)
        const diff = permissionDiffCounts(tool)
        const body =
          request.questions && request.questions.length > 0 && request.questions[0]!.question
            ? request.questions[0]!.question
            : requestText(tool, workDir(live.record))
        this.deps.events.attention(
          live.id,
          'permission',
          this.core.titleOf(live),
          body,
          {
            id: requestId,
            ...(allow ? { allow: { optionId: allow.id, name: allow.name } } : {}),
            ...(allow && deny ? { deny: { optionId: deny.id, name: deny.name } } : {}),
            ...(quick.actionKind ? { actionKind: quick.actionKind } : {}),
            ...(quick.quickOptions ? { quickOptions: quick.quickOptions } : {}),
            ...(diff.diffAdded !== undefined ? { diffAdded: diff.diffAdded } : {}),
            ...(diff.diffRemoved !== undefined ? { diffRemoved: diff.diffRemoved } : {}),
          },
          requestFacts(tool),
        )
      }
    })
  }

  /** Clears one request with its result and settles the session's status. */
  settlePermission(
    live: Live,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
    end: QuestionEnd | null = null,
  ): void {
    const pending = live.permissions.get(requestId)
    if (!pending) return
    live.permissions.delete(requestId)
    const asked = live.thread.byId[pending.toolEntryId]
    const settled: Patch = {
      op: 'entry.update',
      id: pending.toolEntryId,
      changes: {
        permission: null,
        permissionResult: result,
        ...questionEndChange(asked, pending.questions !== undefined, end),
      },
    }
    if (asked) this.core.emit(live, [settled])
    else if (live.replaying) this.parts.replays.note(live, [settled])
    this.stopWaiting(live)
    if (live.permissions.size === 0 && live.record.origin === 'routine') {
      this.deps.routine?.current?.waiting(live.id, false)
    }
    if (live.permissions.size === 0 && live.record.origin === 'task') {
      this.deps.task?.current?.waiting(live.id, false)
    }
    if (live.record.origin === 'bot_work') {
      this.deps.botWorkPermissionSettled?.(live.id, requestId, result)
    }
    this.parts.activity.updateBadge()
  }

  /**
   * Settles every pending request; after an exit the answer goes nowhere, but frees the handler.
   * `keepNonBlocking` leaves the requests no turn waits on, which a turn's end does not end.
   */
  clearPermissions(
    live: Live,
    result: 'cancelled' | 'withdrawn',
    keepNonBlocking = false,
    end: QuestionEnd | null = endOfAll(live, result, this.core.stopped),
  ): void {
    for (const [requestId, pending] of [...live.permissions]) {
      if (keepNonBlocking && pending.nonBlocking) continue
      this.settlePermission(live, requestId, result, end)
      pending.answer('cancelled')
    }
    if (!keepNonBlocking && (live.closing || live.removing)) {
      for (const requestId of [...live.workRequests.keys()]) {
        this.parts.botEntries.settleBotWorkRequestEntry(live.id, requestId, 'withdrawn')
      }
    }
    // Each card ends in the order it came, by the part that asked; the rest are those of `asks`.
    for (const [requestId, entryId] of [...live.origins]) {
      const ended =
        this.parts.botAccess.endCard(live, requestId, entryId, keepNonBlocking) ||
        this.parts.cards.endCard(live, requestId, entryId) ||
        this.parts.decisions.endCard(live, requestId, entryId) ||
        this.parts.ssh.endCard(live, requestId, entryId, keepNonBlocking)
      if (!ended) this.parts.asks.endCard(live, requestId, entryId, keepNonBlocking)
    }
    this.parts.computer.endRequests(live)
    for (const [, resolve] of this.parts.decisions.decisionWaits.takeSession(live.id)) {
      resolve({ kind: 'ended' })
    }
    if (!keepNonBlocking) {
      // 兜底收敛未在 origins 中登记的孤儿 bot_target_access 卡片。
      this.parts.botTargets.reconcileBotTargetAccess(live, {
        force: 'ended',
        notify: false,
        persistNow: false,
      })
    }
    this.stopWaiting(live)
    this.parts.activity.updateBadge()
  }

  /** Once no request or new site waits for the user, the session goes back to its turn or rests. */
  stopWaiting(live: Live): void {
    if (this.parts.compact.blockingWaitingCount(live) > 0) return
    if (live.thread.session.status !== 'awaiting_permission') {
      if (this.parts.botAccess.waitingCountOf(live) === 0) this.parts.release.refreshRelease(live)
      return
    }
    const nextStatus: SessionStatus = live.turn || live.childRunning ? 'running' : 'ready'
    this.core.update(live, { status: nextStatus })
    if (nextStatus === 'running') {
      if (this.parts.queue.hasQueuedWake(live) && this.parts.waits.canWakeInterruptible(live)) {
        void this.parts.queue.drainInterruptibleWait(live)
      }
      if (
        live.pendingInterSession.length > 0 &&
        this.parts.interSession.canSteerInterSession(live) &&
        !this.parts.interSession.shouldPrioritizeUserQueueOverInterSession(live)
      ) {
        this.parts.interSession.scheduleInterSessionDelivery(live, true)
      }
    }
  }

  respond(
    sessionId: string,
    requestId: string,
    answer:
      { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues },
    device?: FromDevice,
    relayed?: PermissionRelay,
    options?: { remoteBotMcpPersisted?: boolean },
  ): void | Promise<void> {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const workReq = live?.workRequests.get(requestId)
    if (live && workReq) {
      if (!this.deps.botWorkRequestAnswered) throw notFound(t('session.waiting.permission.gone'))
      return this.deps
        .botWorkRequestAnswered(sessionId, requestId, answer, device)
        .then((result) => {
          this.parts.botEntries.settleBotWorkRequestEntry(sessionId, requestId, result)
          live.answered.set(requestId, device ?? null)
          if (live.answered.size > ANSWERS_KEPT) {
            live.answered.delete(live.answered.keys().next().value!)
          }
        })
    }
    const pending = live?.permissions.get(requestId)
    if (live && !pending && live.answered.has(requestId)) {
      throw new HostError('not_found', t('session.waiting.permission.answered'), {
        reason: ALREADY_ANSWERED,
        device: live.answered.get(requestId) ?? null,
      })
    }
    if (!live || !pending) throw this.parts.decisionsUnit.requestGone(sessionId, requestId)
    let result: Exclude<NonNullable<ToolEntry['permissionResult']>, string>
    let given: PermissionAnswer
    const form = pending.elicitation?.kind === 'form' ? pending.elicitation : null
    let sessionAllow: PendingRequest['sessionAllow']
    let botMcpAllow: PendingRequest['botMcpAllow']
    if ('answers' in answer) {
      if (!pending.questions) throw invalidParams(`Request ${requestId} asks no questions`)
      result = questionsResult(pending.questions, answer.answers, device)
      given = answer
    } else if ('values' in answer) {
      const submit = pending.options.find((o) => o.kind === 'allow_once')
      if (!form || !submit) throw invalidParams(`Request ${requestId} holds no form`)
      const values = checkedValues(form.fields, answer.values)
      result = {
        optionId: submit.id,
        kind: submit.kind,
        fields: answeredFields(form.fields, values),
        ...(device ? { device } : {}),
      }
      given = { values }
    } else {
      const { optionId } = answer
      const option = pending.options.find((o) => o.id === optionId)
      if (!option) throw invalidParams(`${optionId} is not an option of request ${requestId}`)
      if (answer.note !== undefined && !option.note) {
        throw invalidParams(`${optionId} of request ${requestId} takes no note`)
      }
      // A form is submitted with its values, which an option alone does not carry.
      if (form && (option.kind === 'allow_once' || option.kind === 'allow_always')) {
        throw invalidParams(`Request ${requestId} takes the form's values`)
      }
      const note = answer.note?.trim() || undefined
      const tool = live.thread.byId[pending.toolEntryId]
      // A question's answer is what the card shows once answered, and a plan's the mode it builds
      // in; a permission's kind says enough.
      const answered = tool?.kind === 'tool' && tool.question !== undefined
      const named = pending.plan || (answered && option.kind !== 'reject_once')
      result = {
        optionId,
        kind: option.kind,
        ...(named ? { name: option.name } : {}),
        ...(note ? { note } : {}),
        ...(device ? { device } : {}),
        ...(relayed ? { relayed: { plugin: relayed.plugin, from: relayed.from } } : {}),
      }
      if (optionId === KETTU_ALLOW_SESSION_OPTION_ID && pending.sessionAllow) {
        sessionAllow = pending.sessionAllow
        given = { optionId: pending.sessionAllow.allowOnceId }
      } else if (optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID && pending.botMcpAllow) {
        botMcpAllow = pending.botMcpAllow
        given = { optionId: pending.botMcpAllow.allowOnceId }
      } else {
        given = note ? { optionId, note } : { optionId }
      }
    }
    // Allowing something for good, or a plan that goes on in another mode, outlasts this turn. A
    // tool allowed for the whole Bot is a grant of its own and changes nothing here.
    if (
      !botMcpAllow &&
      (result.kind === 'allow_always' ||
        sessionAllow ||
        (pending.plan && result.kind !== 'reject_once'))
    ) {
      this.parts.botSessions.noteOwnerWidened(live)
    }
    this.settlePermission(live, requestId, result)
    live.answered.set(requestId, device ?? null)
    if (live.answered.size > ANSWERS_KEPT) {
      live.answered.delete(live.answered.keys().next().value!)
    }
    if (sessionAllow?.action.kind === 'gate') {
      live.sessionAlwaysAllow = true
      live.record.sessionAlwaysAllow = true
      this.core.save(live)
      pending.answer(given)
      this.allowPendingForSessionGate(live)
      if (pending.outsideTurn) this.afterAnswer(live)
      if (
        live.pendingInterSession.length > 0 &&
        this.parts.compact.blockingWaitingCount(live) === 0
      ) {
        this.parts.interSession.scheduleInterSessionDelivery(live, true)
      }
      this.core.touch(live.id)
      return
    }
    if (sessionAllow?.action.kind === 'mode') {
      const { optionId: modeOptionId, value: targetMode } = sessionAllow.action
      const fallbackAllowOnceId = sessionAllow.allowOnceId
      const opts = { remember: false, byOwner: true } as const
      return this.parts.config
        .setConfigOptionInternal(live.id, modeOptionId, targetMode, opts)
        .then(() => {
          if (isFullAccessMode(targetMode)) live.startedMode = null
        })
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Session ${live.id} could not switch mode to ${targetMode} for session always-allow: ${agentError(error).message}`,
          )
          // Reflect truthfully on the folded card that only this single request was allowed.
          if (this.core.live.get(live.id) === live) {
            this.core.emit(live, [
              {
                op: 'entry.update',
                id: pending.toolEntryId,
                changes: {
                  permissionResult: {
                    ...result,
                    optionId: fallbackAllowOnceId,
                    kind: 'allow_once',
                  },
                },
              },
            ])
          }
        })
        .finally(() => {
          pending.answer(given)
          if (pending.outsideTurn) this.afterAnswer(live)
          if (
            live.pendingInterSession.length > 0 &&
            this.parts.compact.blockingWaitingCount(live) === 0
          ) {
            this.parts.interSession.scheduleInterSessionDelivery(live, true)
          }
          this.core.touch(live.id)
        })
    }
    if (botMcpAllow) {
      const { botId, server, tool, allowOnceId } = botMcpAllow
      const rollbackToAllowOnce = (): void => {
        // Reflect truthfully on the folded card that only this single request was allowed.
        if (this.core.live.get(live.id) === live) {
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: pending.toolEntryId,
              changes: {
                permissionResult: {
                  ...result,
                  optionId: allowOnceId,
                  kind: 'allow_once',
                },
              },
            },
          ])
        }
      }
      if (live.record.bot?.homeHostId != null) {
        // A remote worker host never writes Bot grants into a local/replica Bot; Home Host owns
        // `bot.json` and persists before calling `sessions.toolRespondPermission` (`respondFromBot`).
        if (!options?.remoteBotMcpPersisted) {
          this.deps.diagnostics.log(
            'warn',
            `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for remote Bot ${botId}: answer did not originate from the Bot's Home Host`,
          )
          rollbackToAllowOnce()
        }
      } else if (!this.deps.grantBotMcpTool) {
        this.deps.diagnostics.log(
          'warn',
          `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for ${botId}: Bot grant store is unavailable`,
        )
        rollbackToAllowOnce()
      } else {
        return Promise.resolve(this.deps.grantBotMcpTool(botId, server, tool))
          .then(
            (granted) => {
              if (granted === false) {
                this.deps.diagnostics.log(
                  'warn',
                  `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for ${botId}: Bot was not found`,
                )
                rollbackToAllowOnce()
              }
            },
            (error: unknown) => {
              this.deps.diagnostics.log(
                'warn',
                `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for ${botId}: ${agentError(error).message}`,
              )
              rollbackToAllowOnce()
            },
          )
          .finally(() => {
            pending.answer(given)
            if (pending.outsideTurn) this.afterAnswer(live)
            if (
              live.pendingInterSession.length > 0 &&
              this.parts.compact.blockingWaitingCount(live) === 0
            ) {
              this.parts.interSession.scheduleInterSessionDelivery(live, true)
            }
            this.core.touch(live.id)
          })
      }
    }
    pending.answer(given)
    if (pending.outsideTurn) this.afterAnswer(live)
    if (
      live.pendingInterSession.length > 0 &&
      this.parts.compact.blockingWaitingCount(live) === 0
    ) {
      this.parts.interSession.scheduleInterSessionDelivery(live, true)
    }
    this.core.touch(live.id)
  }

  /**
   * Reconciles stale entries in `live.permissions` whose underlying tool entry has already settled
   * (for example, a completed `request_user_input` returning `{ answers: {} }` or an answered
   * async question) so `awaiting_permission` and workflow `asking` cannot remain stuck.
   */
  reconcileSettledPermissions(live: Live, onlyToolEntryIds?: ReadonlySet<string>): boolean {
    // History going in says nothing of a request that waits; the end of the replay asks again.
    if (live.replaying) return false
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      if (onlyToolEntryIds && !onlyToolEntryIds.has(pending.toolEntryId)) continue
      const entry = live.thread.byId[pending.toolEntryId]
      if (!entry || entry.kind !== 'tool') continue
      const terminalStatus =
        entry.status === 'completed' || entry.status === 'failed' || entry.status === 'cancelled'
      const isQuestionEntry =
        pending.questions !== undefined ||
        entry.question !== undefined ||
        /\brequest_user_input(?:_async)?\b/i.test(entry.title)
      const resultText = entry.content
        .map((item) => (item.type === 'markdown' ? item.markdown : ''))
        .filter((text) => text.trim() !== '')
        .join('\n')
      const settledAnswers =
        !pending.nonBlocking && isQuestionEntry && hasSettledAnswersPayload(resultText)
      // Out-of-turn plan approvals (such as Codex and Antigravity proposed plans) are asked on
      // an already-completed plan tool entry after the planning turn ends, so `completed` alone
      // must not withdraw the pending approval card.
      const completedBeforeAsk = pending.plan && pending.outsideTurn && entry.status === 'completed'
      const alreadySettled =
        entry.permissionResult !== null ||
        (!pending.nonBlocking && !completedBeforeAsk && (terminalStatus || settledAnswers))
      if (!alreadySettled) continue
      const emptyQuestionSettlement =
        pending.questions !== undefined && (entry.status === 'completed' || settledAnswers)
      const result: NonNullable<ToolEntry['permissionResult']> =
        entry.permissionResult ??
        (emptyQuestionSettlement ? questionsResult(pending.questions!, []) : 'withdrawn')
      const statusUpdate =
        entry.status === 'pending' && settledAnswers ? { status: 'completed' as const } : {}
      live.permissions.delete(requestId)
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: pending.toolEntryId,
          changes: {
            permission: null,
            permissionResult: result,
            ...statusUpdate,
          },
        },
      ])
      this.stopWaiting(live)
      if (live.permissions.size === 0 && live.record.origin === 'routine') {
        this.deps.routine?.current?.waiting(live.id, false)
      }
      if (live.permissions.size === 0 && live.record.origin === 'task') {
        this.deps.task?.current?.waiting(live.id, false)
      }
      if (live.record.origin === 'bot_work') {
        this.deps.botWorkPermissionSettled?.(live.id, requestId, result)
      }
      this.parts.activity.updateBadge()
      pending.answer(emptyQuestionSettlement ? { answers: [] } : 'cancelled')
      changed = true
    }
    return changed
  }

  /** Lists live pending permission/question requests for asking reconciliation and diagnostics. */
  pendingRequests(sessionId: string): PendingSessionRequest[] {
    const live = this.core.live.get(sessionId)
    if (!live) return []
    this.reconcileSettledPermissions(live)
    const out: PendingSessionRequest[] = []
    for (const [requestId, pending] of live.permissions) {
      const entry = live.thread.byId[pending.toolEntryId]
      const tool = entry?.kind === 'tool' ? entry : undefined
      const summary =
        pending.questions?.[0]?.question?.trim() ||
        tool?.question?.trim() ||
        tool?.title?.trim() ||
        undefined
      out.push({
        id: requestId,
        entryId: pending.toolEntryId,
        ...(summary ? { summary } : {}),
        ...(pending.nonBlocking ? { nonBlocking: true } : {}),
      })
    }
    return out
  }

  /** 判断会话内存中是否仍有挂起的待答权限/提问卡片（供工作流引擎强对账 round.asking）。 */
  hasPending(sessionId: string): boolean {
    return this.pendingRequests(sessionId).length > 0
  }

  /**
   * Withdraws pending requests that outlast a turn (non-blocking requests, or any request left
   * open while idle) so a finished or stopped workflow step never stays held waiting and cannot be
   * woken by a stale card.
   */
  withdrawPending(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    const idle = live.turn === null
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      if (!pending.nonBlocking && !idle) continue
      this.settlePermission(live, requestId, 'withdrawn')
      pending.answer('cancelled')
      changed = true
    }
    const { queue } = live.thread.session
    const stale = queue.filter((item) => live.kettuQueued.get(item.id)?.due?.() === false)
    if (stale.length > 0) {
      const staleIds = new Set(stale.map((item) => item.id))
      const kept = queue.filter((item) => !staleIds.has(item.id))
      for (const item of stale) {
        this.parts.queue.cancelPreparingSteer(live, item.id)
        live.queuedBy.delete(item.id)
        live.queuedLanguages.delete(item.id)
        const meta = live.kettuQueued.get(item.id)
        live.kettuQueued.delete(item.id)
        meta?.onDropped?.()
      }
      this.core.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
      changed = true
    }
    if (changed) {
      this.core.persist(live)
      this.core.touch(live.id)
    }
  }

  /**
   * Answers a request on the user's behalf from a plugin's channel, by the path of their click but
   * only with allow once or deny of a plain permission request: never a question, a plan, a form
   * or anything that lasts.
   */
  relayPermission(
    sessionId: string,
    requestId: string,
    optionId: string,
    relay: PermissionRelay,
  ): void {
    this.core.recordOf(sessionId)
    const pending = this.core.live.get(sessionId)?.permissions.get(requestId)
    if (pending) {
      const option = pending.options.find((o) => o.id === optionId)
      const plain = !pending.questions && !pending.plan && !pending.elicitation
      if (!plain || (option?.kind !== 'allow_once' && option?.kind !== 'reject_once')) {
        throw new HostError('restricted', t('session.waiting.permission.notRelayable'))
      }
    }
    this.respond(sessionId, requestId, { optionId }, undefined, relay)
  }

  /**
   * After a request no turn waited on is answered, the queue goes on as after a turn, once the
   * agent had the chance to start one with the answer.
   */
  afterAnswer(live: Live): void {
    setTimeout(() => {
      if (this.core.stopped || this.core.live.get(live.id) !== live || live.turn || live.closing)
        return
      this.parts.queue.drainQueue(live)
    }, 0)
  }

  /**
   * A message the agent's connection sends as the user's own, such as the note that sends a plan
   * back: at once when the session can start a turn, ahead of a waiting queue since it is the
   * answer the user just gave; behind the queue while a turn runs, unless `now` sends it into
   * that turn, as an answer an agent waits for must be.
   */
  sendForUser(live: Live, text: string, options?: { approval?: true; now?: true }): void {
    if (
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      this.parts.switching.isTeardownPending(live.id)
    )
      return
    const approval = options?.approval
    const content: UserContent[] = [{ type: 'text', text }]
    const { status, queue } = live.thread.session
    const busyTransition = this.parts.switching.hasActiveTransition(live)
    if (canSend(status) && !busyTransition && !this.parts.worktrees.waitsForWorktree(live)) {
      this.parts.prompts.sendPrompt(live, content, undefined, undefined, undefined, approval)
      return
    }
    if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
      this.deps.diagnostics.log('warn', `Session ${live.id} could not take a message: ${status}`)
      return
    }
    const item = {
      id: randomUUID(),
      content,
      at: this.core.now(),
      ...(approval ? { approval } : {}),
    }
    this.core.update(live, { queue: [...queue, item] })
    this.core.persist(live)
    this.core.touch(live.id)
    if (approval && live.record.origin === 'task') {
      this.deps.task?.current?.turnStarted(live.id, { byUser: false })
    }
    if (!options?.now || busyTransition || !live.turn || live.turn.ended) {
      if (
        queue.length === 0 &&
        !live.thread.session.queuePaused &&
        this.parts.queue.canAutoSteer(live)
      ) {
        void this.parts.waits.drainWaitingQueue(live)
      }
      return
    }
    // A turn that cannot take it leaves the message in the queue, which goes when the turn ends.
    this.parts.queue.steerItem(live, item.id).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept a message queued: ${String(error)}`,
      )
    })
  }

  /**
   * 在 Kettu 门控会话选择「本会话始终允许」后，自动放行挂起的普通非高危工具权限请求，
   * 跳过提问、计划、MCP 表单/链接、非阻塞、回合外以及 `destructive` / 启发式高危卡片。
   */
  private allowPendingForSessionGate(live: Live): void {
    const by =
      live.record.origin === 'routine'
        ? 'routine'
        : live.record.origin === 'bot_work' || live.record.origin === 'bot_main'
          ? 'bot'
          : live.record.origin === 'task'
            ? 'task'
            : undefined
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      if (live.record.origin === 'user') {
        const entry = live.thread.byId[pending.toolEntryId]
        if (entry?.kind === 'tool' && entry.permission?.risk && entry.permission.risk !== 'safe') {
          continue
        }
      }
      const allow = this.parts.config.autoAllowOptionForFullAccess(live, pending)
      if (!allow) continue
      this.settlePermission(live, requestId, {
        optionId: allow.id,
        kind: allow.kind,
        ...(by ? { by } : {}),
      })
      pending.answer({ optionId: allow.id })
      changed = true
    }
    if (changed) this.core.touch(live.id)
  }

  /**
   * 在切换为完全访问时，对齐 `allowPendingForSessionGate()` 的安全口径，仅对 `root` 及其原生子代理中
   * 回合内普通非高危的阻塞式工具权限请求自动用 `allow_once` 结算放行；
   * 跳过提问、计划、MCP 表单/链接、非阻塞卡片、回合外请求以及 `risk === 'destructive'` 或启发式高危的
   * 待审批卡片，留待用户手动确认。
   */
  allowPendingForFullAccess(root: Live): void {
    for (const target of this.parts.config.fullAccessTargets(root)) {
      let changed = false
      for (const [requestId, pending] of [...target.permissions]) {
        const allow = this.parts.config.autoAllowOptionForFullAccess(target, pending)
        if (!allow) continue
        this.settlePermission(target, requestId, { optionId: allow.id, kind: allow.kind })
        pending.answer({ optionId: allow.id })
        changed = true
      }
      if (changed) this.core.touch(target.id)
    }
  }
}
