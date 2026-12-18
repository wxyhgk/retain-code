// The parts the Bot manager is made of, each owning the state of one topic. A part names the others
// it uses in its constructor and reaches what they all share through `BotCore`.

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
import type { BotManagerDeps } from './deps'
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

export interface BotParts {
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
  const parts = {} as BotParts
  const core = new BotCore(deps, parts)
  const built: BotParts = {
    approvals: new BotApprovals(deps, core, parts),
    archive: new BotArchive(deps, core, parts),
    channelReplies: new BotChannelReplies(deps, core, parts),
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
    routines: new BotRoutines(deps, core, parts),
    runtime: new BotRuntime(deps, core, parts),
    sessionEvents: new BotSessionEvents(deps, core, parts),
    siblings: new BotSiblingChats(deps, core, parts),
    stops: new BotStops(deps, core, parts),
    targetAccess: new BotTargetAccess(deps, core, parts),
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
  return { core, parts }
}
