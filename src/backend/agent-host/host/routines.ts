// The routines, the timers agents set, and the tools of Kettu's MCP service for them.

import { isBuiltinToolDisabled } from '@shared/kettu-builtin'
import { writeLog } from '@shared/log/process-log'
import { AgentTimers, agentTimersFile } from '../agent-timers/manager'
import { SET_TIMER } from '../agent-timers/tools'
import { t } from '../i18n'
import { RoutinesManager } from '../routines/manager'
import { ROUTINE_WAIT_MS, RoutineTools } from '../routines/tools'
import { routinesFile } from '../storage'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { fromDevice } from './helpers'
import { routineBots } from './routine-bots'

export class HostRoutines {
  /** The saved routines and the lifecycle of their runs. */
  private _routines!: RoutinesManager
  private _routineTools!: RoutineTools
  /** Timers agents set to be woken in their own sessions. */
  private _agentTimers!: AgentTimers

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'agents'
      | 'artifacts'
      | 'bots'
      | 'cards'
      | 'clients'
      | 'externalMcp'
      | 'lifecycle'
      | 'lightTasks'
      | 'notices'
      | 'providers'
    >,
  ) {}

  get routines(): RoutinesManager {
    return this._routines
  }

  get routineTools(): RoutineTools {
    return this._routineTools
  }

  get agentTimers(): AgentTimers {
    return this._agentTimers
  }

  /** Builds `agentTimers`. */
  buildTimers(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._agentTimers = new AgentTimers({
      file: agentTimersFile(options.userDataPath, log),
      open: (sessionId) => this.core.sessions.takesTimers(sessionId),
      allowed: (sessionId) => {
        const { off, ...filter } = this.core.settings.mcp.kettu
        return (
          !off.includes(this.core.sessions.summary(sessionId).agentId) &&
          !isBuiltinToolDisabled(filter, 'sessions', SET_TIMER)
        )
      },
      wake: (sessionId, text, due) => this.core.sessions.wakeByTimer(sessionId, text, due),
      dropped: (sessionId, timers, reason) =>
        this.core.sessions.noteDroppedTimers(
          sessionId,
          t(`notice.timerDropped.${reason}`, { count: timers.length }),
          timers.map((timer) => timer.note).join('\n'),
        ),
      changed: (sessionId, timers) =>
        this.core.hub.broadcast({ type: 'timers.changed', sessionId, timers }),
      log,
    })
  }

  /** Builds `routineTools`. */
  buildTools(): void {
    this._routineTools = new RoutineTools({
      list: () => this._routines.list(),
      create: (draft, by) => this.routines.create(draft, by),
      update: (routineId, changes, by) => this.routines.update(routineId, changes, by),
      delete: (routineId) => this._routines.delete(routineId),
      runNow: (routineId, by) => this.routines.runNow(routineId, by),
      holdOf: (sessionId) => this.core.sessions.routineHold(sessionId),
      agents: () => this.core.agents.statuses(),
      agentOptions: (agentId) => this.parts.lightTasks.toolAgentOptions(agentId),
      hasRawOptions: (agentId) => this.parts.agents.agentOptions.withConfig(agentId) !== null,
      optionsStale: (agentId) =>
        this.parts.providers.agentProviders?.isOfficialDisabled(agentId)
          ? Promise.resolve(false)
          : this.core.agents.hasStaleConfigOptions(agentId),
      readOptions: (agentId) =>
        this.parts.providers.agentProviders?.isOfficialDisabled(agentId)
          ? Promise.resolve()
          : this.core.agents.readFirstOptions(agentId),
      sessionAgent: (sessionId) => this.parts.externalMcp.callerAgent(sessionId),
      sessionProject: (sessionId) => {
        const projectPath = this.core.sessions.sessionProject(sessionId)
        return projectPath === null ? null : (this.core.projects.find(projectPath)?.path ?? null)
      },
      sessionBot: (sessionId) => {
        const botId =
          this.parts.bots.bots.botIdOfChat(sessionId) ??
          this.parts.bots.bots.botIdOfMainSession(sessionId)
        if (!botId) return null
        return this.core.sessions.isExternalBotSession(sessionId) ? null : botId
      },
      listBots: async () =>
        (await this.parts.bots.bots.list()).bots.map((bot) => ({
          id: bot.id,
          handle: bot.handle,
          name: bot.name,
          agentId: bot.agentId,
          model: bot.model,
          effort: bot.effort,
        })),
      botRoutineGrantLevel: (botId, projectPath) =>
        this.parts.bots.bots.routineGrantLevel(botId, projectPath),
      canSeeBot: (sessionId, botId) => this.parts.bots.bots.canSeeBot(sessionId, botId),
      project: async (value) => {
        const found = this.core.projects.find(value)
        if (found) return found.path
        const canonical = await this.core.projects.resolveDirectory(value).catch(() => null)
        return canonical === null ? null : (this.core.projects.find(canonical)?.path ?? null)
      },
      folder: (value) => this.core.projects.resolveDirectory(value).catch(() => null),
      ask: (sessionId, ask) => this.core.sessions.routineAsked(sessionId, ask, ROUTINE_WAIT_MS),
      settle: (sessionId, entryId, outcome) =>
        this.core.sessions.routineSettled(sessionId, entryId, outcome),
      directApply: (sessionId) => this.core.sessions.directConfigAccess(sessionId),
      sessionRank: (sessionId) => this.core.sessions.sessionPermissionRank(sessionId),
      gate: (sessionId, action) => this.core.sessions.gate(sessionId, action),
      recordApplied: (sessionId, ask, outcome) =>
        this.core.sessions.routineApplied(sessionId, ask, outcome),
    })
  }

  /** Builds `routines`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._routines = new RoutinesManager({
      runsHeld: () => this.parts.bots.runsHeld(),
      userDataPath: options.userDataPath,
      file: routinesFile(options.userDataPath, log),
      threads: this.parts.artifacts.threads,
      sessions: {
        createRun: async (params) => {
          if (params.worktree || params.bot) await this.core.env.ready()
          return this.core.sessions.createRun(params)
        },
        cancel: (sessionId) => this.core.sessions.cancel(sessionId),
        delete: (sessionId) => this.core.sessions.delete(sessionId),
        has: (sessionId) => this.core.sessions.has(sessionId),
        runHold: (sessionId) => this.core.sessions.runRetention.hold(sessionId),
        settledRunHold: (sessionId) => this.core.sessions.runRetention.settledHold(sessionId),
        isUnreadable: (sessionId) => this.core.sessions.isUnreadable(sessionId),
        summary: (sessionId) =>
          this.core.sessions.has(sessionId) ? this.core.sessions.summary(sessionId) : null,
      },
      agents: {
        limits: (agentId) => this.core.agents.limitsOf(agentId),
        modelOption: (agentId) =>
          this.parts.lightTasks
            .toolAgentOptions(agentId)
            ?.config.find((option) => option.category === 'model'),
        readLimits: (agentId) => this.core.agents.refreshLimits(agentId),
        name: (agentId) => this.core.agents.name(agentId),
        isOfficialDisabled: (agentId) =>
          this.parts.providers.agentProviders?.isOfficialDisabled(agentId) ?? false,
        added: () => this.core.settings.addedAgents,
      },
      bots: routineBots(() => this.parts.bots.bots),
      log,
      platform,
      resolveProject: (value) => this.core.projects.resolveDirectory(value),
      timings: options.routineTimings,
      ...(options.routineClock ? { clock: options.routineClock } : {}),
      limitView: () => this.core.settings.usage.limits ?? 'used',
      events: {
        changed: (routine) => {
          this.core.broadcast({ type: 'routine.changed', routine })
          this.core.sessions.refreshRoutineTitles(routine.id)
        },
        removed: (routineId) => {
          this.core.broadcast({ type: 'routine.removed', routineId })
          this.core.sessions.refreshRoutineTitles(routineId)
        },
        run: (run) => this.core.broadcast({ type: 'routine.run', run }),
        working: (working) => options.send({ type: 'host:routines-working', working }),
        attention: (kind, sessionId, title, body, full) => {
          const front = this.parts.clients.front(sessionId)
          this.parts.notices.attend(
            { type: 'host:attention', sessionId, kind, title, body, front },
            null,
            full,
          )
        },
        paused: (agentId, title, body) =>
          this.parts.notices.attend({
            type: 'host:attention',
            kind: 'routine-paused',
            agentId,
            title,
            body,
          }),
      },
    })
    this.core.routineHooks.current = this._routines.hooks
  }

  /** The computer slept or woke, so the routines' timer starts over from the wall clock. */
  power(state: 'suspend' | 'resume'): void {
    // While runs are held the schedule stays stopped, and goes on once they are released.
    if (state === 'suspend' || !this.parts.lifecycle.folderChange.held) this.routines.power(state)
    if (state === 'resume') this.parts.cards.reminders.store.woke()
    if (state === 'resume') this.agentTimers.resumed()
    void this.parts.bots.bots.power(state).catch((error: unknown) => {
      writeLog('warn', 'bots', `Could not settle Bot work after ${state}: ${String(error)}`)
    })
  }

  handlers(): HandlersOf<`routines.${string}` | `timers.${string}`> {
    const { routines } = this
    return {
      'routines.list': () => routines.list(),
      'routines.create': (draft) => routines.create(draft),
      'routines.update': ({ routineId, changes }) => routines.update(routineId, changes),
      'routines.delete': ({ routineId }) => routines.delete(routineId),
      'routines.runNow': ({ routineId }) => routines.runNow(routineId),
      'routines.answerChange': ({ sessionId, entryId, decision }, { device }) =>
        this.core.sessions.answerRoutine(sessionId, entryId, decision, fromDevice(device)),
      'routines.cancelRun': ({ runId }) => routines.cancelRun(runId),
      'routines.runs': ({ routineId, before }) => routines.runsOf(routineId, before),
      'routines.markSeen': ({ routineId }) => routines.markSeen(routineId),
      'timers.list': ({ sessionId }) => this._agentTimers.list(sessionId),
      'timers.cancel': ({ sessionId, id }) => ({
        cancelled: this._agentTimers.cancel(sessionId, id),
      }),
      'routines.deliveryTargets': async ({ botId }) => ({
        targets: await this.parts.bots.bots.routineResults.choices(botId),
      }),
      'routines.setDelivery': async ({ routineId, to }) =>
        this.routines.setDelivery(
          routineId,
          to && (await this.parts.bots.bots.routineResults.pick(to)),
        ),
      'routines.countRemoved': (params) => this.routines.countRemoved(params),
    }
  }
}
