// The `kettu` MCP server, through which the sessions' agents reach the artifacts and every tool
// group.

import { SURFACE_ACCESS_WAIT_MS } from '@shared/control'
import { DEVICE_ACCESS_WAIT_MS } from '@shared/device-agent'
import { isExternalStarter } from '@shared/external-mcp'
import { DEFAULT_SETTINGS, piPermissionModesEnabled } from '@shared/settings'
import { startModeIn } from '../agent-config/agent-options'
import { TimerTools } from '../agent-timers/tools'
import { PluginTemplates } from '../artifacts/plugin-templates'
import { ArtifactService } from '../artifacts/service'
import { t } from '../i18n'
import { AppTools } from '../mini-apps/tools'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'
import { samePath } from '../../../common/node/paths'
import { saveForAgent } from '../workflow/agent-approval'
import { authorOfCaller, pluginOfCaller } from '@shared/plugin-caller'
import { stopSessionTree } from '../sessions/remote-cascade'
import { agentLimitWindows } from '../plugin-runtime/usage-api'
import { HANDOFF_TO_BOT } from '../bots/tools'

/** Whether the user referenced a surface in a message to `sessionId`, or to New session's. */

export class HostService {
  /** The `kettu` MCP server, through which the sessions' agents reach the artifacts. */
  private _artifactService!: ArtifactService
  /** Validated artifact templates provided by enabled plugins. */
  private _pluginTemplates!: PluginTemplates

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'agents'
      | 'artifacts'
      | 'bots'
      | 'browser'
      | 'cards'
      | 'computer'
      | 'control'
      | 'externalMcp'
      | 'fileAccess'
      | 'lightTasks'
      | 'market'
      | 'mcpLibrary'
      | 'mcpRouter'
      | 'memory'
      | 'plugins'
      | 'providers'
      | 'remote'
      | 'routines'
      | 'settings'
      | 'ssh'
      | 'stores'
      | 'surfaces'
      | 'workflows'
    >,
  ) {}

  get artifactService(): ArtifactService {
    return this._artifactService
  }

  get pluginTemplates(): PluginTemplates {
    return this._pluginTemplates
  }

  /** Builds `artifactService` and `pluginTemplates`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._artifactService = new ArtifactService({
      platform,
      workflow: {
        library: this.parts.workflows.workflowLibrary,
        marketplace: this.parts.market.marketCommunity,
        platform,
        report: (sessionId, input, options) =>
          this.parts.workflows.tasks.report(sessionId, input, options),
        pick: (sessionId, picks) => this.parts.workflows.tasks.pick(sessionId, picks),
        suggestions: {
          suggest: (sessionId, input) =>
            this.parts.workflows.workflowSuggestions.suggest(sessionId, input),
          draft: (sessionId, text) =>
            this.parts.workflows.workflowSuggestions.draft(sessionId, text),
          keep: (sessionId, text) => this.parts.workflows.workflowSuggestions.keep(sessionId, text),
          revoke: (id, by, options) =>
            this.parts.workflows.workflowSuggestions.revoke(id, by, options),
          revokeSession: (sessionId, by, reason) =>
            this.parts.workflows.workflowSuggestions.revokeSession(sessionId, by, reason),
          inspectDraft: (sessionId, draftId, options) =>
            this.parts.workflows.workflowSuggestions.inspectDraft(sessionId, draftId, options),
        },
        tasks: {
          list: () => this.parts.workflows.tasks.list(),
          get: (taskId) => this.parts.workflows.tasks.get(taskId),
          canAccess: (caller, task) => {
            if (caller.external) return false
            const callerBotId =
              this.parts.bots.bots.botIdOfMainSession(caller.sessionId) ??
              this.core.sessions.botIdOfSession(caller.sessionId)
            if (callerBotId) {
              if (task.from?.sessionId) {
                const taskBotId =
                  this.parts.bots.bots.botIdOfMainSession(task.from.sessionId) ??
                  this.core.sessions.botIdOfSession(task.from.sessionId)
                if (taskBotId === callerBotId) return true
                if (taskBotId !== null) return false
              }
              if (caller.project !== '' && samePath(task.projectPath, caller.project, platform)) {
                return true
              }
              return (
                this.parts.bots.bots.userSessionLevel(
                  callerBotId,
                  caller.sessionId,
                  this.core.sessions.botRefOf(caller.sessionId),
                  { hostId: null, projectPath: task.projectPath, platform },
                ) !== null
              )
            }
            if (task.from?.sessionId === caller.sessionId) return true
            return caller.project !== '' && samePath(task.projectPath, caller.project, platform)
          },
        },
        isStep: (sessionId) =>
          (this.parts.workflows.tasks?.refOf(sessionId) ?? null) !== null ||
          this.core.sessions.isTaskStepSession(sessionId),
        agentOf: (sessionId) => this.parts.externalMcp.callerAgent(sessionId),
        approvesWorkflows: (sessionId) =>
          this.core.sessions.gatePasses(sessionId, 'workflow.approve'),
        saveApproved: async (sessionId, text) => {
          const agentId = this.parts.externalMcp.callerAgent(sessionId)
          if (!agentId) return null
          return saveForAgent(
            {
              library: this.parts.workflows.workflowLibrary,
              record: (id, approved) => this.core.sessions.workflowApproved(id, approved),
            },
            { sessionId: authorOfCaller(sessionId), direct: true },
            text,
            agentId,
          )
        },
        enabled: () => this.core.settings.workflow.enabled !== false,
      },
      workflowCalled: (sessionId, name, result) =>
        this.core.sessions.workflowToolCalled(sessionId, name, result),
      data: this.parts.artifacts.artifactData,
      store: this.parts.artifacts.artifacts,
      writers: this.parts.artifacts.artifactWriters,
      types: this.parts.artifacts.artifactTypes,
      templates: (this._pluginTemplates = new PluginTemplates({
        resources: () => this.parts.plugins.plugins.resources('templates'),
        log,
      })),
      sessionTitle: (sessionId) => this.core.sessions.title(sessionId),
      pluginTitle: (pluginId) => this.parts.plugins.plugins.titleOf(pluginId),
      runningTurn: (sessionId) => this.core.sessions.runningTurn(sessionId),
      documentCreated: async (id) => {
        if (!this.core.settings.documentProjectFiles) return null
        try {
          return await this.parts.artifacts.artifactProjectFiles.saveNew(id)
        } catch (error) {
          log('warn', `Could not save ${id} into its project: ${(error as Error).message}`)
          return null
        }
      },
      sessionOf: (process, id) => this.core.sessions.sessionOf(process, id),
      subagentCall: (process, id) => this.core.sessions.isSubagentCall(process, id),
      plan: { set: (sessionId, items) => this.core.sessions.planSet(sessionId, items) },
      suggest: {
        note: (sessionId, message) => this.core.sessions.noteSuggestion(sessionId, message),
      },
      report: { add: (sessionId, draft) => this.core.sessions.reportDrafted(sessionId, draft) },
      memory: {
        service: this.parts.memory.memory,
        projectOf: (caller) => this.core.projects.find(caller.project)?.path ?? null,
        botOf: (caller) =>
          this.parts.bots.bots.botIdOfMainSession(caller.sessionId) ??
          this.parts.bots.bots.botIdOfChat(caller.sessionId) ??
          this.core.sessions.botIdOfSession(caller.sessionId),
        requiresConfirmation: ({ sessionId }) => {
          if (this.core.sessions.isSessionFullAccess(sessionId)) return false
          if (!this.core.sessions.isExternalBotSession(sessionId)) return false
          // A turn the owner typed there still asks: the session holds someone else's text.
          if (this.core.sessions.turnOrigin(sessionId) === 'owner') return true
          return (this.parts.bots.bots.outsideLevelOf(sessionId) ?? 'read') === 'read'
        },
        directGlobal: (caller) => {
          const gate = this.core.sessions.gate(caller.sessionId, 'memory.global')
          return (
            gate === 'allow' ||
            (gate === 'default' && this.core.sessions.directConfigAccess(caller.sessionId))
          )
        },
        written: (sessionId, write) => {
          const { action, title, undo } = write
          const plugin = pluginOfCaller(sessionId)
          if (plugin === null) this.core.sessions.memoryWritten(sessionId, write)
          else if (action === 'forget' && undo !== null) {
            const name = this.parts.plugins.plugins.titleOf(plugin) ?? plugin
            this.core.hub.broadcast({ type: 'memory.forgotten', plugin: name, title, undo })
          }
        },
        proposed: (sessionId, proposal) =>
          this.core.sessions.memoryProposed(sessionId, proposal, (entryId) => {
            if (proposal.layer !== 'bot') return
            this.parts.bots.bots.noteMemoryProposal(sessionId, entryId, {
              title: proposal.draft?.title ?? proposal.title,
              description: proposal.draft?.description ?? '',
            })
          }),
        agentOf: (sessionId) => this.core.sessions.sessionAgent(sessionId),
      },
      wrote: (sessionId, write) => this.core.sessions.artifactWritten(sessionId, write),
      browserCall: (request, caller) => this.parts.browser.browserCall(request, caller),
      browserAccess: {
        fullAccess: (sessionId) =>
          isExternalStarter(sessionId)
            ? false
            : this.core.sessions.surfaceAccessOf(sessionId).fullAccess ||
              this.core.sessions.relaxedSurfaceAccess(sessionId),
        uploadDirect: (sessionId) =>
          !isExternalStarter(sessionId) &&
          this.core.sessions.gatePasses(sessionId, 'browser.upload'),
        ask: (sessionId, tab) =>
          this.core.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'browser', id: tab.id, name: tab.title },
            { readOnly: false },
            SURFACE_ACCESS_WAIT_MS,
          ),
        askTarget: (sessionId, target) =>
          this.core.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'browser', id: target.id, name: target.name },
            { readOnly: false, browserTarget: true },
            SURFACE_ACCESS_WAIT_MS,
          ),
        askUpload: (sessionId, upload) =>
          this.core.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'browser', id: upload.id, name: upload.site },
            {
              readOnly: false,
              browserUpload: {
                url: upload.url,
                files: upload.files.map((file) => ({
                  path: file.path,
                  name: file.name,
                  size: file.size,
                })),
              },
            },
            SURFACE_ACCESS_WAIT_MS,
          ),
        used: (sessionId, title) => this.core.sessions.surfaceUsed(sessionId, 'browser', title),
        shared: (sessionId, tabId) => this.parts.surfaces.tabSharedWith(tabId, sessionId),
      },
      browserSession: (sessionId) => this.core.sessions.browserSession(sessionId),
      devices: {
        call: (call) => this.parts.surfaces.deviceCall(call),
        agentName: (sessionId) =>
          isExternalStarter(sessionId) ? 'External MCP' : this.core.sessions.agentName(sessionId),
        ask: (sessionId, deviceId, deviceName) =>
          this.core.sessions.deviceAccessAsked(
            sessionId,
            deviceId,
            deviceName,
            DEVICE_ACCESS_WAIT_MS,
          ),
        alwaysAllowed: (deviceId) => this.parts.stores.deviceAccess.has(deviceId),
        fullAccess: (sessionId) =>
          isExternalStarter(sessionId)
            ? false
            : this.core.sessions.surfaceAccessOf(sessionId).fullAccess ||
              this.core.sessions.relaxedSurfaceAccess(sessionId),
        physicalDirect: (sessionId) =>
          !isExternalStarter(sessionId) &&
          this.core.sessions.gatePasses(sessionId, 'device.physical'),
        used: (sessionId, name) => this.core.sessions.surfaceUsed(sessionId, 'device', name),
        shared: (sessionId, deviceId) => this.parts.surfaces.deviceSharedWith(deviceId, sessionId),
        allowAlways: (deviceId) => this.parts.stores.deviceAccess.add(deviceId),
        found: () => this.core.devicesFound !== false,
        inspectHolder: (sessionId) => this.parts.surfaces.inspectDeviceLeaseHolder(sessionId),
      },
      terminals: {
        call: (call) => this.parts.surfaces.terminalCall(call),
        agentOf: (sessionId) => this.parts.externalMcp.callerAgent(sessionId),
        accessOf: (sessionId) => {
          if (isExternalStarter(sessionId)) return { planning: false, fullAccess: false }
          const access = this.core.sessions.surfaceAccessOf(sessionId)
          if (!access.planning && this.core.sessions.relaxedSurfaceAccess(sessionId)) {
            return { planning: false, fullAccess: true }
          }
          return access
        },
        ask: (sessionId, terminal, ask) =>
          this.core.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'terminal', id: terminal.id, name: terminal.name ?? terminal.title },
            ask,
            SURFACE_ACCESS_WAIT_MS,
          ),
        used: (sessionId, terminal) =>
          this.core.sessions.surfaceUsed(sessionId, 'terminal', terminal.name ?? terminal.title),
        shared: (sessionId, terminalId) =>
          this.parts.surfaces.terminalSharedWith(terminalId, sessionId),
        passwords: () => this.core.settings.agentPasswords,
      },
      sessionProject: (sessionId) => this.core.sessions.sessionProject(sessionId),
      sessionFolder: (sessionId) => this.core.sessions.sessionFolder(sessionId),
      ...(this.parts.computer.computer ? { computer: this.parts.computer.computerRouter } : {}),
      market: this.parts.market.marketTools,
      extensions: this.parts.mcpLibrary.extensionTools,
      settings: this.parts.settings.settingsTools,
      control: this.parts.control.controlTree,
      apps: new AppTools(this.parts.control.miniApps),
      routines: this.parts.routines.routineTools,
      mcp: this.parts.mcpLibrary.mcpTools,
      bots: this.parts.bots.botTools,
      genui: this.parts.cards.genuiTools,
      decision: this.parts.cards.decisionTools,
      inbox: this.parts.cards.inboxTools,
      timers: new TimerTools({
        timers: this.parts.routines.agentTimers,
        mayWake: (sessionId) => this.core.sessions.takesTimers(sessionId),
      }),
      fileAccess: this.parts.fileAccess.fileAccessTools,
      ssh: this.parts.ssh.sshTools,
      plugins: this.parts.plugins.pluginTools,
      skills: {
        of: (sessionId) => {
          if (isExternalStarter(sessionId)) return this.parts.market.marketSkills.externalSkills()
          const agentId = this.core.sessions.sessionAgent(sessionId)
          if (!agentId) return null
          const task = this.core.sessions.sessionTask(sessionId)
          const step = task ? (this.parts.workflows.tasks.toolsOf(task)?.skills ?? []) : []
          const added = this.core.sessions.sessionCommandTools(sessionId)?.skills ?? []
          return this.parts.market.marketSkills.sessionSkills(agentId, [...step, ...added])
        },
        onRead: (skillName) => {
          void this.parts.market.skillUsage.recordUsedByName(
            [skillName],
            this.core.settings.marketplace.skills,
          )
        },
      },
      router: this.parts.mcpRouter.mcpRouter,
      terminal: {
        key: () => this.parts.externalMcp.terminalKey,
        caller: (agent, cwd) => this.parts.mcpLibrary.terminalCaller(agent, cwd),
      },
      external: {
        resolveContext: (rawDir) => this.parts.externalMcp.resolveExternalMcpContext(rawDir),
        onDisconnect: (connId) => this.parts.externalMcp.releaseExternalMcpResources(connId),
      },
      libraryServer: (serverId) =>
        this.core.settings.marketplace.mcp.find((server) => server.id === serverId) ?? null,
      builtinFilter: () => this.core.settings.mcp.kettu,
      disabledBuiltinSkills: () => this.core.settings.marketplace.disabledBuiltinSkills,
      cliAgents: {
        permissionCount: (sessionId) => this.core.sessions.permissionCount(sessionId),
        pendingCount: (sessionId) => this.core.sessions.pendingInterSessionOf(sessionId).length,
        subscribeSessionEvents: (listener) => {
          this.parts.externalMcp.cliSessionListeners.add(listener)
          const unsubscribeRemote = this.parts.remote.dispatcher.subscribeSessionEvents(listener)
          return () => {
            this.parts.externalMcp.cliSessionListeners.delete(listener)
            unsubscribeRemote()
          }
        },
      },
      sessions: {
        info: (sessionId) => this.core.sessions.sessionInfo(sessionId),
        list: (projectPath) => this.core.sessions.toolSessions(projectPath),
        listAll: () => this.core.sessions.allToolSessions(),
        lastReply: (sessionId) => this.core.sessions.lastReply(sessionId),
        rename: (sessionId, title, options) => {
          this.core.sessions.renameByAgent(sessionId, title, options)
          if (options?.ownSession) {
            void this.parts.bots.bots.syncChatRenamedFromSession(sessionId, title)
          }
        },
        work: (sessionId) => this.core.sessions.runningWork([sessionId]),
        archiveAfterTurn: (sessionId, agentName) =>
          this.core.sessions.archiveWhenIdle(sessionId, agentName),
        archiveNow: (sessionId, agentName) =>
          this.core.sessions.archiveStarted(sessionId, agentName),
        autoArchiveSettings: () => ({
          finishedSessions:
            this.core.settings.autoArchiveFinishedSessions ??
            DEFAULT_SETTINGS.general.autoArchiveFinishedSessions,
          finishedBotWork: this.core.settings.autoArchiveFinishedBotWork === true,
        }),
        unarchive: (sessionId) => this.core.sessions.unarchive(sessionId),
        markRead: (sessionId, options) => this.core.sessions.markReadFromTool(sessionId, options),
        start: async (callerId, params) => {
          // 传入目标路径或新建 worktree 前先等待 PATH 就绪，确保 Git worktree 归属探测可靠找到 git。
          if (params.worktree || typeof params.projectPath === 'string') await this.core.env.ready()
          return this.core.sessions.startFromTool(callerId, params)
        },
        carried: (callerId, agentId) => this.core.sessions.carriedOptions(callerId, agentId),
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
        choices: (sessionId) => this.core.sessions.toolChoices(sessionId),
        held: (sessionId) => this.core.sessions.firstHeld(sessionId),
        send: (sessionId, text, from, now) =>
          this.core.sessions.sendFromTool(sessionId, text, from, now),
        switchAgent: (sessionId, params) =>
          this.core.sessions.switchAgentFromTool(sessionId, params),
        stop: (sessionId, cascade, refusal) =>
          stopSessionTree(
            this.core.sessions,
            this.parts.remote.dispatcher,
            sessionId,
            cascade,
            refusal,
          ),
        beginStop: (params) => this.parts.bots.bots.beginSessionStop(params),
        finishStop: (params) => this.parts.bots.bots.finishSessionStop(params),
        cancelStop: (stopId) => this.parts.bots.bots.cancelSessionStop(stopId),
        dropPendingReports: (sessionId, stoppedSessionIds, hostId) =>
          this.core.sessions.dropPendingReports(
            sessionId,
            new Set(stoppedSessionIds),
            hostId ?? null,
          ),
        started: (callerId) => this.core.sessions.startedBy(callerId),
        usages: (sessionIds) => this.core.sessions.usages(sessionIds),
        limits: () => this.core.settings.startedSessions,
        name: (sessionId) => this.core.sessions.toolName(sessionId),
        agentName: (sessionId) => this.core.sessions.agentName(sessionId),
        agentLabel: (agentId) => this.core.agents.name(agentId),
        agents: () => this.core.agents.statuses(),
        planLimits: (agentId) => agentLimitWindows(this.core.agents.cachedUsageLimits(agentId)),
        cameThroughChannel: (sessionId) => this.core.sessions.cameThroughChannel(sessionId),
        defaultAgent: () => this.core.settings.defaultAgent,
        roles: () => this.parts.plugins.roles.list(),
        role: (ref) => this.parts.plugins.roles.get(ref),
        history: (sessionId, before, limit) =>
          this.core.sessions.historyTurnPage(sessionId, before, limit),
        mode: (sessionId) => this.core.sessions.toolMode(sessionId),
        permission: (sessionId) => this.core.sessions.toolPermission(sessionId),
        botWorkPermission: (sessionId, hostId) =>
          this.parts.bots.bots?.workPermissionForSession(hostId ?? null, sessionId) ?? null,
        starterRank: (sessionId) =>
          this.core.sessions.has(sessionId) ? this.core.sessions.starterRank(sessionId) : null,
        inheritanceScope: (callerId, target) =>
          this.core.sessions.inheritanceScope(callerId, target),
        plugins: () => this.core.sessions.steering,
        offersFullAccess: (agentId) => this.core.agents.offersFullAccess(agentId),
        piPermissionModes: () => piPermissionModesEnabled(this.core.settings),
        startMode: (agentId) => startModeIn(this.core.settings, agentId),
        defaultMode: (agentId, callerId) =>
          this.core.agents.defaultMode(agentId, this.core.sessions.workFolder(callerId)),
        dispatcher: this.parts.remote.dispatcher,
        botIdOfSession: (sessionId) =>
          this.parts.bots.bots.botIdOfMainSession(sessionId) ??
          this.core.sessions.botIdOfSession(sessionId),
        isOwnerDirectBot: (sessionId) => this.core.sessions.isOwnerDirectBotMain(sessionId),
        isDirectUserTurn: (sessionId) => this.core.sessions.isDirectUserSessionTurn(sessionId),
        setBotWorkVisibility: (sessionId, visibility) => {
          this.core.sessions.setBotWorkVisibility(sessionId, visibility)
        },
        botFolderWork: (sessionId) => this.parts.bots.bots.isFolderWorkSession(sessionId),
        botFolderWorkLevel: (sessionId, botId) =>
          this.parts.bots.bots.folderWorkLevel(sessionId, botId),
        botUserSessionLevel: (callerId, target) => {
          const botId =
            this.parts.bots.bots.botIdOfMainSession(callerId) ??
            this.core.sessions.botIdOfSession(callerId)
          if (!botId) return null
          return this.parts.bots.bots.userSessionLevel(
            botId,
            callerId,
            this.core.sessions.botRefOf(callerId),
            target,
          )
        },
        requestBotGrant: async (callerId, target, level, reason) => {
          const answer = await this.parts.bots.botTools.requestForDispatch(
            { sessionId: callerId, project: '' },
            { hostId: target.hostId, projectPath: target.projectPath, level, reason },
          )
          if (answer.kind === 'granted') return null
          return answer.waiting
            ? `${answer.message} Call the tool again with the same arguments to keep waiting.`
            : answer.message
        },
        botSender: (botId) => this.parts.bots.bots.senderOf(botId),
        sendFromBot: (sessionId, text, from, options) =>
          this.core.sessions.sendFromBot(sessionId, text, from, options),
        handoffFollowUp: (callerSessionId, targetSessionId, text, now) =>
          this.parts.bots.bots.handoffFollowUp(callerSessionId, targetSessionId, text, now),
        rearmBotWork: (targetHostId, sessionId) =>
          this.parts.bots.bots.rearmForRework(targetHostId, sessionId),
        botReportsWorkTo: (targetHostId, sessionId, callerSessionId) =>
          this.parts.bots.bots.reportsWorkSessionTo(targetHostId, sessionId, callerSessionId),
        botFollowUpReport: (targetHostId, sessionId, options) =>
          this.parts.bots.bots.keepFollowUpReport(targetHostId, sessionId, options),
        canHandOff: (sessionId) =>
          this.core.settings.bots?.allowAgentHandoff !== false &&
          this.artifactService.offersTool(sessionId, HANDOFF_TO_BOT),
        botTargets: (botId, sessionId) => this.parts.bots.bots.listTargets(botId, sessionId),
        botDispatch: async (params) => {
          const started = await this.parts.bots.bots.dispatchAsking(
            {
              botId: params.botId,
              targetHostId: params.hostId,
              projectPath: params.projectPath,
              ...(params.workspace ? { workspace: true as const } : {}),
              title: params.title,
              prompt: params.prompt,
              ...(params.agentId ? { agentId: params.agentId } : {}),
              ...(params.model !== undefined ? { model: params.model } : {}),
              ...(params.effort !== undefined ? { effort: params.effort } : {}),
              ...(params.mode !== undefined ? { mode: params.mode } : {}),
              ...(params.serviceTier !== undefined ? { serviceTier: params.serviceTier } : {}),
              ...(params.role !== undefined ? { role: params.role } : {}),
              worktree: params.worktree === true,
              ...(params.currentBranch ? { currentBranch: true as const } : {}),
              ...(params.repositories ? { repositories: params.repositories } : {}),
              ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {}),
              ...(params.visibility ? { visibility: params.visibility } : {}),
              ...(params.retryOf ? { retryOf: params.retryOf } : {}),
              ...(params.after ? { after: params.after } : {}),
              ...(params.report === false ? { report: false as const } : {}),
              ...(params.fromFolderWork
                ? { parentSessionId: params.sourceSessionId }
                : { source: { kind: 'main', sessionId: params.sourceSessionId, hostId: null } }),
            },
            params.sourceSessionId,
            (ask) =>
              this.parts.bots.botTools.requestForDispatch(
                { sessionId: params.sourceSessionId, project: '' },
                {
                  ...ask,
                  level: params.fromFolderWork
                    ? this.parts.bots.bots.folderDispatchLevel(params.sourceSessionId)
                    : this.parts.bots.bots.mainDispatchLevel(params.botId, params.sourceSessionId),
                  reason: t('bot.work.startAsk', { title: params.title }),
                },
              ),
          )
          if (!started.ok) {
            return {
              requestId: '',
              sessionId: null,
              status: 'failed' as const,
              targetHostName: started.hostName,
              projectName: params.workspace ? '' : params.projectPath,
              branch: null,
              error: started.error,
              ...(started.code === 'invalid_params' ? { errorCode: 'invalid' as const } : {}),
            }
          }
          const req = started.request
          return {
            requestId: req.id,
            sessionId: req.sessionId,
            status: req.status,
            targetHostName: req.targetHostName,
            projectName: req.projectName,
            projectPath: req.projectPath,
            ...(req.workspace ? { workspace: true as const } : {}),
            branch: req.branch,
            worktree: req.worktree,
            error: req.error,
            waitsFor: req.waitsFor ?? null,
            ...(req.level ? { level: req.level } : {}),
            scopeLevel: req.scope.level,
            ...(req.requestedMode ? { requestedMode: req.requestedMode } : {}),
          }
        },
      },
      log,
      appVersion: options.appVersion,
    })
  }
}
