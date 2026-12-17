// An agent's permission requests: answered by the rules, or asked of the user and settled.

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
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { allowOnceOption, liveQuickOptions, permissionDiffCounts, requestText } from '../attention'
import { hasSettledAnswersPayload } from '../carried-context'
import { riskyRequest } from '../command-safety'
import type { PermissionAnswer, PermissionRequest } from '../connection'
import { answeredFields, checkedValues } from '../elicitation'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { planRevision, reachesApprovedPlan, type PlanRevision } from '../plan-revision'
import { denialAnswer, requestFacts } from '../plugin-runtime/hooks'
import { questionsResult } from '../question-answers'
import { resolvedScopeAnswer, withinResolvedScope } from '../routines/scope'
import { isRanked, modeRank } from '../started-mode'
import type { PendingSessionRequest } from '../workflow/engine'
import type { BotWorkPermissionReason, BotWorkPermissionSnapshot, SessionManagerDeps } from './deps'
import type { Live, PendingRequest } from './live'
import { ANSWERS_KEPT, canSend, STEP_SCOPE, workDir } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionPermissions {
  private requestCounter = 0
  // A notification outlives the host that asked, so its answer must not fit the next run's ids.
  private readonly requestPrefix = `p${randomUUID().slice(0, 8)}-`

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'botChatCeiling'
      | 'botHasMcpToolGrant'
      | 'botReadRoots'
      | 'botWorkPermissionRequested'
      | 'botWorkPermissionSettled'
      | 'botWorkRequestAnswered'
      | 'botWriteRoots'
      | 'diagnostics'
      | 'events'
      | 'fileAccess'
      | 'grantBotMcpTool'
      | 'hostId'
      | 'platform'
      | 'plugins'
      | 'routine'
      | 'settings'
      | 'task'
      | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'artifacts'
      | 'asks'
      | 'botAccess'
      | 'botEntries'
      | 'botSessions'
      | 'checkpoints'
      | 'compact'
      | 'computer'
      | 'config'
      | 'decisions'
      | 'effects'
      | 'interSession'
      | 'prompts'
      | 'queue'
      | 'release'
      | 'runs'
      | 'ssh'
      | 'startOptions'
      | 'summaries'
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
      const snapshot = this.buildBotWorkPermissionSnapshot(live, requestId, entry, entry.permission)
      if (snapshot) out.push(snapshot)
    }
    return out
  }

  /** 判断当前定时任务首轮运行是否启用了 full-access（非 Bot 绑定），用于同步放行项目外只读访问。 */
  private routineAllowsOutsideReads(live: Live): boolean {
    return (
      live.record.origin === 'routine' &&
      !live.routineTurnEnded &&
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
    return this.pluginCheck(live, request, signal) ?? this.askPermission(live, request, signal)
  }

  /**
   * 仅执行插件的 `session.permissionRequested` 预检钩子（PLUG-7）：
   * - 未安装监听插件、非用户会话或非工具授权请求时直接返回 null；
   * - 若插件拒绝，确保工具条目可见并追加 `plugin_denial` 条目后返回拒绝答复；
   * - 若插件未拒绝，返回 null 交由调用方继续处理（自动放行或展示审批卡）。
   */
  checkPermissionPlugin(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer | null> {
    const plugins = this.deps.plugins
    const deny = request.options.find((option) => option.kind === 'reject_once')
    if (
      !plugins?.wants('session.permissionRequested') ||
      live.record.origin !== 'user' ||
      request.questions ||
      request.plan !== undefined ||
      request.elicitation ||
      !deny
    ) {
      return Promise.resolve(null)
    }
    const existing = live.thread.byId[request.toolEntryId]
    const added = request.output.patches.find(
      (patch): patch is Extract<typeof patch, { op: 'entry.add' }> =>
        patch.op === 'entry.add' && patch.entry.id === request.toolEntryId,
    )?.entry
    const updated = request.output.patches.find(
      (patch): patch is Extract<typeof patch, { op: 'entry.update' }> =>
        patch.op === 'entry.update' && patch.id === request.toolEntryId,
    )?.changes
    const base = existing ?? added
    const tool =
      base?.kind === 'tool'
        ? updated
          ? ({ ...base, ...(updated as Partial<ToolEntry>) } as ToolEntry)
          : base
        : undefined
    const facts = requestFacts(tool)
    return plugins.check(this.parts.summaries.summary(live.id), facts).then((denial) => {
      if (signal.aborted) throw signal.reason
      if (live.closing || live.turn?.cancelRequested) return 'cancelled'
      if (!denial) return null
      if (!live.thread.byId[request.toolEntryId])
        this.parts.effects.applyOutput(live, request.output)
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: null,
            permissionResult: { optionId: deny.id, kind: 'reject_once' },
          },
        },
        {
          op: 'entry.add',
          entry: {
            kind: 'plugin_denial',
            id: this.core.nextId(live),
            pluginId: denial.pluginId,
            plugin: denial.plugin,
            request: facts.command ?? facts.tool,
            reason: denial.reason,
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      this.core.touch(live.id)
      // The agent hears who denied it and why, where its option takes a note.
      return denialAnswer(deny, denial)
    })
  }

  /**
   * Lets the plugins that hold `requests.check` look at a request to use a tool before anything
   * else answers or shows it; one of them may deny it and none can allow it. Null when no plugin
   * would look, so the request goes on at once. A question, a plan or a request of an MCP server
   * asks for no authorization, so it is not checked.
   */
  private pluginCheck(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> | null {
    const plugins = this.deps.plugins
    const deny = request.options.find((option) => option.kind === 'reject_once')
    if (
      request.pluginChecked ||
      !plugins?.wants('session.permissionRequested') ||
      live.record.origin !== 'user' ||
      request.questions ||
      request.plan !== undefined ||
      request.elicitation ||
      !deny
    ) {
      return null
    }
    return this.checkPermissionPlugin(live, request, signal).then(
      (denied) => denied ?? this.askPermission(live, request, signal),
    )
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

  private askPermission(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    // Scoped sessions (a Routine's first turn, a Bot's sessions, a task's) answer within their
    // scope; anything outside it waits for the user.
    const scopeActive =
      live.routineScope !== null && (live.record.origin !== 'routine' || !live.routineTurnEnded)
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
    // 定时任务使用显式 permissionMode（routineScope 为 null）时，仍须放行已声明的额外可读文件夹
    // 只读/搜索请求，并在 full-access 下同步覆盖项目外只读访问，避免卡在逐次授权审批。
    if (
      live.record.origin === 'routine' &&
      !live.routineTurnEnded &&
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
            const effectiveLevel: PermissionScope['level'] =
              ceiling === 'read' || rank === 1
                ? 'read'
                : ceiling === 'write' || rank === 2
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
    const hasPolicyGate =
      live.routineScope === null &&
      !this.parts.runs.autoFixSessions.has(live.id) &&
      (live.record.origin === 'task' ||
        ((live.record.startedBy !== undefined || live.record.remoteStartedBy !== undefined) &&
          !isRanked(harnessOf(live.record.agentId)) &&
          policyForGate?.level != null))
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
    const gateEntry = live.thread.byId[request.toolEntryId]
    const isBotSession = Boolean(
      live.record.bot && (live.record.origin === 'bot_main' || live.record.origin === 'bot_work'),
    )
    const isPlainToolGate =
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      !request.nonBlocking &&
      !(gateEntry?.kind === 'tool' && gateEntry.question !== undefined)
    // Bot-level persistent MCP tool grant check (#4605): checks live Bot grants before prompting
    // across open/new sessions and agent switches. Elicitations, opaque code-exec, and destructive
    // requests are never auto-approved.
    const botMcpTool =
      isBotSession && isPlainToolGate
        ? resolveBotMcpToolTarget({
            ...(request.mcpTool ? { mcpTool: request.mcpTool } : {}),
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
        this.deps.botHasMcpToolGrant?.(live.record.bot.botId, botMcpTool.server, botMcpTool.tool))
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
    if (
      live.sessionAlwaysAllow &&
      live.routineScope === null &&
      (live.record.origin === 'task' ||
        live.record.origin === 'bot_work' ||
        live.record.origin === 'bot_main' ||
        (live.record.origin === 'routine' && !live.routineTurnEnded)) &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      !request.nonBlocking &&
      !(gateEntry?.kind === 'tool' && gateEntry.question !== undefined) &&
      request.risk !== 'destructive'
    ) {
      const allowOnce = request.options.find((option) => option.kind === 'allow_once')
      if (allowOnce) {
        const by =
          live.record.origin === 'routine'
            ? 'routine'
            : live.record.origin === 'bot_work' || live.record.origin === 'bot_main'
              ? 'bot'
              : 'task'
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId: allowOnce.id, kind: 'allow_once', by },
            },
          },
        ])
        this.core.touch(live.id)
        return Promise.resolve({ optionId: allowOnce.id })
      }
    }
    // Headless AutoFix sessions have no interactive UI prompt; anything outside their workspace
    // permission scope must be rejected immediately rather than hanging indefinitely.
    if (this.parts.runs.autoFixSessions.has(live.id)) {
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
    const sessionAllowAction = resolveSessionAlwaysAllowAction({
      agentId: live.record.agentId,
      origin: live.record.origin,
      config: live.thread.session.config,
      hasRoutineScope: live.routineScope !== null,
      routineTurnEnded: live.routineTurnEnded,
      isAutoFix: this.parts.runs.autoFixSessions.has(live.id),
      isPlainToolRequest,
      toolKind: asked?.kind === 'tool' ? asked.toolKind : undefined,
      risk: computedRisk,
      heuristicRisky,
      options: request.options,
      allowFullAccess: this.parts.startOptions.allowsAgentFullAccess(live.record.agentId),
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
      const nextOptions = [...options]
      const allowIdx = nextOptions.findIndex((option) => option.kind === 'allow_once')
      if (allowIdx >= 0) nextOptions.splice(allowIdx + 1, 0, botMcpOption)
      else nextOptions.unshift(botMcpOption)
      options = nextOptions
    }
    return new Promise<PermissionAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        this.settlePermission(live, requestId, 'withdrawn')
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
              ...(plan ? { plan: { markdown: request.plan!, previous: plan.previous } } : {}),
              ...(elicitation ? { elicitation } : {}),
              risky,
              ...(request.risk ? { risk: request.risk } : {}),
              ...(request.reason ? { reason: request.reason } : {}),
              ...(request.autoReview ? { autoReview: request.autoReview } : {}),
            },
            permissionResult: null,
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
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
      const entry = live.thread.byId[request.toolEntryId]
      const tool = entry?.kind === 'tool' ? entry : undefined
      if (live.record.origin === 'routine' && !live.routineTurnEnded) {
        this.deps.routine?.current?.waiting(
          live.id,
          true,
          tool ? tool.title : t('attention.permission'),
        )
      } else if (live.record.origin === 'task' && this.deps.task?.current) {
        // A step's request needs the user as its task does, which says so once.
        this.deps.task.current.waiting(live.id, true)
      } else if (live.record.origin === 'bot_work') {
        // Bot work session requests go to the owning Bot first; only escalated items notify the user in main chat.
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
      } else {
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
  private settlePermission(
    live: Live,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): void {
    const pending = live.permissions.get(requestId)
    if (!pending) return
    live.permissions.delete(requestId)
    if (live.thread.byId[pending.toolEntryId]) {
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: pending.toolEntryId,
          changes: { permission: null, permissionResult: result },
        },
      ])
    }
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
  clearPermissions(live: Live, result: 'cancelled' | 'withdrawn', keepNonBlocking = false): void {
    for (const [requestId, pending] of [...live.permissions]) {
      if (keepNonBlocking && pending.nonBlocking) continue
      this.settlePermission(live, requestId, result)
      pending.answer('cancelled')
    }
    if (!keepNonBlocking && (live.closing || live.removing)) {
      for (const requestId of [...live.workRequests.keys()]) {
        this.parts.botEntries.settleBotWorkRequestEntry(live.id, requestId, 'withdrawn')
      }
    }
    // A new origin still waiting dies with the session's page: its card says it went unanswered.
    for (const [requestId, entryId] of [...live.origins]) {
      if (requestId.startsWith('device:')) {
        this.parts.asks.settleDeviceAccess(live.id, entryId, 'timeout')
        continue
      }
      if (requestId.startsWith('surface:')) {
        this.parts.asks.settleSurfaceAccess(live.id, entryId, 'timeout')
        continue
      }
      // A publish card waits its own time past the turn; put off when the session closes, it is
      // kept as a draft, as by Not now.
      if (requestId.startsWith('market:')) {
        if (keepNonBlocking) live.lateCards.add(entryId)
        else this.parts.asks.settleMarket(live.id, entryId, { decision: 'ended' })
        continue
      }
      // A settings card ends with its turn, changing nothing.
      if (requestId.startsWith('settings:')) {
        this.parts.asks.settleSettings(live.id, entryId, { decision: 'ended' })
        continue
      }
      // So does a Routine card.
      if (requestId.startsWith('routine:')) {
        this.parts.asks.settleRoutine(live.id, entryId, { decision: 'ended' })
        continue
      }
      // And an MCP library card.
      if (requestId.startsWith('mcp:')) {
        this.parts.asks.settleMcp(live.id, entryId, { decision: 'ended' })
        continue
      }
      // And an extension install/switch card.
      if (requestId.startsWith('extension:')) {
        this.parts.asks.settleExtension(live.id, entryId, { decision: 'ended' })
        continue
      }
      // A Bot confirmation card waits its own time past the turn; closing or stopping the
      // session settles it as ended.
      if (requestId.startsWith('bot:')) {
        const entry = live.thread.byId[entryId]
        const expired = entry?.kind === 'bot_change' && this.core.now() >= entry.expiresAt
        if (keepNonBlocking && this.parts.asks.botWaits.has(entryId) && !expired) {
          live.lateCards.add(entryId)
        } else {
          this.parts.asks.settleBot(live.id, entryId, { decision: expired ? 'expired' : 'ended' })
        }
        continue
      }
      // A Bot target authorization card waits its own time past the turn; closing or stopping the
      // session settles it as ended without granting access.
      if (requestId.startsWith('bot-target:')) {
        if (keepNonBlocking && this.parts.botAccess.isActiveBotTargetWait(live, entryId)) {
          live.lateCards.add(entryId)
        } else {
          const entry = live.thread.byId[entryId]
          const decision: 'ended' | 'expired' =
            entry?.kind === 'bot_target_access' && this.core.now() >= entry.expiresAt
              ? 'expired'
              : 'ended'
          this.parts.botAccess.settleBotTargetAccess(live.id, entryId, { decision })
        }
        continue
      }
      if (requestId.startsWith('bot-ssh:')) {
        if (keepNonBlocking) live.lateCards.add(entryId)
        else this.parts.botAccess.settleBotSshAccess(live.id, entryId, { decision: 'ended' })
        continue
      }
      // End unanswered blocking GenUI cards when the turn finishes.
      if (requestId.startsWith('genui:')) {
        this.parts.artifacts.settleGenUi(live.id, entryId, { kind: 'ended' })
        continue
      }
      // Stopping or ending a turn cancels only blocking decisions; non-blocking decisions stay
      // waiting until answered, withdrawn by the agent, or the session is archived/deleted.
      if (requestId.startsWith('decision:')) {
        const entry = live.thread.byId[entryId]
        const isBlocking =
          this.parts.decisions.decisionWaits.has(entryId) ||
          (entry?.kind === 'decision' && entry.blocking)
        if (isBlocking) {
          this.parts.decisions.settleDecisionWait(live.id, entryId, { kind: 'ended' })
        }
        continue
      }
      // Managed SSH approval cards wait their own window past a normal turn end so the user can
      // still approve or deny if the agent ended its turn without retrying a `pending` wait.
      // Closing, stopping, or detaching the session (`keepNonBlocking === false`) settles them.
      if (requestId.startsWith('ssh-access:')) {
        const entry = live.thread.byId[entryId]
        const expired =
          entry?.kind === 'ssh_access' &&
          entry.expiresAt !== null &&
          this.core.now() >= entry.expiresAt
        if (
          keepNonBlocking &&
          this.parts.ssh.sshAccessWaits.has(this.parts.ssh.sshWaitKey(live.id, entryId)) &&
          !expired
        ) {
          live.lateCards.add(entryId)
        } else {
          this.parts.ssh.settleSshAccessWait(live.id, entryId, {
            decision: expired ? 'expired' : 'ended',
          })
        }
        continue
      }
      if (requestId.startsWith('ssh-exec:')) {
        const entry = live.thread.byId[entryId]
        const expired =
          entry?.kind === 'ssh_exec' &&
          entry.expiresAt !== null &&
          this.core.now() >= entry.expiresAt
        if (
          keepNonBlocking &&
          this.parts.ssh.sshExecWaits.has(this.parts.ssh.sshWaitKey(live.id, entryId)) &&
          !expired
        ) {
          live.lateCards.add(entryId)
        } else {
          this.parts.ssh.settleSshExecWait(live.id, entryId, {
            decision: expired ? 'expired' : 'ended',
          })
        }
        continue
      }
      if (requestId.startsWith('ssh-rollout:')) {
        const entry = live.thread.byId[entryId]
        const expired =
          entry?.kind === 'ssh_exec' &&
          entry.expiresAt !== null &&
          this.core.now() >= entry.expiresAt
        if (
          keepNonBlocking &&
          this.parts.ssh.sshRolloutWaits.has(this.parts.ssh.sshWaitKey(live.id, entryId)) &&
          !expired
        ) {
          live.lateCards.add(entryId)
        } else {
          this.parts.ssh.settleSshRolloutWait(live.id, entryId, {
            decision: expired ? 'expired' : 'ended',
          })
        }
        continue
      }
      live.origins.delete(requestId)
      this.parts.asks.originRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'browser_origin' && entry.decision === null) {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision: 'timeout' } },
        ])
      }
    }
    // A step the agent asked for ends with its turn.
    if (live.ask) this.parts.computer.controlAskSettled(live.id, 'ended')
    // So does a first use of an app: the call that asked has no agent left to answer.
    for (const [requestId, entryId] of [...live.apps]) {
      live.apps.delete(requestId)
      this.parts.computer.appRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_app' && entry.decision === null) {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision: 'timeout' } },
        ])
      }
    }
    // And a setup: its call has no agent left to go on for.
    for (const [requestId, entryId] of [...live.setups]) {
      live.setups.delete(requestId)
      this.parts.computer.setupRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_setup' && entry.outcome === null) {
        this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome: 'timeout' } }])
      }
    }
    // And blocking macOS file access requests: stopping or ending the turn counts as declined.
    if (live.fileAccessRequests.size > 0) {
      this.deps.fileAccess?.stopped?.(live.id)
    }
    for (const [requestId, entryId] of [...live.fileAccessRequests]) {
      live.fileAccessRequests.delete(requestId)
      this.parts.computer.fileAccessWaitMap.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null) {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { outcome: 'declined' } },
        ])
      }
    }
    if (!keepNonBlocking) {
      // 兜底收敛未在 origins 中登记的孤儿 bot_target_access 卡片。
      this.parts.botAccess.reconcileBotTargetAccess(live, {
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
    if (
      nextStatus === 'running' &&
      this.parts.queue.hasQueuedWake(live) &&
      this.parts.waits.canWakeInterruptible(live)
    ) {
      void this.parts.queue.drainInterruptibleWait(live)
    }
  }

  respond(
    sessionId: string,
    requestId: string,
    answer:
      { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues },
    device?: FromDevice,
    relayed?: PermissionRelay,
  ): void | Promise<void> {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const workReq = live?.workRequests.get(requestId)
    if (live && workReq) {
      if (!this.deps.botWorkRequestAnswered) {
        throw notFound(t('session.waiting.permission.gone'))
      }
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
    if (!live || !pending) throw notFound(t('session.waiting.permission.gone'))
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
      return this.parts.config
        .setConfigOptionInternal(live.id, modeOptionId, targetMode, { remember: false })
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
    if (botMcpAllow && this.deps.grantBotMcpTool) {
      const { botId, server, tool, allowOnceId } = botMcpAllow
      return this.deps
        .grantBotMcpTool(botId, server, tool)
        .then(
          () => undefined,
          (error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for ${botId}: ${agentError(error).message}`,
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
                      optionId: allowOnceId,
                      kind: 'allow_once',
                    },
                  },
                },
              ])
            }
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
      const alreadySettled =
        entry.permissionResult !== null ||
        (!pending.nonBlocking && (terminalStatus || settledAnswers))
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
  private afterAnswer(live: Live): void {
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
        this.parts.compact.canAutoSteer(live)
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
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      const allow = this.parts.config.autoAllowOptionForFullAccess(live, pending)
      if (!allow) continue
      this.settlePermission(live, requestId, { optionId: allow.id, kind: allow.kind, by: 'task' })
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
