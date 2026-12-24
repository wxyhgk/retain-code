// Core Kettu Bot coordinator (BotManager): manages local Bot definitions, isolated main
// conversations, plugin-provided external channels, Routines, the 6-step cross-computer
// dispatch pipeline, offline pending queues, concurrency/daily/plan guardrails,
// event-driven merged reports, and @Bot handoff flows. The work is done by the parts in
// `manager/`, one for each topic; this is what the rest of the host sees of them.

import type { BotStorage } from './storage'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import type { BotDeliveryAction } from '@shared/bot-delivery'
import type {
  AuthorizedBotTargetResult,
  Bot,
  BotAuthorizedHost,
  BotAvatar,
  BotAvatarMimeType,
  BotChanges,
  BotChannelBindingPatch,
  BotChannelConfig,
  BotChannelView,
  BotChatStart,
  BotCheckFolderResult,
  BotDraft,
  BotGrant,
  BotGrantLevel,
  BotHostProjectMode,
  BotHostTarget,
  BotList,
  BotMemoryProposal,
  BotMentionTarget,
  BotMoveBundle,
  BotNotify,
  BotPairingCode,
  BotProposerInfo,
  BotRemoteEvent,
  BotRequest,
  BotSessionRef,
  BotSpaceList,
  BotSshGrantLevel,
  BotTemporaryGrant,
  BotUnassignedHostIndex,
  BotView,
  BotWebhookInput,
  BotWorkOrigin,
  BotWorkPermissionAnswer,
  BotWorkspaceEntry,
  BotWorkspaceFileContent,
  BotWorkspaceList,
  BotWorkVisibility,
  DeviceBotWorkspaceFileContent,
  BotAvatarPalette,
  BotGrantRef,
  BotMoveFile,
} from '@shared/bots'
import type { ComputerApp, ComputerSetupStep } from '@shared/computer-use'
import type { HostSyncBotPersonaItem, HostSyncBotPersonaSnapshot } from '@shared/config-sync-bridge'
import type { Platform } from '@shared/platform'
import type { PermissionScope, Routine, RoutineRun } from '@shared/routines'
import type {
  FromDevice,
  FromSession,
  SessionInterrupted,
  StopReason,
  ToolEntry,
  UserContent,
  SlashCommand,
} from '@shared/thread'
import type { ToolDelivery } from '../session-tools'
import type { BotWorkPermissionSnapshot } from '../sessions'
import type { BotChannelManager } from './channels/manager'
import type { BotDeliveryReport } from './delivery'
import { type BotParts, createBotParts } from './manager/parts'
import type { WebhookAnswer, WebhookCall } from './webhooks'
import type {
  BotManagerDeps,
  DispatchParams,
  BotHandoffParams,
  BotHandoffStarted,
  BotReworkRearmHandle,
  BotTargetAccessCardDraft,
} from './manager-deps'
import type { PortErrorCode } from '@shared/port-rpc'
import type { RemoteStops } from '../sessions/remote-cascade'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { RoutineWaitReason } from '@shared/routine-wait'
import type { WorktreeInspection } from '@shared/git'
import type { PackAvatarBundle } from '@shared/avatar-packs'
import type { TurnSender } from '../sessions/outside-turns'
import type { SessionStart } from '../turn-origin'
import type {
  ChannelSendResult,
  ChannelOutboundAuditEntry,
  ChannelPairedTarget,
} from './channels/types'
import type { BotCore } from './manager/core'
import type { BotReplyFile } from '@shared/bot-reply-files'
import type { AttachedFiles } from './reply-files'
import type { RoutineResults } from './routine-results'
import type { BotPages } from './bot-pages'
import type { AvatarPackStore } from './avatar-packs'
import type { BotGroups } from './bot-groups'

export { type BotSessionBridge, type BotManagerDeps } from './manager-deps'
export { DELIVERY_CLEANUP_MAX_RETRIES, isPermanentDeliveryCleanupError } from './delivery-cleanup'
export { legacyView } from './grants'

/** Each method is explained where a part implements it. */
export class BotManager {
  private readonly core: BotCore
  private readonly parts: BotParts
  readonly channels: BotChannelManager
  readonly routineResults: RoutineResults
  readonly pages: BotPages
  readonly avatarPacks: AvatarPackStore
  readonly groups: BotGroups

  constructor(deps: BotManagerDeps) {
    const { core, parts } = createBotParts(deps)
    this.core = core
    this.parts = parts
    this.channels = this.core.channels
    this.routineResults = parts.routineResults
    this.pages = parts.pages
    this.avatarPacks = parts.avatarPacks
    this.groups = parts.groups
  }

  load(): Promise<void> {
    return this.parts.lifecycle.load()
  }

  syncChannels(): Promise<void> {
    return this.parts.lifecycle.syncChannels()
  }

  reconnectChannels(): Promise<void> {
    return this.parts.lifecycle.reconnectChannels()
  }

  dispose(): Promise<void> {
    return this.parts.lifecycle.dispose()
  }

  show(
    botId: string | null,
    portId: string,
    chatSessionId?: string | null,
    opened?: boolean,
  ): Promise<void> {
    return this.parts.front.show(botId, portId, chatSessionId, opened)
  }

  portClosed(portId: string): void {
    this.parts.front.portClosed(portId)
  }

  showingPortsForMainSession(sessionId: string): string[] {
    return this.parts.front.showingPortsForMainSession(sessionId)
  }

  onSessionSeen(sessionId: string): Promise<void> {
    return this.parts.front.onSessionSeen(sessionId)
  }

  botIdOfMainSession(sessionId: string): string | null {
    return this.parts.chats.botIdOfMainSession(sessionId)
  }

  botIdOfChat(sessionId: string): string | null {
    return this.parts.chats.botIdOfChat(sessionId)
  }

  onMainUserMessage(sessionId: string): void {
    this.parts.queries.onMainUserMessage(sessionId)
  }

  dismissIdle(botIds: readonly string[]): Promise<{ dismissed: number }> {
    return this.parts.queries.dismissIdle(botIds)
  }

  isHandoffMainTurn(sessionId: string): boolean {
    return this.parts.handoffs.isHandoffMainTurn(sessionId)
  }

  isSiblingOpeningTurn(sessionId: string): boolean {
    return this.parts.siblings.isSiblingOpeningTurn(sessionId)
  }

  canOpenSiblingChat(sessionId: string): boolean {
    return this.parts.siblings.canOpenSiblingChat(sessionId)
  }

  openSiblingChat(params: {
    callerSessionId: string
    title: string
    brief: string
    startTurn?: boolean
  }): Promise<{
    sessionId: string
    chatId: string
    title: string
    botId: string
    started: boolean
  }> {
    return this.parts.siblings.openSiblingChat(params)
  }

  handoffTrailOf(sessionId: string): {
    origin: BotWorkOrigin
    chain: string[]
    botId: string | null
  } {
    return this.parts.handoffs.handoffTrailOf(sessionId)
  }

  canSeeBot(sessionId: string, botId: string): boolean {
    return this.parts.queries.canSeeBot(sessionId, botId)
  }

  enrichCreateProposal(params: {
    sessionId: string
    grants: readonly BotGrant[]
    sessionTitle?: string | null
    requestSnippet?: string | null
    sshServerName?: (serverId: string) => string | undefined
  }): Promise<{ grants: BotGrant[]; proposer: BotProposerInfo }> {
    return this.parts.queries.enrichCreateProposal(params)
  }

  hasActiveWorkForMainSession(sessionId: string): boolean {
    return this.parts.queries.hasActiveWorkForMainSession(sessionId)
  }

  settledWorkSessionsForSession(sessionId: string): string[] {
    return this.parts.queries.settledWorkSessionsForSession(sessionId)
  }

  hasActiveRequestForWorkSession(sessionId: string): boolean {
    return this.parts.queries.hasActiveRequestForWorkSession(sessionId)
  }

  hasUnfinishedRequestForWorkSession(sessionId: string): boolean {
    return this.parts.queries.hasUnfinishedRequestForWorkSession(sessionId)
  }

  isWorkSessionSuperseded(sessionId: string): boolean {
    return this.parts.queries.isWorkSessionSuperseded(sessionId)
  }

  reportsWorkSessionTo(
    targetHostId: string | null,
    sessionId: string,
    callerSessionId: string,
  ): boolean {
    return this.parts.queries.reportsWorkSessionTo(targetHostId, sessionId, callerSessionId)
  }

  isPaused(botId: string): boolean {
    return this.parts.queries.isPaused(botId)
  }

  nameOf(botId: string): string | null {
    return this.parts.queries.nameOf(botId)
  }

  findByHandle(handle: string): Bot | null {
    return this.parts.queries.findByHandle(handle)
  }

  mentionTargetsForSession(
    sessionId: string,
    handles: readonly string[],
  ): Promise<BotMentionTarget[]> {
    return this.parts.queries.mentionTargetsForSession(sessionId, handles)
  }

  roleOf(botId: string): string {
    return this.parts.records.roleOf(botId)
  }

  mainSessionScope(botId: string, agentId?: AgentId, sessionId?: string): PermissionScope | null {
    return this.parts.levels.mainSessionScope(botId, agentId, sessionId)
  }

  chatLevel(botId: string, sessionId: string): BotGrantLevel | null {
    return this.parts.chats.chatLevel(botId, sessionId)
  }

  chatCeiling(botId: string, sessionId: string): BotGrantLevel {
    return this.parts.chats.chatCeiling(botId, sessionId)
  }

  chatName(
    botId: string,
    sessionId: string,
  ): { main: true } | { main: false; title: string } | null {
    return this.parts.chats.chatName(botId, sessionId)
  }

  readRoots(botId: string, sessionId: string): string[] {
    return this.parts.workspace.readRoots(botId, sessionId)
  }

  writeRoots(botId: string, sessionId: string): string[] {
    return this.parts.workspace.writeRoots(botId, sessionId)
  }

  isWorkspaceDir(canonical: string): Promise<boolean> {
    return this.parts.workspace.isWorkspaceDir(canonical)
  }

  listWorkspace(botId: string, relPath?: string): Promise<BotWorkspaceList> {
    return this.parts.workspace.listWorkspace(botId, relPath)
  }

  readWorkspaceFile(
    botId: string,
    relPath: string,
    forDevice?: boolean,
  ): Promise<BotWorkspaceFileContent | DeviceBotWorkspaceFileContent> {
    return this.parts.workspace.readWorkspaceFile(botId, relPath, forDevice)
  }

  cleanWorkspace(botId: string, relPath?: string): Promise<{ removed: number }> {
    return this.parts.workspace.cleanWorkspace(botId, relPath)
  }

  revealWorkspace(
    botId: string,
    relPath?: string,
    options?: { remote?: boolean },
  ): Promise<{ ok: boolean }> {
    return this.parts.workspace.revealWorkspace(botId, relPath, options)
  }

  listSpace(botId: string): Promise<BotSpaceList> {
    return this.parts.workspace.listSpace(botId)
  }

  addToSpace(
    botId: string,
    name: string,
    bytes: Uint8Array,
    mimeType?: string | null,
  ): Promise<BotWorkspaceEntry> {
    return this.parts.workspace.addToSpace(botId, name, bytes, mimeType)
  }

  keepSentFile(
    sessionId: string,
    name: string,
    bytes: Uint8Array,
    mimeType?: string | null,
  ): Promise<void> {
    return this.parts.workspace.keepSentFile(sessionId, name, bytes, mimeType)
  }

  sweepTempFolders(): Promise<void> {
    return this.parts.workspace.sweepTempFolders()
  }

  noteMemoryProposal(
    sessionId: string,
    entryId: string,
    proposal: { title: string; description: string },
  ): void {
    this.parts.memories.noteMemoryProposal(sessionId, entryId, proposal)
  }

  dropMemoryProposal(sessionId: string, entryId: string): void {
    this.parts.memories.dropMemoryProposal(sessionId, entryId)
  }

  answerMemoryProposal(
    botId: string,
    sessionId: string,
    entryId: string,
    answer: () => Promise<void>,
  ): Promise<void> {
    return this.parts.memories.answerMemoryProposal(botId, sessionId, entryId, answer)
  }

  listMemoryProposals(botId: string): Promise<BotMemoryProposal[]> {
    return this.parts.memories.listMemoryProposals(botId)
  }

  viewChanged(botId: string): Promise<void> {
    return this.parts.views.viewChanged(botId)
  }

  onBotMemoryChanged(botId: string): Promise<void> {
    return this.parts.views.onBotMemoryChanged(botId)
  }

  list(): Promise<BotList> {
    return this.parts.views.list()
  }

  shownProjectBotIds(): Set<string> {
    return this.parts.views.shownProjectBotIds()
  }

  get(botId: string): Promise<BotView> {
    return this.parts.views.get(botId)
  }

  countSessions(botId: string): Promise<number> {
    return this.parts.views.countSessions(botId)
  }

  checkCreate(draft: BotDraft): Promise<void> {
    return this.parts.editing.checkCreate(draft)
  }

  create(draft: BotDraft): Promise<BotView> {
    return this.parts.editing.create(draft)
  }

  checkUpdate(botId: string, changes: BotChanges): Promise<void> {
    return this.parts.editing.checkUpdate(botId, changes)
  }

  resolveAgentSwitch(
    current: Pick<Bot, 'agentId' | 'model' | 'effort'>,
    changes: Pick<BotChanges, 'agentId' | 'model' | 'effort'>,
  ): { model: string | null; effort: string | null } {
    return this.parts.editing.resolveAgentSwitch(current, changes)
  }

  update(botId: string, changes: BotChanges): Promise<BotView> {
    return this.parts.editing.update(botId, changes)
  }

  setPaused(botId: string, paused: boolean): Promise<BotView> {
    return this.parts.editing.setPaused(botId, paused)
  }

  delete(botId: string, keepSessions?: boolean): Promise<void> {
    return this.parts.removal.delete(botId, keepSessions)
  }

  hasSyncableBot(botId: string): Promise<boolean> {
    return this.parts.personas.hasSyncableBot(botId)
  }

  exportPersonasForSync(): Promise<HostSyncBotPersonaSnapshot[]> {
    return this.parts.personas.exportPersonasForSync()
  }

  syncUpsertPersona(
    item: HostSyncBotPersonaItem,
  ): Promise<{ status: 'created' | 'updated' | 'skipped'; warning?: string }> {
    return this.parts.personas.syncUpsertPersona(item)
  }

  syncDeletePersona(botId: string): Promise<boolean> {
    return this.parts.personas.syncDeletePersona(botId)
  }

  export(botId: string, limit?: number): Promise<{ fileName: string; bytes: Uint8Array }> {
    return this.parts.transfer.export(botId, limit)
  }

  moveHome(botId: string, hostId: string): Promise<void> {
    return this.parts.transfer.moveHome(botId, hostId)
  }

  moveIn(bundle: BotMoveBundle, fromHostId: string): Promise<BotView> {
    return this.parts.transfer.moveIn(bundle, fromHostId)
  }

  detachSession(sessionId: string): Promise<{ ok: boolean }> {
    return this.parts.transfer.detachSession(sessionId)
  }

  copyAsMySession(sessionId: string): Promise<{ session: SessionSummary; hostId: string | null }> {
    return this.parts.transfer.copyAsMySession(sessionId)
  }

  onWorkPermissionRequested(snapshot: BotWorkPermissionSnapshot): Promise<void> {
    return this.parts.workPermissions.onWorkPermissionRequested(snapshot)
  }

  answerWorkRequestFromBot(params: {
    botId: string
    /** The session whose turn answers. */
    callerSessionId?: string
    workSessionId: string
    requestId: string
    answer: BotWorkPermissionAnswer
  }): Promise<{ message: string; data?: Record<string, unknown> }> {
    return this.parts.workPermissions.answerWorkRequestFromBot(params)
  }

  escalateWorkRequestFromBot(params: {
    botId: string
    workSessionId: string
    requestId: string
    title?: string
    reason?: string
  }): Promise<{ entryId: string; title: string }> {
    return this.parts.workPermissions.escalateWorkRequestFromBot(params)
  }

  answerEscalatedWorkRequest(
    chatSessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    return this.parts.workPermissions.answerEscalatedWorkRequest(
      chatSessionId,
      requestId,
      answer,
      device,
    )
  }

  answerWorkPermissionFromUser(
    workSessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']> | null> {
    return this.parts.workPermissions.answerWorkPermissionFromUser(
      workSessionId,
      requestId,
      answer,
      device,
    )
  }

  onWorkPermissionSettled(
    workSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): Promise<void> {
    return this.parts.workPermissions.onWorkPermissionSettled(workSessionId, requestId, result)
  }

  defaultWorkVisibility(botId: string): BotWorkVisibility {
    return this.parts.workPermissions.defaultWorkVisibility(botId)
  }

  onWorkVisibilityChanged(sessionId: string, visibility: BotWorkVisibility): void {
    this.parts.workPermissions.onWorkVisibilityChanged(sessionId, visibility)
  }

  onWorkComputerAppRequested(info: {
    workSessionId: string
    workSessionTitle: string
    botId: string
    requestId: number
    app: ComputerApp
  }): Promise<void> {
    return this.parts.workComputer.onWorkComputerAppRequested(info)
  }

  onWorkComputerSetupRequested(info: {
    workSessionId: string
    workSessionTitle: string
    botId: string
    requestId: number
    steps: ComputerSetupStep[]
  }): Promise<void> {
    return this.parts.workComputer.onWorkComputerSetupRequested(info)
  }

  onWorkComputerRequestSettled(workSessionId: string, key: string): Promise<void> {
    return this.parts.workComputer.onWorkComputerRequestSettled(workSessionId, key)
  }

  listChannels(): Promise<BotChannelView[]> {
    return this.parts.channelSettings.listChannels()
  }

  configureChannel(channelKey: string, config: Partial<BotChannelConfig>): Promise<BotChannelView> {
    return this.parts.channelSettings.configureChannel(channelKey, config)
  }

  bindChannel(botId: string, channelKey: string, patch: BotChannelBindingPatch): Promise<BotView> {
    return this.parts.channelSettings.bindChannel(botId, channelKey, patch)
  }

  testChannel(
    channelKey: string,
    botId?: string | null,
  ): Promise<{ ok: boolean; label?: string; error?: string; conflict?: boolean }> {
    return this.parts.channelSettings.testChannel(channelKey, botId)
  }

  startChannelPairing(channelKey: string, botId?: string | null): Promise<BotPairingCode> {
    return this.parts.channelSettings.startChannelPairing(channelKey, botId)
  }

  connectChannel(
    botId: string,
    channelKey: string,
    credentials: Readonly<Record<string, unknown>>,
  ): Promise<BotView> {
    return this.parts.channelSettings.connectChannel(botId, channelKey, credentials)
  }

  disconnectChannel(botId: string, channelKey: string): Promise<BotView> {
    return this.parts.channelSettings.disconnectChannel(botId, channelKey)
  }

  unbindChannelOwner(botId: string, channelKey: string, ownerId: string): Promise<void> {
    return this.parts.channelSettings.unbindChannelOwner(botId, channelKey, ownerId)
  }

  uploadAvatar(
    botId: string,
    mimeType: BotAvatarMimeType,
    dataBase64: string,
    crop?: { x: number; y: number; scale: number },
  ): Promise<BotView> {
    return this.parts.editing.uploadAvatar(botId, mimeType, dataBase64, crop)
  }

  readAvatar(botId: string, requestedFile?: string): Promise<{ dataUrl: string } | null> {
    return this.parts.editing.readAvatar(botId, requestedFile)
  }

  getTemporaryGrants(botId: string, sessionId?: string | null): BotTemporaryGrant[] {
    return this.parts.grants.getTemporaryGrants(botId, sessionId)
  }

  clearTemporaryGrantsForSession(sessionId: string): void {
    this.parts.grants.clearTemporaryGrantsForSession(sessionId)
  }

  grantSsh(
    ref: BotSessionRef,
    sessionId: string,
    grant: {
      serverId: string
      level: BotSshGrantLevel
      name: string
      permanent: boolean
      /** Someone else's text set off the turn that asked for it. */
      outside?: boolean
    },
  ): Promise<void> {
    return this.parts.grants.grantSsh(ref, sessionId, grant)
  }

  hasMcpToolGrant(botId: string, server: string, tool: string): boolean {
    return this.parts.grants.hasMcpToolGrant(botId, server, tool)
  }

  grantMcpTool(botId: string, server: string, tool: string): Promise<boolean> {
    return this.parts.grants.grantMcpTool(botId, server, tool)
  }

  revokeMcpToolGrant(botId: string, server: string, tool: string): Promise<boolean> {
    return this.parts.grants.revokeMcpToolGrant(botId, server, tool)
  }

  listTargets(
    botId?: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<BotHostTarget[]> {
    return this.parts.targets.listTargets(botId, sessionId, discoverOptions)
  }

  listTargetsForBot(
    botId: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<{
    bot: Bot
    authorized: BotHostTarget[]
    authorizedHosts: BotAuthorizedHost[]
    unassignedHosts: BotUnassignedHostIndex[]
    temporaryGrants: BotTemporaryGrant[]
  }> {
    return this.parts.targets.listTargetsForBot(botId, sessionId, discoverOptions)
  }

  checkDispatchTarget(params: {
    botId: string
    sessionId?: string
    targetHostId: string | null
    projectPath: string
  }): Promise<{ bot: Bot; allTargets: BotHostTarget[]; verdict: AuthorizedBotTargetResult }> {
    return this.parts.targets.checkDispatchTarget(params)
  }

  inspectTargetAccess(params: {
    botId: string
    sessionId: string
    hostId: string | null
    projectPath?: string | null
    reason: string
    /** Level the work needs; read-only when absent. */
    level?: BotGrantLevel
    /** A plain folder, checked to exist and be safe, asked for as a folder grant. */
    folder?: { path: string; name: string }
  }): Promise<
    | { kind: 'denied'; reason: string }
    | {
        kind: 'already_authorized'
        host: BotHostTarget
        projects: { path: string; name: string }[]
        level: BotGrantLevel
      }
    | { kind: 'ask'; card: BotTargetAccessCardDraft }
  > {
    return this.parts.targetAccess.inspectTargetAccess(params)
  }

  inspectRegisterProject(params: {
    botId: string
    path: string
    reason: string
    level?: BotGrantLevel
  }): Promise<
    | { kind: 'denied'; reason: string }
    | { kind: 'already_registered'; project: Project }
    | { kind: 'ask'; card: BotTargetAccessCardDraft }
  > {
    return this.parts.targetAccess.inspectRegisterProject(params)
  }

  applyTargetAccessGrant(params: {
    botId: string
    sessionId: string
    hostId: string | null
    decision: 'allow_once' | 'allow_permanent'
    projectMode: BotHostProjectMode
    projectPaths: string[]
    /** Level the user allowed; read-only when absent. */
    level?: BotGrantLevel
    /** "Just this once" for one dispatch the caller makes next, so nothing is kept. */
    oneDispatch?: boolean
    /** The plain folder the card asked for; the grant is that folder alone. */
    folder?: { path: string; name: string }
    /** True when the user explicitly chose "Add as project & allow" on an unregistered local folder. */
    registerProject?: boolean
  }): Promise<{
    host: BotHostTarget
    projectMode: BotHostProjectMode
    unlockedProjects: { path: string; name: string }[]
    level: BotGrantLevel
    promotedProject?: boolean
  }> {
    return this.parts.targetAccess.applyTargetAccessGrant(params)
  }

  reconcileRegisteredProjects(
    projects?: readonly Project[],
    options?: { excludeBotId?: string; silent?: boolean },
  ): Promise<void> {
    return this.parts.targetAccess.reconcileRegisteredProjects(projects, options)
  }

  checkFolder(params: { hostId: string | null; path: string }): Promise<BotCheckFolderResult> {
    return this.parts.targetAccess.checkFolder(params)
  }

  ensureMainSession(
    botId: string,
    initialTitle?: string,
    options?: {
      emit?: boolean
      start?: BotChatStart
      autoTitle?: boolean
      portId?: string
      preparedId?: string
    },
  ): Promise<string> {
    return this.parts.mainSession.ensureMainSession(botId, initialTitle, options)
  }

  resetMain(botId: string): Promise<BotView> {
    return this.parts.mainSession.resetMain(botId)
  }

  newChat(botId: string): Promise<{ chatId: string; bot: BotView }> {
    return this.parts.chats.newChat(botId)
  }

  sendChat(
    params: {
      botId: string
      chatId: string
      text: string
      content?: UserContent[]
      start?: BotChatStart
      preparedId?: string
    },
    sender?: { portId?: string; device?: FromDevice },
  ): Promise<{ sessionId: string; bot: BotView }> {
    return this.parts.chats.sendChat(params, sender)
  }

  archiveChat(botId: string, chatId: string): Promise<BotView> {
    return this.parts.chats.archiveChat(botId, chatId)
  }

  deleteChat(botId: string, chatId: string): Promise<BotView> {
    return this.parts.chats.deleteChat(botId, chatId)
  }

  renameChat(botId: string, chatId: string, title: string): Promise<BotView> {
    return this.parts.chats.renameChat(botId, chatId, title)
  }

  syncChatRenamedFromSession(sessionId: string, title: string | null): Promise<void> {
    return this.parts.chatTitles.syncChatRenamedFromSession(sessionId, title)
  }

  canAutoTitleChatSession(sessionId: string, botId?: string): boolean {
    return this.parts.chatTitles.canAutoTitleChatSession(sessionId, botId)
  }

  syncChatTitleFromSession(
    sessionId: string,
    title: string,
    source?: 'auto' | 'regenerate',
  ): Promise<boolean> {
    return this.parts.chatTitles.syncChatTitleFromSession(sessionId, title, source)
  }

  setDefaultChat(botId: string, chatId: string): Promise<BotView> {
    return this.parts.chats.setDefaultChat(botId, chatId)
  }

  restoreChatBySession(sessionId: string): Promise<boolean> {
    return this.parts.chats.restoreChatBySession(sessionId)
  }

  restoreChat(botId: string, chatId: string): Promise<BotView> {
    return this.parts.chats.restoreChat(botId, chatId)
  }

  setChatLevel(botId: string, chatId: string, level: BotGrantLevel): Promise<BotView> {
    return this.parts.chats.setChatLevel(botId, chatId, level)
  }

  mainContextPreamble(
    botId: string,
    sessionId?: string,
    options?: { chatId?: string },
  ): Promise<string | null> {
    return this.parts.preamble.mainContextPreamble(botId, sessionId, options)
  }

  sendMain(
    params: {
      botId: string
      text: string
      content?: UserContent[]
      sourceSessionId?: string
      sourceHostId?: string | null
      start?: BotChatStart
      preparedId?: string
    },
    sender?: { portId?: string; device?: FromDevice },
  ): Promise<{ sessionId: string; bot: BotView }> {
    return this.parts.mainSession.sendMain(params, sender)
  }

  handoff(params: BotHandoffParams & { byUser: true }): Promise<{
    botSessionId: string
    entryId: string
  }>
  handoff(params: BotHandoffParams): Promise<BotHandoffStarted>
  handoff(params: BotHandoffParams): Promise<BotHandoffStarted> {
    return this.parts.handoffs.handoff(params)
  }

  handoffFollowUp(
    callerSessionId: string,
    targetSessionId: string,
    text: string,
    now?: boolean,
  ): Promise<ToolDelivery | null> {
    return this.parts.handoffs.handoffFollowUp(callerSessionId, targetSessionId, text, now)
  }

  sshGrantsFor(
    ref: BotSessionRef,
    sessionId?: string,
    outside = false,
    standing = false,
  ): {
    botName: string
    servers: { serverId: string; level: BotSshGrantLevel }[]
    canExec: boolean
  } {
    return this.parts.grants.sshGrantsFor(ref, sessionId, outside, standing)
  }

  isFolderWorkSession(sessionId: string): boolean {
    return this.parts.levels.isFolderWorkSession(sessionId)
  }

  folderDispatchLevel(sessionId: string): BotGrantLevel {
    return this.parts.levels.folderDispatchLevel(sessionId)
  }

  mainDispatchLevel(botId: string, sessionId?: string): BotGrantLevel {
    return this.parts.levels.mainDispatchLevel(botId, sessionId)
  }

  senderOf(botId: string): { name: string; avatar: BotAvatar } | null {
    return this.parts.levels.senderOf(botId)
  }

  userSessionLevel(
    botId: string,
    sessionId: string,
    ref: BotSessionRef | null,
    target: { hostId: string | null; projectPath: string; platform?: Platform },
  ): BotGrantLevel | null {
    return this.parts.levels.userSessionLevel(botId, sessionId, ref, target)
  }

  accessWaitMs(ref: BotSessionRef | null, sessionId?: string): number {
    return this.parts.levels.accessWaitMs(ref, sessionId)
  }

  dispatchAsking(
    params: Omit<DispatchParams, 'once'>,
    sessionId: string,
    ask: (target: {
      hostId: string | null
      projectPath: string
      folder?: { path: string; name: string }
    }) => Promise<
      | { kind: 'granted'; level: BotGrantLevel; once: boolean }
      | { kind: 'not_granted'; message: string; waiting: boolean }
    >,
  ): Promise<
    | { ok: true; request: BotRequest }
    | { ok: false; hostName: string; error: string; code?: PortErrorCode }
  > {
    return this.parts.dispatch.dispatchAsking(params, sessionId, ask)
  }

  dispatch(params: DispatchParams): Promise<BotRequest> {
    return this.parts.dispatch.dispatch(params)
  }

  moveToFront(requestId: string): Promise<BotRequest> {
    return this.parts.queue.moveToFront(requestId)
  }

  retryPending(requestId: string): Promise<BotRequest> {
    return this.parts.restarts.retryPending(requestId)
  }

  cancelRequest(requestId: string): Promise<BotRequest> {
    return this.parts.stops.cancelRequest(requestId)
  }

  beginSessionStop(params: {
    callerSessionId: string
    targetHostId: string | null
    sessionId: string
    cascade: boolean
  }): string {
    return this.parts.stops.beginSessionStop(params)
  }

  cancelSessionStop(stopId: string): void {
    this.parts.stops.cancelSessionStop(stopId)
  }

  finishSessionStop(params: {
    stopId?: string
    callerSessionId: string
    targetHostId: string | null
    sessionIds: readonly string[]
    cascade: boolean
  }): Promise<RemoteStops> {
    return this.parts.stops.finishSessionStop(params)
  }

  rearmForRework(
    targetHostId: string | null,
    sessionId: string,
    options: { byUser?: boolean } = {},
  ): Promise<BotReworkRearmHandle | null> {
    return this.parts.rework.rearmForRework(targetHostId, sessionId, options)
  }

  sendToWorkSession(
    requestId: string,
    text: string,
    options?: { from?: FromSession; now?: boolean },
  ): Promise<BotRequest> {
    return this.parts.workMessages.sendToWorkSession(requestId, text, options)
  }

  workOf(botId: string): Promise<BotRequest[]> {
    return this.parts.workMessages.workOf(botId)
  }

  readRequestReply(botId: string, requestId: string): Promise<string | null> {
    return this.parts.workMessages.readRequestReply(botId, requestId)
  }

  archiveDone(botId: string): Promise<{ archived: number }> {
    return this.parts.archive.archiveDone(botId)
  }

  archiveRequest(requestId: string): Promise<BotRequest> {
    return this.parts.archive.archiveRequest(requestId)
  }

  archiveRequests(requestIds: readonly string[]): Promise<{ requests: BotRequest[] }> {
    return this.parts.archive.archiveRequests(requestIds)
  }

  cleanupRequests(requestIds: readonly string[]): Promise<{ requests: BotRequest[] }> {
    return this.parts.archive.cleanupRequests(requestIds)
  }

  unarchiveRequests(requestIds: readonly string[]): Promise<{ requests: BotRequest[] }> {
    return this.parts.archive.unarchiveRequests(requestIds)
  }

  deleteRequests(
    requestIds: readonly string[],
  ): Promise<{ deletedRequestIds: string[]; deletedSessionIds: string[] }> {
    return this.parts.archive.deleteRequests(requestIds)
  }

  removeEndedRequestsForSession(
    hostId: string | null,
    sessionId: string,
    excludeIds?: ReadonlySet<string>,
  ): Promise<string[]> {
    return this.parts.archive.removeEndedRequestsForSession(hostId, sessionId, excludeIds)
  }

  resolveRoutineAgent(
    botId: string,
    routine: Pick<Routine, 'agentId' | 'options' | 'inheritBotAgent'>,
  ): { agentId: AgentId; model: string | null } | null {
    return this.parts.routines.resolveRoutineAgent(botId, routine)
  }

  workFrom(botRef: BotSessionRef, level?: BotGrantLevel): FromSession | null {
    return this.parts.levels.workFrom(botRef, level)
  }

  prepareRoutineRun(
    botId: string,
    routine: Routine,
  ): Promise<
    | {
        ok: true
        scope: PermissionScope
        permissionMode: WorkflowPermissionMode | null
        level: BotGrantLevel
        prompt: string
        agentId: AgentId
        options: Record<string, string | boolean>
        model: string | null
        effort: string | null
        worktree: boolean
        workspace: boolean
        workspaceDir?: string
        registerProject: boolean
        timeLimitMinutes: number
        botTimeLimitMinutes: number | null
        bot: BotSessionRef
      }
    | {
        ok: false
        reason: string
        skipReason?: RoutineRun['reason']
        wait?: RoutineWaitReason
      }
  > {
    return this.parts.routines.prepareRoutineRun(botId, routine)
  }

  recordRoutineRun(params: {
    botId: string
    routine: Routine
    run: RoutineRun
    sessionId: string
    projectPath: string
    scope: PermissionScope
    level?: BotGrantLevel
    agentId: AgentId
    model?: string | null
    effort?: string | null
    workspace?: boolean
    worktree?: boolean
    branch?: string | null
    /** The Bot reference the run's session carries; its request ID names the ledger row. */
    bot?: BotSessionRef
  }): Promise<void> {
    return this.parts.routines.recordRoutineRun(params)
  }

  notifyRoutineRunEnded(botId: string, routine: Routine, run: RoutineRun): Promise<void> {
    return this.parts.routines.notifyRoutineRunEnded(botId, routine, run)
  }

  webhookIds(): string[] {
    return this.parts.webhooks.webhookIds()
  }

  refreshViews(): Promise<void> {
    return this.parts.webhooks.refreshViews()
  }

  createWebhook(
    botId: string,
    input: BotWebhookInput,
  ): Promise<{ bot: BotView; webhookId: string; url: string; secret: string }> {
    return this.parts.webhooks.createWebhook(botId, input)
  }

  updateWebhook(
    botId: string,
    webhookId: string,
    changes: Partial<BotWebhookInput>,
  ): Promise<BotView> {
    return this.parts.webhooks.updateWebhook(botId, webhookId, changes)
  }

  rotateWebhookSecret(
    botId: string,
    webhookId: string,
  ): Promise<{ bot: BotView; url: string; secret: string }> {
    return this.parts.webhooks.rotateWebhookSecret(botId, webhookId)
  }

  removeWebhook(botId: string, webhookId: string): Promise<BotView> {
    return this.parts.webhooks.removeWebhook(botId, webhookId)
  }

  handleWebhookCall(call: WebhookCall): Promise<WebhookAnswer> {
    return this.parts.webhooks.handleWebhookCall(call)
  }

  onMainSessionRemoved(sessionId: string): Promise<void> {
    return this.parts.sessionEvents.onMainSessionRemoved(sessionId)
  }

  onLocalSessionRemoved(sessionId: string): Promise<void> {
    return this.parts.sessionEvents.onLocalSessionRemoved(sessionId)
  }

  onLocalSessionUpdate(update: {
    sessionId: string
    status: string
    permissionCount: number
    directPermissionCount?: number
    error?: string | null
    branch?: string | null
    archivedAt?: number | null
    origin?: string
    workPending?: boolean
    lastTurnEndedAt?: number | null
    lastTurnReason?: StopReason | 'failed' | 'limit' | null
    interrupted?: SessionInterrupted | null
    droppedCalls?: string[]
    outsideTurns?: true
  }): Promise<void> {
    return this.parts.sessionEvents.onLocalSessionUpdate(update)
  }

  answerChannelReply(
    botId: string,
    replyId: string,
    action: 'send' | 'keep',
    text?: string,
  ): Promise<BotView> {
    return this.parts.channelReplies.answerChannelReply(botId, replyId, action, text)
  }

  answerChannelGroup(
    botId: string,
    channelKey: string,
    chatId: string,
    join: boolean,
  ): Promise<void> {
    return this.parts.channelSettings.answerChannelGroup(botId, channelKey, chatId, join)
  }

  removeChannelGroup(botId: string, channelKey: string, chatId: string): Promise<void> {
    return this.parts.channelSettings.removeChannelGroup(botId, channelKey, chatId)
  }

  hostNameChanged(): void {
    this.parts.targets.hostNameChanged()
  }

  onRemoteEvent(event: BotRemoteEvent): Promise<void> {
    return this.parts.targets.onRemoteEvent(event)
  }

  power(state: 'suspend' | 'resume'): Promise<void> {
    return this.parts.lifecycle.power(state)
  }

  notifies(botId: string, kind: keyof BotNotify): boolean {
    return this.parts.waits.notifies(botId, kind)
  }

  moveRequest(requestId: string, hostId: string | null): Promise<BotRequest> {
    return this.parts.workState.moveRequest(requestId, hostId)
  }

  workContext(botId: string, sessionId: string): Promise<string | null> {
    return this.parts.deliveries.workContext(botId, sessionId)
  }

  reportDelivery(sessionId: string, report: BotDeliveryReport): Promise<string> {
    return this.parts.deliveries.reportDelivery(sessionId, report)
  }

  deliveryAction(
    requestId: string,
    action: BotDeliveryAction,
    expected?: WorktreeInspection,
  ): Promise<BotRequest> {
    return this.parts.deliveries.deliveryAction(requestId, action, expected)
  }

  applyUnregisterProjects(params: {
    botId: string
    projectPaths: readonly string[]
    cleanupGrants?: boolean
  }): Promise<{
    hostName: string
    removedProjects: { path: string; name: string }[]
    alreadyGone: string[]
    removedGrantCount: number
  }> {
    return this.parts.targetAccess.applyUnregisterProjects(params)
  }

  inspectUnregisterProjects(params: {
    botId: string
    paths: readonly string[]
    reason: string
    cleanupGrants?: boolean
  }): Promise<
    | { kind: 'denied'; reason: string }
    | { kind: 'not_registered'; missingPaths: string[] }
    | { kind: 'ask'; card: BotTargetAccessCardDraft; notRegistered: string[] }
  > {
    return this.parts.targetAccess.inspectUnregisterProjects(params)
  }

  markAllBotContextsDirty(): void {
    this.parts.views.markAllBotContextsDirty()
  }

  webhookSessionsSettled(): Promise<void> {
    return this.parts.webhooks.webhookSessionsSettled()
  }

  routineLimit(botId: string): Promise<RoutineWaitReason | null> {
    return this.parts.routines.routineLimit(botId)
  }

  routineGrantLevel(botId: string, projectPath: string | null): Promise<BotGrantLevel | null> {
    return this.parts.routines.routineGrantLevel(botId, projectPath)
  }

  onLateRemoteDispatchResult(params: {
    hostId: string
    botId: string
    requestId: string
    data: {
      sessionId?: unknown
      branch?: unknown
      worktree?: unknown
      baseBranch?: unknown
    }
  }): Promise<void> {
    return this.parts.restarts.onLateRemoteDispatchResult(params)
  }

  runsReleased(): void {
    this.parts.queue.runsReleased()
  }

  folderWorkLevel(sessionId: string, botId: string): BotGrantLevel | null {
    return this.parts.levels.folderWorkLevel(sessionId, botId)
  }

  handoffAsk(params: BotHandoffParams): Promise<BotTargetAccessCardDraft | null> {
    return this.parts.mainSession.handoffAsk(params)
  }

  syncChatArchivedFromSession(sessionId: string): Promise<boolean> {
    return this.parts.chats.syncChatArchivedFromSession(sessionId)
  }

  applyPackAvatar(
    botId: string,
    packId: string,
    avatarId: string,
    palette?: BotAvatarPalette,
    bundle?: PackAvatarBundle,
  ): Promise<BotView> {
    return this.parts.editing.applyPackAvatar(botId, packId, avatarId, palette, bundle)
  }

  confirmGrant(botId: string, ref: BotGrantRef): Promise<BotView> {
    return this.parts.channelSettings.confirmGrant(botId, ref)
  }

  moveProvider(fromId: string, toId: string): Promise<void> {
    return this.parts.personas.moveProvider(fromId, toId)
  }

  onLocalSessionActivity(sessionId: string, kind: 'activity' | 'state' = 'activity'): void {
    this.parts.clocks.onLocalSessionActivity(sessionId, kind)
  }

  listCommands(
    botId: string,
    options?: { agentId?: AgentId; model?: string | null },
  ): Promise<{ commands: SlashCommand[] }> {
    return this.parts.workspace.listCommands(botId, options)
  }

  discardPrepared(params: { botId: string; preparedId?: string }, portId: string): Promise<void> {
    return this.parts.workspace.discardPrepared(params, portId)
  }

  prepareChat(
    params: {
      botId: string
      chatId?: string
      start?: BotChatStart
      replace?: boolean
    },
    portId: string,
  ): Promise<{ preparedId: string | null; commands?: SlashCommand[] }> {
    return this.parts.workspace.prepareChat(params, portId)
  }

  importWorkspaceFiles(botId: string, files: readonly BotMoveFile[]): Promise<void> {
    return this.parts.workspace.importWorkspaceFiles(botId, files)
  }

  isGrantedReadRootForSession(sessionId: string, canonical: string): Promise<boolean> {
    return this.parts.workspace.isGrantedReadRootForSession(sessionId, canonical)
  }

  get unreadable(): BotStorage['unreadable'] {
    return this.parts.targets.unreadable
  }

  chatsInFullAccess(botId: string): boolean {
    return this.parts.chats.chatsInFullAccess(botId)
  }

  turnCeiling(sessionId: string, sender: TurnSender | null): BotGrantLevel | null {
    return this.parts.queries.turnCeiling(sessionId, sender)
  }

  workPermissionForSession(
    targetHostId: string | null,
    sessionId: string,
  ): {
    level: BotGrantLevel
    scopeLevel: PermissionScope['level']
    requestedMode?: string | null
  } | null {
    return this.parts.queries.workPermissionForSession(targetHostId, sessionId)
  }

  keepFollowUpReport(
    targetHostId: string | null,
    sessionId: string,
    { report, rearmed }: { report: boolean; rearmed: boolean },
  ): void {
    this.parts.queries.keepFollowUpReport(targetHostId, sessionId, { report, rearmed })
  }

  hasOpenWorkFrom(sessionId: string): boolean {
    return this.parts.queries.hasOpenWorkFrom(sessionId)
  }

  isMainServingHandoff(sessionId: string): boolean {
    return this.parts.handoffState.isMainServingHandoff(sessionId)
  }

  sessionStart(sessionId: string): SessionStart {
    return this.parts.queries.sessionStart(sessionId)
  }

  outsideLevelOf(sessionId: string): BotGrantLevel | null {
    return this.parts.queries.outsideLevelOf(sessionId)
  }

  sendProactiveChannelMessage(params: {
    callerSessionId: string
    botId: string
    channelKey: string
    chatId: string
    threadId?: string | null
    title?: string
    body: string
    meta?: string
    /** Paths of the files to go with it. */
    files?: readonly string[]
    recordInChannelChat?: boolean
  }): Promise<
    ChannelSendResult & {
      recordedInChannelChat: boolean
      channelChatSessionId: string | null
      files?: BotReplyFile[]
    }
  > {
    return this.parts.siblings.sendProactiveChannelMessage(params)
  }

  recentChannelOutboundAudit(botId?: string): ChannelOutboundAuditEntry[] {
    return this.parts.siblings.recentChannelOutboundAudit(botId)
  }

  listPairedChannelTargets(botId: string): Promise<ChannelPairedTarget[]> {
    return this.parts.siblings.listPairedChannelTargets(botId)
  }

  attachReplyFiles(sessionId: string, paths: readonly string[]): Promise<AttachedFiles> {
    return this.parts.siblings.attachReplyFiles(sessionId, paths)
  }

  answersChannel(sessionId: string): boolean {
    return this.parts.siblings.answersChannel(sessionId)
  }

  canSendProactiveChannelMessage(sessionId: string): boolean {
    return this.parts.siblings.canSendProactiveChannelMessage(sessionId)
  }

  onSessionViewed(sessionId: string): Promise<void> {
    return this.parts.front.onSessionViewed(sessionId)
  }
}
