// The parts the session manager is made of, each owning the state of one topic. A part names the
// others it uses in its constructor and reaches what they all share through `SessionCore`.

import { RoutineOwnerTurns } from './routine-owner-turns'
import { WorkViews } from './work-views'
import { UserActions } from './user-actions'
import { IdleCompacts } from './idle-compact'
import { StreamedText } from './streamed-text'
import { RoundBreaks } from './round-breaks'
import { FolderQuestions, folderQuestionsFile } from './folder-questions'
import { ArchivedList } from './archived-list'
import { MovedBotChats } from './moved-bot-chats'
import { SessionWorktrees as WorktreesUnit } from './session-worktrees'
import { SessionTitles as TitlesUnit } from './session-titles'
import { ProjectGate } from './project-gate'
import { ProviderEfforts } from './provider-efforts'
import { CommandLists } from './command-lists'
import { GenUiCards } from './genui-cards'
import { RequestCards } from './request-cards'
import { BotTargetCards } from './bot-target-cards'
import { PluginSessions } from './plugin-sessions'
import { ThreadPages } from './thread-pages'
import { DecisionCards } from './decision-cards'
import { SessionImports } from './imports'
import { SessionHandoffs } from './handoffs'
import { KeptSessions } from './kept'
import { RunningTurns } from './running-turns'
import { OutsideTurns } from './outside-turns'
import { BotLevels } from './bot-levels'
import { RunRetention } from './run-retention'
import { Sends } from '../sends'
import { ImportTimes } from './import-times'
import { Replays } from './replays'
import { SideQuestions } from './side-question-asks'
import { FollowedBrowser } from './followed-browser'
import { PluginSteering } from './plugin-steering'
import { PluginRequests } from './plugin-requests'
import { PluginRouting } from './plugin-routing'
import { PluginMessages } from './plugin-messages'
import { EmptyRetry } from './empty-retry'
import { SessionActivityState } from './activity'
import { SessionAsks } from './asks'
import { SessionAttach } from './attach'
import { SessionBotAccess } from './bot-access'
import { BotContext } from './bot-context'
import { BotCopies } from './bot-copies'
import { BotEntries } from './bot-entries'
import { BotSessions } from './bot-sessions'
import { SessionCancel } from './cancel'
import { SessionCards } from './cards'
import { SessionCheckpoints } from './checkpoints'
import { SessionCompact } from './compact'
import { SessionComputerUse } from './computer-use'
import { SessionConfig } from './config'
import { SessionConnection } from './connection'
import { SessionContext } from './context'
import { SessionCore } from './core'
import { SessionCreate } from './create'
import { SessionDecisions } from './decisions'
import type { SessionManagerDeps } from './deps'
import { SessionEffects } from './effects'
import { SessionFailures } from './failures'
import { SessionFork } from './fork'
import { SessionImport } from './import'
import { InterSessionMessages } from './inter-session'
import { SessionLightTasks } from './light-tasks'
import { SessionLimits } from './limits'
import { SessionModelFallback } from './model-fallback'
import { SessionModels } from './models'
import { SessionPages } from './pages'
import { SessionPermissions } from './permissions'
import { SessionPlans } from './plans'
import { PreparedSessions } from './prepared-sessions'
import { SessionProjectConfig } from './project-config'
import { SessionProjects } from './projects'
import { SessionPromptPrefixes } from './prompt-prefixes'
import { SessionPrompts } from './prompts'
import { SessionProviders } from './providers'
import { SessionPullRequests } from './pull-requests'
import { SessionQueue } from './queue'
import { SessionRecovery } from './recovery'
import { SessionRefresh } from './refresh'
import { SessionRelease } from './release'
import { SessionRemoval } from './removal'
import { SessionReports } from './reports'
import { SessionRestoreConfig } from './restore-config'
import { SessionRewind } from './rewind'
import { SessionSideQuestions } from './side-questions'
import { SessionSshCards } from './ssh-cards'
import { SessionStartOptions } from './start-options'
import { SessionStartTool } from './start-tool'
import { SessionStop } from './stop'
import { SessionSubagents } from './subagents'
import { SessionSuggestions } from './suggestions'
import { SessionSummaries } from './summaries'
import { SessionSwitching } from './switching'
import { SessionTitles } from './titles'
import { ToolSessions } from './tool-sessions'
import { SessionTurns } from './turns'
import { SessionUpstreamTitles } from './upstream-titles'
import { SessionViewers } from './viewers'
import { SessionWaits } from './waits'
import { SessionWorktreeFolders } from './worktree-folders'
import { SessionWorktrees } from './worktrees'
import path from 'node:path'
import { canSend } from './agent-tasks'
import { harnessOf } from '@shared/agents'
import { idNumber } from './fork-values'

export interface SessionParts {
  readonly ownerTurns: RoutineOwnerTurns
  readonly workViews: WorkViews
  readonly userActions: UserActions
  readonly idleCompacts: IdleCompacts
  readonly streamedText: StreamedText
  readonly roundBreaks: RoundBreaks
  readonly folderQuestions: FolderQuestions
  readonly archivedList: ArchivedList
  readonly movedChats: MovedBotChats
  readonly worktreesUnit: WorktreesUnit
  readonly projectGate: ProjectGate
  readonly providerEfforts: ProviderEfforts
  readonly commandLists: CommandLists
  readonly genUiCards: GenUiCards
  readonly requestCards: RequestCards
  readonly botTargets: BotTargetCards
  readonly pluginSessions: PluginSessions
  readonly threadPages: ThreadPages
  readonly titlesUnit: TitlesUnit
  readonly decisionsUnit: DecisionCards
  readonly importsUnit: SessionImports
  readonly handoffs: SessionHandoffs
  readonly runningTurns: RunningTurns
  readonly kept: KeptSessions
  readonly outsideTurns: OutsideTurns
  readonly botLevels: BotLevels
  readonly runRetention: RunRetention
  readonly sends: Sends
  readonly importTimes: ImportTimes
  readonly replays: Replays
  readonly sideQuestions: SideQuestions
  readonly followedBrowser: FollowedBrowser
  readonly steering: PluginSteering
  readonly pluginRequests: PluginRequests
  readonly pluginRouting: PluginRouting
  readonly pluginMessages: PluginMessages
  readonly emptyRetry: EmptyRetry
  readonly activity: SessionActivityState
  readonly asks: SessionAsks
  readonly attach: SessionAttach
  readonly botAccess: SessionBotAccess
  readonly botContext: BotContext
  readonly botCopies: BotCopies
  readonly botEntries: BotEntries
  readonly botSessions: BotSessions
  readonly cancel: SessionCancel
  readonly cards: SessionCards
  readonly checkpoints: SessionCheckpoints
  readonly compact: SessionCompact
  readonly computer: SessionComputerUse
  readonly config: SessionConfig
  readonly connection: SessionConnection
  readonly context: SessionContext
  readonly create: SessionCreate
  readonly decisions: SessionDecisions
  readonly effects: SessionEffects
  readonly failures: SessionFailures
  readonly fork: SessionFork
  readonly imports: SessionImport
  readonly interSession: InterSessionMessages
  readonly lightTasks: SessionLightTasks
  readonly limits: SessionLimits
  readonly modelFallback: SessionModelFallback
  readonly models: SessionModels
  readonly pages: SessionPages
  readonly permissions: SessionPermissions
  readonly plans: SessionPlans
  readonly prepared: PreparedSessions
  readonly projectConfig: SessionProjectConfig
  readonly projects: SessionProjects
  readonly promptPrefixes: SessionPromptPrefixes
  readonly prompts: SessionPrompts
  readonly providers: SessionProviders
  readonly pullRequests: SessionPullRequests
  readonly queue: SessionQueue
  readonly recovery: SessionRecovery
  readonly refresh: SessionRefresh
  readonly release: SessionRelease
  readonly removal: SessionRemoval
  readonly reports: SessionReports
  readonly restoreConfig: SessionRestoreConfig
  readonly rewind: SessionRewind
  readonly sideChat: SessionSideQuestions
  readonly ssh: SessionSshCards
  readonly startOptions: SessionStartOptions
  readonly startTool: SessionStartTool
  readonly stop: SessionStop
  readonly subagents: SessionSubagents
  readonly suggestions: SessionSuggestions
  readonly summaries: SessionSummaries
  readonly switching: SessionSwitching
  readonly titles: SessionTitles
  readonly toolSessions: ToolSessions
  readonly turns: SessionTurns
  readonly upstreamTitles: SessionUpstreamTitles
  readonly viewers: SessionViewers
  readonly waits: SessionWaits
  readonly worktreeFolders: SessionWorktreeFolders
  readonly worktrees: SessionWorktrees
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createSessionParts(deps: SessionManagerDeps): {
  core: SessionCore
  parts: SessionParts
} {
  const parts = {} as { -readonly [K in keyof SessionParts]: SessionParts[K] }
  const core = new SessionCore(deps, parts)
  const built: Omit<
    SessionParts,
    | 'ownerTurns'
    | 'workViews'
    | 'userActions'
    | 'idleCompacts'
    | 'streamedText'
    | 'roundBreaks'
    | 'folderQuestions'
    | 'archivedList'
    | 'movedChats'
    | 'worktreesUnit'
    | 'projectGate'
    | 'providerEfforts'
    | 'commandLists'
    | 'genUiCards'
    | 'requestCards'
    | 'botTargets'
    | 'pluginSessions'
    | 'threadPages'
    | 'titlesUnit'
    | 'decisionsUnit'
    | 'importsUnit'
    | 'kept'
    | 'runningTurns'
    | 'outsideTurns'
    | 'botLevels'
    | 'runRetention'
    | 'sends'
    | 'importTimes'
    | 'replays'
    | 'sideQuestions'
    | 'followedBrowser'
    | 'steering'
    | 'pluginRequests'
    | 'pluginRouting'
    | 'pluginMessages'
    | 'emptyRetry'
  > = {
    activity: new SessionActivityState(deps, core, parts),
    asks: new SessionAsks(deps, core, parts),
    attach: new SessionAttach(deps, core, parts),
    botAccess: new SessionBotAccess(deps, core, parts),
    botContext: new BotContext(deps, core, parts),
    botCopies: new BotCopies(deps, core, parts),
    botEntries: new BotEntries(deps, core, parts),
    botSessions: new BotSessions(deps, core, parts),
    cancel: new SessionCancel(deps, core, parts),
    cards: new SessionCards(deps, core, parts),
    checkpoints: new SessionCheckpoints(deps, core, parts),
    compact: new SessionCompact(deps, core, parts),
    computer: new SessionComputerUse(deps, core, parts),
    config: new SessionConfig(deps, core, parts),
    connection: new SessionConnection(deps, core, parts),
    context: new SessionContext(deps, core, parts),
    create: new SessionCreate(deps, core, parts),
    decisions: new SessionDecisions(core, parts),
    effects: new SessionEffects(deps, core, parts),
    failures: new SessionFailures(deps, core, parts),
    fork: new SessionFork(deps, core, parts),
    handoffs: new SessionHandoffs(deps, core, parts),
    imports: new SessionImport(parts),
    interSession: new InterSessionMessages(deps, core, parts),
    lightTasks: new SessionLightTasks(deps, core, parts),
    limits: new SessionLimits(deps, core, parts),
    modelFallback: new SessionModelFallback(deps, core, parts),
    models: new SessionModels(deps, core, parts),
    pages: new SessionPages(deps, core, parts),
    permissions: new SessionPermissions(deps, core, parts),
    plans: new SessionPlans(deps, core, parts),
    prepared: new PreparedSessions(deps, core, parts),
    projectConfig: new SessionProjectConfig(core, parts),
    projects: new SessionProjects(deps, core, parts),
    promptPrefixes: new SessionPromptPrefixes(deps, core),
    prompts: new SessionPrompts(deps, core, parts),
    providers: new SessionProviders(deps, core, parts),
    pullRequests: new SessionPullRequests(deps, core, parts),
    queue: new SessionQueue(deps, core, parts),
    recovery: new SessionRecovery(deps, core, parts),
    refresh: new SessionRefresh(deps, core, parts),
    release: new SessionRelease(deps, core, parts),
    removal: new SessionRemoval(deps, core, parts),
    reports: new SessionReports(deps, core, parts),
    restoreConfig: new SessionRestoreConfig(deps, core, parts),
    rewind: new SessionRewind(deps, core, parts),
    sideChat: new SessionSideQuestions(deps, parts),
    ssh: new SessionSshCards(deps, core, parts),
    startOptions: new SessionStartOptions(deps, core, parts),
    startTool: new SessionStartTool(deps, core, parts),
    stop: new SessionStop(deps, core, parts),
    subagents: new SessionSubagents(deps, core, parts),
    suggestions: new SessionSuggestions(deps, core, parts),
    summaries: new SessionSummaries(deps, core, parts),
    switching: new SessionSwitching(deps, core, parts),
    titles: new SessionTitles(deps, core, parts),
    toolSessions: new ToolSessions(deps, core, parts),
    turns: new SessionTurns(deps, core, parts),
    upstreamTitles: new SessionUpstreamTitles(deps, core, parts),
    viewers: new SessionViewers(deps, core, parts),
    waits: new SessionWaits(deps, core, parts),
    worktreeFolders: new SessionWorktreeFolders(deps, core, parts),
    worktrees: new SessionWorktrees(deps, core, parts),
  }
  Object.assign(parts, built)
  // Upstream's own parts take some of what they use as they are built, so they follow, in order.
  parts.ownerTurns = new RoutineOwnerTurns((id) => deps.mcp?.toolsChanged?.(id))
  parts.workViews = new WorkViews({
    now: () => core.now(),
    inFront: (sessionId) => parts.viewers.inFront(sessionId),
  })
  parts.userActions = new UserActions((id) => {
    const live = core.live.get(id)
    if (live) parts.release.refreshRelease(live)
  })
  parts.idleCompacts = new IdleCompacts({
    enabled: () => parts.compact.idleCompactOn(),
    now: () => core.now(),
    due: (sessionId) => void parts.compact.idleCompactDue(sessionId),
  })
  parts.streamedText = new StreamedText()
  parts.roundBreaks = new RoundBreaks({
    now: () => core.now(),
    nextId: (live) => core.nextId(live),
  })
  parts.folderQuestions = new FolderQuestions(
    { live: core.live, records: core.records, touch: (sessionId) => core.touch(sessionId) },
    folderQuestionsFile(path.dirname(deps.file.file), (level, message) =>
      deps.diagnostics.log(level, message),
    ),
  )
  parts.archivedList = new ArchivedList({
    deps: deps,
    records: core.records,
    live: core.live,
    missing: parts.summaries.missing,
    effectiveRecordTitle: (record, rawTitle) => core.effectiveRecordTitle(record, rawTitle),
    children: (parentId) => core.children(parentId),
    summary: (sessionId) => parts.summaries.summary(sessionId),
    findProjectByPath: (folderPath) => parts.summaries.findProjectByPath(folderPath),
    owningProjectOf: (record) => parts.summaries.owningProjectOf(record),
    isListedOrigin: (origin) => parts.summaries.isListedOrigin(origin),
    isNonEmptyBotMain: (record) => parts.botSessions.isNonEmptyBotMain(record),
    isArchived: (record) => core.isArchived(record),
    botWorkVisibilityOf: (record) => parts.botSessions.botWorkVisibilityOf(record),
    isScratchRecord: (record) => parts.worktrees.isScratchRecord(record),
  })
  parts.movedChats = new MovedBotChats({
    deps: deps,
    records: core.records,
    live: core.live,
    now: () => core.now(),
    botRecords: (botId) => parts.botSessions.botRecords(botId),
    isNonEmptyBotMain: (record) => parts.botSessions.isNonEmptyBotMain(record),
    delete: (sessionId) => parts.removal.delete(sessionId),
    archive: (sessionId) => parts.removal.archive(sessionId),
    restoreBotChat: (sessionId) => parts.botSessions.restoreBotChat(sessionId),
    saveIndex: (dirtyIds) => core.saveIndex(dirtyIds),
    touch: (sessionId) => core.touch(sessionId),
    update: (live, changes) => core.update(live, changes),
  })
  parts.worktreesUnit = new WorktreesUnit({
    deps: deps,
    records: core.records,
    live: core.live,
    preparing: parts.worktrees.preparing,
    missingWorktrees: parts.worktrees.missingWorktrees,
    worktreeRemovals: parts.worktrees.worktreeRemovals,
    partlyRemovedWorktrees: parts.worktrees.partlyRemovedWorktrees,
    keptWorktrees: parts.worktrees.keptWorktrees,
    savedCommits: parts.worktrees.savedCommits,
    notice: (sessionId, notice) => parts.botEntries.addBotNotice(sessionId, notice),
    recordOf: (sessionId) => core.recordOf(sessionId),
    has: (sessionId) => core.has(sessionId),
    effectiveRecordTitle: (record, rawTitle) => core.effectiveRecordTitle(record, rawTitle),
    title: (sessionId) => core.title(sessionId),
    summary: (sessionId) => parts.summaries.summary(sessionId),
    projectOwnerOf: (projectPath) => parts.projects.projectOwnerOf(projectPath),
    allRecords: () => core.allRecords(),
    touch: (sessionId) => core.touch(sessionId),
    update: (live, changes) => core.update(live, changes),
    resolveInitialProvider: (agentId, explicit, options) =>
      parts.providers.resolveInitialProvider(agentId, explicit, options),
    saveIndex: (dirtyIds, options) => core.saveIndex(dirtyIds, options),
    persist: (live) => core.persist(live),
    save: (live) => core.save(live),
    dropPrepared: (live, params) => parts.prepared.dropPrepared(live, params),
    holdPendingFirst: (live, first) => parts.create.holdPendingFirst(live, first),
    refreshRelease: (from) => parts.release.refreshRelease(from),
    clearPromptPrefix: (record, scheduleSweep) =>
      parts.promptPrefixes.clearPromptPrefix(record, scheduleSweep),
    startFirst: (live, first) => parts.prompts.startFirst(live, first),
    letGo: (live, restarting) => parts.switching.letGo(live, restarting),
    drainQueue: (live, chosen) => parts.queue.drainQueue(live, chosen),
    runLightTask: (...args) => parts.lightTasks.runLightTask(...args),
    isArchived: (record) => core.isArchived(record),
    worktreeSummary: (worktree) => parts.worktrees.worktreeSummary(worktree),
    closeAll: (records, kept, options) => parts.removal.closeAll(records, kept, options),
  })
  parts.projectGate = new ProjectGate({
    records: core.records,
    folderQuestions: parts.folderQuestions,
    revive: (sessionId) => parts.release.revive(sessionId),
    readThread: (record, window) => parts.checkpoints.readThread(record, window),
    ensureWhole: (live) => parts.checkpoints.ensureWhole(live),
    deps: deps,
    live: core.live,
    releasing: parts.release.releasing,
    recordOf: (sessionId) => core.recordOf(sessionId),
    has: (sessionId) => core.has(sessionId),
    worktreeProject: (folder) => parts.projects.worktreeProject(folder),
    emit: (live, patches, options) => core.emit(live, patches, options),
    update: (live, changes) => core.update(live, changes),
    nextId: (live, prefix) => core.nextId(live, prefix),
    dropPrepared: (live, params) => parts.prepared.dropPrepared(live, params),
    open: (sessionId, images, digest) => parts.connection.open(sessionId, images, digest),
    canReopen: (live) => parts.failures.canReopen(live),
    detachStale: (live) => parts.failures.detachStale(live),
    holdReason: (live, options) => parts.release.holdReason(live, options),
    refreshRelease: (from) => parts.release.refreshRelease(from),
    release: (live, why) => parts.release.release(live, why),
    attachClosed: (live, targetMode, options) =>
      parts.connection.attachClosed(live, targetMode, options),
    clearPromptPrefix: (record, scheduleSweep) =>
      parts.promptPrefixes.clearPromptPrefix(record, scheduleSweep),
    setConfigOptionInternal: (sessionId, optionId, value, opts) =>
      parts.config.setConfigOptionInternal(sessionId, optionId, value, opts),
    gate: (sessionId, action) => parts.toolSessions.gate(sessionId, action),
  })
  parts.providerEfforts = new ProviderEfforts({
    deps: deps,
    live: core.live,
    update: (live, changes) => core.update(live, changes),
    persist: (live) => core.persist(live),
    canReopen: (live) => parts.failures.canReopen(live),
    holdReason: (live) => parts.release.holdReason(live),
    release: (live, why) => parts.release.release(live, why),
    dropPrepared: (live) => parts.prepared.dropPrepared(live),
  })
  parts.commandLists = new CommandLists({
    deps: deps,
    live: core.live,
    commandProbeCache: core.commandProbeCache,
    commandProbes: core.commandProbes,
    timings: core.timings,
    now: core.now,
    stopped: () => core.stopped,
    closedView: (record) => parts.attach.closedView(record),
    shouldIsolateOfficialClaude: (agentId) => parts.providers.shouldIsolateOfficialClaude(agentId),
    shouldIsolateOfficialCodex: (agentId) => parts.providers.shouldIsolateOfficialCodex(agentId),
    resolveInitialProvider: (agentId, explicit, options) =>
      parts.providers.resolveInitialProvider(agentId, explicit, options),
    cachedCommandsOf: (agentId, folderKey) => parts.effects.cachedCommandsOf(agentId, folderKey),
    recordCachedCommands: (agentId, commands, folderKey, options) =>
      parts.effects.recordCachedCommands(agentId, commands, folderKey, options),
    withToolSkillsForRecord: (record, commands) =>
      parts.effects.withToolSkillsForRecord(record, commands),
    skillGenOf: (agentId) => parts.effects.skillGenOf(agentId),
    removeUnlisted: (sessionId, runtime, acpSessionId) =>
      parts.create.removeUnlisted(sessionId, runtime, acpSessionId),
  })
  parts.genUiCards = new GenUiCards({
    deps: deps,
    live: core.live,
    genuiWaits: parts.cards.genuiWaits,
    now: core.now,
    recordOf: (sessionId) => core.recordOf(sessionId),
    touch: (sessionId) => core.touch(sessionId),
    updateBadge: () => parts.activity.updateBadge(),
    emit: (live, patches, options) => core.emit(live, patches, options),
    update: (live, changes) => core.update(live, changes),
    nextId: (live, prefix) => core.nextId(live, prefix),
    persist: (live) => core.persist(live),
    revive: (sessionId) => parts.release.revive(sessionId),
    titleOf: (live) => core.titleOf(live),
    queue: (...args) => parts.queue.queue(...args),
    stopWaiting: (live) => parts.permissions.stopWaiting(live),
  })
  parts.requestCards = new RequestCards({
    deps: deps,
    records: core.records,
    live: core.live,
    originRequests: parts.asks.originRequests,
    deviceWaits: parts.asks.deviceWaits,
    surfaceWaits: parts.asks.surfaceWaits,
    marketWaits: parts.asks.marketWaits,
    marketAnswering: parts.asks.marketAnswering,
    settingsWaits: parts.asks.settingsWaits,
    routineWaits: parts.asks.routineWaits,
    mcpWaits: parts.asks.mcpWaits,
    extensionWaits: parts.asks.extensionWaits,
    appRequests: parts.computer.appRequests,
    setupRequests: parts.computer.setupRequests,
    now: core.now,
    recordOf: (sessionId) => core.recordOf(sessionId),
    touch: (sessionId) => core.touch(sessionId),
    updateBadge: () => parts.activity.updateBadge(),
    emit: (live, patches, options) => core.emit(live, patches, options),
    waitingCountOf: (live, now) => parts.botAccess.waitingCountOf(live, now),
    controlNote: (sessionId, surface, note) => parts.computer.controlNote(sessionId, surface, note),
    update: (live, changes) => core.update(live, changes),
    nextId: (live, prefix) => core.nextId(live, prefix),
    persist: (live) => core.persist(live),
    inFrontForUnread: (sessionId, sender) => parts.viewers.inFrontForUnread(sessionId, sender),
    revive: (sessionId) => parts.release.revive(sessionId),
    titleOf: (live) => core.titleOf(live),
    stopWaiting: (live) => parts.permissions.stopWaiting(live),
  })
  parts.botTargets = new BotTargetCards({
    deps: deps,
    records: core.records,
    live: core.live,
    botTargetWaits: parts.botAccess.botTargetWaits,
    botSshWaits: parts.botAccess.botSshWaits,
    now: core.now,
    stopped: () => core.stopped,
    recordOf: (sessionId) => core.recordOf(sessionId),
    has: (sessionId) => core.has(sessionId),
    touch: (sessionId) => core.touch(sessionId),
    updateBadge: () => parts.activity.updateBadge(),
    emit: (live, patches, options) => core.emit(live, patches, options),
    botTargetWaitKey: (sessionId, entryId) => parts.botAccess.botTargetWaitKey(sessionId, entryId),
    isActiveBotTargetWait: (live, entryId, now) =>
      parts.botAccess.isActiveBotTargetWait(live, entryId, now),
    update: (live, changes) => core.update(live, changes),
    nextId: (live, prefix) => core.nextId(live, prefix),
    checkpoint: (live, options) => parts.checkpoints.checkpoint(live, options),
    readKind: (record, kind) => parts.checkpoints.readKind(record, kind),
    persist: (live) => core.persist(live),
    titleOf: (live) => core.titleOf(live),
    stopWaiting: (live) => parts.permissions.stopWaiting(live),
  })
  parts.pluginSessions = new PluginSessions({
    deps: deps,
    records: core.records,
    live: core.live,
    summary: (sessionId) => parts.summaries.summary(sessionId),
    isArchived: (record) => core.isArchived(record),
    botWorkVisibilityOf: (record) => parts.botSessions.botWorkVisibilityOf(record),
    findMessages: (sessionId, query) => parts.threadPages.find(sessionId, query, true),
    historyEntries: (sessionId) => parts.pages.historyEntries(sessionId),
  })
  parts.threadPages = new ThreadPages({
    folderQuestions: parts.folderQuestions,
    goesOn: (record) => parts.kept.waits(record),
    dropSettledDecisions: (sessionId) => parts.decisionsUnit.dropSettled(sessionId),
    deps: deps,
    records: core.records,
    live: core.live,
    missing: parts.summaries.missing,
    seqs: parts.attach.seqs,
    now: core.now,
    botTargets: parts.botTargets,
    recordOf: (sessionId) => core.recordOf(sessionId),
    has: (sessionId) => core.has(sessionId),
    summary: (sessionId) => parts.summaries.summary(sessionId),
    activeOriginEntryIds: (live, now) => parts.botAccess.activeOriginEntryIds(live, now),
    botWorkVisibilityOf: (record) => parts.botSessions.botWorkVisibilityOf(record),
    flushPatches: (live) => core.flushPatches(live),
    flushed: (live) => parts.checkpoints.flushed(live),
    leftOut: (live) => parts.checkpoints.leftOut(live),
    readPage: (...args) => parts.checkpoints.readPage(...args),
    readThread: (record, window) => parts.checkpoints.readThread(record, window),
    hydratePage: (...args) => parts.checkpoints.hydratePage(...args),
    isCurrent: (record, head) => parts.checkpoints.isCurrent(record, head),
    refreshLocalizedOmpConfig: (live) => parts.pages.refreshLocalizedOmpConfig(live),
    closedView: (record) => parts.attach.closedView(record),
    saveIndex: (dirtyIds, options) => core.saveIndex(dirtyIds, options),
    recordCachedCommands: (agentId, commands, folderKey, options) =>
      parts.effects.recordCachedCommands(agentId, commands, folderKey, options),
    storedBlob: (sessionId, hash) => parts.prompts.storedBlob(sessionId, hash),
    runLightTask: (...args) => parts.lightTasks.runLightTask(...args),
    isArchived: (record) => core.isArchived(record),
    isProjectArchived: (record) => parts.worktrees.isProjectArchived(record),
  })
  parts.titlesUnit = new TitlesUnit({
    deps: deps,
    records: core.records,
    live: core.live,
    regeneratingTitles: parts.titles.regenerating,
    titleMutationSeq: parts.titles.mutations,
    now: core.now,
    stopped: () => core.stopped,
    recordOf: (sessionId) => core.recordOf(sessionId),
    effectiveRecordTitle: (record, rawTitle) => core.effectiveRecordTitle(record, rawTitle),
    title: (sessionId) => core.title(sessionId),
    touch: (sessionId) => core.touch(sessionId),
    update: (live, changes) => core.update(live, changes),
    flushPatches: (live) => core.flushPatches(live),
    flushed: (live) => parts.checkpoints.flushed(live),
    leftOut: (live) => parts.checkpoints.leftOut(live),
    readThread: (record, window) => parts.checkpoints.readThread(record, window),
    isCurrent: (record, head) => parts.checkpoints.isCurrent(record, head),
    saveIndex: (dirtyIds, options) => core.saveIndex(dirtyIds, options),
    persist: (live) => core.persist(live),
    canAutoTitleBotMain: (record, options) => parts.titles.canAutoTitleBotMain(record, options),
    notifyBotChatTitle: (sessionId, rawTitle, source) =>
      parts.titles.notifyBotChatTitle(sessionId, rawTitle, source),
    runLightTask: (...args) => parts.lightTasks.runLightTask(...args),
    saveRecord: (sessionId) => core.saveRecord(sessionId),
    syncUpstreamTitle: (sessionId, title, options) =>
      parts.upstreamTitles.syncUpstreamTitle(sessionId, title, options),
  })
  parts.decisionsUnit = new DecisionCards({
    deps: deps,
    records: core.records,
    live: core.live,
    decisionWaits: parts.decisions.decisionWaits,
    decisionDispatches: parts.decisions.decisionDispatches,
    timings: core.timings,
    now: core.now,
    recordOf: (sessionId) => core.recordOf(sessionId),
    title: (sessionId) => core.title(sessionId),
    syncRecordWaitingDecision: (record) => core.syncRecordWaitingDecision(record),
    syncSessionBusy: (sessionId, now) => core.syncSessionBusy(sessionId, now),
    touch: (sessionId) => core.touch(sessionId),
    updateBadge: () => parts.activity.updateBadge(),
    emit: (live, patches, options) => core.emit(live, patches, options),
    update: (live, changes) => core.update(live, changes),
    nextId: (live, prefix) => core.nextId(live, prefix),
    scheduleCheckpoint: (live) => parts.checkpoints.scheduleCheckpoint(live),
    readThread: (record, window) => parts.checkpoints.readThread(record, window),
    saveIndex: (dirtyIds, options) => core.saveIndex(dirtyIds, options),
    persist: (live) => core.persist(live),
    showing: (sessionId) => parts.viewers.showing(sessionId),
    revive: (sessionId) => parts.release.revive(sessionId),
    titleOf: (live) => core.titleOf(live),
    queue: (...args) => parts.queue.queue(...args),
    cancelPreparingSteer: (live, itemId, includeSending) =>
      parts.queue.cancelPreparingSteer(live, itemId, includeSending),
    stopWaiting: (live) => parts.permissions.stopWaiting(live),
  })
  parts.importsUnit = new SessionImports({
    deps: deps,
    records: core.records,
    live: core.live,
    releasing: parts.release.releasing,
    now: core.now,
    findByAcp: (agentId, acpSessionId) => core.findByAcp(agentId, acpSessionId),
    recordOf: (sessionId) => core.recordOf(sessionId),
    syncRecordWaitingDecision: (record) => core.syncRecordWaitingDecision(record),
    syncSessionBusy: (sessionId, now) => core.syncSessionBusy(sessionId, now),
    indexRecordLinks: (record) => core.indexRecordLinks(record),
    summary: (sessionId) => parts.summaries.summary(sessionId),
    projectOwnerOf: (projectPath) => parts.projects.projectOwnerOf(projectPath),
    allRecords: () => core.allRecords(),
    touch: (sessionId) => core.touch(sessionId),
    update: (live, changes) => core.update(live, changes),
    checkpoint: (live, options) => parts.checkpoints.checkpoint(live, options),
    closedView: (record) => parts.attach.closedView(record),
    saveIndex: (dirtyIds, options) => core.saveIndex(dirtyIds, options),
    writeIndexNow: () => core.writeIndexNow(),
    release: (live, why) => parts.release.release(live, why),
    stampConfig: (record) => parts.connection.stampConfig(record),
    takeBackSubSessions: (record) => parts.removal.takeBackSubSessions(record),
    syncUpstreamArchive: (items, archive) => parts.removal.syncUpstreamArchive(items, archive),
    removeThreads: (sessionIds) => parts.removal.removeThreads(sessionIds),
    refuseHeld: (agentId, acpSessionId, configDir) =>
      parts.removal.refuseHeld(agentId, acpSessionId, configDir),
  })
  parts.kept = new KeptSessions(deps, core, parts)
  parts.runningTurns = new RunningTurns({
    live: core.live,
    records: core.records,
    file: deps.file,
    running: deps.runningSessions,
    heartbeatMs: core.timings.runningHeartbeatMs,
    now: () => core.now(),
    stopped: () => core.stopped,
    unread: () => (parts.recovery.previousRunning?.sessions.length ?? 0) > 0,
    active: () => parts.summaries.activeRunningSnapshots(),
    cutThread: (live, id) => parts.turns.cutThread(live, id),
    unlist: (live, item) => parts.prompts.unlist(live, item),
    saveAttachments: async () => deps.attachments?.flush(),
    add: (record) => {
      core.records.set(record.id, record)
      core.indexRecordLinks(record)
    },
  })
  parts.outsideTurns = new OutsideTurns({
    levelPlan: (agentId, level) => parts.botSessions.botChatLevelPlan(agentId, level),
    ceiling: (live, sender) => deps.botTurnCeiling?.(live.id, sender) ?? null,
    setMode: (sessionId, optionId, mode) =>
      parts.config.setConfigOptionInternal(sessionId, optionId, mode, {
        remember: false,
        fromBotLevel: true,
        beforePrompt: true,
      }),
    restoreMode: (live) => parts.startTool.restoreBotMode(live),
    hasBackgroundWork: (live) => parts.waits.hasRealBackgroundWork(live),
    hasHelpers: (live) => parts.activity.workingSubagents(live).length > 0,
    helpersOf: (live) => parts.activity.workingSubagents(live).map(({ child }) => child.id),
    showNextMode: (live, optionId, mode) => parts.startTool.showNextMode(live, optionId, mode),
    drain: (live) =>
      queueMicrotask(() => {
        if (parts.switching.isLiveCurrent(live.id, live) && canSend(live.thread.session.status)) {
          parts.interSession.drainNextAfterTurn(live)
        }
      }),
    persist: (live) => core.persist(live),
    log: (message) => deps.diagnostics.log('warn', message),
  })
  parts.botLevels = new BotLevels({
    deps: deps,
    live: core.live,
    recordOf: (sessionId) => core.recordOf(sessionId),
    revive: (sessionId) => parts.release.revive(sessionId),
    botChatLevelPlan: (agentId, level) => parts.botSessions.botChatLevelPlan(agentId, level),
    workflowPermissionOfBotLevel: (level) => parts.botSessions.workflowPermissionOfBotLevel(level),
    setBotChatLevel: (sessionId, level) => parts.botSessions.setBotChatLevel(sessionId, level),
    setConfigOptionInternal: (sessionId, optionId, value, opts) =>
      parts.config.setConfigOptionInternal(sessionId, optionId, value, opts),
    save: (live) => core.save(live),
    persist: (live) => core.persist(live),
    touch: (sessionId) => core.touch(sessionId),
    pauseQueue: (live) => parts.queue.pauseQueue(live),
    drainQueue: (live, chosen) => parts.queue.drainQueue(live, chosen),
    drainInterSessionSync: (live) => parts.interSession.drainInterSessionSync(live),
  })
  parts.runRetention = new RunRetention({
    record: (sessionId) =>
      core.records.has(sessionId)
        ? (core.live.get(sessionId)?.record ?? core.records.get(sessionId))
        : undefined,
    descendants: (sessionId) => core.descendants(sessionId),
    inUse: (record) => parts.removal.heldInUse(record),
    waitsForUser: (record) =>
      parts.summaries.waitingRequestsOf(record, core.live.get(record.id)) > 0 ||
      parts.summaries.summary(record.id).permissionCount > 0,
    userEntries: async (record) =>
      (await parts.checkpoints.readKind(record, 'user'))?.entries ?? null,
    workHold: (family) => parts.removal.familyWorkHold(family),
  })
  parts.sends = new Sends(deps.sends ?? null, () => core.now())
  parts.importTimes = new ImportTimes({
    deps: deps,
    records: core.records,
    live: core.live,
    update: (live, changes) => core.update(live, changes),
    saveIndex: (sessionId) => core.saveIndex(sessionId),
    touch: (sessionId) => core.touch(sessionId),
  })
  parts.replays = new Replays({
    deps: deps,
    records: core.records,
    live: core.live,
    missing: parts.summaries.missing,
    harnessIsAgy: (live) => harnessOf(live.record.agentId) === 'antigravity',
    tornDown: (sessionId) => parts.switching.teardownOver(sessionId) !== null,
    subagents: (sessionId) => core.descendants(sessionId, 'subagent'),
    makeLive: (record, saved, status) => parts.attach.makeLive(record, saved, status),
    attach: (live, connection) => parts.attach.attach(live, connection),
    emit: (live, patches) => void core.emit(live, patches),
    update: (live, changes) => core.update(live, changes),
    noteId: (live, id) => void (live.counter = Math.max(live.counter, idNumber(id))),
    normalizeReplayedEntry: (live, entry) => parts.botAccess.normalizeReplayedEntry(live, entry),
    closeOpenEntries: (live) => parts.turns.closeOpenEntries(live),
    endBackground: (live) => parts.cancel.endBackground(live),
    persist: (live) => core.persist(live),
    writeIndexNow: () => core.writeIndexNow(),
    touch: (sessionId) => core.touch(sessionId),
    checkpoint: (live) => parts.checkpoints.checkpoint(live),
    syncRunningSnapshot: () => parts.recovery.syncRunningSnapshot(),
    unloadSoon: (child) => parts.subagents.scheduleSubagentUnload(child, 0),
    unloadLater: (child) => parts.subagents.scheduleSubagentUnload(child),
    stopSubagent: (child) => void parts.subagents.convergeStoppedSubagent(child),
    blocking: (live) => parts.compact.blockingWaitingCount(live),
    reconcileRequests: (live) => void parts.permissions.reconcileSettledPermissions(live),
    dropLive: (live) => parts.attach.dropLive(live),
    forget: (sessionId) => parts.removal.forget(sessionId),
  })
  parts.sideQuestions = new SideQuestions({
    deps: deps,
    records: core.records,
    live: core.live,
    sideRuns: parts.sideChat.sideRuns,
    sideQueues: parts.sideChat.sideQueues,
    now: core.now,
    recordOf: (sessionId) => core.recordOf(sessionId),
    update: (live, changes) => core.update(live, changes),
    scheduleCheckpoint: (live) => parts.checkpoints.scheduleCheckpoint(live),
    ensureWhole: (live) => parts.checkpoints.ensureWhole(live),
    attachOptions: (sessionId, record, runtime, options) =>
      parts.attach.attachOptions(sessionId, record, runtime, options),
    inFrontForUnread: (sessionId, sender) => parts.viewers.inFrontForUnread(sessionId, sender),
    refreshRelease: (from) => parts.release.refreshRelease(from),
    revive: (sessionId) => parts.release.revive(sessionId),
    attachClosed: (live, targetMode, options) =>
      parts.connection.attachClosed(live, targetMode, options),
    isTeardownPending: (sessionId) => parts.switching.isTeardownPending(sessionId),
    hasActiveTransition: (live, options) => parts.switching.hasActiveTransition(live, options),
    firstAgentOf: (record) => parts.botSessions.firstAgentOf(record),
    storedBlob: (sessionId, hash) => parts.prompts.storedBlob(sessionId, hash),
    abortProactiveCompact: (live) => parts.compact.abortProactiveCompact(live),
    applyRewind: (live, options) => parts.rewind.applyRewind(live, options),
    lightAgents: () => parts.sideChat.lightAgents(),
    markUnread: (sessionId, unread, byUser) => parts.removal.markUnread(sessionId, unread, byUser),
  })
  parts.followedBrowser = new FollowedBrowser({
    pageRecord: (id) => {
      const page = core.browserSession(id)
      return page === null ? null : core.recordOf(page)
    },
    cameThroughChannel: (id) => parts.botSessions.cameThroughChannel(id),
    browserInUse: (id) => deps.browserInUse?.(id) ?? null,
  })
  parts.steering = new PluginSteering({
    deps: deps,
    hold: (id) => parts.botSessions.pluginHold(id),
    live: core.live,
    records: core.records,
    summary: (sessionId) => parts.summaries.summary(sessionId),
    rememberedModelOptions: (agentId) => parts.startOptions.rememberedModelOptions(agentId),
    allowsAgentFullAccess: (agentId) => parts.startOptions.allowsAgentFullAccess(agentId),
    starterRank: (sessionId) => parts.toolSessions.starterRank(sessionId),
    create: (params) => parts.create.create(params),
    sendFromTool: (...args) => parts.interSession.sendFromTool(...args),
    stopFromTool: (sessionId) => parts.stop.stopFromTool(sessionId),
    switchAgentFromTool: (sessionId, params) =>
      parts.startTool.switchAgentFromTool(sessionId, params),
    fork: (sessionId, entryId) => parts.fork.fork(sessionId, entryId),
    delete: (sessionId) => parts.removal.delete(sessionId),
    saveRecord: (sessionId) => core.saveRecord(sessionId),
    resumeInterrupted: (sessionId) => parts.recovery.resumeInterrupted(sessionId),
    resumeQueue: (sessionId) => parts.queue.resumeQueue(sessionId),
    unqueue: (sessionId, itemId) => parts.queue.unqueue(sessionId, itemId),
    returnToComposer: (live, content) => parts.turns.returnToComposer(live, content, null),
    syncPendingInterSessionView: (live) => parts.interSession.syncPendingInterSessionView(live),
    persist: (live) => core.persist(live),
    touch: (sessionId) => core.touch(sessionId),
  })
  parts.pluginRequests = new PluginRequests({
    deps: deps,
    live: core.live,
    records: core.records,
    summary: (sessionId) => parts.summaries.summary(sessionId),
    applyOutput: (live, output) => parts.effects.applyOutput(live, output),
    emit: (live, patches) => core.emit(live, patches),
    nextId: (live) => core.nextId(live),
    touch: (sessionId) => core.touch(sessionId),
    isHeld: (live) => parts.outsideTurns.isHeld(live),
    ask: (live, request, signal) => parts.permissions.requestPermission(live, request, signal),
  })
  parts.pluginRouting = new PluginRouting({
    deps: deps,
    running: (agentId) => parts.activity.activeTurnCount(agentId),
  })
  parts.pluginMessages = new PluginMessages({
    deps: deps,
    summary: (sessionId) => parts.summaries.summary(sessionId),
    revive: (sessionId) => parts.release.revive(sessionId),
    expanded: async (live, content) => {
      const { agentId } = live.record
      const own = live.thread.session.commands
      return (await parts.prompts.commandContent(agentId, live.record, own, content)).content
    },
    queue: (sessionId, content, portId) => parts.queue.queue(sessionId, content, portId),
  })
  parts.emptyRetry = new EmptyRetry({
    sends: parts.sends,
    revive: (sessionId) => parts.release.revive(sessionId),
    queue: (sessionId, content, portId, device, language) =>
      parts.queue.queue(sessionId, content, portId, device, undefined, { language }),
  })
  return { core, parts }
}
