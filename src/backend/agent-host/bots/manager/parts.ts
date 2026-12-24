// The parts the Bot manager is made of, each owning the state of one topic. A part names the others
// it uses in its constructor and reaches what they all share through `BotCore`.

import { MainTurns } from '../main-turns'
import { BotChatViews } from '../chat-view'
import { OnceGrants } from '../once-grants'
import { WebhookTraffic } from '../webhook-traffic'
import { WebhookSessions } from '../webhook-sessions'
import { WorkStall } from '../work-stall'
import { UnseenFailures } from '../unseen-failures'
import { ChatCards } from '../chat-cards'
import { DeliveryActions } from '../delivery-actions'
import { WebhookCallLog } from '../webhook-calls'
import { AvatarPackStore } from '../avatar-packs'
import { WorkLevels } from '../work-levels'
import { ChannelInbound } from '../channel-inbound'
import { ChannelReplies } from '../channel-replies'
import { RoutineResults } from '../routine-results'
import { BotPages } from '../bot-pages'
import { BotGroups } from '../bot-groups'
import { BotMoves } from '../bot-moves'
import { BotRoutineRuns } from '../routine-runs'
import { BotTargets as TargetsUnit } from '../bot-targets'
import { BotApprovals } from './approvals'
import { BotArchive } from './archive'
import { BotChannelReplies } from './channel-replies'
import { BotChannelSettings } from './channel-settings'
import { BotChatTitles } from './chat-titles'
import { BotChats } from './chats'
import { BotClocks } from './clocks'
import { BotCore } from './core'
import { BotDeliveries } from './deliveries'
import { BotDependencies } from './dependencies'
import { BotDispatch } from './dispatch'
import { BotEditing } from './editing'
import { BotFolderReports } from './folder-reports'
import { BotFront } from './front'
import { BotGrants } from './grants'
import { BotHandoffState } from './handoff-state'
import { BotHandoffs } from './handoffs'
import { BotInbound } from './inbound'
import { BotLevels } from './levels'
import { BotLifecycle } from './lifecycle'
import { BotMainSession } from './main-session'
import { BotMemoryProposals } from './memory-proposals'
import { BotPersonas } from './personas'
import { BotPreamble } from './preamble'
import { BotQueries } from './queries'
import { BotQueue } from './queue'
import { BotReconcile } from './reconcile'
import { BotRecords } from './records'
import { BotRemoval } from './removal'
import { BotReports } from './reports'
import { BotRestarts } from './restarts'
import { BotResumes } from './resumes'
import { BotRework } from './rework'
import { BotRoutines } from './routines'
import { BotRuntime } from './runtime'
import { BotSessionEvents } from './session-events'
import { BotSiblingChats } from './sibling-chats'
import { BotStops } from './stops'
import { BotTargetAccess } from './target-access'
import { BotTargets } from './targets'
import { BotTransfer } from './transfer'
import { BotViews } from './views'
import { BotWaits } from './waits'
import { BotWebhooks } from './webhooks'
import { BotWorkComputer } from './work-computer'
import { BotWorkMessages } from './work-messages'
import { BotWorkPermissions } from './work-permissions'
import { BotWorkState } from './work-state'
import { BotWorkspace } from './workspace'
import type { BotManagerDeps } from '../manager-deps'

export interface BotParts {
  readonly mainTurns: MainTurns
  readonly chatViews: BotChatViews
  readonly onceGrants: OnceGrants
  readonly webhookTraffic: WebhookTraffic
  readonly webhookSessions: WebhookSessions
  readonly workStall: WorkStall
  readonly failures: UnseenFailures
  readonly chatCards: ChatCards
  readonly deliveryActions: DeliveryActions
  readonly webhookCalls: WebhookCallLog
  readonly targetsUnit: TargetsUnit
  readonly avatarPacks: AvatarPackStore
  readonly workLevels: WorkLevels
  readonly channelInbound: ChannelInbound
  readonly routineResults: RoutineResults
  readonly pages: BotPages
  readonly groups: BotGroups
  readonly moves: BotMoves
  readonly routineRuns: BotRoutineRuns
  readonly approvals: BotApprovals
  readonly archive: BotArchive
  readonly channelReplies: BotChannelReplies
  readonly channelSettings: BotChannelSettings
  readonly chatTitles: BotChatTitles
  readonly chats: BotChats
  readonly clocks: BotClocks
  readonly deliveries: BotDeliveries
  readonly dependencies: BotDependencies
  readonly dispatch: BotDispatch
  readonly editing: BotEditing
  readonly folderReports: BotFolderReports
  readonly front: BotFront
  readonly grants: BotGrants
  readonly handoffState: BotHandoffState
  readonly handoffs: BotHandoffs
  readonly inbound: BotInbound
  readonly levels: BotLevels
  readonly lifecycle: BotLifecycle
  readonly mainSession: BotMainSession
  readonly memories: BotMemoryProposals
  readonly personas: BotPersonas
  readonly preamble: BotPreamble
  readonly queries: BotQueries
  readonly queue: BotQueue
  readonly reconcile: BotReconcile
  readonly records: BotRecords
  readonly removal: BotRemoval
  readonly reports: BotReports
  readonly restarts: BotRestarts
  readonly resumes: BotResumes
  readonly rework: BotRework
  readonly routines: BotRoutines
  readonly runtime: BotRuntime
  readonly sessionEvents: BotSessionEvents
  readonly siblings: BotSiblingChats
  readonly stops: BotStops
  readonly targetAccess: BotTargetAccess
  readonly targets: BotTargets
  readonly transfer: BotTransfer
  readonly views: BotViews
  readonly waits: BotWaits
  readonly webhooks: BotWebhooks
  readonly workComputer: BotWorkComputer
  readonly workMessages: BotWorkMessages
  readonly workPermissions: BotWorkPermissions
  readonly workState: BotWorkState
  readonly workspace: BotWorkspace
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createBotParts(deps: BotManagerDeps): { core: BotCore; parts: BotParts } {
  const parts = {} as { -readonly [K in keyof BotParts]: BotParts[K] }
  const core = new BotCore(deps, parts)
  const built: Omit<
    BotParts,
    | 'mainTurns'
    | 'chatViews'
    | 'onceGrants'
    | 'webhookTraffic'
    | 'webhookSessions'
    | 'workStall'
    | 'failures'
    | 'chatCards'
    | 'deliveryActions'
    | 'webhookCalls'
    | 'targetsUnit'
    | 'avatarPacks'
    | 'workLevels'
    | 'channelInbound'
    | 'routineResults'
    | 'pages'
    | 'groups'
    | 'moves'
    | 'routineRuns'
  > = {
    approvals: new BotApprovals(deps, core, parts),
    archive: new BotArchive(deps, core, parts),
    channelReplies: new BotChannelReplies(),
    channelSettings: new BotChannelSettings(deps, core, parts),
    chatTitles: new BotChatTitles(deps, core, parts),
    chats: new BotChats(deps, core, parts),
    clocks: new BotClocks(deps, core, parts),
    deliveries: new BotDeliveries(deps, core, parts),
    dependencies: new BotDependencies(core, parts),
    dispatch: new BotDispatch(deps, core, parts),
    editing: new BotEditing(deps, core, parts),
    folderReports: new BotFolderReports(deps, core, parts),
    front: new BotFront(deps, core, parts),
    grants: new BotGrants(deps, core, parts),
    handoffState: new BotHandoffState(deps, core, parts),
    handoffs: new BotHandoffs(deps, core, parts),
    inbound: new BotInbound(deps, core, parts),
    levels: new BotLevels(deps, core, parts),
    lifecycle: new BotLifecycle(deps, core, parts),
    mainSession: new BotMainSession(deps, core, parts),
    memories: new BotMemoryProposals(deps, core, parts),
    personas: new BotPersonas(deps, core, parts),
    preamble: new BotPreamble(deps, core, parts),
    queries: new BotQueries(deps, core, parts),
    queue: new BotQueue(deps, core, parts),
    reconcile: new BotReconcile(deps, core, parts),
    records: new BotRecords(deps, core, parts),
    removal: new BotRemoval(deps, core, parts),
    reports: new BotReports(deps, core, parts),
    restarts: new BotRestarts(deps, core, parts),
    resumes: new BotResumes(deps, core, parts),
    rework: new BotRework(deps, core, parts),
    routines: new BotRoutines(parts),
    runtime: new BotRuntime(deps, core, parts),
    sessionEvents: new BotSessionEvents(deps, core, parts),
    siblings: new BotSiblingChats(deps, core, parts),
    stops: new BotStops(deps, core, parts),
    targetAccess: new BotTargetAccess(deps, parts),
    targets: new BotTargets(deps, core, parts),
    transfer: new BotTransfer(deps, core, parts),
    views: new BotViews(deps, core, parts),
    waits: new BotWaits(deps, core, parts),
    webhooks: new BotWebhooks(deps, core, parts),
    workComputer: new BotWorkComputer(deps, core, parts),
    workMessages: new BotWorkMessages(deps, core, parts),
    workPermissions: new BotWorkPermissions(deps, core, parts),
    workState: new BotWorkState(deps, core, parts),
    workspace: new BotWorkspace(deps, core, parts),
  }
  Object.assign(parts, built)
  // Upstream's own parts take some of what they use as they are built, so they follow, in order.
  parts.mainTurns = new MainTurns({
    isRunning: (sessionId) => deps.sessions.isSessionRunning(sessionId),
    changed: () => parts.runtime.saveRuntimeSoon(),
  })
  parts.chatViews = new BotChatViews()
  parts.onceGrants = new OnceGrants([parts.grants.temporaryGrants, parts.grants.temporarySshGrants])
  parts.webhookTraffic = new WebhookTraffic()
  parts.webhookSessions = new WebhookSessions(parts.webhooks.webhookSessionsHost())
  parts.workStall = new WorkStall({
    deps: deps,
    bots: core.bots,
    requests: core.requests,
    unattendedRounds: parts.reports.unattendedRounds,
    unattendedRoundsResetGen: parts.reports.unattendedRoundsResetGen,
    flushingReports: parts.reports.flushingReports,
    mainTurns: parts.mainTurns,
    disposed: () => core.disposed,
    workStalls: parts.clocks.workStalls,
    workStallSessionToRequest: parts.clocks.workStallSessionToRequest,
    workPermissions: parts.workPermissions.workPermissions,
    now: () => core.now(),
    isChatSessionActive: (bot, sessionId) => parts.chats.isChatSessionActive(bot, sessionId),
    unavailableChatReason: (bot, sessionId, error) =>
      parts.chats.unavailableChatReason(bot, sessionId, error),
    redirectedChatMeta: (bot, sourceSessionId, reason) =>
      parts.chats.redirectedChatMeta(bot, sourceSessionId, reason),
    rollbackUnattendedRound: (botId, resetGen) =>
      parts.chats.rollbackUnattendedRound(botId, resetGen),
    chatSessionOfRequest: (bot, request) => parts.chats.chatSessionOfRequest(bot, request),
    syncClock: (request) => parts.clocks.syncClock(request),
    clearWorkStallTimers: (monitor) => parts.clocks.clearWorkStallTimers(monitor),
    clearWorkStallMonitor: (requestId) => parts.clocks.clearWorkStallMonitor(requestId),
    outsideMark: (...args) => parts.levels.outsideMark(...args),
    isStoppingSession: (hostId, sessionId) => parts.stops.isStoppingSession(hostId, sessionId),
    finishRequest: (bot, request, prevStatus) =>
      parts.workState.finishRequest(bot, request, prevStatus),
    readWorkReply: (request) => parts.workState.readWorkReply(request),
    routineReportPolicyOf: (request) => parts.deliveries.routineReportPolicyOf(request),
    hasOpenChildWork: (request) => parts.handoffState.hasOpenChildWork(request),
  })
  parts.failures = new UnseenFailures({
    bots: core.bots,
    requests: core.requests,
    loadedAt: () => parts.handoffState.loadedAt,
    isBotInFront: (bot) => parts.front.isBotInFront(bot),
    isSessionInFront: (sessionId) => deps.sessions.isSessionInFront?.(sessionId) === true,
    persistRequests: () => parts.records.persistRequests(),
    emitRequest: (request) => parts.views.emitRequest(request),
    emitBotChanged: (bot) => parts.views.emitBotChanged(bot),
  })
  parts.chatCards = new ChatCards({
    deps: deps,
    loadedAt: () => parts.handoffState.loadedAt,
    save: () => void parts.records.persistRequests().catch(() => {}),
  })
  parts.deliveryActions = new DeliveryActions({
    deps: deps,
    bots: core.bots,
    requests: core.requests,
    pendingReports: parts.reports.pendingReports,
    disposed: () => core.disposed,
    pendingRework: parts.workState.pendingRework,
    wakeBoundaries: parts.workState.wakeBoundaries,
    deliveryCleaning: parts.deliveries.deliveryCleaning,
    finishingRequests: parts.deliveries.finishingRequests,
    reportingRequests: parts.deliveries.reportingRequests,
    autoArchivingWork: parts.deliveries.autoArchivingWork,
    cleanedUndeliveredWorktrees: parts.deliveries.cleanedUndeliveredWorktrees,
    deliveryCleanupFailures: parts.workState.deliveryCleanupFailures,
    goesOn: (request) => parts.inbound.goesOn(request),
    now: () => core.now(),
    load: () => parts.lifecycle.load(),
    refreshReleaseForRequest: (bot, request) =>
      parts.queries.refreshReleaseForRequest(bot, request),
    findLatestRequestForSession: (targetHostId, sessionId) =>
      parts.queries.findLatestRequestForSession(targetHostId, sessionId),
    emitBotChanged: (bot, options) => parts.views.emitBotChanged(bot, options),
    emitRequest: (request) => parts.views.emitRequest(request),
    persistRequests: () => parts.records.persistRequests(),
    callRemote: (call) => parts.targets.callRemote(call),
    isStoppingSession: (hostId, sessionId) => parts.stops.isStoppingSession(hostId, sessionId),
    sendToWorkSession: (requestId, text, options) =>
      parts.workMessages.sendToWorkSession(requestId, text, options),
    syncDeliveryCard: (bot, request) => parts.deliveries.syncDeliveryCard(bot, request),
    requestHasWorktree: (request) => parts.deliveries.requestHasWorktree(request),
    removeWorkWorktree: (request, why, options) =>
      parts.deliveries.removeWorkWorktree(request, why, options),
    recheckProjectDeliveries: (projectPath, targetHostId, excludeRequestId) =>
      parts.deliveries.recheckProjectDeliveries(projectPath, targetHostId, excludeRequestId),
    syncRemoteDelivery: (request) => parts.deliveries.syncRemoteDelivery(request),
    hasOpenChildWork: (request) => parts.handoffState.hasOpenChildWork(request),
    saveRuntimeSoon: () => parts.runtime.saveRuntimeSoon(),
  })
  parts.webhookCalls = new WebhookCallLog(core.storage.records, () =>
    parts.runtime.saveRuntimeSoon(),
  )
  parts.targetsUnit = new TargetsUnit({
    deps: deps,
    storage: core.storage,
    bots: core.bots,
    requests: core.requests,
    temporaryGrants: parts.grants.temporaryGrants,
    loaded: () => core.loaded,
    disposed: () => core.disposed,
    activeRequestStarts: parts.waits.activeRequestStarts,
    now: () => core.now(),
    load: () => parts.lifecycle.load(),
    writeBot: (botId, write) => parts.records.writeBot(botId, write),
    openChatSessions: (bot) => parts.chats.openChatSessions(bot),
    emitBotChanged: (bot, options) => parts.views.emitBotChanged(bot, options),
    temporaryGrantKey: (botId, sessionId) => parts.grants.temporaryGrantKey(botId, sessionId),
    getTemporaryGrants: (botId, sessionId) => parts.grants.getTemporaryGrants(botId, sessionId),
    callRemote: (call) => parts.targets.callRemote(call),
    startWaitingFor: (hostId) => parts.waits.startWaitingFor(hostId),
  })
  parts.avatarPacks = new AvatarPackStore(deps.userDataPath)
  parts.workLevels = new WorkLevels({
    deps: deps,
    bots: core.bots,
    requests: core.requests,
    handoffs: parts.handoffState.handoffs,
    targets: parts.targetsUnit,
    channels: core.channels,
    handoffServing: (requestId) => parts.handoffState.handoffServing(requestId),
    outsideChatOf: (bot, sessionId) => parts.levels.outsideChatOf(bot, sessionId),
    isRequestFromOutside: (request) => parts.queue.isRequestFromOutside(request),
    assertReadHeld: (request) => parts.restarts.assertReadHeld(request),
    findLatestRequestForSession: (hostId, sessionId) =>
      parts.queries.findLatestRequestForSession(hostId, sessionId),
    requestTemporaryGrants: (bot, request) => parts.dispatch.requestTemporaryGrants(bot, request),
    setWebhookWorkLevel: (request, level) => parts.webhooks.setWebhookWorkLevel(request, level),
    capRequestLevel: (bot, request, target, temporary) =>
      parts.dispatch.capRequestLevel(bot, request, target, temporary),
  })
  parts.channelReplies.channelReplies = new ChannelReplies(parts.inbound.channelRepliesHost())
  const inboundHost = parts.inbound.channelInboundHost()
  parts.channelInbound = new ChannelInbound(inboundHost)
  parts.routineResults = new RoutineResults({
    ...inboundHost,
    channels: core.channels,
    inbound: parts.channelInbound,
    load: () => parts.lifecycle.load(),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
  })
  parts.pages = new BotPages({
    load: () => parts.lifecycle.load(),
    bots: core.bots,
    requests: core.requests,
    chatViews: parts.chatViews,
    webhookCalls: parts.webhookCalls,
    channels: core.channels,
    records: core.storage.records,
  })
  parts.groups = new BotGroups({
    userDataPath: deps.userDataPath,
    log: deps.log,
    load: () => parts.lifecycle.load(),
    hasBot: (botId) => core.bots.has(botId),
    changed: (state) => deps.emit({ type: 'bot.groupsChanged', state }),
  })
  parts.moves = new BotMoves({
    deps: deps,
    storage: core.storage,
    channels: core.channels,
    bots: core.bots,
    roles: core.roles,
    requests: core.requests,
    targets: parts.targetsUnit,
    now: () => core.now(),
    load: () => parts.lifecycle.load(),
    writeBot: (botId, write) => parts.records.writeBot(botId, write),
    refreshRole: (botId, options) => parts.records.refreshRole(botId, options),
    openChatSessions: (bot) => parts.chats.openChatSessions(bot),
    emitBotChanged: (bot, options) => parts.views.emitBotChanged(bot, options),
    persistRequests: () => parts.records.persistRequests(),
    persistBot: (botId) => parts.records.persistBot(botId),
    syncChatArchived: (sessionId) => parts.chats.syncChatArchivedFromSession(sessionId),
    groups: parts.groups,
    removeBotRecord: (botId, mode) => parts.removal.removeBotRecord(botId, mode),
    callRemote: (call) => parts.targets.callRemote(call),
  })
  parts.routineRuns = new BotRoutineRuns({
    deps: deps,
    storage: core.storage,
    channels: core.channels,
    bots: core.bots,
    requests: core.requests,
    targets: parts.targetsUnit,
    now: () => core.now(),
    globalSettings: () => core.globalSettings(),
    load: () => parts.lifecycle.load(),
    isBotInFront: (bot) => parts.front.isBotInFront(bot),
    refreshRole: (botId, options) => parts.records.refreshRole(botId, options),
    setBotUnread: (botId, unread, options) => parts.front.setBotUnread(botId, unread, options),
    recordBotWork: (botId, at) => parts.queries.recordBotWork(botId, at),
    todayCount: (botId, now) => parts.views.todayCount(botId, now),
    emitBotChanged: (bot, options) => parts.views.emitBotChanged(bot, options),
    emitRequest: (request) => parts.views.emitRequest(request),
    persistRequests: () => parts.records.persistRequests(),
    scheduleDrainForBots: (botIds) => parts.queue.scheduleDrainForBots(botIds),
    syncMainDispatchCard: (bot, request) => parts.deliveries.syncMainDispatchCard(bot, request),
  })
  return { core, parts }
}
