import { CONFIG as PI_CONFIG } from '../pi/options'
// A live session in memory, from `makeLive` to `dropLive`, and what its agent is told when it
// attaches: its MCP servers, permission mode, memory and prompts. Keeps the `seq` of the sessions
// that are not live, so a batch sent to one, or the session once back, continues it.

import {
  workflowPermissionForRank,
  type WorkflowPermissionMode,
  effectiveModeOf,
  type TaskPermissionPolicy,
} from '@shared/permission-modes'
import { isManagedProviderKey } from '@shared/managed-provider-key'
import { piPermissionModesEnabled } from '@shared/settings'
import {
  harnessOf,
  threadFromSnapshot,
  type SessionStatus,
  type SessionView,
  type UserContent,
} from '@shared/thread'
import { pathKey } from '../../../common/node/paths'
import { startModeIn, stripKettuToolSkills } from '../agent-config/agent-options'
import type { AgentRuntime } from '../agents'
import type {
  AgentConnection,
  McpServer,
  SessionMemory,
  SessionOptions,
  SessionTarget,
} from '../connection'
import { usesBuiltInPlan } from '../turns/plan-tool'
import type { FolderServer } from '../projects/project-settings'
import { roleBlock } from '../roles/format'
import { SERVICE_NAME } from '../service-name'
import { ToolActivity } from '../turns/session-activity'
import { newTurnScope } from '../session-updates'
import { sessionWorkspace } from '../lifecycle/session-workspace'
import {
  defaultMode,
  inheritedMode,
  isRanked,
  modeRank,
  startedMode,
  heldCeiling,
} from '../turns/started-mode'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, StartedModeHold } from './live'
import { newTitleState } from './titles'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { type MemoryToolAccess, botOnlyIndexText } from '../memory/index-text'
import { kettuAhead } from './session-values'
import { modeOptionId } from './config-values'
import { isExternalBotSource, botMemoryOnFinish } from './bot-session-values'
import { BOT_GATED_HARNESSES } from '@shared/bots'
import { scopeOfLevel } from '@shared/bot-grants'
import { createAgyAutoCompactState } from '../acp/agy-compact'
import { reportsTasks } from './agent-tasks'
import { shouldDisableDefaultModeRequestUserInput } from './default-mode-questions'
import { SUGGEST_MARKER_PROMPT } from '../turns/next-message'
import { isPluginStarter } from '@shared/plugins'
import { isExternalStarter } from '@shared/external-mcp'
import { isPiMode } from '../pi/options'

export class SessionAttach {
  /** The last `seq` of sessions that are not live, so a reopened session continues it. */
  readonly seqs = new Map<string, number>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentFile'
      | 'agentProviders'
      | 'agents'
      | 'botMainScope'
      | 'computerUseEnabled'
      | 'diagnostics'
      | 'mcp'
      | 'memory'
      | 'options'
      | 'platform'
      | 'projectFile'
      | 'projects'
      | 'settings'
      | 'skills'
      | 'toolSkills'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'botContext'
      | 'botSessions'
      | 'botTargets'
      | 'compact'
      | 'context'
      | 'decisions'
      | 'effects'
      | 'interSession'
      | 'permissions'
      | 'pluginRequests'
      | 'projectGate'
      | 'projects'
      | 'promptPrefixes'
      | 'providerEfforts'
      | 'providers'
      | 'queue'
      | 'refresh'
      | 'release'
      | 'replays'
      | 'sideQuestions'
      | 'startOptions'
      | 'subagents'
      | 'suggestions'
      | 'summaries'
      | 'titles'
      | 'toolSessions'
      | 'viewers'
      | 'waits'
    >,
  ) {}

  closedView(record: SessionRecord): SessionView {
    const pendingInterSession = this.parts.interSession.pendingInterSessionTasksFor(
      record.pendingInterSession,
    )
    return {
      id: record.id,
      agentId: record.agentId,
      ...(record.home ? { home: record.home } : {}),
      projectPath: record.projectPath,
      acpSessionId: record.acpSessionId || null,
      status: 'closed',
      title: this.core.effectiveRecordTitle(record),
      role: record.role ? { name: record.role.name, title: record.role.title } : null,
      provider: record.provider ? { ...record.provider } : null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      parentId: record.parentId,
      origin: record.origin,
      ...(record.importInfo ? { importInfo: { ...record.importInfo } } : {}),
      routine: record.routine ?? null,
      bot: record.bot ?? null,
      subagent:
        record.origin === 'subagent'
          ? {
              description: record.description,
              canCancel: false,
              stateKnown: false,
              stopReason: null,
            }
          : null,
      queue: record.queue ?? [],
      // A queue from before a close or a restart waits until the user resumes it.
      queuePaused: (record.queue?.length ?? 0) > 0,
      ...(pendingInterSession.length > 0 ? { pendingInterSession } : {}),
      ...(record.rewound ? { rewound: { turns: record.rewound.turns } } : {}),
      ...(record.noRewind ? { noRewind: true } : {}),
      ...(record.noForkRewind ? { noForkRewind: true } : {}),
      ...(record.interrupted ? { interrupted: { ...record.interrupted } } : {}),
      ...(record.origin === 'subagent'
        ? {}
        : {
            sideChat: {
              route: this.parts.sideQuestions.sideRouteOf(record.agentId),
              answerAgent: null,
              entries: [],
            },
          }),
    }
  }

  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live {
    const view: SessionView = { ...this.closedView(record), status }
    const seq = this.seqs.get(record.id) ?? 0
    const target: SessionTarget = {
      context: () => ({
        thread: live.thread,
        hasEntry: (id) => id in live.thread.byId || live.positions.has(id),
        replaying: live.replaying,
        cancelling:
          live.proactiveCompact?.aborted === true ||
          (live.turn ? live.turn.cancelRequested : live.unansweredCancel !== null),
        scope: live.scope,
        now: this.core.now(),
        nextId: () => this.core.nextId(live),
        sessionIdFor: (acpSessionId) =>
          this.core.findByAcp(record.agentId, acpSessionId)?.id ?? null,
      }),
      apply: (output) =>
        this.parts.replays.applied(() => this.parts.effects.applyOutput(live, output)),
      requestPermission: (request, signal) =>
        this.parts.permissions.requestPermission(live, request, signal),
      hasPermissionPlugins: () => this.parts.pluginRequests.listening(live),
      checkPermissionPlugin: (request, signal) =>
        this.parts.pluginRequests.check(live, request, signal),
      hasToolPlugins: () => this.parts.pluginRequests.watching(live),
      beforeTool: (request, signal) => this.parts.pluginRequests.beforeTool(live, request, signal),
      send: (text, options) => this.parts.permissions.sendForUser(live, text, options),
      requeue: (items) => this.parts.queue.requeue(live, items),
      startMode: () => startModeIn(this.deps.settings(), record.agentId) ?? null,
      readAgentFile: (file) => this.deps.agentFile?.(record.id, file) ?? Promise.resolve(null),
      readProjectFile: (file) => this.deps.projectFile?.(record.id, file) ?? Promise.resolve(null),
      hasSubagent: (acpSessionId) =>
        this.parts.subagents.hasStoredSubagent(record.agentId, acpSessionId),
      prepareSubagent: (acpSessionId) =>
        this.parts.subagents.prepareSubagentLive(live, acpSessionId),
    }
    const live: Live = {
      id: record.id,
      record,
      saved,
      thread: threadFromSnapshot({ session: view, entries: [], seq }),
      seq,
      queue: [],
      timer: null,
      timerMode: null,
      streamOnlyUpTo: 0,
      lastFlushAt: 0,
      counter: 0,
      scope: newTurnScope(),
      replaying: false,
      turn: null,
      childRunning: false,
      childStartedAt: null,
      mentioned: false,
      permissions: new Map(),
      workRequests: new Map(),
      answered: new Map(),
      origins: new Map(),
      lateCards: new Set(),
      originsAnswered: new Map(),
      apps: new Map(),
      appsAnswered: new Map(),
      setups: new Map(),
      fileAccessRequests: new Map(),
      ask: null,
      asksAnswered: new Map(),
      waitingSince: new Map(),
      activity: new ToolActivity(),
      sender: null,
      lastBrowserSender: null,
      followedBrowser: null,
      failure: null,
      signInNotices: [],
      unread: this.parts.summaries.persistedUnread(record),
      errorSeen: false,
      connection: null,
      connectionAgentId: null,
      bridgeLease: null,
      bridgeOriginUnsub: null,
      lastBridgeToken: null,
      target,
      opening: null,
      attaching: null,
      attachAbort: null,
      detaching: null,
      handoff: null,
      restart: null,
      handoffGeneration: 0,
      historyGeneration: 0,
      closing: false,
      removing: false,
      positions: new Map(),
      windowFrom: 0,
      wholeLoading: null,
      wholeUntil: 0,
      lateLoads: new Map(),
      nextPos: 0,
      dirty: new Set(),
      sessionDirty: false,
      rewrite: false,
      writes: 0,
      inFlightWrites: 0,
      checkpointPending: false,
      lastWrite: Promise.resolve(true),
      writeFailures: 0,
      retryAt: 0,
      fullNoticed: false,
      cutNoticeId: null,
      partial: false,
      emptyReplay: false,
      blobs: new Map(),
      keeper: null,
      pendingWorkflowResults: [],
      replayWorkflowResults: null,
      replayPlanItems: null,
      checkpointTimer: null,
      used: false,
      typed: false,
      first: null,
      heldFirst: null,
      promptSubmitHolds: 0,
      queuedBy: new Map(),
      queuedLanguages: new Map(),
      kettuQueued: new Map(),
      steeringInFlight: new Map(),
      interruptibleWaits: new Set(),
      wakingInterruptible: false,
      userTurn: false,
      channelTurn: false,
      ...newTitleState(),
      startValues: {},
      unansweredCancel: null,
      background: false,
      backgroundListed: false,
      stillShown: null,
      planProgressDirty: true,
      cachedPlanProgress: null,
      scheduled: 0,
      scheduledRecurring: 0,
      held: null,
      agentTurn: false,
      autoSteering: false,
      prepared: null,
      routineMode: null,
      routineScope:
        record.origin === 'bot_main' && record.bot?.botId && !record.botModeChosen
          ? (this.deps.botMainScope?.(record.bot.botId, record.agentId, record.id) ?? null)
          : record.origin === 'bot_work' &&
              !record.botModeChosen &&
              record.botWorkPermission?.level === 'read' &&
              BOT_GATED_HARNESSES.has(harnessOf(record.agentId))
            ? scopeOfLevel('read')
            : null,
      routineReadRoots: [],
      routineTurnStarted: false,
      routineTurnEnded: false,
      routineUserTakenOver: false,
      botTurn: false,
      outsideTurn: null,
      startedMode: null,
      taskPermission: record.permissionPolicy ? { ...record.permissionPolicy } : null,
      ...(record.stepAllowedPaths && record.stepAllowedPaths.length > 0
        ? { stepAllowedPaths: [...record.stepAllowedPaths] }
        : {}),
      stepStructuredReport: false,
      stepFallbackPrompt: null,
      sessionAlwaysAllow: record.sessionAlwaysAllow === true,
      idleSince: null,
      hiddenSince: this.parts.viewers.inFront(record.id) ? null : this.core.now(),
      releaseTimer: null,
      unloadTimer: null,
      agyCompletedSubagentIds: new Set(),
      releaseAfterIdle: null,
      agyPoisonedProcess: false,
      agyMcpNoticeAgentId: null,
      harnessVersion: null,
      resumeRead: null,
      lastCacheSample: null,
      compactedSinceBaseline: false,
      contextOverflowCompactTried: false,
      contextOverflowNoticeShown: false,
      agyAutoCompact: createAgyAutoCompactState(),
      proactiveCompact: null,
      modelsReadAt: null,
      modelsRead: null,
      refreshedModels: new Set(),
      contextTimer: null,
      contextDueAt: 0,
      contextDirty: false,
      contextOwed: false,
      contextRevision: 0,
      contextFailures: 0,
      contextReadAt: 0,
      usageVersion: 0,
      contextUsageVersion: 0,
      lastBreakdown: null,
      lastCompletedRequest: null,
      archiveAfterTurn: null,
      sendNext: false,
      sendNextInterSession: false,
      pendingInterSession: record.pendingInterSession ? [...record.pendingInterSession] : [],
      interSessionTimer: null,
      deliveringInterSession: false,
      setAside: null,
      setAsideDirty: false,
      cutAt: null,
      rewinding: null,
      pendingModelSwitch: null,
      pendingProviderSwitch: null,
      applyingPendingSwitch: null,
      skippedClaudeHooks: false,
      commandsObserved: false,
      commandsGeneration: this.parts.effects.skillGenOf(record.agentId),
      unreadSuggestTurnId: null,
      codexLastCompletedModel: null,
    }
    this.core.live.set(record.id, live)
    this.core.indexRecordLinks(record)
    this.deps.agents.sessionsChanged(record.agentId)
    return live
  }

  attach(live: Live, connection: AgentConnection): void {
    if (live.connection && live.connection !== connection) {
      live.connection.unregister(live.record.acpSessionId, live.target)
    }
    live.connection = connection
    live.connectionAgentId = live.record.agentId
    live.commandsGeneration = this.parts.effects.skillGenOf(live.record.agentId)
    this.parts.release.syncIdleRelease()
    connection.register(live.record.acpSessionId, live.target)
    this.parts.suggestions.syncPromptSuggestionsPaused(live)
    // An agent that reports background tasks says so with a list, empty until it has any.
    if (
      reportsTasks(connection) &&
      live.record.origin !== 'subagent' &&
      live.thread.session.background === undefined
    ) {
      this.core.update(live, { background: [] })
    }
    // Seed cached agent commands for prepared sessions whose harness emits `available_commands_update`
    // lazily (after turn 1), and always merge Kettu's `read_skill` tool skills without duplicates.
    if (live.record.origin !== 'subagent') {
      const current = live.thread.session.commands
      let base = stripKettuToolSkills(current)
      if (
        live.prepared &&
        !live.commandsObserved &&
        base.length === 0 &&
        !live.thread.session.projectConfigSkipped?.settings
      ) {
        const folderKey = live.record.scratch
          ? undefined
          : pathKey(live.record.projectPath, this.deps.platform)
        const cached = this.parts.effects.cachedCommandsOf(live.record.agentId, folderKey)
        if (cached && cached.length > 0) base = cached
      }
      const next = this.deps.toolSkills ? this.parts.effects.withToolSkills(live, base) : base
      if (
        next.length !== current.length ||
        next.some(
          (command, index) =>
            command.name !== current[index]!.name ||
            command.description !== current[index]!.description ||
            command.inputHint !== current[index]!.inputHint ||
            command.kind !== current[index]!.kind ||
            command.stackable !== current[index]!.stackable ||
            command.source?.kind !== current[index]!.source?.kind,
        )
      ) {
        this.core.update(live, { commands: next })
      }
    }
  }

  /**
   * What an attach of the session hands its agent: the Marketplace's skills, Kettu's own with them
   * while the session reaches Kettu's server, the MCP servers, the artifacts service to an agent
   * that takes MCP over HTTP while Kettu's server is on for it, then the Marketplace's servers
   * meant for its agent, and Kettu's memory while it is on. An agent that adds to its system
   * prompt when a session starts gets the guide, memory and role as one text. `aside` is for a
   * query or fork beside the session, whose own agent goes on with what it attached with.
   */
  async attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions> {
    const freshPrefix = options?.freshPrefix === true
    if (
      (freshPrefix || record.acpSessionId === '') &&
      (harnessOf(record.agentId) === 'antigravity' || harnessOf(record.agentId) === 'codex') &&
      this.parts.botSessions.isPersonalBotMain(record) &&
      record.suggestRoute === 'off' &&
      this.parts.suggestions.wantsPromptSuggestions(record)
    ) {
      delete record.suggestRoute
    }
    const project = await this.parts.projectGate.projectState(sessionId, record)
    const projectHooks = this.parts.projectGate.projectHooksGate(sessionId)
    const ownRaw = this.kettuServers(sessionId, record, runtime, freshPrefix)
    const own =
      ownRaw.length > 0 && harnessOf(record.agentId) === 'pi' && this.deps.mcp?.directTools
        ? await this.withPiDirectTools(sessionId, record, ownRaw)
        : ownRaw
    const reached = own.length > 0
    if (record.origin === 'task') {
      const live = this.core.live.get(sessionId)
      const structured = Boolean(
        this.deps.mcp && runtime && (!runtime.init.capabilities.mcpHttp || !runtime.kettu),
      )
      if (live) {
        live.stepStructuredReport = structured
        if (structured && live.stepFallbackPrompt !== null && live.first) {
          const fallbackContent: UserContent[] = [{ type: 'text', text: live.stepFallbackPrompt }]
          live.first = { ...live.first, content: fallbackContent }
          const existing = live.thread.byId[live.first.entryId]
          if (existing?.kind === 'user') {
            this.core.emit(live, [
              { op: 'entry.update', id: live.first.entryId, changes: { content: fallbackContent } },
            ])
          }
        }
        live.stepFallbackPrompt = null
      }
    }
    const skills = (await this.deps.skills?.(record, reached)) ?? {}
    // Reuse the frozen static prefix snapshot byte-for-byte when reconnecting to the same
    // acpSessionId so dynamic memory or botContext changes do not invalidate the prompt cache.
    const frozen = await this.parts.promptPrefixes.loadFrozenPromptPrefix(
      record,
      options?.freshPrefix === true,
    )
    const memory = frozen
      ? frozen.memory
        ? { text: frozen.memory.text }
        : null
      : await this.memoryFor(sessionId, record, reached)
    const role = record.role ? roleBlock(record.role.title, record.role.instructions) : null
    const workspace = sessionWorkspace(record, this.deps.platform)
    const workspacePrompt = this.parts.projects.workspacePromptFor(record, runtime, workspace)
    const botContext = frozen
      ? frozen.botContext
      : await this.parts.botContext.botMainContextFor(sessionId, record)
    const library = await this.libraryServers(
      sessionId,
      record,
      runtime,
      own,
      project.servers,
      options?.aside === true,
    )
    const suggestMode = this.parts.suggestions.suggestModeFor(record, runtime, freshPrefix)
    const planTool = this.usesPlanTool(record, runtime)
    const agySuggestRoute = this.parts.suggestions.pinnedAgySuggestRoute(
      record,
      runtime,
      freshPrefix,
    )
    const codexSuggestRoute = this.parts.suggestions.pinnedCodexSuggestRoute(record, freshPrefix)
    const append = runtime?.connection.systemPromptAppend
      ? frozen && frozen.systemPromptAppend !== undefined
        ? frozen.systemPromptAppend
        : kettuAhead(
            reached
              ? (this.deps.mcp?.guide(record.agentId, suggestMode, planTool, record, sessionId) ??
                  null)
              : null,
            memory?.text ?? null,
            role,
            workspacePrompt,
            botContext,
          )
      : null
    let providerLaunch: SessionOptions['providerLaunch']
    let officialProviderIsolation: boolean | undefined
    const harness = harnessOf(record.agentId)
    if (
      !freshPrefix &&
      !record.provider &&
      record.explicitOfficial !== true &&
      harness === 'codex' &&
      record.acpSessionId !== '' &&
      this.deps.agentProviders &&
      runtime?.connection.readSessionProvider
    ) {
      const inspected = await runtime.connection
        .readSessionProvider(record.acpSessionId)
        .catch(() => null)
      const inspectedKey = inspected?.modelProvider?.trim()
      if (inspectedKey && isManagedProviderKey(inspectedKey)) {
        const matched = await this.deps.agentProviders.findProviderByCodexKey(
          record.agentId,
          inspectedKey,
        )
        if (matched) {
          const resolvedModel =
            inspected?.model?.trim() ||
            record.model?.trim() ||
            matched.binding?.mainModel?.trim() ||
            matched.provider.models.find((m) => m.enabled)?.id ||
            matched.provider.models[0]?.id ||
            ''
          record.provider = {
            providerId: matched.provider.id,
            model: resolvedModel,
          }
          if (this.core.records.has(record.id)) {
            this.core.saveIndex(record.id)
          }
        }
      } else if (
        inspectedKey?.toLowerCase() === 'openai' &&
        this.parts.providers.shouldIsolateOfficialCodex(record.agentId)
      ) {
        officialProviderIsolation = true
      }
    }
    if (record.provider && this.deps.agentProviders) {
      // 纯静态直连参数装配：无动态网关租约，不干扰任何运行中的会话或后台上下文读取。
      const prepared = await this.deps.agentProviders.prepareSessionLaunch({
        agentId: record.agentId,
        providerId: record.provider.providerId,
        model: record.provider.model,
        projectTrusted: project.trusted,
      })
      record.provider = {
        providerId: prepared.providerId,
        model: prepared.model,
        protocol: prepared.protocol,
      }
      if (prepared.model) record.model = prepared.model
      if (this.core.records.has(record.id)) {
        this.core.saveIndex(record.id)
      }
      providerLaunch = prepared.launch
      const own = options?.aside === true ? undefined : this.core.live.get(sessionId)
      if (own) this.parts.providerEfforts.starting(own)
    } else if (record.explicitOfficial === true && harness === 'claude-code') {
      if (this.parts.providers.shouldIsolateOfficialClaude(record.agentId)) {
        // 仅当用户显式切回官方订阅（或已开启 Kettu 终端写入且默认选官方）且原生配置允许隔离时
        // 才屏蔽终端第三方覆盖；未配置服务商或原生使用自定义端点 + apiKeyHelper 时保持零侵入透传。
        officialProviderIsolation = true
      } else {
        // 原生配置已不适用官方隔离（例如已解绑全部服务商，或使用 apiKeyHelper + 自定义端点），
        // 自动清除过期的 explicitOfficial 标记以恢复受影响会话。
        delete record.explicitOfficial
        if (this.core.records.has(record.id)) {
          this.core.saveIndex(record.id)
        }
      }
    } else if (record.explicitOfficial === true && harness === 'codex') {
      if (this.parts.providers.shouldIsolateOfficialCodex(record.agentId)) {
        officialProviderIsolation = true
      }
    }
    const computerUseEnabled = this.deps.computerUseEnabled?.()
    const disableNativeComputerUse =
      computerUseEnabled === false || (reached && computerUseEnabled === true)
    const disableDefaultModeRequestUserInput = shouldDisableDefaultModeRequestUserInput(record)
    const liveForPerms = this.core.live.get(sessionId)
    const enforcePermissions =
      record.origin === 'routine' ||
      record.origin === 'task' ||
      record.origin === 'bot_work' ||
      record.startedBy !== undefined ||
      record.remoteStartedBy !== undefined ||
      (liveForPerms?.routineScope ?? null) !== null
    if (enforcePermissions) {
      await this.backfillLegacyPiStartedPolicy(liveForPerms, record)
    }
    const enforcedPermissionMode = enforcePermissions
      ? this.enforcedPermissionModeOf(liveForPerms, record)
      : undefined
    const enforcedSessionGrants =
      enforcePermissions &&
      enforcedPermissionMode !== undefined &&
      record.origin === 'user' &&
      (liveForPerms?.routineScope ?? null) === null
    const stepAllowedPaths =
      liveForPerms?.stepAllowedPaths && liveForPerms.stepAllowedPaths.length > 0
        ? [...liveForPerms.stepAllowedPaths]
        : record.stepAllowedPaths && record.stepAllowedPaths.length > 0
          ? [...record.stepAllowedPaths]
          : undefined
    return {
      mcpServers: [...own, ...library],
      ...skills,
      ...(project.trusted ? { projectTrusted: true } : {}),
      ...(project.declared.length > 0 ? { projectServers: project.declared } : {}),
      ...(projectHooks ? { projectHooks } : {}),
      ...(memory ? { memory } : {}),
      ...(disableNativeComputerUse ? { disableNativeComputerUse: true } : {}),
      ...(disableDefaultModeRequestUserInput ? { disableDefaultModeRequestUserInput: true } : {}),
      ...(record.instructionsAhead ? { promptAhead: true } : {}),
      ...(role ? { role } : {}),
      ...(workspacePrompt ? { workspace: workspacePrompt } : {}),
      ...(botContext ? { botContext } : {}),
      ...(workspace.extraRoots.length > 0 ? { additionalDirectories: workspace.extraRoots } : {}),
      ...(append ? { systemPromptAppend: append } : {}),
      ...(this.parts.suggestions.wantsPromptSuggestions(record) ? { suggestions: true } : {}),
      ...(agySuggestRoute !== undefined ? { agySuggestRoute } : {}),
      ...(codexSuggestRoute !== undefined ? { codexSuggestRoute } : {}),
      ...(harness === 'codex' &&
      !reached &&
      suggestMode === 'marker' &&
      !this.deps.mcp?.builtinsOff?.(sessionId)
        ? { suggestMarkerPrompt: SUGGEST_MARKER_PROMPT }
        : {}),
      ...(record.customTitle !== undefined ||
      record.titleSource === 'given' ||
      record.titleSource === 'written' ||
      (record.origin === 'bot_main' && !this.parts.titles.canAutoTitleBotMain(record))
        ? { titled: true }
        : {}),
      ...(record.branchLeafId !== undefined ? { branchLeafId: record.branchLeafId } : {}),
      ...(providerLaunch ? { providerLaunch } : {}),
      ...(officialProviderIsolation ? { officialProviderIsolation: true } : {}),
      // Kettu itself checks what the others do, or stands between the agent and its provider.
      ...(record.origin === 'user' && !enforcePermissions && !providerLaunch?.bridgeLease
        ? { keep: true }
        : {}),
      ...(enforcePermissions ? { enforcePermissions: true } : {}),
      ...(enforcedPermissionMode ? { enforcedPermissionMode } : {}),
      ...(enforcedSessionGrants ? { enforcedSessionGrants: true } : {}),
      ...(stepAllowedPaths ? { stepAllowedPaths } : {}),
      ...(record.importInfo?.tier === 'resumable' && record.acpSessionId !== ''
        ? { importedRemoteSessionId: record.acpSessionId }
        : {}),
    }
  }

  /**
   * Computes the authoritative workflow permission tier from a resolved `StartedModeHold` for a
   * ranked target harness.
   */
  private enforcedModeFromStartedHold(
    record: SessionRecord,
    hold: StartedModeHold,
  ): WorkflowPermissionMode {
    const harness = harnessOf(record.agentId)
    if (!isRanked(harness)) return 'ask'
    const allowFullAccess = this.parts.startOptions.allowsAgentFullAccess(record.agentId)
    const configured = startModeIn(this.deps.settings(), record.agentId)
    const rememberedRaw = this.deps.options?.rememberedOf(record.agentId)?.[
      modeOptionId(record.agentId) ?? ''
    ]
    const agentMode =
      hold.byPlugin || (hold.scope === 'same-scope' && hold.starter === null)
        ? harness === 'pi' && !piPermissionModesEnabled(this.deps.settings())
          ? (configured ?? hold.wanted ?? 'full-access')
          : (configured ??
            (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
            defaultMode(harness))
        : (configured ?? defaultMode(harness))
    const ceiling = hold.ceiling ?? heldCeiling(hold, harness, agentMode)
    const inherits = hold.scope === 'same-scope' && hold.starter !== null && !hold.byPlugin
    const fallback = inherits ? inheritedMode(harness, ceiling, { allowFullAccess }) : agentMode
    const effective = startedMode(harness, hold.wanted ?? fallback, ceiling, { allowFullAccess })
    return workflowPermissionForRank(modeRank(harness, effective) ?? 1)
  }

  /**
   * Resolves a same-scope `StartedModeHold` for a legacy pre-v0.1.78 `startedBy` Pi user
   * sub-session that lacks a persisted `permissionPolicy`. Returns `null` (fail-closed to `'ask'`)
   * whenever the starter session is missing, non-local, mismatched, or cross-scope.
   */
  private resolveLegacyPiStartedHold(
    record: SessionRecord,
  ): { starterRecord: SessionRecord; hold: StartedModeHold } | null {
    if (
      harnessOf(record.agentId) !== 'pi' ||
      record.origin !== 'user' ||
      record.startedBy === undefined ||
      record.permissionPolicy !== undefined
    ) {
      return null
    }
    const starterId = record.startedBy
    if (isPluginStarter(starterId) || isExternalStarter(starterId)) return null
    const starterRecord = this.core.live.get(starterId)?.record ?? this.core.records.get(starterId)
    if (!starterRecord) return null
    const modeId = modeOptionId(record.agentId) ?? PI_CONFIG.mode
    const rawSavedMode = record.config?.[modeId]
    const savedMode =
      typeof rawSavedMode === 'string' && isPiMode(rawSavedMode) ? rawSavedMode : null
    const hold = this.parts.startOptions.resolveStartedHold(
      {
        agentId: record.agentId,
        ...(record.parentId !== null ? { parentId: record.parentId } : {}),
        startedBy: starterId,
        startedMode: { starter: null, wanted: savedMode },
      },
      record.projectPath,
    )
    if (hold.scope !== 'same-scope') return null
    return { starterRecord, hold }
  }

  /**
   * Lazily backfills `permissionPolicy` on reload for legacy pre-v0.1.78 `startedBy` Pi user
   * sub-sessions whose same-scope parent still exists locally, checking the parent's stored thread
   * config when its index record lacks a saved mode. Fails closed without widening when the parent
   * is gone or cross-scope.
   */
  private async backfillLegacyPiStartedPolicy(
    live: Live | undefined,
    record: SessionRecord,
  ): Promise<void> {
    if ((live?.routineScope ?? null) !== null || live?.startedMode) return
    if ((live?.taskPermission ?? record.permissionPolicy ?? null) !== null) return
    const resolved = this.resolveLegacyPiStartedHold(record)
    if (!resolved) return
    let { hold } = resolved
    const { starterRecord } = resolved
    const starterHarness = harnessOf(starterRecord.agentId)
    const starterPiNative =
      starterHarness === 'pi' && !piPermissionModesEnabled(this.deps.settings())
    if (
      !this.core.live.has(starterRecord.id) &&
      isRanked(starterHarness) &&
      !starterPiNative &&
      !this.parts.toolSessions.savedModeRankOfRecord(starterRecord).hasMode &&
      (starterRecord.origin === 'user' ||
        (starterRecord.origin === 'bot_main' && starterRecord.botModeChosen))
    ) {
      const storedConfig = await this.parts.toolSessions.toolConfig(starterRecord)
      if (effectiveModeOf(starterRecord.agentId, storedConfig) !== null) {
        hold = {
          ...hold,
          starter: this.parts.toolSessions.starterRankFromConfig(
            starterRecord.agentId,
            storedConfig,
          ),
        }
      }
    }
    const level = this.enforcedModeFromStartedHold(record, hold)
    const policy: TaskPermissionPolicy = { source: 'inherited', level }
    record.permissionPolicy = policy
    if (live) live.taskPermission = { ...policy }
    if (this.core.records.get(record.id) === record) {
      this.core.saveIndex(record.id)
    }
  }

  /**
   * Computes the authoritative permission tier enforced inside adapters such as Pi when
   * `enforcePermissions` is active and opt-in interactive permission modes are off.
   * Returns `undefined` when an outer `routineScope` is active so every tool call defers to
   * `withinResolvedScope` in `askPermission`.
   */
  enforcedPermissionModeOf(
    live: Live | undefined,
    record: SessionRecord,
  ): WorkflowPermissionMode | undefined {
    if ((live?.routineScope ?? null) !== null) return undefined
    const harness = harnessOf(record.agentId)
    if (live?.startedMode && isRanked(harness)) {
      return this.enforcedModeFromStartedHold(record, live.startedMode)
    }
    const policy = live?.taskPermission ?? record.permissionPolicy ?? null
    if (policy?.level) return policy.level
    const legacy = this.resolveLegacyPiStartedHold(record)
    if (legacy) return this.enforcedModeFromStartedHold(record, legacy.hold)
    if (record.startedBy !== undefined || record.remoteStartedBy !== undefined) return 'ask'
    return undefined
  }

  /**
   * Kettu's memory as the session starts with it, while memory is on: the index of its project's
   * memory and global memory, or global memory alone for a session outside Kettu's projects.
   * `tools`: the agent reaches Kettu's server, and with it the memory tools.
   */
  async memoryFor(
    sessionId: string,
    record: SessionRecord,
    tools: boolean,
  ): Promise<SessionMemory | null> {
    const memory = this.deps.memory
    if (!memory) return null
    if (this.deps.mcp?.memoryDisabled?.() === true) return null
    const globalProjectOn = memory.enabled
    const isBotSession = record.origin === 'bot_main' || Boolean(record.bot)
    const botOn = isBotSession && (memory.botEnabled ?? memory.enabled)
    if (!globalProjectOn && !botOn) return null
    const memoryTools: boolean | MemoryToolAccess = tools
      ? (this.deps.mcp?.memoryTools?.(sessionId) ?? true)
      : false
    const canWriteMemory = typeof memoryTools === 'boolean' ? memoryTools : memoryTools.write
    const project = this.deps.projects.find(record.projectPath)?.path ?? null
    try {
      const text = globalProjectOn
        ? await memory.index(project, memoryTools, botOn)
        : memory.botOnlyIndex
          ? memory.botOnlyIndex(memoryTools)
          : botOnlyIndexText({ tools: memoryTools })
      // The main chat gets its Bot's memory in its own context block.
      const bot = botOn && record.origin !== 'bot_main' ? record.bot : null
      if (!bot || !memory.botIndex) return { text }
      const own = await memory.botIndex(bot.botId, memoryTools)
      const name = bot.botName ?? bot.botId
      const heading = globalProjectOn
        ? "Bot memory (layer: bot, this Bot's own; on conflict the project's memory wins, then this, then global):"
        : "Bot memory (layer: bot, this Bot's own):"
      const block = [
        `<kettu-bot-memory bot="${name}">`,
        heading,
        own,
        ...(bot.role === 'work' && canWriteMemory
          ? [
              botMemoryOnFinish(
                isExternalBotSource(bot.sourceKind),
                globalProjectOn && project !== null,
              ),
            ]
          : []),
        '</kettu-bot-memory>',
      ].join('\n')
      return { text: `${block}\n${text}` }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read Kettu's memory for ${sessionId}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /** Attaches the session's resolved upfront direct tool names onto Kettu's HTTP MCP server for Pi. */
  private async withPiDirectTools(
    sessionId: string,
    record: SessionRecord,
    servers: readonly McpServer[],
  ): Promise<McpServer[]> {
    const directTools = await this.deps.mcp?.directTools?.(sessionId, record).catch(() => undefined)
    if (!directTools) return [...servers]
    return servers.map((server) =>
      server.type === 'http' && server.name === SERVICE_NAME ? { ...server, directTools } : server,
    )
  }

  /** The artifacts service, for an agent that takes MCP over HTTP while Kettu's server is on for it. */
  kettuServers(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    freshPrefix = false,
  ): McpServer[] {
    if (!this.deps.mcp || !runtime) return []
    return runtime.init.capabilities.mcpHttp && runtime.kettu
      ? this.deps.mcp.servers(
          sessionId,
          record,
          runtime.connection,
          this.parts.suggestions.suggestModeFor(record, runtime, freshPrefix),
          this.usesPlanTool(record, runtime),
        )
      : []
  }

  /** Whether Kettu's `set_plan` MCP tool and prompt are exposed for this session. */
  usesPlanTool(record: SessionRecord, runtime: AgentRuntime | null | undefined): boolean {
    return !usesBuiltInPlan(record.agentId, runtime?.init.version)
  }

  private async libraryServers(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    own: McpServer[],
    project: readonly FolderServer[],
    aside: boolean,
  ): Promise<McpServer[]> {
    if (!this.deps.mcp || !runtime) return []
    const live = this.core.live.get(sessionId)
    if (live && !aside) {
      live.libraryPrint = this.deps.mcp.libraryPrint?.(record)
      live.extensionPrint = this.deps.mcp.extensionPrint?.(record)
      if (live.thread.session.mcpChanged?.length) this.core.update(live, { mcpChanged: [] })
      this.parts.refresh.clearRestartHint(live)
    }
    const servers = await this.deps.mcp.library(
      sessionId,
      record,
      runtime.connection,
      runtime.init.capabilities,
      own.map((server) => server.name),
      project,
      aside,
    )
    // Remembered while they are in the library, to count what a restart takes away.
    this.deps.mcp.toolNames?.(sessionId)
    return servers
  }

  /** The last `seq` sent for a session that is not live. */
  lastSeq(sessionId: string): number {
    return this.seqs.get(sessionId) ?? 0
  }

  /** The `seq` of the next batch for a session that is not live. */
  nextSeq(sessionId: string): number {
    const seq = this.lastSeq(sessionId) + 1
    this.seqs.set(sessionId, seq)
    return seq
  }

  forget(sessionId: string): void {
    this.seqs.delete(sessionId)
  }

  dropLive(live: Live, options?: { unload?: boolean }): void {
    this.parts.botContext.forget(live.id)
    this.parts.botAccess.forget(live.id)
    this.parts.suggestions.stopSuggesting(live.id)
    // 兜底结算并清理任何残留的 Bot 目标授权卡片与定时器，防止绕过 closeOne 的路径遗留未决状态。
    this.parts.botTargets.reconcileBotTargetAccess(live, {
      force: 'ended',
      notify: false,
      persistNow: false,
    })
    if (!options?.unload) {
      for (const [, resolve] of this.parts.decisions.decisionWaits.takeSession(live.id)) {
        resolve({ kind: 'ended' })
      }
    }
    this.parts.projectGate.leave(live)
    this.core.flushPatches(live)
    if (live.checkpointTimer) clearTimeout(live.checkpointTimer)
    if (live.releaseTimer) clearTimeout(live.releaseTimer)
    if (live.unloadTimer) clearTimeout(live.unloadTimer)
    this.parts.context.dropReads(live)
    this.parts.titles.cancelListedRead(live)
    if (live.interSessionTimer) clearTimeout(live.interSessionTimer)
    live.interSessionTimer = null
    if (live.proactiveCompact) this.parts.compact.cancelProactiveCompact(live)
    if (live.turn?.fallback) clearTimeout(live.turn.fallback)
    if (live.turn) {
      this.parts.waits.disarmSilentStall(live.turn)
      this.parts.waits.disarmModelWait(live.turn)
    }
    live.connection?.unregister(live.record.acpSessionId, live.target, options)
    this.parts.providers.releaseLiveBridgeLease(live)
    this.deps.mcp?.detached(live.id)
    this.seqs.set(live.id, live.seq)
    this.core.live.delete(live.id)
    this.core.unindexRecordLinks(live.id)
    this.parts.release.syncIdleRelease()
    this.parts.activity.updateBusy(live.id)
    this.deps.agents.sessionsChanged(live.record.agentId)
  }
}
