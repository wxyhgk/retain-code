// Live sessions: the authoritative thread state, prompts, permissions, cancellation, the
// session lifecycle, sub-sessions, and the session index. The work is done by the parts in
// `sessions/`, one for each topic; this is what the rest of the host sees of them.

import type { PageWindowOptions, ImageMode, StoredBlob } from './threads/model'
import {
  type PageWindow,
  harnessOf,
  type AgentId,
  type BotChangeOutcome,
  type BotChannelReplyEntry,
  type BotDeliveryEntry,
  type BotHandoffDispatchRef,
  type BotNoticeEntry,
  type BotReceiptJob,
  type BotSshAccessDecision,
  type BotWorkRequestEntry,
  type ComputerUseView,
  type ExtensionChangeEntry,
  type ExtensionChangeOutcome,
  type ExtensionInstallPreview,
  type FileAccessEntry,
  type FormValues,
  type FromChannel,
  type FromDevice,
  type FromKettuEvent,
  type FromSession,
  type GenUiEntry,
  type MarketPublishOutcome,
  type McpChangeEntry,
  type McpChangeOutcome,
  type OlderPage,
  type PlanItem,
  type ProblemReportOutcome,
  type ProjectMcpDecision,
  type QuestionAnswer,
  type QueuedComments,
  type QueuedPrompt,
  type RoutineChangeOutcome,
  type SessionProviderView,
  type SessionSnapshot,
  type SettingChangeItem,
  type SettingsChangeOutcome,
  type StopReason,
  type SurfaceAccessBrowserUpload,
  type TaskDeliveryEntry,
  type ThreadEntry,
  type ToolEntry,
  type UserContent,
  type HarnessId,
  type SlashCommand,
  type ApprovedWorkflowNotice,
  type ThreadState,
} from '@shared/thread'
import { isSuspiciousAgyModelShrink } from './acp/agy-model'
import type {
  AgentStatus,
  ArchivedSessionsPage,
  ArchivedSessionsStats,
  AttachmentBytes,
  ContextBreakdown,
  ConversationHit,
  DelegateAgentsResult,
  HostParams,
  ImportableSession,
  LightAgent,
  OutlineEntry,
  OutlineTitle,
  PlanLimit,
  Project,
  RemoteDelegationRecordParams,
  RetrySwitchAgentParams,
  ReturnedMessage,
  RunningWork,
  SearchIndexing,
  SessionBranchesResult,
  SessionFindMatch,
  SessionListDelta,
  SessionOutputs,
  SessionPinScope,
  SessionSummary,
  SessionSummaryResult,
  SessionUsageItem,
  SideChatAgent,
  SideChatAskResult,
  SideChatImageInput,
} from '@shared/agent-host'
import type { SessionProviderSwitchResult } from '@shared/agent-providers'
import type {
  BotGrantAsk,
  BotGrantLevel,
  BotHostProjectMode,
  BotSessionRef,
  BotSshGrantLevel,
  BotTargetAccessDecision,
  BotTargetAccessOutcome,
  BotWorkDeliveryAnswer,
  BotWorkDeliveryOp,
  BotWorkPermissionAnswer,
  BotWorkVisibility,
} from '@shared/bots'
import type { BrowserOriginAnswer, BrowserOriginDecision } from '@shared/browser'
import type {
  ComputerApp,
  ComputerAppAnswer,
  ComputerAppDecision,
  ComputerSetupOutcome,
  ComputerSetupStep,
} from '@shared/computer-use'
import type { ContextEstimates } from '@shared/context'
import type {
  ControlOutcome,
  ControlStep,
  ControlSurface,
  SurfaceAccessAnswer,
  SurfaceAccessDecision,
} from '@shared/control'
import type { ControlChange } from '@shared/control-tree'
import type { DecisionAnswerKind } from '@shared/decision'
import type { DeviceAccessAnswer, DeviceAccessDecision } from '@shared/device-agent'
import type { FileAccessCopiedFile, FileAccessReopenFile } from '@shared/file-access'
import type { GenUiState } from '@shared/genui'
import type { SessionWorktree } from '@shared/git'
import type { BusySession } from '@shared/host-control'
import type {
  RemoteSessionInspect,
  RemoteStarterRef,
  RemoteToolMarkReadResult,
  ReportPendingWork,
  RemoteToolSwitchAgentResult,
  RemoteSessionPermission,
  RemoteStepPaths,
} from '@shared/host-dispatch'
import type { PublishVisibility, PublishListingText } from '@shared/market-publish'
import type { MemoryDecision } from '@shared/memory'
import type {
  ModelRequestRaw,
  ModelRequestsOverview,
  ModelRequestsPage,
} from '@shared/model-requests'
import type { TaskPermissionPolicy, WorkflowPermissionMode } from '@shared/permission-modes'
import type { PermissionRelay } from '@shared/plugin-channels'
import type {
  AllowProjectConfigResult,
  ProjectConfigConsentRow,
  TrustGeminiFolderResult,
} from '@shared/project-config-consent'
import type { ProjectMcpOverview } from '@shared/project-mcp-view'
import type { PermissionScope, RoutineHold } from '@shared/routines'
import type { SshLeaseDurationMinutes } from '@shared/ssh-vault'
import type { TurnUndoFileDigest, TurnUndoPreview, TurnUndoResult } from '@shared/turn-undo'
import type { UpdateResumeFile, UpdateResumeSession } from '@shared/update-resume'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { pathKey } from '../../common/node/paths'
import { hasModelOption } from './agent-config/agent-options'
import type { ArtifactWrite } from './artifacts/entries'
import type { ChatTurn } from './bots/channel-chats'
import type { BotDeliveryReport } from './bots/delivery'
import type { BotAnswer, BotAsk, BotTargetAccessAnswer, BotTargetAccessAsk } from './bots/tools'
import type { HistoryPage, RenderedTurn } from './turns/carried-context'
import type { SideQuestionOverrides } from './connection'
import type {
  DecisionCreateRequest,
  DecisionCreateResult,
  DecisionUpdateRequest,
  DecisionUpdateResult,
} from './decision/tools'
import { isDiskFullError } from './system/disk-full'
import type { FileAccessAskInfo, FileAccessSettleInfo } from './file-access/service'
import type {
  GenUiCreateRequest,
  GenUiCreateResult,
  GenUiUpdateRequest,
  GenUiUpdateResult,
} from './genui/tools'
import type { GitEventDraft } from './git/api'
import type { InboxSessionMeta } from './inbox/auto-report'
import type { ExtensionAnswer, ExtensionAsk } from './marketplace/extension-tools'
import type { McpAnswer, McpAsk } from './marketplace/mcp-tools'
import type { MarketAnswer, MarketAsk } from './marketplace/publish-tools'
import type { MarkerSuggestStatus } from './turns/next-message-marker'
import type { ReportDraft } from './turns/report-tool'
import type { RoutineSessionStart } from './routines/hooks'
import type { RoutineAnswer, RoutineAsk } from './routines/tools'
import type {
  ToolChoices,
  ToolDelivery,
  ToolMode,
  ToolSession,
  ToolStopResult,
} from './session-tools'
import type {
  BotWorkPermissionSnapshot,
  MemoryProposal,
  MemoryWritten,
  SessionManagerDeps,
} from './sessions/deps'
import type { OriginTarget, PrepareParams, TurnSender, StartedModeAsk } from './sessions/live'
import type { SessionTitles } from './sessions/titles'
import type { SettingsAnswer, SettingsAsk } from './settings/tools'
import type { SshSessionMode } from './ssh/policy'
import type {
  BotSshAnswer,
  BotSshAskDraft,
  SshAccessAnswer,
  SshAccessAskDraft,
  SshAlertDraft,
  SshExecAnswer,
  SshExecAskDraft,
  SshRolloutAnswer,
} from './ssh/tools'
import type { ModeRank, StartedScope } from './turns/started-mode'
import type { JsonFile, SessionRecord, WorktreeRecord } from './storage'
import type {
  PendingSessionRequest,
  StepSendDelivery,
  StepSendOptions,
  TaskStepStart,
} from './workflow/engine'
import type { WorktreeBranchRemoval, WorktreeInspection } from './worktrees/api'
import type { SetupLog, WorktreeManager } from './worktrees/manager'
import type { SessionCore } from './sessions/core'
import { createSessionParts, type SessionParts } from './sessions/parts'
import type { LeavingBotChats } from './sessions/moved-bot-chats'
import type { AccessTier, GateAction, GateDecision } from './permission-gates'
import type { StartFromToolParams } from './sessions/start-from-tool'
import type { SessionFailureReason } from '@shared/session-failure'
import type {
  SessionImportParams,
  SessionImportBatchParams,
  SessionImportBatchResult,
  PreviewImportableParams,
  SessionImportPreview,
  ImportableTitlesParams,
  ImportableTitlesResult,
  DiscoverImportableParams,
  DiscoverImportableResult,
} from '@shared/session-import'
import type { ImportedLookupMatch } from './session-import/discovery-service'
import type { ToolSwitchAgentParams } from './session-tools/types'
import type { SessionHandoffs } from './sessions/handoffs'
import type { IdleArchiveHold } from './sessions/idle-archive'
import type { TurnOrigin } from './turn-origin'
import type { BotWorkActivitySnapshot } from './sessions/thread-activity'
import type { BotMainSessionPrepareParams } from './sessions/create-types'

export { type TurnSender } from './sessions/live'
export {
  type BotWorkPermissionReason,
  type BotWorkPermissionSnapshot,
  SESSION_TIMINGS,
  type SessionEvents,
  type SessionManagerDeps,
  type SessionMemoryDeps,
  type SessionTimings,
} from './sessions/deps'

/** Each method is explained where a part implements it. */
export class SessionManager {
  private readonly core: SessionCore
  private readonly parts: SessionParts
  readonly hostId: string
  readonly sends: SessionParts['sends']
  readonly runningTurns: SessionParts['runningTurns']
  readonly runRetention: SessionParts['runRetention']
  readonly steering: SessionParts['steering']
  readonly pluginRouting: SessionParts['pluginRouting']
  readonly pluginMessages: SessionParts['pluginMessages']
  readonly emptyRetry: SessionParts['emptyRetry']
  readonly worktrees: SessionParts['worktreesUnit']
  readonly worktreeFolders: SessionParts['worktreeFolders']
  readonly movedChats: SessionParts['movedChats']
  readonly pluginSessions: SessionParts['pluginSessions']
  /** Unsubscribe callbacks for direct JsonFile write observers owned by SessionManager. */
  private readonly fileWatchers: (() => void)[] = []

  constructor(private readonly deps: SessionManagerDeps) {
    const { core, parts } = createSessionParts(deps)
    this.core = core
    this.parts = parts
    this.hostId = core.hostId
    this.sends = parts.sends
    this.runningTurns = parts.runningTurns
    this.runRetention = parts.runRetention
    this.steering = parts.steering
    this.pluginRouting = parts.pluginRouting
    this.pluginMessages = parts.pluginMessages
    this.emptyRetry = parts.emptyRetry
    this.worktrees = parts.worktreesUnit
    this.worktreeFolders = parts.worktreeFolders
    this.movedChats = parts.movedChats
    this.pluginSessions = parts.pluginSessions
    deps.agents.hooks = {
      liveSessions: (agentId) => this.parts.activity.connectedCount(agentId),
      activeSessions: (agentId) => this.parts.activity.connectedCount(agentId, false),
      busySessions: (agentId) => this.parts.activity.busyCount(agentId),
      activeTurnSessions: (agentId) => this.parts.activity.activeTurnCount(agentId),
      agentExited: (agentId, info) => this.parts.failures.agentExited(agentId, info),
      signedIn: (agentId) => this.parts.failures.agentSignedIn(agentId),
      accountChanged: (agentId) => this.parts.failures.accountChanged(agentId),
      optionsKnown: (agentId) => !deps.options || deps.options.known(agentId),
      optionsMeta: (agentId) => {
        const entry = deps.options?.get(agentId)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: deps.options?.configFingerprint(agentId) ?? null,
          program: deps.options?.programOf(agentId) ?? null,
          hasModelOption: hasModelOption(entry.config),
          config: entry.config,
        }
      },
      optionsFingerprintSeen: (agentId, fingerprint) => {
        deps.options?.setConfigFingerprint(agentId, fingerprint)
      },
      optionsProgramSeen: (agentId, program) => deps.options?.setProgram(agentId, program),
      modelsNamed: (agentId, ids) => deps.options?.modelsNamed(agentId, ids),
      optionsSeen: (agentId, config, folder, modelLevels, modelSpeeds, options) => {
        if (this.parts.create.isDegradedAgyConfig(agentId, config, { requireModelOption: true }))
          return
        if (
          harnessOf(agentId) === 'antigravity' &&
          !options?.allowAgyShrink &&
          deps.options &&
          isSuspiciousAgyModelShrink(deps.options.get(agentId)?.config ?? [], config)
        ) {
          return
        }
        deps.options?.started(
          agentId,
          config,
          pathKey(folder, deps.platform),
          modelLevels,
          modelSpeeds,
          options,
        )
        if (harnessOf(agentId) === 'antigravity' && hasModelOption(config)) {
          this.parts.models.clearModelsRefreshed(agentId)
        }
        this.parts.models.propagateFreshModels(agentId, folder, config, null)
      },
      dropPrepared: (agentId) => this.parts.prepared.dropPreparedFor(agentId),
      configChanged: (agentId) => this.parts.refresh.configChanged(agentId),
    }
    const watchFile = (file: { onWrite?: JsonFile<unknown>['onWrite'] } | undefined): void => {
      if (!file?.onWrite) return
      this.fileWatchers.push(
        file.onWrite((outcome) => {
          if (outcome.ok) this.parts.checkpoints.noteDiskWriteSucceeded(outcome.file)
          else if (isDiskFullError(outcome.error))
            this.parts.checkpoints.reportDiskFull(outcome.file)
        }),
      )
    }
    watchFile(deps.file)
    watchFile(deps.returned)
    watchFile(deps.sends)
    if (deps.agentProviders?.onChange) {
      this.fileWatchers.push(
        deps.agentProviders.onChange((agentId, config, meta) => {
          this.parts.providers.reconcileAgentProvidersChanged(agentId, config, meta)
        }),
        deps.agentProviders.library.onProvidersChanged?.(() =>
          this.parts.providerEfforts.changed(),
        ) ?? (() => {}),
      )
    }
    deps.file.setSerializeRaw?.((data) => this.core.serializeSessionsFile(data))
  }

  async flush(): Promise<void> {
    await this.parts.promptPrefixes.flush()
    await Promise.all([
      this.deps.file.flush(),
      this.deps.runningSessions?.flush(),
      this.deps.returned.flush(),
      this.sends.flush(),
      this.deps.projectMcp?.flush(),
      this.deps.projectHooks?.flush(),
      this.parts.folderQuestions.flush(),
      this.deps.options?.flush(),
      this.deps.prepared?.flush(),
    ])
    if (this.parts.promptPrefixes.isSweepPending()) {
      await this.parts.promptPrefixes.sweepPromptPrefixes()
    }
  }

  /** Re-localizes cached Kettu-managed OMP mode options on unattached sessions after a locale change. */
  localeChanged(): void {
    this.parts.pages.localeChanged()
  }

  /**
   * Before a clean exit: records any actively running user sessions for restart recovery, pending
   * patches go out, every thread is stored as it stands, and turns are left as they are, but a
   * first message not sent yet waits in its queue. No checkpoint follows.
   */
  shutdown(): void {
    this.parts.recovery.shutdown()
    this.parts.upstreamTitles.shutdown()
    this.core.commandProbeCache.clear()
    this.core.commandProbes.clear()
    this.core.stopped = true
    for (const live of this.core.live.values()) {
      // 应用退出落盘前先结算未决的 bot_target_access 卡片并清理定时器，避免重启后残留 outcome=null。
      this.parts.botTargets.reconcileBotTargetAccess(live, {
        force: 'ended',
        notify: false,
        persistNow: false,
      })
      this.parts.create.holdFirst(live)
      this.core.flushPatches(live)
      if (live.proactiveCompact) this.parts.compact.cancelProactiveCompact(live)
      if (live.turn?.fallback) {
        clearTimeout(live.turn.fallback)
        live.turn.fallback = null
      }
      if (live.turn) {
        this.parts.failures.abortAgyPoisonRetryWait(live.turn)
        this.parts.waits.disarmSilentStall(live.turn)
        this.parts.waits.disarmModelWait(live.turn)
      }
      if (live.releaseTimer) {
        clearTimeout(live.releaseTimer)
        live.releaseTimer = null
      }
      if (live.contextTimer) {
        clearTimeout(live.contextTimer)
        live.contextTimer = null
      }
      this.parts.titles.cancelListedRead(live)
      if (live.interSessionTimer) {
        clearTimeout(live.interSessionTimer)
        live.interSessionTimer = null
      }
      if (live.prepared?.idleTimer) {
        clearTimeout(live.prepared.idleTimer)
        live.prepared.idleTimer = null
      }
      if (live.prepared?.unwatch) {
        live.prepared.unwatch()
        live.prepared.unwatch = null
      }
      this.parts.providers.releaseLiveBridgeLease(live)
      this.parts.checkpoints.checkpoint(live, { afterShutdown: true, final: true })
    }
    this.parts.botAccess.shutdown()
    this.parts.ssh.shutdown()
    this.parts.decisions.shutdown()
    this.parts.cards.shutdown()
    this.parts.asks.shutdown()
    this.parts.reports.shutdown()
    this.parts.idleCompacts.clear()
    this.parts.effects.shutdown()
    this.parts.limits.shutdown()
    this.parts.queue.shutdown()
    this.parts.sideChat.shutdown()
    this.parts.suggestions.shutdown()
    this.parts.viewers.shutdown()
    this.parts.promptPrefixes.shutdown()
    for (const unsubscribe of this.fileWatchers.splice(0)) unsubscribe()
  }

  load(): Promise<void> {
    return this.core.load()
  }

  has(sessionId: string): boolean {
    return this.core.has(sessionId)
  }

  /** The thread of a session held in memory, as its patches left it; null for one at rest. */
  liveThread(sessionId: string): ThreadState | null {
    return this.core.live.get(sessionId)?.thread ?? null
  }

  title(sessionId: string): string | null | undefined {
    return this.core.title(sessionId)
  }

  sessionOf(connection: object, id: string): string | null {
    return this.core.sessionOf(connection, id)
  }

  isSubagentCall(connection: object, id: string): boolean {
    return this.core.isSubagentCall(connection, id)
  }

  runningTurn(sessionId: string): object | null {
    return this.core.runningTurn(sessionId)
  }

  allRecords(): Iterable<SessionRecord> {
    return this.core.allRecords()
  }

  isUnreadable(sessionId: string): boolean {
    return this.core.isUnreadable(sessionId)
  }

  get unreadable(): SessionCore['unreadable'] {
    return this.core.unreadable
  }

  isSessionArchived(sessionId: string): boolean {
    return this.core.isSessionArchived(sessionId)
  }

  hasOpenSessionWork(sessionId: string): boolean {
    return this.core.hasOpenSessionWork(sessionId)
  }

  refreshRoutineTitles(routineId: string): void {
    this.core.refreshRoutineTitles(routineId)
  }

  moveProvider(fromId: string, toId: string): void {
    this.core.moveProvider(fromId, toId)
  }

  archiveByAgent(sessionId: string, byAgent: string): Promise<void> {
    return this.parts.toolSessions.archiveByAgent(sessionId, byAgent)
  }

  cascadeDescendants(sessionId: string): SessionRecord[] {
    return this.parts.stop.cascadeDescendants(sessionId)
  }

  worktreeUsers(path: string): SessionRecord[] {
    return this.worktrees.worktreeUsers(path)
  }

  browserSession(sessionId: string): string | null {
    return this.core.browserSession(sessionId)
  }

  browserSender(sessionId: string): TurnSender | null {
    return this.core.browserSender(sessionId)
  }

  sessionProject(sessionId: string): string | null {
    return this.core.sessionProject(sessionId)
  }

  sessionProjectOwner(sessionId: string): string | null {
    return this.core.sessionProjectOwner(sessionId)
  }

  summary(sessionId: string): SessionSummary {
    return this.parts.summaries.summary(sessionId)
  }

  list(projectPath?: string, options?: { excludeArchived?: boolean }): SessionSummary[] {
    return this.parts.summaries.list(projectPath, options)
  }

  projectActivitySnapshot(shownBotIds?: ReadonlySet<string>): {
    byProject: Map<string, number>
    noProject: number
  } {
    return this.parts.summaries.projectActivitySnapshot(shownBotIds)
  }

  listArchived(params?: HostParams<'sessions.listArchived'>): ArchivedSessionsPage {
    return this.parts.summaries.listArchived(params)
  }

  archivedStats(): ArchivedSessionsStats {
    return this.parts.summaries.archivedStats()
  }

  archivedSessionCount(): number {
    return this.parts.summaries.archivedSessionCount()
  }

  summaryLookup(sessionId: string, options?: { includeFamily?: boolean }): SessionSummaryResult {
    return this.parts.summaries.summaryLookup(sessionId, options)
  }

  activitySummaries(now: number): SessionSummary[] {
    return this.parts.summaries.activitySummaries(now)
  }

  listDelta(
    since: number,
    projectPath?: string,
    options?: { excludeArchived?: boolean },
  ): SessionListDelta {
    return this.parts.summaries.listDelta(since, projectPath, options)
  }

  sessionFolders(): string[] {
    return this.parts.projects.sessionFolders()
  }

  isSessionProjectPath(canonical: string): boolean {
    return this.parts.projects.isSessionProjectPath(canonical)
  }

  worktreeProject(folder: string): string | null {
    return this.parts.projects.worktreeProject(folder)
  }

  worktreeByFolder(canonical: string): { record: SessionRecord; worktree: WorktreeRecord } | null {
    return this.parts.projects.worktreeByFolder(canonical)
  }

  isSessionWorktree(canonical: string): boolean {
    return this.parts.projects.isSessionWorktree(canonical)
  }

  sessionFolder(sessionId: string): string | null {
    return this.core.sessionFolder(sessionId)
  }

  workflowToolCalled(sessionId: string, toolName: string, result: CallToolResult): void {
    this.parts.plans.workflowToolCalled(sessionId, toolName, result)
  }

  planSet(sessionId: string, items: PlanItem[]): boolean {
    return this.parts.plans.planSet(sessionId, items)
  }

  reportDrafted(sessionId: string, draft: ReportDraft): 'added' | 'none' | 'open' | 'daily' {
    return this.parts.cards.reportDrafted(sessionId, draft)
  }

  answerReport(
    sessionId: string,
    entryId: string,
    outcome: ProblemReportOutcome,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.cards.answerReport(sessionId, entryId, outcome, device)
  }

  artifactWritten(sessionId: string, write: ArtifactWrite): void {
    this.parts.cards.artifactWritten(sessionId, write)
  }

  memoryWritten(sessionId: string, write: MemoryWritten): void {
    this.parts.cards.memoryWritten(sessionId, write)
  }

  memoryProposed(
    sessionId: string,
    proposal: MemoryProposal,
    added?: (entryId: string) => void,
  ): 'added' | 'closed' | 'full' {
    return this.parts.cards.memoryProposed(sessionId, proposal, added)
  }

  answerMemory(
    sessionId: string,
    entryId: string,
    decision: MemoryDecision,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.cards.answerMemory(sessionId, entryId, decision, device)
  }

  undoMemory(sessionId: string, entryId: string): Promise<void> {
    return this.parts.cards.undoMemory(sessionId, entryId)
  }

  previewUndoTurn(sessionId: string, toolIds: string[]): Promise<TurnUndoPreview> {
    return this.parts.rewind.previewUndoTurn(sessionId, toolIds)
  }

  undoTurn(
    sessionId: string,
    toolIds: string[],
    expectedDigests: TurnUndoFileDigest[],
  ): Promise<{ result: TurnUndoResult; workDir: string }> {
    return this.parts.rewind.undoTurn(sessionId, toolIds, expectedDigests)
  }

  browserOriginAsked(sessionId: string, requestId: number, origin: string, owner?: string): void {
    this.parts.asks.browserOriginAsked(sessionId, requestId, origin, owner)
  }

  browserOriginSettled(
    requestId: number,
    decision: BrowserOriginAnswer,
    owner?: string,
    ownerDevice?: FromDevice,
  ): void {
    this.parts.asks.browserOriginSettled(requestId, decision, owner, ownerDevice)
  }

  deviceAccessAsked(
    sessionId: string,
    deviceId: string,
    deviceName: string,
    waitMs: number,
  ): Promise<DeviceAccessAnswer> {
    return this.parts.asks.deviceAccessAsked(sessionId, deviceId, deviceName, waitMs)
  }

  surfaceAccessAsked(
    sessionId: string,
    target: { surface: 'terminal' | 'browser'; id: string; name: string },
    ask: {
      readOnly: boolean
      rename?: string
      passwords?: boolean
      browserTarget?: boolean
      browserUpload?: SurfaceAccessBrowserUpload
    },
    waitMs: number,
  ): Promise<SurfaceAccessAnswer> {
    return this.parts.asks.surfaceAccessAsked(sessionId, target, ask, waitMs)
  }

  answerSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessDecision,
    device?: FromDevice,
  ): void {
    this.parts.asks.answerSurfaceAccess(sessionId, entryId, decision, device)
  }

  surfaceAccessRevoked(sessionId: string, targetId: string): void {
    this.parts.asks.surfaceAccessRevoked(sessionId, targetId)
  }

  surfaceUsed(sessionId: string, surface: ControlSurface, name: string): void {
    this.parts.asks.surfaceUsed(sessionId, surface, name)
  }

  answerDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessDecision,
    device?: FromDevice,
  ): void {
    this.parts.asks.answerDeviceAccess(sessionId, entryId, decision, device)
  }

  deviceAccessRevoked(sessionId: string, deviceId: string): void {
    this.parts.asks.deviceAccessRevoked(sessionId, deviceId)
  }

  marketAsked(
    sessionId: string,
    ask: MarketAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<MarketAnswer> } | null {
    return this.parts.asks.marketAsked(sessionId, ask, waitMs)
  }

  answerMarket(
    sessionId: string,
    entryId: string,
    given: {
      decision: 'confirm' | 'later'
      visibility?: PublishVisibility
      notes?: string
      handle?: string
      listing?: PublishListingText
    },
    setPublisher: (handle: string) => Promise<void>,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.asks.answerMarket(sessionId, entryId, given, setPublisher, device)
  }

  marketSettled(sessionId: string, entryId: string, outcome: MarketPublishOutcome): void {
    this.parts.asks.marketSettled(sessionId, entryId, outcome)
  }

  settingsAsked(
    sessionId: string,
    ask: SettingsAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<SettingsAnswer> } | null {
    return this.parts.asks.settingsAsked(sessionId, ask, waitMs)
  }

  settingsRecorded(
    sessionId: string,
    items: SettingChangeItem[],
    control?: ControlChange,
  ): string | null {
    return this.parts.asks.settingsRecorded(sessionId, items, control)
  }

  taskDelivered(
    sessionId: string,
    delivery: Omit<TaskDeliveryEntry, 'kind' | 'id' | 'after'>,
  ): Promise<void> {
    return this.parts.cards.taskDelivered(sessionId, delivery)
  }

  taskDelivery(sessionId: string, taskId: string): Promise<TaskDeliveryEntry | null> {
    return this.parts.cards.taskDelivery(sessionId, taskId)
  }

  taskPublishAsked(sessionId: string, entryId: string): void {
    this.parts.cards.taskPublishAsked(sessionId, entryId)
  }

  answerSettings(
    sessionId: string,
    entryId: string,
    decision: 'change' | 'keep',
    device?: FromDevice,
  ): void {
    this.parts.asks.answerSettings(sessionId, entryId, decision, device)
  }

  settingsSettled(sessionId: string, entryId: string, outcome: SettingsChangeOutcome): void {
    this.parts.asks.settingsSettled(sessionId, entryId, outcome)
  }

  genuiCreated(
    sessionId: string,
    req: GenUiCreateRequest,
    waitMs: number,
  ): GenUiCreateResult | null {
    return this.parts.cards.genuiCreated(sessionId, req, waitMs)
  }

  genuiUpdated(
    sessionId: string,
    entryId: string,
    req: GenUiUpdateRequest,
    waitMs: number,
  ): GenUiUpdateResult | null {
    return this.parts.cards.genuiUpdated(sessionId, entryId, req, waitMs)
  }

  saveGenUiState(sessionId: string, entryId: string, state: GenUiState): Promise<void> {
    return this.parts.cards.saveGenUiState(sessionId, entryId, state)
  }

  submitGenUi(
    params: {
      sessionId: string
      entryId: string
      action: string
      label?: string
      summary?: string
      state: GenUiState
      payload?: GenUiState
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.cards.submitGenUi(params, portId, device)
  }

  dismissGenUi(sessionId: string, entryId: string, device?: FromDevice): Promise<void> {
    return this.parts.cards.dismissGenUi(sessionId, entryId, device)
  }

  genuiForPromote(
    sessionId: string,
    entryId: string,
    state?: GenUiState,
  ): Promise<{ projectPath: string; entry: GenUiEntry }> {
    return this.parts.cards.genuiForPromote(sessionId, entryId, state)
  }

  genuiPromoted(sessionId: string, entryId: string, artifactId: string): Promise<void> {
    return this.parts.cards.genuiPromoted(sessionId, entryId, artifactId)
  }

  decisionTitleAndContext(
    sessionId: string,
    entryId: string,
  ): { title: string; context: string } | null {
    return this.parts.decisions.decisionTitleAndContext(sessionId, entryId)
  }

  decisionCreated(
    sessionId: string,
    req: DecisionCreateRequest,
    waitMs?: number,
  ): DecisionCreateResult | null {
    return this.parts.decisions.decisionCreated(sessionId, req, waitMs)
  }

  decisionUpdated(
    sessionId: string,
    entryId: string,
    req: DecisionUpdateRequest,
    waitMs?: number,
  ): DecisionUpdateResult | null {
    return this.parts.decisions.decisionUpdated(sessionId, entryId, req, waitMs)
  }

  inboxSessionMeta(sessionId: string): InboxSessionMeta | null {
    return this.parts.decisions.inboxSessionMeta(sessionId)
  }

  storeSessionBlobs(sessionId: string, blobs: readonly StoredBlob[]): boolean {
    return this.parts.decisions.storeSessionBlobs(sessionId, blobs)
  }

  deliverInboxAnswer(
    sessionId: string,
    prompt: string,
    event: FromKettuEvent,
    portId?: string,
    device?: FromDevice,
  ): Promise<boolean> {
    return this.parts.decisions.deliverInboxAnswer(sessionId, prompt, event, portId, device)
  }

  decisionWithdrawn(
    sessionId: string,
    entryId: string,
  ): { entryId: string; status: 'withdrawn' } | null {
    return this.parts.decisions.decisionWithdrawn(sessionId, entryId)
  }

  answerDecision(
    params: {
      sessionId: string
      entryId: string
      kind: DecisionAnswerKind
      optionId?: string
      note?: string
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<{ answeredAt: number; undoUntil: number }> {
    return this.parts.decisions.answerDecision(params, portId, device)
  }

  undoDecision(
    sessionId: string,
    entryId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ dispatched: boolean }> {
    return this.parts.decisions.undoDecision(sessionId, entryId, portId, device)
  }

  mcpAsked(
    sessionId: string,
    ask: McpAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<McpAnswer> } | null {
    return this.parts.asks.mcpAsked(sessionId, ask, waitMs)
  }

  mcpRecorded(
    sessionId: string,
    ask: McpAsk,
    restore: NonNullable<McpChangeEntry['restore']>,
  ): string | null {
    return this.parts.asks.mcpRecorded(sessionId, ask, restore)
  }

  answerMcp(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.parts.asks.answerMcp(sessionId, entryId, decision, device)
  }

  mcpSettled(
    sessionId: string,
    entryId: string,
    outcome: McpChangeOutcome,
    restore?: McpChangeEntry['restore'],
  ): void {
    this.parts.asks.mcpSettled(sessionId, entryId, outcome, restore)
  }

  mcpChange(sessionId: string, entryId: string): NonNullable<McpChangeEntry['restore']> {
    return this.parts.asks.mcpChange(sessionId, entryId)
  }

  extensionAsked(
    sessionId: string,
    ask: ExtensionAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<ExtensionAnswer> } | null {
    return this.parts.asks.extensionAsked(sessionId, ask, waitMs)
  }

  extensionRecorded(
    sessionId: string,
    ask: ExtensionAsk,
    outcome: ExtensionChangeOutcome,
    restore: NonNullable<ExtensionChangeEntry['restore']>,
  ): string | null {
    return this.parts.asks.extensionRecorded(sessionId, ask, outcome, restore)
  }

  answerExtension(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.parts.asks.answerExtension(sessionId, entryId, decision, device)
  }

  extensionSettled(
    sessionId: string,
    entryId: string,
    outcome: ExtensionChangeOutcome,
    restore?: ExtensionChangeEntry['restore'],
    install?: ExtensionInstallPreview,
  ): void {
    this.parts.asks.extensionSettled(sessionId, entryId, outcome, restore, install)
  }

  extensionChange(
    sessionId: string,
    entryId: string,
  ): NonNullable<ExtensionChangeEntry['restore']> {
    return this.parts.asks.extensionChange(sessionId, entryId)
  }

  settingsChange(sessionId: string, entryId: string): SettingChangeItem[] {
    return this.parts.asks.settingsChange(sessionId, entryId)
  }

  routineAsked(
    sessionId: string,
    ask: RoutineAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<RoutineAnswer> } | null {
    return this.parts.asks.routineAsked(sessionId, ask, waitMs)
  }

  answerRoutine(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.parts.asks.answerRoutine(sessionId, entryId, decision, device)
  }

  routineApplied(sessionId: string, ask: RoutineAsk, outcome: RoutineChangeOutcome): string | null {
    return this.parts.asks.routineApplied(sessionId, ask, outcome)
  }

  routineSettled(sessionId: string, entryId: string, outcome: RoutineChangeOutcome): void {
    this.parts.asks.routineSettled(sessionId, entryId, outcome)
  }

  botAsked(
    sessionId: string,
    ask: BotAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotAnswer> } | null {
    return this.parts.asks.botAsked(sessionId, ask, waitMs)
  }

  answerBotChange(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    keepSessions?: boolean,
    device?: FromDevice,
    createdBotId?: string,
  ): void {
    this.parts.asks.answerBotChange(
      sessionId,
      entryId,
      decision,
      keepSessions,
      device,
      createdBotId,
    )
  }

  botChangeApplied(sessionId: string, ask: BotAsk, outcome: BotChangeOutcome): string | null {
    return this.parts.asks.botChangeApplied(sessionId, ask, outcome)
  }

  botSettled(sessionId: string, entryId: string, outcome: BotChangeOutcome): void {
    this.parts.asks.botSettled(sessionId, entryId, outcome)
  }

  botTargetAccessApplied(
    sessionId: string,
    ask: BotTargetAccessAsk,
    outcome: BotTargetAccessOutcome,
  ): string | null {
    return this.parts.botAccess.botTargetAccessApplied(sessionId, ask, outcome)
  }

  botTargetAccessAsked(
    sessionId: string,
    ask: BotTargetAccessAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotTargetAccessAnswer> } | null {
    return this.parts.botAccess.botTargetAccessAsked(sessionId, ask, waitMs)
  }

  answerBotTargetAccess(
    sessionId: string,
    entryId: string,
    decision: BotTargetAccessDecision,
    projectMode?: BotHostProjectMode,
    projectPaths?: string[],
    device?: FromDevice,
    level?: BotGrantLevel,
    registerProject?: boolean,
    unregisterProject?: boolean,
  ): void {
    this.parts.botAccess.answerBotTargetAccess(
      sessionId,
      entryId,
      decision,
      projectMode,
      projectPaths,
      device,
      level,
      registerProject,
      unregisterProject,
    )
  }

  botTargetAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: BotTargetAccessOutcome,
  ): void {
    this.parts.botAccess.botTargetAccessSettled(sessionId, entryId, outcome)
  }

  pendingBotTargetAsks(botId: string): BotGrantAsk[] {
    return this.parts.botAccess.pendingBotTargetAsks(botId)
  }

  isSessionWaiting(sessionId: string): boolean {
    return this.parts.botAccess.isSessionWaiting(sessionId)
  }

  isChatDirectlyWaiting(sessionId: string): boolean {
    return this.parts.botAccess.isChatDirectlyWaiting(sessionId)
  }

  botSshAccessAsked(
    sessionId: string,
    draft: BotSshAskDraft,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotSshAnswer> } | null {
    return this.parts.botAccess.botSshAccessAsked(sessionId, draft, waitMs)
  }

  answerBotSshAccess(
    sessionId: string,
    entryId: string,
    decision: BotSshAccessDecision,
    _level?: BotSshGrantLevel,
    device?: FromDevice,
  ): void {
    this.parts.botAccess.answerBotSshAccess(sessionId, entryId, decision, _level, device)
  }

  sshAccessAsked(
    sessionId: string,
    draft: SshAccessAskDraft,
    waitMs?: number,
  ): { entryId: string; answer: Promise<SshAccessAnswer> } | null {
    return this.parts.ssh.sshAccessAsked(sessionId, draft, waitMs)
  }

  answerSshAccess(
    sessionId: string,
    entryId: string,
    decision: 'allow' | 'allow_readonly' | 'deny',
    durationMinutes?: SshLeaseDurationMinutes,
    device?: FromDevice,
  ): void {
    this.parts.ssh.answerSshAccess(sessionId, entryId, decision, durationMinutes, device)
  }

  sshAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: Extract<ThreadEntry, { kind: 'ssh_access' }>['outcome'],
    device?: FromDevice,
  ): void {
    this.parts.ssh.sshAccessSettled(sessionId, entryId, outcome, device)
  }

  sshLeaseRevoked(sessionId: string, leaseId: string, closedConnections: number): void {
    this.parts.ssh.sshLeaseRevoked(sessionId, leaseId, closedConnections)
  }

  sshExecAsked(
    sessionId: string,
    draft: SshExecAskDraft,
    waitMs?: number,
  ): { entryId: string; answer: Promise<SshExecAnswer> } | null {
    return this.parts.ssh.sshExecAsked(sessionId, draft, waitMs)
  }

  sshExecDirect(sessionId: string, draft: SshExecAskDraft): string | null {
    return this.parts.ssh.sshExecDirect(sessionId, draft)
  }

  sshExecUpdated(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<
        Extract<ThreadEntry, { kind: 'ssh_exec' }>,
        'phase' | 'canaryResult' | 'progress' | 'expiresAt' | 'outcome' | 'device'
      >
    >,
  ): void {
    this.parts.ssh.sshExecUpdated(sessionId, entryId, changes)
  }

  answerSshExec(
    sessionId: string,
    entryId: string,
    decision: 'run' | 'deny',
    canary?: boolean,
    canaryAlias?: string,
    device?: FromDevice,
  ): void {
    this.parts.ssh.answerSshExec(sessionId, entryId, decision, canary, canaryAlias, device)
  }

  sshRolloutAsked(sessionId: string, entryId: string, waitMs?: number): Promise<SshRolloutAnswer> {
    return this.parts.ssh.sshRolloutAsked(sessionId, entryId, waitMs)
  }

  answerSshRollout(
    sessionId: string,
    entryId: string,
    decision: 'continue' | 'stop',
    device?: FromDevice,
  ): void {
    this.parts.ssh.answerSshRollout(sessionId, entryId, decision, device)
  }

  sshAlertRecorded(sessionId: string, draft: SshAlertDraft): void {
    this.parts.ssh.sshAlertRecorded(sessionId, draft)
  }

  createBotMainSession(
    params: BotMainSessionPrepareParams & {
      title: string
      /** Keeps the new session held across setup and persistence until the caller submits its opening message. */
      holdOpening?: true
      /** Port initiating the send, used to adopt a matching ready or in-flight Bot prepared session. */
      portId?: string
      /** Explicit prepared session id returned by `bots.prepareChat`. */
      preparedId?: string
    },
  ): Promise<{ sessionId: string }> {
    return this.parts.botSessions.createBotMainSession(params)
  }

  holdBotMainOpening(sessionId: string): boolean {
    return this.parts.botSessions.holdBotMainOpening(sessionId)
  }

  releaseBotMainOpening(sessionId: string): void {
    this.parts.botSessions.releaseBotMainOpening(sessionId)
  }

  createBotWorkSession(params: {
    projectPath: string
    agentId: AgentId
    model: string | null
    prompt: string
    title: string
    /** Level to run at: the lower of the grant and the entry's ceiling. */
    level: BotGrantLevel
    /** Optional explicit mode requested via `start_session(mode: ...)` after clamping. */
    mode?: string | null
    /** Reasoning effort to start with; absent keeps the agent's own. */
    effort?: string | null
    /** Optional extra config options (e.g. resolved speed tier). */
    options?: Record<string, string | boolean>
    /** Optional explicit role reference to apply to the Bot work session. */
    role?: string | null
    /** Legacy hint; worktree allocation is decided from `level` and target folder. */
    worktree?: boolean
    /** The Bot asked for the current branch, followed only where the project's setting allows it. */
    currentBranch?: boolean
    /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
    repositories?: string[]
    /** Optional explicit base branch/ref for the new worktree. */
    baseBranch?: string
    /** Set false for Bot-only extra folders so they are never added to the sidebar project list. */
    registerProject?: boolean
    bot: BotSessionRef
    /** Authoritative origin attribution for the work session's opening prompt. */
    from?: FromSession
  }): Promise<{
    sessionId: string
    branch: string | null
    worktree: boolean
    baseBranch?: string | null
  }> {
    return this.parts.botSessions.createBotWorkSession(params)
  }

  addBotHandoffEntry(
    sessionId: string,
    params: {
      botId: string
      botName: string
      botHandle: string
      botSessionId: string | null
      prompt: string
      title?: string
      fromBot?: true
    },
  ): string | null {
    return this.parts.botEntries.addBotHandoffEntry(sessionId, params)
  }

  updateBotHandoffEntry(
    sessionId: string,
    entryId: string,
    changes: {
      status: 'sent' | 'completed' | 'failed'
      summary: string | null
      endedAt?: number
      dispatches?: BotHandoffDispatchRef[]
    },
  ): Promise<void> {
    return this.parts.botEntries.updateBotHandoffEntry(sessionId, entryId, changes)
  }

  addBotNotice(
    sessionId: string,
    notice: {
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
      cause?: 'reports_paused'
    },
    /** `once`: not again when the thread has it, and without marking the session unread. */
    options: { once?: true } = {},
  ): Promise<void> {
    return this.parts.botEntries.addBotNotice(sessionId, notice, options)
  }

  addBotEvent(
    sessionId: string,
    event: { botId: string; botName: string; event: 'paused' | 'resumed'; at: number },
  ): Promise<void> {
    return this.parts.botEntries.addBotEvent(sessionId, event)
  }

  addBotChannelReplyEntry(
    sessionId: string,
    draft: Omit<BotChannelReplyEntry, 'id' | 'after' | 'kind'>,
  ): Promise<string | null> {
    return this.parts.botEntries.addBotChannelReplyEntry(sessionId, draft)
  }

  updateBotChannelReplyEntry(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<BotChannelReplyEntry, 'state' | 'body' | 'files' | 'by' | 'at' | 'edited' | 'error'>
    >,
  ): Promise<void> {
    return this.parts.botEntries.updateBotChannelReplyEntry(sessionId, entryId, changes)
  }

  upsertBotReceiptJob(sessionId: string, botId: string, job: BotReceiptJob): void {
    this.parts.botEntries.upsertBotReceiptJob(sessionId, botId, job)
  }

  upsertBotRequestCard(
    sessionId: string,
    draft: Omit<BotNoticeEntry, 'id' | 'after'> | Omit<BotDeliveryEntry, 'id' | 'after'>,
    adds = true,
  ): Promise<void> {
    return this.parts.botEntries.upsertBotRequestCard(sessionId, draft, adds)
  }

  botWorkChange(sessionId: string): Promise<{
    base: string | null
    added: number | null
    removed: number | null
    files: number | null
    uncommitted: number | null
  } | null> {
    return this.parts.botEntries.botWorkChange(sessionId)
  }

  isRemoteBotWork(sessionId: string): boolean {
    return this.parts.botEntries.isRemoteBotWork(sessionId)
  }

  reportRemoteBotDelivery(sessionId: string, report: BotDeliveryReport): Promise<string> {
    return this.parts.botEntries.reportRemoteBotDelivery(sessionId, report)
  }

  botWorkDelivery(
    sessionId: string,
    op: BotWorkDeliveryOp,
    callerId: string | null,
  ): Promise<BotWorkDeliveryAnswer> {
    return this.parts.botEntries.botWorkDelivery(sessionId, op, callerId)
  }

  sessionHoldReason(sessionId: string): string | null {
    return this.parts.botSessions.sessionHoldReason(sessionId)
  }

  isBotWorktreeMerged(sessionId: string): Promise<boolean> {
    return this.parts.botSessions.isBotWorktreeMerged(sessionId)
  }

  removeBotWorktree(
    sessionId: string,
    why: 'merged' | 'discarded',
    options: {
      /** Whether the work is still as it was when its cleanup was asked for. */
      stillWanted?: () => boolean
      /** When the turn to clean up after ended. */
      turnEndedAt?: number
      /** The work ended by then, so a turn started later is not the one to clean up after. */
      workEndedAt?: number
      /** Says in the session why its worktree stays, also when the change is just not merged yet. */
      explain?: boolean
      /** Called when the worktree could not be looked at, which says nothing of what it holds. */
      onUnread?: () => void
      /** What the user was shown before discarding; without it only what holds nothing goes. */
      expected?: WorktreeInspection
    } = {},
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'> {
    return this.parts.botSessions.removeBotWorktree(sessionId, why, options)
  }

  chatTurn(sessionId: string): ChatTurn | null {
    return this.parts.botSessions.chatTurn(sessionId)
  }

  refreshSessionRelease(sessionId: string): void {
    this.parts.botSessions.refreshSessionRelease(sessionId)
  }

  botMainSessions(botId: string): {
    id: string
    title: string
    archivedAt: number | null
    createdAt: number
    updatedAt: number
    nonEmpty: boolean
  }[] {
    return this.parts.botSessions.botMainSessions(botId)
  }

  botChatState(sessionId: string, botId: string): 'active' | 'archived' | 'missing' | 'unreadable' {
    return this.parts.botSessions.botChatState(sessionId, botId)
  }

  restoreBotChat(sessionId: string): Promise<void> {
    return this.parts.botSessions.restoreBotChat(sessionId)
  }

  setBotChatLevel(sessionId: string, level: BotGrantLevel): Promise<void> {
    return this.parts.botSessions.setBotChatLevel(sessionId, level)
  }

  isBotMainNonEmpty(sessionId: string): boolean {
    return this.parts.botSessions.isBotMainNonEmpty(sessionId)
  }

  syncBotIdentity(botId: string, identity: { botName: string; botHandle: string }): number {
    return this.parts.botSessions.syncBotIdentity(botId, identity)
  }

  rebindBotSessionsHome(
    botId: string,
    hostId: string,
    leaving: LeavingBotChats,
  ): Promise<string[]> {
    return this.parts.botSessions.rebindBotSessionsHome(botId, hostId, leaving)
  }

  deleteBotSessions(botId: string): Promise<string[]> {
    return this.parts.botSessions.deleteBotSessions(botId)
  }

  releaseBotSessions(botId: string, spaceDir: string): Promise<string[]> {
    return this.parts.botSessions.releaseBotSessions(botId, spaceDir)
  }

  botChatTurns(
    botId: string,
  ): Promise<{ title: string; createdAt: number; turns: RenderedTurn[] }[]> {
    return this.parts.botSessions.botChatTurns(botId)
  }

  deleteBotWorkSession(sessionId: string): Promise<void> {
    return this.parts.botSessions.deleteBotWorkSession(sessionId)
  }

  isBotWork(sessionId: string): boolean {
    return this.parts.botSessions.isBotWork(sessionId)
  }

  isWorkSessionActive(sessionId: string): boolean {
    return this.parts.botSessions.isWorkSessionActive(sessionId)
  }

  assertUserDeletable(sessionId: string): void {
    this.parts.botSessions.assertUserDeletable(sessionId)
  }

  botWorkVisibilityOf(record: Pick<SessionSummary, 'origin' | 'bot'>): BotWorkVisibility {
    return this.parts.botSessions.botWorkVisibilityOf(record)
  }

  isBotWorkReadOnly(sessionId: string): boolean {
    return this.parts.botSessions.isBotWorkReadOnly(sessionId)
  }

  setBotWorkVisibility(sessionId: string, visibility: BotWorkVisibility): void {
    this.parts.botSessions.setBotWorkVisibility(sessionId, visibility)
  }

  assertUserWritable(sessionId: string): void {
    this.parts.botSessions.assertUserWritable(sessionId)
  }

  assertUserRetryableBotWork(sessionId: string): Promise<void> {
    return this.parts.botSessions.assertUserRetryableBotWork(sessionId)
  }

  assertUserArchivable(sessionId: string): void {
    this.parts.botSessions.assertUserArchivable(sessionId)
  }

  copyBotWorkSession(sessionId: string): Promise<SessionSummary> {
    return this.parts.botCopies.copyBotWorkSession(sessionId)
  }

  addBotWorkRequestEntry(
    mainSessionId: string,
    draft: Omit<BotWorkRequestEntry, 'id' | 'after'>,
  ): Promise<string | null> {
    return this.parts.botEntries.addBotWorkRequestEntry(mainSessionId, draft)
  }

  settleBotWorkRequestEntry(
    mainSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): boolean {
    return this.parts.botEntries.settleBotWorkRequestEntry(mainSessionId, requestId, result)
  }

  respondFromBot(
    sessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    return this.parts.botEntries.respondFromBot(sessionId, requestId, answer, device)
  }

  pendingWorkPermissions(sessionId: string): BotWorkPermissionSnapshot[] {
    return this.parts.permissions.pendingWorkPermissions(sessionId)
  }

  detachSession(sessionId: string): boolean {
    return this.parts.botSessions.detachSession(sessionId)
  }

  isExternalBotSession(sessionId: string): boolean {
    return this.parts.botSessions.isExternalBotSession(sessionId)
  }

  botIdOfSession(sessionId: string): string | null {
    return this.parts.botSessions.botIdOfSession(sessionId)
  }

  botRefOf(sessionId: string): BotSessionRef | null {
    return this.parts.botSessions.botRefOf(sessionId)
  }

  isUserMessageTurn(sessionId: string): boolean {
    return this.parts.botSessions.isUserMessageTurn(sessionId)
  }

  isOwnerDirectBotMain(sessionId: string): boolean {
    return this.parts.botSessions.isOwnerDirectBotMain(sessionId)
  }

  isUserBotMainTurn(sessionId: string): boolean {
    return this.parts.botSessions.isUserBotMainTurn(sessionId)
  }

  currentTurnPromptSnippet(sessionId: string): string | null {
    return this.parts.botSessions.currentTurnPromptSnippet(sessionId)
  }

  sessionTitle(sessionId: string): string | null {
    return this.parts.botSessions.sessionTitle(sessionId)
  }

  countBotWorkSessions(botId: string): number {
    return this.parts.botSessions.countBotWorkSessions(botId)
  }

  countBotMainSessions(botId: string): number {
    return this.parts.botSessions.countBotMainSessions(botId)
  }

  countBotSessions(botId: string): number {
    return this.parts.botSessions.countBotSessions(botId)
  }

  hasWorkingBotWork(): boolean {
    return this.parts.botSessions.hasWorkingBotWork()
  }

  isSessionWorking(sessionId: string): boolean {
    return this.parts.botSessions.isSessionWorking(sessionId)
  }

  countWorkingSessions(): number {
    return this.parts.botSessions.countWorkingSessions()
  }

  controlAsked(
    sessionId: string,
    step: { surface: ControlSurface; step: ControlStep; target: string | null; reason: string },
  ): void {
    this.parts.computer.controlAsked(sessionId, step)
  }

  controlAskSettled(sessionId: string, outcome: ControlOutcome | 'ended'): void {
    this.parts.computer.controlAskSettled(sessionId, outcome)
  }

  answerControlAsk(
    sessionId: string,
    entryId: string,
    outcome: ControlOutcome,
    device?: FromDevice,
  ): void {
    this.parts.computer.answerControlAsk(sessionId, entryId, outcome, device)
  }

  controlHandedBack(sessionId: string, surface: ControlSurface, durationMs: number): void {
    this.parts.computer.controlHandedBack(sessionId, surface, durationMs)
  }

  controlPaused(sessionId: string, surface: ControlSurface, app: string): void {
    this.parts.computer.controlPaused(sessionId, surface, app)
  }

  answerOrigin(
    sessionId: string,
    entryId: string,
    decision: BrowserOriginDecision,
    device?: FromDevice,
  ): OriginTarget {
    return this.parts.asks.answerOrigin(sessionId, entryId, decision, device)
  }

  computerRefusal(sessionId: string): string | null {
    return this.parts.computer.computerRefusal(sessionId)
  }

  computerUsing(sessionId: string, view: ComputerUseView | null): void {
    this.parts.computer.computerUsing(sessionId, view)
  }

  computerAppAsked(sessionId: string, requestId: number, app: ComputerApp): void {
    this.parts.computer.computerAppAsked(sessionId, requestId, app)
  }

  mirrorComputerAppToBotMain(
    mainSessionId: string,
    requestId: number,
    app: ComputerApp,
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    return this.parts.computer.mirrorComputerAppToBotMain(
      mainSessionId,
      requestId,
      app,
      workSessionId,
      workSessionTitle,
    )
  }

  computerAppSettled(requestId: number, decision: ComputerAppAnswer): void {
    this.parts.computer.computerAppSettled(requestId, decision)
  }

  answerComputerApp(
    sessionId: string,
    entryId: string,
    decision: ComputerAppDecision,
    device?: FromDevice,
  ): number {
    return this.parts.computer.answerComputerApp(sessionId, entryId, decision, device)
  }

  computerSetupAsked(sessionId: string, requestId: number, steps: ComputerSetupStep[]): void {
    this.parts.computer.computerSetupAsked(sessionId, requestId, steps)
  }

  mirrorComputerSetupToBotMain(
    mainSessionId: string,
    requestId: number,
    steps: ComputerSetupStep[],
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    return this.parts.computer.mirrorComputerSetupToBotMain(
      mainSessionId,
      requestId,
      steps,
      workSessionId,
      workSessionTitle,
    )
  }

  computerSetupDone(requestId: number, done: ComputerSetupStep[]): void {
    this.parts.computer.computerSetupDone(requestId, done)
  }

  computerSetupSettled(requestId: number, outcome: ComputerSetupOutcome): void {
    this.parts.computer.computerSetupSettled(requestId, outcome)
  }

  declineComputerSetup(sessionId: string, entryId: string, device?: FromDevice): number {
    return this.parts.computer.declineComputerSetup(sessionId, entryId, device)
  }

  fileAccessAsked(sessionId: string, requestId: number, info: FileAccessAskInfo): string | null {
    return this.parts.computer.fileAccessAsked(sessionId, requestId, info)
  }

  fileAccessSettled(requestId: number, info: FileAccessSettleInfo): void {
    this.parts.computer.fileAccessSettled(requestId, info)
  }

  declineFileAccess(sessionId: string, entryId: string, device?: FromDevice): number {
    return this.parts.computer.declineFileAccess(sessionId, entryId, device)
  }

  findFileAccessEntry(
    sessionId: string,
    entryId: string,
  ): { entry: FileAccessEntry; requestId: number | null } | null {
    return this.parts.computer.findFileAccessEntry(sessionId, entryId)
  }

  dismissFileAccessFallback(sessionId: string, entryId: string): void {
    this.parts.computer.dismissFileAccessFallback(sessionId, entryId)
  }

  dismissNotice(sessionId: string, entryId: string): Promise<void> {
    return this.parts.computer.dismissNotice(sessionId, entryId)
  }

  completeFileAccessFallback(
    sessionId: string,
    entryId: string,
    options: {
      mode: 'fda' | 'copied'
      copied?: FileAccessCopiedFile[]
      runningSend?: 'queue' | 'steer'
      portId?: string
    },
  ): Promise<boolean> {
    return this.parts.computer.completeFileAccessFallback(sessionId, entryId, options)
  }

  reconcileFileAccessReopenOnStartup(
    reopen: FileAccessReopenFile | null,
    granted: boolean,
  ): Promise<string[]> {
    return this.parts.computer.reconcileFileAccessReopenOnStartup(reopen, granted)
  }

  computerStopped(sessionId: string): void {
    this.parts.computer.computerStopped(sessionId)
  }

  reportDiskFull(source: string, sessionId?: string): void {
    this.parts.checkpoints.reportDiskFull(source, sessionId)
  }

  noteDiskWriteSucceeded(source: string, sessionId?: string): void {
    this.parts.checkpoints.noteDiskWriteSucceeded(source, sessionId)
  }

  snapshot(
    sessionId: string,
    from?: number,
    images?: ImageMode,
    digest?: boolean,
  ): Promise<SessionSnapshot> {
    return this.parts.pages.snapshot(sessionId, from, images, digest)
  }

  page(
    sessionId: string,
    before: number,
    from?: number,
    images?: ImageMode,
    digest?: boolean,
  ): Promise<OlderPage> {
    return this.parts.pages.page(sessionId, before, from, images, digest)
  }

  entry(sessionId: string, entryId: string, images?: ImageMode): Promise<ThreadEntry> {
    return this.parts.pages.entry(sessionId, entryId, images)
  }

  requests(
    sessionId: string,
    images?: ImageMode,
  ): Promise<{ entries: ThreadEntry[]; askedAt?: Record<string, number> }> {
    return this.parts.pages.requests(sessionId, images)
  }

  modelRequests(sessionId: string, before: string | null): Promise<ModelRequestsPage | null> {
    return this.parts.pages.modelRequests(sessionId, before)
  }

  modelRequestsOverview(sessionId: string): Promise<ModelRequestsOverview | null> {
    return this.parts.pages.modelRequestsOverview(sessionId)
  }

  modelRequestRaw(sessionId: string, raw: string, full: boolean): Promise<ModelRequestRaw> {
    return this.parts.pages.modelRequestRaw(sessionId, raw, full)
  }

  outline(sessionId: string): Promise<{ entries: OutlineEntry[] }> {
    return this.parts.pages.outline(sessionId)
  }

  search(
    query: string,
    options?: { includeArchived?: boolean },
  ): Promise<{ hits: ConversationHit[]; indexing: SearchIndexing | null }> {
    return this.parts.pages.search(query, options)
  }

  find(
    sessionId: string,
    query: string,
  ): Promise<{ matches: SessionFindMatch[]; capped: boolean; indexing: SearchIndexing | null }> {
    return this.parts.pages.find(sessionId, query)
  }

  outputs(sessionId: string): Promise<SessionOutputs> {
    return this.parts.pages.outputs(sessionId)
  }

  outlineTitles(sessionId: string): Promise<{ titles: OutlineTitle[] }> {
    return this.parts.pages.outlineTitles(sessionId)
  }

  answerProjectMcp(
    sessionId: string,
    entryId: string,
    decision: ProjectMcpDecision,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.projectConfig.answerProjectMcp(sessionId, entryId, decision, device)
  }

  listProjectConfigConsents(
    projects: readonly Pick<Project, 'path' | 'name' | 'folders'>[],
  ): ProjectConfigConsentRow[] {
    return this.parts.projectConfig.listProjectConfigConsents(projects)
  }

  inspectProjectMcp(projectPath: string): Promise<ProjectMcpOverview> {
    return this.parts.projectConfig.inspectProjectMcp(projectPath)
  }

  allowProjectConfigFolder(folder: string): void {
    this.parts.projectConfig.allowProjectConfigFolder(folder)
  }

  resetProjectConfigFolder(folder: string): void {
    this.parts.projectConfig.resetProjectConfigFolder(folder)
  }

  allowSessionProjectConfig(sessionId: string): Promise<AllowProjectConfigResult> {
    return this.parts.projectConfig.allowSessionProjectConfig(sessionId)
  }

  trustGeminiFolder(
    sessionId: string,
    retryOption?: { optionId: string; value: string | boolean },
  ): Promise<TrustGeminiFolderResult> {
    return this.parts.projectConfig.trustGeminiFolder(sessionId, retryOption)
  }

  answerProjectHooks(sessionId: string, entryId: string): void {
    this.parts.projectConfig.answerProjectHooks(sessionId, entryId)
  }

  markBotContextDirty(sessionId: string): void {
    this.parts.botContext.markBotContextDirty(sessionId)
  }

  watch(sessionId: string, portId: string): void {
    this.parts.viewers.watch(sessionId, portId)
  }

  showing(sessionId: string): string[] {
    return this.parts.viewers.showing(sessionId)
  }

  shownByPort(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.parts.viewers.shownByPort()
  }

  audience(sessionId: string): string[] {
    return this.parts.viewers.audience(sessionId)
  }

  unwatch(sessionId: string, portId: string): void {
    this.parts.viewers.unwatch(sessionId, portId)
  }

  show(
    sessionIds: readonly string[],
    portId: string,
    focused?: boolean,
    opened?: readonly string[],
  ): void {
    this.parts.viewers.show(sessionIds, portId, focused, opened)
  }

  syncShown(sessionId: string, options?: { markRead?: boolean }): void {
    this.parts.viewers.syncShown(sessionId, options)
  }

  portClosed(portId: string): void {
    this.parts.viewers.portClosed(portId)
  }

  create(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      options?: Record<string, string | boolean>
      /** 显式指定模型服务商；传 null 表示显式切回官方账号；省略时沿用默认配置。 */
      provider?: SessionProviderView | null
      prompt?: UserContent[]
      preparedId?: string
      /** The session whose agent started it through the session tools. */
      startedBy?: string
      /** What the mode of a session an agent starts is held to. */
      startedMode?: StartedModeAsk
      /** Server-side host identity of the parent session when started across hosts. */
      parentHostId?: string
      /** Server-side host identity where the child session will execute. */
      targetHostId?: string
      /** Whose prompt the first message is, when another session's agent sends it. */
      from?: FromSession
      /** The paired device that sent the first message. */
      device?: FromDevice
      /** Its title, when another session's agent starts it; the prompt's first line otherwise. */
      title?: string
      /** Optional BCP 47 UI language tag of the client sending the first message. */
      language?: string
      /** A new worktree to work in (cut from `base`), or `{ path }` for an existing active worktree; omitted on a sub-session to inherit its parent's. */
      worktree?: { base?: string; branch?: string; repositories?: string[] } | { path: string }
      /** 已校验存在的关联 worktree（续用已有 worktree 时显式绑定，优先于父会话继承且不重新 prepare）。 */
      existingWorktree?: WorktreeRecord
      /** A role to start as, by its reference. */
      role?: string
      /** Permission ceiling enforced on this session (e.g. remote Bot work sessions). */
      scope?: PermissionScope
      /** Optional permission preset for remote Bot work sessions (`main`, or `full-access` for trusted `handoff`). */
      permissionMode?: WorkflowPermissionMode | null
      /** Optional relative file/folder allowlist constraining auto-approved edits (e.g. remote workflow steps). */
      allowedPaths?: string[]
      /** Bot ownership metadata for remote Bot work sessions (`origin: 'bot_work'`). */
      bot?: BotSessionRef
      /** What a remote Bot work session is told about delivering its change. */
      botContext?: string
      /** The Bot asked for the current branch, followed only where the project's setting allows it. */
      currentBranch?: boolean
      /** Set false to skip adding the folder to the main sidebar project list (used by Bot extra folders). */
      registerProject?: boolean
      /** No project was named, so it works where its starter does. */
      inStarterFolder?: boolean
      /**
       * Optional authorized grant roots that must contain the resolved `projectPath` via realpath
       * (enforced for remote Bot subdirectory dispatches to prevent symlink escapes).
       */
      authorizedRoots?: string[]
      /** Cross-host starter reference marking this session as a leaf node (max hop depth = 1). */
      remoteStartedBy?: RemoteStarterRef
      /**
       * Internal non-persisted starter session id used only to resolve the initial permission
       * ceiling of a detached top-level session without persisting `startedBy`.
       */
      modeStarterId?: string
      /** Internal: the desktop app its starter's browser is in, whose browser it uses too. */
      followedBrowser?: TurnSender | null
      /** Internal: the session that starts it came through a channel, read when it asked. */
      startedOutside?: boolean
      /** The client's id of this start: a retry with it gets the same session. */
      requestId?: string
      /** The user took the agent that was set rather than picking one, so a plugin may route it. */
      routable?: true
    },
    portId?: string,
  ): Promise<SessionSummary> {
    return this.parts.create.create(params, portId)
  }

  createTaskWorktree(
    projectPath: string,
    request: Parameters<WorktreeManager['create']>[1],
    first: { agentId: AgentId; options: Record<string, string | boolean> },
  ): Promise<WorktreeRecord> {
    return this.parts.worktrees.createTaskWorktree(projectPath, request, first)
  }

  createStep(params: TaskStepStart): Promise<SessionSummary> {
    return this.parts.create.createStep(params)
  }

  usesStructuredReport(sessionId: string): boolean {
    return this.parts.create.usesStructuredReport(sessionId)
  }

  sendCardAnswer(sessionId: string, text: string): Promise<void> {
    return this.parts.create.sendCardAnswer(sessionId, text)
  }

  sendFromKettu(
    sessionId: string,
    text: string,
    due?: () => boolean,
    options?: StepSendOptions,
  ): Promise<StepSendDelivery> {
    return this.parts.create.sendFromKettu(sessionId, text, due, options)
  }

  takesTimers(sessionId: string): boolean {
    return this.parts.create.takesTimers(sessionId)
  }

  wakeByTimer(sessionId: string, text: string, due: () => boolean): Promise<StepSendDelivery> {
    return this.parts.create.wakeByTimer(sessionId, text, due)
  }

  noteDroppedTimers(sessionId: string, title: string, description: string): Promise<void> {
    return this.parts.create.noteDroppedTimers(sessionId, title, description)
  }

  createRun(params: RoutineSessionStart): Promise<SessionSummary> {
    return this.parts.create.createRun(params)
  }

  takeReturned(sessionId?: string | null, portId?: string): ReturnedMessage[] {
    return this.parts.prepared.takeReturned(sessionId, portId)
  }

  prepare(
    params: PrepareParams & { options?: Record<string, string | boolean>; replace?: boolean },
    portId: string,
  ): Promise<SessionSummary> {
    return this.parts.prepared.prepare(params, portId)
  }

  discard(sessionId: string): Promise<void> {
    return this.parts.prepared.discard(sessionId)
  }

  dropPreparedScratch(): Promise<void> {
    return this.parts.prepared.dropPreparedScratch()
  }

  open(sessionId: string, images?: ImageMode, digest?: boolean): Promise<SessionSnapshot> {
    return this.parts.connection.open(sessionId, images, digest)
  }

  startModeChanged(agentId: AgentId): void {
    this.parts.refresh.startModeChanged(agentId)
  }

  piPermissionModesChanged(enabled: boolean): void {
    this.parts.refresh.piPermissionModesChanged(enabled)
  }

  memorySwitched(): void {
    this.parts.refresh.memorySwitched()
  }

  libraryChanged(changed: (agentId: AgentId) => boolean): void {
    this.parts.refresh.libraryChanged(changed)
  }

  applyLibrary(sessionId: string): Promise<void> {
    return this.parts.refresh.applyLibrary(sessionId)
  }

  syncBotModelOptions(
    sessionId: string,
    changes: { model?: string | null; effort?: string | null },
  ): Promise<void> {
    return this.parts.startOptions.syncBotModelOptions(sessionId, changes)
  }

  retry(sessionId: string, portId?: string, switchAgent?: RetrySwitchAgentParams): Promise<void> {
    return this.parts.failures.retry(sessionId, portId, switchAgent)
  }

  retryBotWork(sessionId: string, portId?: string): Promise<boolean> {
    return this.parts.failures.retryBotWork(sessionId, portId)
  }

  runningWork(sessionIds: readonly string[]): RunningWork[] {
    return this.parts.activity.runningWork(sessionIds)
  }

  usages(sessionIds: readonly string[]): Promise<SessionUsageItem[]> {
    return this.parts.release.usages(sessionIds)
  }

  idleRulesChanged(): void {
    this.parts.release.idleRulesChanged()
  }

  contextEstimates(sessionId: string): Promise<ContextEstimates | null> {
    return this.parts.context.contextEstimates(sessionId)
  }

  context(sessionId: string, force?: boolean): Promise<ContextBreakdown | null> {
    return this.parts.context.context(sessionId, force)
  }

  prompt(
    sessionId: string,
    content: UserContent[],
    portId?: string,
    device?: FromDevice,
    language?: string,
  ): Promise<void> {
    return this.parts.prompts.prompt(sessionId, content, portId, device, language)
  }

  attachEarly(sessionId: string): Promise<void> {
    return this.parts.connection.attachEarly(sessionId)
  }

  setProvider(
    ...args: Parameters<SessionManager['setProviderNow']>
  ): Promise<SessionProviderSwitchResult> {
    return this.parts.providers.setProvider(...args)
  }

  switchAgent(...args: Parameters<SessionManager['switchAgentNow']>): Promise<void> {
    return this.parts.switching.switchAgent(...args)
  }

  historyTurns(sessionId: string, forFile = false, tools = false): Promise<RenderedTurn[]> {
    return this.parts.pages.historyTurns(sessionId, forFile, tools)
  }

  historyEntries(
    sessionId: string,
  ): Promise<{ record: SessionRecord; entries: readonly ThreadEntry[] }> {
    return this.parts.pages.historyEntries(sessionId)
  }

  historyTurnPage(
    sessionId: string,
    before: number | undefined,
    limit: number,
    tools = false,
  ): Promise<HistoryPage> {
    return this.parts.pages.historyTurnPage(sessionId, before, limit, tools)
  }

  blob(sessionId: string, hash: string): Promise<AttachmentBytes> {
    return this.parts.prompts.blob(sessionId, hash)
  }

  names(sessionId: string, text: string): Promise<boolean> {
    return this.parts.prompts.names(sessionId, text)
  }

  queue(
    sessionId: string,
    input: UserContent[],
    portId?: string,
    device?: FromDevice,
    comments?: QueuedComments,
    options?: {
      kettu?: true
      from?: FromSession
      language?: string
      channel?: FromChannel
      requestId?: string
    },
  ): Promise<{ itemId: string | null }> {
    return this.parts.queue.queue(sessionId, input, portId, device, comments, options)
  }

  unqueue(
    sessionId: string,
    itemId: string,
    holdForUndo = false,
    holdForEdit = false,
  ): Promise<void> {
    return this.parts.queue.unqueue(sessionId, itemId, holdForUndo, holdForEdit)
  }

  restoreUnqueued(sessionId: string, itemId: string): Promise<{ restored: boolean }> {
    return this.parts.queue.restoreUnqueued(sessionId, itemId)
  }

  discardUnqueued(sessionId: string, itemId: string): Promise<void> {
    return this.parts.queue.discardUnqueued(sessionId, itemId)
  }

  steer(sessionId: string, itemId: string): Promise<void> {
    return this.parts.queue.steer(sessionId, itemId)
  }

  sendNow(sessionId: string, itemId: string): Promise<void> {
    return this.parts.queue.sendNow(sessionId, itemId)
  }

  sendInterSessionNow(sessionId: string, itemId: string): Promise<void> {
    return this.parts.interSession.sendPendingNow(sessionId, itemId)
  }

  takeInterSession(sessionId: string, itemId: string): Promise<{ text: string }> {
    return this.parts.interSession.takePending(sessionId, itemId)
  }

  resumeQueue(sessionId: string): Promise<void> {
    return this.parts.queue.resumeQueue(sessionId)
  }

  updateTaskMeta(
    sessionId: string,
    patch: Partial<
      Pick<
        NonNullable<SessionRecord['task']>,
        'taskTitle' | 'generatedTitle' | 'titleLocked' | 'round' | 'outside'
      >
    >,
  ): void {
    this.parts.lightTasks.updateTaskMeta(sessionId, patch)
  }

  titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null> {
    return this.parts.lightTasks.titleTask(sessionId, text, language, preferred)
  }

  titleStep(params: Parameters<SessionTitles['titleStep']>[0]): Promise<string | null> {
    return this.parts.lightTasks.titleStep(params)
  }

  regenerateTitle(
    sessionId: string,
    language?: string,
  ): Promise<{ title: string; agent?: string; fallbackFrom?: string }> {
    return this.parts.lightTasks.regenerateTitle(sessionId, language)
  }

  fork(sessionId: string, entryId?: string, worktree?: 'new' | 'same'): Promise<SessionSummary> {
    return this.parts.fork.fork(sessionId, entryId, worktree)
  }

  /** True when the session's own rule told the user what happens at the limit. */
  turnLimited(sessionId: string, status: AgentStatus, limit: PlanLimit): boolean {
    return this.parts.limits.turnLimited(sessionId, status, limit)
  }

  cancelContinue(sessionId: string): Promise<void> {
    return this.parts.limits.cancelContinue(sessionId)
  }

  /** Reverse of `cancelContinue`: a stopped session continues at its reset after all. */
  planContinueNow(sessionId: string): Promise<void> {
    return this.parts.limits.resumeContinue(sessionId)
  }

  /** Reconciles waiting and stopped sessions after the rules at a limit change. */
  atLimitSettingChanged(): void {
    this.parts.limits.settingChanged()
  }

  cardsChanged(sessionId: string): void {
    this.parts.reports.cardsChanged(sessionId)
  }

  hasActiveWritesInProject(projectPath: string): boolean {
    return this.parts.reports.hasActiveWritesInProject(projectPath)
  }

  runAutoFixTurn(params: {
    agentId: AgentId
    projectPath: string
    title: string
    prompt: string
    provider?: SessionProviderView | null
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<{ ok: boolean; sessionId: string | null; error: string | null }> {
    return this.parts.reports.runAutoFixTurn(params)
  }

  rewind(
    sessionId: string,
    entryId: string,
    draft: UserContent[],
  ): Promise<{ content: UserContent[] }> {
    return this.parts.rewind.rewind(sessionId, entryId, draft)
  }

  putBack(sessionId: string): Promise<{ draft: UserContent[] }> {
    return this.parts.rewind.putBack(sessionId)
  }

  branches(sessionId: string): Promise<SessionBranchesResult> {
    return this.parts.rewind.branches(sessionId)
  }

  switchBranch(sessionId: string, branchId: string): Promise<SessionBranchesResult> {
    return this.parts.rewind.switchBranch(sessionId, branchId)
  }

  cancel(sessionId: string): Promise<void> {
    return this.parts.cancel.cancel(sessionId)
  }

  stopTask(sessionId: string, taskId: string): Promise<void> {
    return this.parts.cancel.stopTask(sessionId, taskId)
  }

  taskOutput(sessionId: string, taskId: string): Promise<{ output: string; truncated: boolean }> {
    return this.parts.cancel.taskOutput(sessionId, taskId)
  }

  taskLog(
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ): Promise<import('@shared/agent-host').TaskLogResult> {
    return this.parts.cancel.taskLog(sessionId, taskId, options)
  }

  noteSuggestion(sessionId: string, message: string): boolean {
    return this.parts.suggestions.noteSuggestion(sessionId, message)
  }

  get markerSuggestionCounts(): Readonly<Record<MarkerSuggestStatus, number>> {
    return this.parts.suggestions.markerSuggestionCounts
  }

  sideAsk(
    sessionId: string,
    question: string,
    quote: string | null,
    agentId: AgentId | null,
    mode?: 'queue' | 'steer',
    images?: readonly SideChatImageInput[],
    overrides?: SideQuestionOverrides,
  ): Promise<SideChatAskResult> {
    return this.parts.sideChat.sideAsk(sessionId, question, quote, agentId, mode, images, overrides)
  }

  sideUnqueue(sessionId: string, itemId: string): Promise<{ removed: boolean }> {
    return this.parts.sideChat.sideUnqueue(sessionId, itemId)
  }

  sideSteer(sessionId: string, itemId: string): Promise<{ outcome: 'steered' | 'queued' }> {
    return this.parts.sideChat.sideSteer(sessionId, itemId)
  }

  sideStop(sessionId: string): void {
    this.parts.sideChat.sideStop(sessionId)
  }

  sideClear(sessionId: string, undo: boolean): Promise<void> {
    return this.parts.sideChat.sideClear(sessionId, undo)
  }

  sideAgents(sessionId: string): SideChatAgent[] {
    return this.parts.sideChat.sideAgents(sessionId)
  }

  lightAgents(): LightAgent[] {
    return this.parts.sideChat.lightAgents()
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
    return this.parts.permissions.respond(sessionId, requestId, answer, device, relayed, options)
  }

  pendingRequests(sessionId: string): PendingSessionRequest[] {
    return this.parts.permissions.pendingRequests(sessionId)
  }

  hasPending(sessionId: string): boolean {
    return this.parts.permissions.hasPending(sessionId)
  }

  withdrawPending(sessionId: string): void {
    this.parts.permissions.withdrawPending(sessionId)
  }

  relayPermission(
    sessionId: string,
    requestId: string,
    optionId: string,
    relay: PermissionRelay,
  ): void {
    this.parts.permissions.relayPermission(sessionId, requestId, optionId, relay)
  }

  setConfigOption(sessionId: string, optionId: string, value: string | boolean): Promise<void> {
    return this.parts.config.setConfigOption(sessionId, optionId, value)
  }

  refreshModels(sessionId: string): Promise<void> {
    return this.parts.models.refreshModels(sessionId)
  }

  rename(sessionId: string, title: string | null): void {
    this.parts.lightTasks.rename(sessionId, title)
  }

  pin(sessionId: string, pinned: boolean, scope?: SessionPinScope): void {
    this.parts.removal.pin(sessionId, pinned, scope)
  }

  dismissReference(sessionId: string, url: string): void {
    this.parts.removal.dismissReference(sessionId, url)
  }

  archive(sessionId: string, subSessions?: boolean): Promise<void> {
    return this.parts.removal.archive(sessionId, subSessions)
  }

  sessionInfo(sessionId: string): ToolSession | null {
    return this.parts.toolSessions.sessionInfo(sessionId)
  }

  toolSessions(projectPath: string): ToolSession[] {
    return this.parts.toolSessions.toolSessions(projectPath)
  }

  allToolSessions(): ToolSession[] {
    return this.parts.toolSessions.allToolSessions()
  }

  toolInspectSession(sessionId: string): Promise<RemoteSessionInspect> {
    return this.parts.toolSessions.toolInspectSession(sessionId)
  }

  startedBy(callerId: string): ToolSession[] {
    return this.parts.toolSessions.startedBy(callerId)
  }

  inheritanceScope(
    callerId: string,
    target?: { projectPath?: string | null; hostId?: string | null },
  ): StartedScope {
    return this.parts.toolSessions.inheritanceScope(callerId, target)
  }

  starterRank(sessionId: string): ModeRank | null {
    return this.parts.toolSessions.starterRank(sessionId)
  }

  directConfigAccess(sessionId: string): boolean {
    return this.parts.toolSessions.directConfigAccess(sessionId)
  }

  secretAccess(sessionId: string): boolean {
    return this.parts.toolSessions.secretAccess(sessionId)
  }

  relaxedSurfaceAccess(sessionId: string): boolean {
    return this.parts.toolSessions.relaxedSurfaceAccess(sessionId)
  }

  requiresStrictBrowserOrigins(sessionId: string): boolean {
    return this.parts.toolSessions.requiresStrictBrowserOrigins(sessionId)
  }

  sshSessionMode(sessionId: string): {
    mode: SshSessionMode
    tier: AccessTier
    unattended: boolean
    outside: boolean
    agentName: string
  } {
    return this.parts.toolSessions.sshSessionMode(sessionId)
  }

  surfaceAccessOf(sessionId: string): { fullAccess: boolean; planning: boolean } {
    return this.parts.toolSessions.surfaceAccessOf(sessionId)
  }

  toolChoices(sessionId: string): Promise<ToolChoices> {
    return this.parts.toolSessions.toolChoices(sessionId)
  }

  firstHeld(sessionId: string): boolean {
    return this.parts.toolSessions.firstHeld(sessionId)
  }

  toolMode(sessionId: string): Promise<ToolMode | null> {
    return this.parts.toolSessions.toolMode(sessionId)
  }

  lastReply(sessionId: string): Promise<string | null> {
    return this.parts.toolSessions.lastReply(sessionId)
  }

  waitForTurnIdle(sessionId: string, timeoutMs?: number): Promise<void> {
    return this.parts.toolSessions.waitForTurnIdle(sessionId, timeoutMs)
  }

  agentName(sessionId: string): string {
    return this.parts.toolSessions.agentName(sessionId)
  }

  sessionAgent(sessionId: string): AgentId | null {
    return this.parts.toolSessions.sessionAgent(sessionId)
  }

  sessionTask(sessionId: string): SessionRecord['task'] | null {
    return this.parts.toolSessions.sessionTask(sessionId)
  }

  isTaskStepSession(sessionId: string): boolean {
    return this.parts.toolSessions.isTaskStepSession(sessionId)
  }

  sessionCommandTools(sessionId: string): SessionRecord['commandTools'] | null {
    return this.parts.toolSessions.sessionCommandTools(sessionId)
  }

  openWorkFolder(sessionId: string): string | null {
    return this.parts.toolSessions.openWorkFolder(sessionId)
  }

  workFolder(sessionId: string): string | null {
    return this.parts.toolSessions.workFolder(sessionId)
  }

  agentSession(
    sessionId: string,
  ): { agentId: AgentId; agentSessionId: string; configDir: string | null } | null {
    return this.parts.toolSessions.agentSession(sessionId)
  }

  toolName(sessionId: string): string {
    return this.parts.toolSessions.toolName(sessionId)
  }

  renameByAgent(sessionId: string, title: string, options?: { ownSession?: boolean }): void {
    this.parts.toolSessions.renameByAgent(sessionId, title, options)
  }

  archiveWhenIdle(sessionId: string, byAgent: string): void {
    this.parts.toolSessions.archiveWhenIdle(sessionId, byAgent)
  }

  archiveFromTool(sessionId: string, subSessions?: boolean): Promise<void> {
    return this.parts.toolSessions.archiveFromTool(sessionId, subSessions)
  }

  archiveStarted(sessionId: string, byAgent: string): Promise<void> {
    return this.parts.toolSessions.archiveStarted(sessionId, byAgent)
  }

  archiveCompletedSubsessions(
    parentId: string,
    options?: { includeFailed?: boolean; excludeIds?: readonly string[]; by?: string },
  ): Promise<{
    archived: Array<{ id: string; title: string }>
    skipped: Array<{ id: string; title: string; reason: string }>
  }> {
    return this.parts.toolSessions.archiveCompletedSubsessions(parentId, options)
  }

  dropPendingReports(
    targetSessionId: string,
    stoppedSessionIds: ReadonlySet<string>,
    hostId?: string | null,
  ): number {
    return this.parts.toolSessions.dropPendingReports(targetSessionId, stoppedSessionIds, hostId)
  }

  carriedOptions(callerId: string, agentId: AgentId): Record<string, string | boolean> {
    return this.parts.startOptions.carriedOptions(callerId, agentId)
  }

  workflowDefaultPermission(agentId: AgentId): TaskPermissionPolicy | null {
    return this.parts.startTool.workflowDefaultPermission(agentId)
  }

  workflowPermission(sourceSessionId: string): Promise<TaskPermissionPolicy | null> {
    return this.parts.startTool.workflowPermission(sourceSessionId)
  }

  workflowOptions(
    sourceSessionId: string,
    targetAgentId: AgentId,
  ): Promise<Record<string, string | boolean>> {
    return this.parts.startTool.workflowOptions(sourceSessionId, targetAgentId)
  }

  startFromTool(callerId: string, params: StartFromToolParams): Promise<string> {
    return this.parts.startTool.startFromTool(callerId, params)
  }

  delegateAgents(
    sessionId: string,
    agentStatuses: readonly AgentStatus[],
    defaultModeOf?: (agentId: AgentId, callerId: string) => Promise<string | null>,
  ): Promise<DelegateAgentsResult> {
    return this.parts.startTool.delegateAgents(sessionId, agentStatuses, defaultModeOf)
  }

  delegate(
    params: {
      sessionId: string
      agentId: AgentId
      content: UserContent[]
      mode?: string
      title?: string
      language?: string
    },
    agentStatuses: readonly AgentStatus[],
    device?: FromDevice,
  ): Promise<SessionSummary> {
    return this.parts.startTool.delegate(params, agentStatuses, device)
  }

  recordRemoteDelegation(params: RemoteDelegationRecordParams): Promise<{ entryId: string }> {
    return this.parts.startTool.recordRemoteDelegation(params)
  }

  pendingInterSessionOf(sessionId: string): readonly QueuedPrompt[] {
    return this.parts.interSession.pendingInterSessionOf(sessionId)
  }

  sendFromTool(
    sessionId: string,
    text: string,
    from: FromSession | undefined,
    now: boolean,
  ): Promise<ToolDelivery> {
    return this.parts.interSession.sendFromTool(sessionId, text, from, now)
  }

  sendFromBot(
    sessionId: string,
    text: string,
    from: FromSession,
    options?: { now?: boolean },
  ): Promise<ToolDelivery> {
    return this.parts.interSession.sendFromBot(sessionId, text, from, options)
  }

  stopFromTool(sessionId: string, cascade?: boolean): Promise<ToolStopResult> {
    return this.parts.stop.stopFromTool(sessionId, cascade)
  }

  deliverCrossHostReport(params: {
    originSessionId: string
    targetHostId: string
    targetHostName: string
    targetSessionId: string
    targetTitle: string
    targetAgentName: string
    stopReason: StopReason | null
    round: number
    failureReason?: SessionFailureReason
    retryAt?: number
    pendingWork?: ReportPendingWork | null
    outside?: boolean
  }): Promise<void> {
    return this.parts.reports.deliverCrossHostReport(params)
  }

  deliverWorkflowReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    return this.parts.reports.deliverWorkflowReport(sessionId, text, from)
  }

  deliverBotReport(sessionId: string, text: string, from: FromSession): Promise<boolean> {
    return this.parts.reports.deliverBotReport(sessionId, text, from)
  }

  showBotReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    return this.parts.reports.showBotReport(sessionId, text, from)
  }

  inspectWorktree(sessionId: string): Promise<WorktreeInspection & { others: string[] }> {
    return this.parts.worktrees.inspectWorktree(sessionId)
  }

  removeWorktree(
    sessionId: string,
    branch: WorktreeBranchRemoval,
    expected: WorktreeInspection,
    reason?: string,
    settled?: () => boolean,
  ): Promise<SessionSummary> {
    return this.parts.worktrees.removeWorktree(sessionId, branch, expected, reason, settled)
  }

  addWorktreeRepository(
    sessionId: string,
    repositoryPath: string,
    base?: string,
  ): Promise<SessionWorktree> {
    return this.parts.worktrees.addWorktreeRepository(sessionId, repositoryPath, base)
  }

  retryWorktreeSetup(sessionId: string): void {
    this.parts.worktrees.retryWorktreeSetup(sessionId)
  }

  skipWorktreeSetup(sessionId: string): void {
    this.parts.worktrees.skipWorktreeSetup(sessionId)
  }

  worktreeSetupLog(sessionId: string, from?: number): SetupLog {
    return this.parts.worktrees.worktreeSetupLog(sessionId, from)
  }

  checkWorktrees(): Promise<void> {
    return this.parts.worktrees.checkWorktrees()
  }

  unarchive(sessionId: string): Promise<void> {
    return this.parts.removal.unarchive(sessionId)
  }

  markUnread(sessionId: string, unread: boolean, byUser = false): void {
    this.parts.removal.markUnread(sessionId, unread, byUser)
  }

  markReadFromTool(
    sessionId: string,
    options?: { deferIfRunning?: boolean; allowBotMain?: boolean },
  ): RemoteToolMarkReadResult {
    return this.parts.removal.markReadFromTool(sessionId, options)
  }

  agentsRemoved(agentIds: readonly AgentId[]): Promise<void> {
    return this.parts.removal.agentsRemoved(agentIds)
  }

  close(sessionId: string): Promise<void> {
    return this.parts.removal.close(sessionId)
  }

  delete(sessionId: string): Promise<void> {
    return this.parts.removal.delete(sessionId)
  }

  removeAll(): Promise<void> {
    return this.parts.removal.removeAll()
  }

  archiveProject(projectPath: string, extraFolders?: readonly string[]): Promise<void> {
    return this.parts.removal.archiveProject(projectPath, extraFolders)
  }

  removeProject(projectPath: string, extraFolders?: readonly string[]): Promise<void> {
    return this.parts.removal.removeProject(projectPath, extraFolders)
  }

  removeEmptyOnce(keep?: readonly string[]): Promise<void> {
    return this.parts.removal.removeEmptyOnce(keep)
  }

  listImportable(
    agentId: AgentId,
    projectPath: string,
    cursor: string | null,
    allFolders?: boolean,
  ): Promise<{ sessions: ImportableSession[]; nextCursor: string | null }> {
    return this.parts.imports.listImportable(agentId, projectPath, cursor, allFolders)
  }

  /** Sessions handed to another computer, and taken over from one. */
  get handoffs(): SessionHandoffs {
    return this.parts.handoffs
  }

  importSession(params: SessionImportParams): Promise<SessionSummary> {
    return this.parts.imports.importSession(params)
  }

  gitEvents(sessionId: string, drafts: readonly GitEventDraft[]): void {
    this.parts.pullRequests.gitEvents(sessionId, drafts)
  }

  pullRequestsChanged(projectPath: string): void {
    this.parts.pullRequests.pullRequestsChanged(projectPath)
  }

  pullRequestLoaded(url: string): void {
    this.parts.pullRequests.pullRequestLoaded(url)
  }

  busy(): BusySession[] {
    return this.parts.recovery.busy()
  }

  interruptedByUpdate(): UpdateResumeSession[] {
    return this.parts.recovery.interruptedByUpdate()
  }

  reconcileInterruptedOnStartup(pendingUpdate?: UpdateResumeFile | null): Promise<string[]> {
    return this.parts.recovery.reconcileInterruptedOnStartup(pendingUpdate)
  }

  /** The agents' own ids of the sessions at work that can go on without the app. */
  keptAtWork(): ReadonlySet<string> {
    const working = this.busy().filter((session) => session.keeps)
    return new Set(working.flatMap((s) => this.core.records.get(s.sessionId)?.acpSessionId ?? []))
  }

  /** Attaches the sessions whose agents worked on while no host was there. */
  attachKept(): Promise<void> {
    return this.parts.kept.attachAll()
  }

  dismissInterrupted(sessionId: string): void {
    this.parts.recovery.dismissInterrupted(sessionId)
  }

  resumeInterrupted(
    sessionId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ resumed: boolean }> {
    return this.parts.recovery.resumeInterrupted(sessionId, portId, device)
  }

  autoResumeSettingsChanged(): void {
    this.parts.recovery.autoResumeSettingsChanged()
  }

  autoResumeInterrupted(sessionIds: readonly string[]): Promise<void> {
    return this.parts.recovery.autoResumeInterrupted(sessionIds)
  }

  summaries(): SessionSummary[] {
    return this.parts.summaries.summaries()
  }

  worktreeState(sessionId: string): 'active' | 'removed' | 'none' | null {
    return this.parts.botEntries.worktreeState(sessionId)
  }

  pageWindow(
    sessionId: string,
    before: number,
    options: PageWindowOptions,
    images?: ImageMode,
    digest?: boolean,
  ): Promise<PageWindow> {
    return this.parts.pages.pageWindow(sessionId, before, options, images, digest)
  }

  isSessionFullAccess(sessionId: string): boolean {
    return this.parts.toolSessions.isSessionFullAccess(sessionId)
  }

  isSubOrDerivedSession(sessionId: string): boolean {
    return this.parts.botSessions.isSubOrDerivedSession(sessionId)
  }

  importBatch(params: SessionImportBatchParams): Promise<SessionImportBatchResult<SessionSummary>> {
    return this.parts.imports.importBatch(params)
  }

  previewImportable(params: PreviewImportableParams): Promise<SessionImportPreview> {
    return this.parts.removal.previewImportable(params)
  }

  importableTitles(params: ImportableTitlesParams): Promise<ImportableTitlesResult> {
    return this.parts.removal.importableTitles(params)
  }

  discoverImportable(params?: DiscoverImportableParams): Promise<DiscoverImportableResult> {
    return this.parts.removal.discoverImportable(params)
  }

  findImportedSession(lookup: {
    harnessId: HarnessId
    agentId: AgentId | null
    canonicalConfigDir: string
    nativeSessionId: string
    remoteSessionId?: string | null
    /** Only a session this agent runs counts, for "Continue with another agent". */
    targetAgentId?: AgentId
  }): ImportedLookupMatch | null {
    return this.parts.removal.findImportedSession(lookup)
  }

  assertNotExternalWorktree(sessionId: string): void {
    this.parts.worktrees.assertNotExternalWorktree(sessionId)
  }

  runsReleased(): void {
    this.parts.worktrees.runsReleased()
  }

  switchAgentFromTool(
    sessionId: string,
    params: ToolSwitchAgentParams,
  ): Promise<RemoteToolSwitchAgentResult> {
    return this.parts.startTool.switchAgentFromTool(sessionId, params)
  }

  toolPermission(sessionId: string): RemoteSessionPermission | null {
    return this.parts.toolSessions.toolPermission(sessionId)
  }

  gatePasses(sessionId: string, action: GateAction): boolean {
    return this.parts.toolSessions.gatePasses(sessionId, action)
  }

  gate(sessionId: string, action: GateAction): GateDecision {
    return this.parts.toolSessions.gate(sessionId, action)
  }

  accessTier(sessionId: string): AccessTier {
    return this.parts.toolSessions.accessTier(sessionId)
  }

  permissionCount(sessionId: string): number {
    return this.parts.toolSessions.permissionCount(sessionId)
  }

  checkStepPaths(sessionId: string, allowed: readonly string[]): Promise<RemoteStepPaths> {
    return this.parts.toolSessions.checkStepPaths(sessionId, allowed)
  }

  recordStepPaths(sessionId: string): Promise<{ recorded: boolean }> {
    return this.parts.toolSessions.recordStepPaths(sessionId)
  }

  archiveInactive(
    sessionId: string,
    idleMs: number,
    wanted: () => boolean = () => true,
  ): Promise<IdleArchiveHold | null> {
    return this.parts.removal.archiveInactive(sessionId, idleMs, wanted)
  }

  countInactive(idleMs: number): Promise<number> {
    return this.parts.removal.countInactive(idleMs)
  }

  inactiveSessions(idleMs: number): string[] {
    return this.parts.removal.inactiveSessions(idleMs)
  }

  noteDrafts(sessionIds: readonly string[], deviceId: string | null): void {
    this.parts.removal.noteDrafts(sessionIds, deviceId)
  }

  refreshAgentModels(agentId: AgentId): Promise<void> {
    return this.parts.models.refreshAgentModels(agentId)
  }

  switchAgentNow(
    params: RetrySwitchAgentParams & { sessionId: string; content: UserContent[] },
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.switching.switchAgentNow(params, portId, device)
  }

  setProviderNow(
    sessionId: string,
    provider: SessionProviderView | null,
    sameProtocol = false,
  ): Promise<SessionProviderSwitchResult> {
    return this.parts.providers.setProviderNow(sessionId, provider, sameProtocol)
  }

  startOver(sessionId: string, portId?: string): Promise<void> {
    return this.parts.failures.startOver(sessionId, portId)
  }

  cancelRestart(sessionId: string): void {
    this.parts.refresh.cancelRestart(sessionId)
  }

  restart(sessionId: string, when: 'now' | 'afterTurn'): Promise<void> {
    return this.parts.refresh.restart(sessionId, when)
  }

  dismissRestartHint(sessionId: string): void {
    this.parts.refresh.dismissRestartHint(sessionId)
  }

  toolPluginsChanged(watched: boolean): void {
    this.parts.refresh.toolPluginsChanged(watched)
  }

  sendOriginal(sessionId: string, entryId: string, portId?: string): Promise<void> {
    return this.parts.refresh.sendOriginal(sessionId, entryId, portId)
  }

  endStarts(): void {
    this.parts.create.endStarts()
  }

  startsSettled(): Promise<void> {
    return this.parts.create.startsSettled()
  }

  dropPreparedForBot(botId: string): Promise<void> {
    return this.parts.prepared.dropPreparedForBot(botId)
  }

  discardPreparedBotSession(botId: string, portId: string, preparedId?: string): Promise<void> {
    return this.parts.prepared.discardPreparedBotSession(botId, portId, preparedId)
  }

  prepareBotMainSession(
    params: BotMainSessionPrepareParams & { replace?: boolean },
    portId: string,
  ): Promise<SessionSummary> {
    return this.parts.prepared.prepareBotMainSession(params, portId)
  }

  noteSeen(sessionId: string): void {
    this.parts.viewers.noteSeen(sessionId)
  }

  dropUnreadMark(sessionId: string): void {
    this.parts.viewers.dropUnreadMark(sessionId)
  }

  noteOpened(sessionId: string): void {
    this.parts.viewers.noteOpened(sessionId)
  }

  listCommandsForFolder(params: {
    agentId: AgentId
    projectPath: string
    model?: string | null
    bot?: BotSessionRef
  }): Promise<SlashCommand[]> {
    return this.parts.effects.listCommandsForFolder(params)
  }

  syncSearchIndexExclusions(): Promise<void> {
    return this.parts.pages.syncSearchIndexExclusions()
  }

  searchExcludedSessionIds(): string[] {
    return this.parts.pages.searchExcludedSessionIds()
  }

  isMarkedUnread(sessionId: string): boolean {
    return this.parts.botSessions.isMarkedUnread(sessionId)
  }

  isOwnSession(sessionId: string): boolean {
    return this.parts.botSessions.isOwnSession(sessionId)
  }

  isDirectUserSessionTurn(sessionId: string): boolean {
    return this.parts.botSessions.isDirectUserSessionTurn(sessionId)
  }

  folderOf(sessionId: string): string | null {
    return this.parts.botSessions.folderOf(sessionId)
  }

  botChatIdOf(sessionId: string): string | null {
    return this.parts.botSessions.botChatIdOf(sessionId)
  }

  routineHold(sessionId: string): RoutineHold | null {
    return this.parts.botSessions.routineHold(sessionId)
  }

  cameThroughChannel(sessionId: string): boolean {
    return this.parts.botSessions.cameThroughChannel(sessionId)
  }

  turnOrigin(sessionId: string): TurnOrigin {
    return this.parts.botSessions.turnOrigin(sessionId)
  }

  turnRole(sessionId: string): string | undefined {
    return this.parts.botSessions.turnRole(sessionId)
  }

  turnLevel(sessionId: string): BotGrantLevel | 'own' | null {
    return this.parts.botSessions.turnLevel(sessionId)
  }

  lowerBotWork(sessionId: string, level: BotGrantLevel): Promise<boolean> {
    return this.parts.botSessions.lowerBotWork(sessionId, level)
  }

  capBotChat(sessionId: string): Promise<void> {
    return this.parts.botSessions.capBotChat(sessionId)
  }

  workActivity(sessionId: string): BotWorkActivitySnapshot | null {
    return this.parts.botSessions.workActivity(sessionId)
  }

  endedEmpty(sessionId: string): Promise<boolean> {
    return this.parts.botSessions.endedEmpty(sessionId)
  }

  noteUserResumed(sessionId: string, at: number): void {
    this.parts.botSessions.noteUserResumed(sessionId, at)
  }

  wentOnSince(sessionId: string, mark: string | number | null): boolean {
    return this.parts.botSessions.wentOnSince(sessionId, mark)
  }

  turnMark(sessionId: string): string | number | null {
    return this.parts.botSessions.turnMark(sessionId)
  }

  sshOutcomeSettled(sessionId: string): void {
    this.parts.ssh.sshOutcomeSettled(sessionId)
  }

  endSshAsks(only?: { sessionId: string; entryId: string }): void {
    this.parts.botAccess.endSshAsks(only)
  }

  workflowApproved(sessionId: string, workflow: ApprovedWorkflowNotice): string | null {
    return this.parts.asks.workflowApproved(sessionId, workflow)
  }

  marketRecorded(sessionId: string, ask: MarketAsk): string | null {
    return this.parts.asks.marketRecorded(sessionId, ask)
  }

  /**
   * The calling session's permission rank on the shared 1..4 scale for Routine direct-apply
   * checks, or null when unranked/unknown (callers fail closed to rank 1). Plugins are governed
   * by their own controls and return `FULL_ACCESS_RANK`, matching `accessTier`.
   */
  sessionPermissionRank(sessionId: string): ModeRank | null {
    return this.parts.toolSessions.sessionPermissionRank(sessionId)
  }
}
