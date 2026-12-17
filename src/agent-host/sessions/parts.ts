// The parts the session manager is made of, each owning the state of one topic. A part names the
// others it uses in its constructor and reaches what they all share through `SessionCore`.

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
import type { Live } from './live'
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
import { workDir } from './records'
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
import { SessionViewers } from './viewers'
import { SessionWaits } from './waits'
import { SessionWorktrees } from './worktrees'

export interface SessionParts {
  readonly activity: SessionActivityState
  readonly artifacts: SessionCards
  readonly asks: SessionAsks
  readonly attach: SessionAttach
  readonly botAccess: SessionBotAccess
  readonly botContext: BotContext
  readonly botCopies: BotCopies
  readonly botEntries: BotEntries
  readonly botSessions: BotSessions
  readonly cancel: SessionCancel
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
  readonly restoreConfig: SessionRestoreConfig
  readonly rewind: SessionRewind
  readonly runs: SessionReports
  readonly sideChat: SessionSideQuestions
  readonly ssh: SessionSshCards
  readonly startOptions: SessionStartOptions
  readonly startTool: SessionStartTool
  readonly stop: SessionStop
  readonly subagents: SessionSubagents
  readonly suggestions: SessionSuggestions
  readonly summaries: SessionSummaries
  readonly switching: SessionSwitching
  readonly titles: SessionTitles<Live>
  readonly toolSessions: ToolSessions
  readonly turns: SessionTurns
  readonly viewers: SessionViewers
  readonly waits: SessionWaits
  readonly worktrees: SessionWorktrees
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createSessionParts(deps: SessionManagerDeps): {
  core: SessionCore
  parts: SessionParts
} {
  const parts = {} as SessionParts
  const core = new SessionCore(deps, parts)
  const built: SessionParts = {
    activity: new SessionActivityState(deps, core, parts),
    artifacts: new SessionCards(deps, core, parts),
    asks: new SessionAsks(deps, core, parts),
    attach: new SessionAttach(deps, core, parts),
    botAccess: new SessionBotAccess(deps, core, parts),
    botContext: new BotContext(deps),
    botCopies: new BotCopies(deps, core, parts),
    botEntries: new BotEntries(deps, core, parts),
    botSessions: new BotSessions(deps, core, parts),
    cancel: new SessionCancel(deps, core, parts),
    checkpoints: new SessionCheckpoints(deps, core, parts),
    compact: new SessionCompact(deps, core, parts),
    computer: new SessionComputerUse(deps, core, parts),
    config: new SessionConfig(deps, core, parts),
    connection: new SessionConnection(deps, core, parts),
    context: new SessionContext(deps, core, parts),
    create: new SessionCreate(deps, core, parts),
    decisions: new SessionDecisions(deps, core, parts),
    effects: new SessionEffects(deps, core, parts),
    failures: new SessionFailures(deps, core, parts),
    fork: new SessionFork(deps, core, parts),
    imports: new SessionImport(deps, core, parts),
    interSession: new InterSessionMessages(deps, core, parts),
    lightTasks: new SessionLightTasks(deps, core, parts),
    limits: new SessionLimits(deps, core, parts),
    modelFallback: new SessionModelFallback(deps, core, parts),
    models: new SessionModels(deps, core, parts),
    pages: new SessionPages(deps, core, parts),
    permissions: new SessionPermissions(deps, core, parts),
    plans: new SessionPlans(deps, core, parts),
    prepared: new PreparedSessions(deps, core, parts),
    projectConfig: new SessionProjectConfig(deps, core, parts),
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
    restoreConfig: new SessionRestoreConfig(deps, core, parts),
    rewind: new SessionRewind(deps, core, parts),
    runs: new SessionReports(deps, core, parts),
    sideChat: new SessionSideQuestions(deps, core, parts),
    ssh: new SessionSshCards(deps, core, parts),
    startOptions: new SessionStartOptions(deps, core, parts),
    startTool: new SessionStartTool(deps, core, parts),
    stop: new SessionStop(deps, core, parts),
    subagents: new SessionSubagents(deps, core, parts),
    suggestions: new SessionSuggestions(deps, core, parts),
    summaries: new SessionSummaries(deps, core, parts),
    switching: new SessionSwitching(deps, core, parts),
    titles: new SessionTitles<Live>(deps, {
      now: () => core.now(),
      stopped: () => core.stopped,
      listedTitleRetryMs: () => core.timings.listedTitleRetryMs,
      live: (id) => core.live.get(id),
      record: (id) => core.records.get(id),
      recordOf: (id) => core.recordOf(id),
      title: (id) => core.title(id),
      isArchived: (record) => core.isArchived(record),
      workDir,
      titleEntries: (record, live) => parts.lightTasks.titleEntries(record, live),
      runLightTask: (task) => parts.lightTasks.runLightTask(task),
      update: (live, changes) => core.update(live, changes),
      persist: (live) => core.persist(live),
      touch: (id) => core.touch(id),
      saveRecord: (id) => core.saveRecord(id),
      saveIndex: (id) => core.saveIndex(id),
      writeIndexNow: () => core.writeIndexNow(),
      stepRenamed: (id, title) => deps.task?.current?.stepRenamed?.(id, title),
    }),
    toolSessions: new ToolSessions(deps, core, parts),
    turns: new SessionTurns(deps, core, parts),
    viewers: new SessionViewers(deps, core, parts),
    waits: new SessionWaits(deps, core, parts),
    worktrees: new SessionWorktrees(deps, core, parts),
  }
  Object.assign(parts, built)
  return { core, parts }
}
