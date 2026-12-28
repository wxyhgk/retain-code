// The Bots: their manager and tools, the webhook connector and its route, and the permission
// answers that pass through them.

import type { HostResult } from '@shared/agent-host'
import {
  BOT_EXPORT_MAX_BYTES,
  BOT_MOVE_MAX_BYTES,
  lastTurnError,
  parseBotAccountContext,
  type BotRemoteEvent,
} from '@shared/bots'
import { writeLog } from '@shared/log/process-log'
import type { HostSettings } from '@shared/settings'
import type { FormValues, FromDevice, QuestionAnswer } from '@shared/thread'
import type nodeNet from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type tls from 'node:tls'
import WebSocket from 'ws'
import { pinnedConnect } from '../../../common/node/relay-net'
import { toArrayBuffer } from '../files/attachments'
import { BotManager } from '../bots/manager'
import { BotTools } from '../bots/tools'
import { WebhookConnector, webhookHostId } from '../bots/webhooks'
import { HostError, notFound } from '../errors'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { connectorUrl, fromDevice, memoryCall } from './helpers'
import { BotWorkUserSends } from '../bots/user-send'
import { TerminalRuns } from './terminal-runs'
import { MigrationService } from '../migration/service'
import { pluginOfCaller } from '@shared/plugin-caller'
import type { BotRecordStore } from '../bots/records/calls'
import { resultsSinceMessage } from '../bots/routine-results'
import { MigratorRunner } from '../migration/migrator-runner'
import { harnessOf } from '@shared/agents'
import { t } from '../i18n'
import { namedModel } from '../turns/model-names'
import { modelOption } from '../workflow/host-agents'

export class HostBots {
  private botWorking = false
  /** The Kettu account signed in on this host, null for none; webhook entries need one. */
  private accountId: string | null = null
  /** Brings the calls to the Bots' webhook entries from Kettu's connector service. */
  private _webhookConnector!: WebhookConnector
  private webhookRoute: HostSettings['webhookRoute'] = undefined
  private webhookHost: Promise<string> | null = null
  /** Long-lived cross-computer Bot coordinator and MCP tool group. */
  private _bots!: BotManager
  private _botTools!: BotTools

  /** What the user sends to Bots' work sessions, which starts ended work again. */
  userSends!: BotWorkUserSends

  terminalRuns!: TerminalRuns

  migration!: MigrationService

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'agents'
      | 'artifacts'
      | 'cards'
      | 'clients'
      | 'files'
      | 'git'
      | 'lifecycle'
      | 'lightTasks'
      | 'market'
      | 'memory'
      | 'notices'
      | 'plugins'
      | 'providers'
      | 'remote'
      | 'routines'
      | 'secrets'
      | 'service'
      | 'sessions'
      | 'settings'
      | 'ssh'
      | 'surfaces'
    >,
  ) {}

  get webhookConnector(): WebhookConnector {
    return this._webhookConnector
  }

  get bots(): BotManager {
    return this._bots
  }

  get botTools(): BotTools {
    return this._botTools
  }

  /** Builds `botTools`. */
  buildTools(): void {
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._botTools = new BotTools({
      list: () => this._bots.list(),
      get: (botId) => this._bots.get(botId),
      findByHandle: async (handle) => {
        const found = this._bots.findByHandle(handle)
        return found ? this._bots.get(found.id) : null
      },
      create: (draft) => this._bots.create(draft),
      update: (botId, changes) => this._bots.update(botId, changes),
      checkCreate: (draft) => this._bots.checkCreate(draft),
      checkUpdate: (botId, changes) => this._bots.checkUpdate(botId, changes),
      resolveAgentSwitch: (current, changes) => this._bots.resolveAgentSwitch(current, changes),
      namedModel: (agentId, model) => {
        const listed = modelOption(this.parts.lightTasks.toolAgentOptions(agentId))?.choices ?? []
        const values = listed.map((choice) => choice.value)
        return namedModel(values, model) ?? model
      },
      delete: (botId) => this._bots.delete(botId),
      inspectTargetAccess: (params) => this._bots.inspectTargetAccess(params),
      inspectRegisterProject: (params) => this._bots.inspectRegisterProject(params),
      inspectUnregisterProjects: (params) => this._bots.inspectUnregisterProjects(params),
      applyUnregisterProjects: (params) => this._bots.applyUnregisterProjects(params),
      applyTargetAccessGrant: (params) => this._bots.applyTargetAccessGrant(params),
      accessWaitMs: (sessionId) =>
        this._bots.accessWaitMs(this.core.sessions.botRefOf(sessionId), sessionId),
      workOf: (botId) => this._bots.workOf(botId),
      readWorkReply: (botId, requestId) => this._bots.readRequestReply(botId, requestId),
      answerWorkRequest: (params) => this._bots.answerWorkRequestFromBot(params),
      escalateWorkRequest: (params) => this._bots.escalateWorkRequestFromBot(params),
      reportDelivery: (sessionId, report) =>
        this.core.sessions.isRemoteBotWork(sessionId)
          ? this.core.sessions.reportRemoteBotDelivery(sessionId, report)
          : this._bots.reportDelivery(sessionId, report),
      handoff: (params) => this._bots.handoff(params),
      handoffAsk: (params) => this.bots.handoffAsk(params),
      canSeeBot: (sessionId, botId) => this._bots.canSeeBot(sessionId, botId),
      countSessions: (botId) => this._bots.countSessions(botId),
      allowAgentHandoff: () => this.core.settings.bots?.allowAgentHandoff !== false,
      canCreateBot: (sessionId) =>
        (pluginOfCaller(sessionId) !== null &&
          this.core.sessions.turnOrigin(sessionId) !== 'outside') ||
        (this.core.sessions.isUserMessageTurn(sessionId) &&
          !this.bots.isHandoffMainTurn(sessionId)),
      mustConfirmCreateBot: (sessionId) => this.core.sessions.isSubOrDerivedSession(sessionId),
      canOpenBotChat: (sessionId) =>
        this.core.sessions.isUserBotMainTurn(sessionId) && this._bots.canOpenSiblingChat(sessionId),
      openBotChat: (params) => this._bots.openSiblingChat(params),
      canSendBotChannelMessage: (sessionId) =>
        this.core.sessions.isUserMessageTurn(sessionId) &&
        !this.core.sessions.isSubOrDerivedSession(sessionId) &&
        this.bots.canSendProactiveChannelMessage(sessionId),
      listBotChannelTargets: (botId) => this.bots.listPairedChannelTargets(botId),
      sendBotChannelMessage: (params) => this.bots.sendProactiveChannelMessage(params),
      answersChannel: (sessionId) => this.bots.answersChannel(sessionId),
      attachReplyFiles: (sessionId, paths) => this.bots.attachReplyFiles(sessionId, paths),
      createProposer: (sessionId, grants) =>
        this._bots.enrichCreateProposal({
          sessionId,
          grants,
          sessionTitle: this.core.sessions.sessionTitle(sessionId),
          requestSnippet: this.core.sessions.currentTurnPromptSnippet(sessionId),
          sshServerName: (serverId) =>
            this.parts.ssh.sshVault.servers.find((s) => s.id === serverId)?.alias,
        }),
      botIdOfSession: (sessionId) =>
        this._bots.botIdOfMainSession(sessionId) ?? this.core.sessions.botIdOfSession(sessionId),
      sessionAgent: (sessionId) => this.core.sessions.sessionAgent(sessionId),
      agents: () => this.core.agents.statuses(),
      ask: (sessionId, ask, waitMs) => this.core.sessions.botAsked(sessionId, ask, waitMs),
      settle: (sessionId, entryId, outcome) =>
        this.core.sessions.botSettled(sessionId, entryId, outcome),
      gate: (sessionId, action) => this.core.sessions.gate(sessionId, action),
      canAutoApplyBotChange: (sessionId) => this.core.sessions.directConfigAccess(sessionId),
      canAutoApplySelfUpdate: (sessionId) =>
        this.core.settings.strictPermissions !== true &&
        this.core.sessions.isOwnerDirectBotMain(sessionId) &&
        this.core.sessions.starterRank(sessionId) === 4,
      recordApplied: (sessionId, ask, outcome) => {
        this.core.sessions.botChangeApplied(sessionId, ask, outcome)
      },
      canAutoApproveTargetAccess: (sessionId) =>
        this.core.sessions.isOwnerDirectBotMain(sessionId) &&
        this.core.sessions.directConfigAccess(sessionId) &&
        !this._bots.isHandoffMainTurn(sessionId),
      recordTargetAccessApplied: (sessionId, ask, outcome) => {
        this.core.sessions.botTargetAccessApplied(sessionId, ask, outcome)
      },
      askTargetAccess: (sessionId, ask, waitMs) => {
        const asked = this.core.sessions.botTargetAccessAsked(sessionId, ask, waitMs)
        if (asked) {
          const changed = () => void this._bots.viewChanged(ask.botId).catch(() => {})
          changed()
          void asked.answer.finally(changed)
        }
        return asked
      },
      settleTargetAccess: (sessionId, entryId, outcome) =>
        this.core.sessions.botTargetAccessSettled(sessionId, entryId, outcome),
      tell: (sessionId, text) => {
        this.core.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log(
            'warn',
            `Could not tell session ${sessionId} about its Bot grant card: ${(error as Error).message}`,
          )
        })
      },
    })
  }

  /** Builds `bots`, `webhookConnector`, `accountId` and `webhookRoute`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const { net } = this.core
    this.userSends = new BotWorkUserSends(this.core.sessions, {
      rearmForRework: (...args) => this.bots.rearmForRework(...args),
    })
    this.terminalRuns = new TerminalRuns({
      runsHeld: () => this.runsHeld(),
      sessions: this.core.sessions,
      projects: this.core.projects,
      agents: this.core.agents,
      userSends: this.userSends,
      terminalCall: (call) => this.parts.surfaces.terminalCall(call),
    })
    const botRecords = this.parts.artifacts.threads
    this._bots = new BotManager({
      runsHeld: () => this.parts.lifecycle.folderChange.held,
      userDataPath: options.userDataPath,
      sshAccessChanged: () => this.parts.ssh.sshTools.botAccess.changed(),
      ...(botRecords
        ? {
            records: {
              call: (name, params) => botRecords.bots(name, params),
            } satisfies BotRecordStore,
          }
        : {}),
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      hostName: () => this.parts.settings.localHostName(),
      locale: () => this.core.settings.locale,
      settings: () => this.core.settings,
      projects: () => this.core.projects.list(),
      projectsScanned: () => this.core.projects.listScanned(),
      addProject: (folderPath) => this.core.projects.add(folderPath),
      removeProject: async (projectPath) => {
        const record = this.core.projects.findPrimary(projectPath)
        if (record) await this.parts.git.dropProject(record)
        return record !== undefined
      },
      agents: () => this.core.agents.statuses(),
      agentOptions: (agentId) => this.parts.agents.agentOptions.get(agentId),
      refreshAgentLimits: (agentId) =>
        this.core.agents.refreshLimits(agentId, { skipCooldown: true, probePlan: false }),
      isOfficialDisabled: (agentId) =>
        this.parts.providers.agentProviders?.isOfficialDisabled(agentId) ?? false,
      hasProviderBinding: (agentId, providerId) =>
        this.parts.providers.agentProviders
          ?.getConfig(agentId)
          .bindings.some((b) => b.providerId === providerId) ?? true,
      sessions: {
        createMainSession: (params) => this.core.sessions.createBotMainSession(params),
        prepareMainSession: (params, portId) =>
          this.core.sessions.prepareBotMainSession(params, portId),
        discardPreparedBotSession: (botId, portId, preparedId) =>
          this.core.sessions.discardPreparedBotSession(botId, portId, preparedId),
        dropPreparedForBot: (botId) => this.core.sessions.dropPreparedForBot(botId),
        listCommands: (params) => this.core.sessions.listCommandsForFolder(params),
        holdOpening: (sessionId) => this.core.sessions.holdBotMainOpening(sessionId),
        releaseOpeningHold: (sessionId) => this.core.sessions.releaseBotMainOpening(sessionId),
        botMainSessions: (botId) => this.core.sessions.botMainSessions(botId),
        chatSessionState: (sessionId, botId) => this.core.sessions.botChatState(sessionId, botId),
        restoreBotChat: (sessionId) => this.core.sessions.restoreBotChat(sessionId),
        setBotChatLevel: (sessionId, level) => this.core.sessions.setBotChatLevel(sessionId, level),
        capBotChat: (sessionId) => this.core.sessions.capBotChat(sessionId),
        lowerBotWork: (sessionId, level) => this.core.sessions.lowerBotWork(sessionId, level),
        sessionTitle: (sessionId) =>
          this.core.sessions.has(sessionId) ? this.core.sessions.summary(sessionId).title : null,
        renameSession: (sessionId, title) => this.core.sessions.rename(sessionId, title),
        createWorkSession: async (params) => {
          if (params.worktree || params.level !== 'read') await this.core.env.ready()
          return this.core.sessions.createBotWorkSession(params)
        },
        sendMessage: async (sessionId, content, options) => {
          const { portId, device, ...queueOptions } = options ?? {}
          await this.core.sessions.queue(
            sessionId,
            content,
            portId,
            device,
            undefined,
            Object.keys(queueOptions).length > 0 ? queueOptions : undefined,
          )
        },
        sendFromTool: (sessionId, text, from, now) =>
          this.core.sessions.sendFromTool(sessionId, text, from, now),
        markBotContextDirty: (sessionId) => this.core.sessions.markBotContextDirty(sessionId),
        starterRank: (sessionId) =>
          this.core.sessions.has(sessionId) ? this.core.sessions.starterRank(sessionId) : null,
        pluginCeiling: (id, agentId) => this.core.sessions.steering.ceiling(id, agentId, null),
        botRefOf: (sessionId) => this.core.sessions.botRefOf(sessionId),
        syncBotModelOptions: (sessionId, changes) =>
          this.core.sessions.syncBotModelOptions(sessionId, changes),
        addNotice: (sessionId, notice) => this.core.sessions.addBotNotice(sessionId, notice),
        addBotEvent: (sessionId, event) => this.core.sessions.addBotEvent(sessionId, event),
        refreshRelease: (sessionId) => this.core.sessions.refreshSessionRelease(sessionId),
        readLatestReply: (sessionId) => this.core.sessions.lastReply(sessionId),
        chatTurn: (sessionId) => this.core.sessions.chatTurn(sessionId),
        endedEmpty: (sessionId) => this.core.sessions.endedEmpty(sessionId),
        turnLevel: (sessionId) => this.core.sessions.turnLevel(sessionId),
        turnOrigin: (sessionId) => this.core.sessions.turnOrigin(sessionId),
        turnRole: (sessionId) => this.core.sessions.turnRole(sessionId),
        addChannelReplyEntry: (sessionId, draft) =>
          this.core.sessions.addBotChannelReplyEntry(sessionId, draft),
        updateChannelReplyEntry: (sessionId, entryId, changes) =>
          this.core.sessions.updateBotChannelReplyEntry(sessionId, entryId, changes),
        routineResults: async (sessionId) =>
          resultsSinceMessage((await this.core.sessions.snapshot(sessionId)).entries),
        botChatIdOf: (sessionId) => this.core.sessions.botChatIdOf(sessionId),
        folderOf: (sessionId) => this.core.sessions.folderOf(sessionId),
        archiveSession: (sessionId) => this.core.sessions.archive(sessionId, true),
        resolveWorkAutoInbox: (sessionIds, options) => {
          this.parts.cards.agentInbox.resolveOpenForSessions(sessionIds, {
            kinds: ['report', 'failed'],
            autoGeneratedOnly: true,
            ...(options ? { label: options.label, outcome: options.outcome } : {}),
          })
        },
        deleteSession: async (sessionId) => {
          await this.core.sessions.delete(sessionId)
          this.options.send({ type: 'host:media-revoke', sessionId })
        },
        cancelSession: (sessionId) => this.core.sessions.cancel(sessionId),
        cancelContinue: async (sessionId) => {
          if (this.core.sessions.has(sessionId)) await this.core.sessions.cancelContinue(sessionId)
        },
        stopSession: async (sessionId) => {
          await this.core.sessions.stopFromTool(sessionId)
        },
        deliverReport: (sessionId, text, from) =>
          this.core.sessions.deliverBotReport(sessionId, text, from),
        showReport: (sessionId, text, from) =>
          this.core.sessions.showBotReport(sessionId, text, from),
        dropPendingReports: (sessionId, stoppedSessionIds, hostId) =>
          this.core.sessions.dropPendingReports(
            sessionId,
            new Set(stoppedSessionIds),
            hostId ?? null,
          ),
        deleteBotSessions: async (botId) => {
          const deleted = await this.core.sessions.deleteBotSessions(botId)
          for (const sessionId of deleted) {
            this.options.send({ type: 'host:media-revoke', sessionId })
          }
          return deleted
        },
        deleteBotWorkSession: async (sessionId) => {
          await this.core.sessions.deleteBotWorkSession(sessionId)
          this.options.send({ type: 'host:media-revoke', sessionId })
        },
        isWorkSessionActive: (sessionId) => this.core.sessions.isWorkSessionActive(sessionId),
        hasRunningWork: (sessionId) => this.core.sessions.runningWork([sessionId]).length > 0,
        syncBotIdentity: (botId, identity) => {
          this.core.sessions.syncBotIdentity(botId, identity)
        },
        movedChats: () => this.core.sessions.movedChats,
        rebindBotSessionsHome: async (botId, hostId, leaving) => {
          const deleted = await this.core.sessions.rebindBotSessionsHome(botId, hostId, leaving)
          for (const sessionId of deleted) {
            this.options.send({ type: 'host:media-revoke', sessionId })
          }
          return deleted
        },
        releaseBotSessions: async (botId, spaceDir) => {
          const deleted = await this.core.sessions.releaseBotSessions(botId, spaceDir)
          for (const sessionId of deleted) {
            this.options.send({ type: 'host:media-revoke', sessionId })
          }
          return deleted
        },
        botChatTurns: (botId) => this.core.sessions.botChatTurns(botId),
        detachSession: (sessionId) => this.core.sessions.detachSession(sessionId),
        cameThroughChannel: (sessionId) => this.core.sessions.cameThroughChannel(sessionId),
        copyBotWorkSession: (sessionId) => this.core.sessions.copyBotWorkSession(sessionId),
        addBotWorkRequestEntry: (mainSessionId, entry) =>
          this.core.sessions.addBotWorkRequestEntry(mainSessionId, entry),
        settleBotWorkRequestEntry: (mainSessionId, requestId, result) =>
          this.core.sessions.settleBotWorkRequestEntry(mainSessionId, requestId, result),
        mirrorComputerAppToBotMain: (
          mainSessionId,
          requestId,
          app,
          workSessionId,
          workSessionTitle,
        ) =>
          this.core.sessions.mirrorComputerAppToBotMain(
            mainSessionId,
            requestId,
            app,
            workSessionId,
            workSessionTitle,
          ),
        mirrorComputerSetupToBotMain: (
          mainSessionId,
          requestId,
          steps,
          workSessionId,
          workSessionTitle,
        ) =>
          this.core.sessions.mirrorComputerSetupToBotMain(
            mainSessionId,
            requestId,
            steps,
            workSessionId,
            workSessionTitle,
          ),
        respondWorkPermission: (workSessionId, requestId, answer, device) =>
          this.core.sessions.respondFromBot(workSessionId, requestId, answer, device),
        pendingWorkPermissions: (workSessionId) =>
          this.core.sessions.pendingWorkPermissions(workSessionId),
        countBotWorkSessions: (botId) => this.core.sessions.countBotWorkSessions(botId),
        countBotMainSessions: (botId) => this.core.sessions.countBotMainSessions(botId),
        isBotMainNonEmpty: (sessionId) => this.core.sessions.isBotMainNonEmpty(sessionId),
        hasActiveMainSession: (sessionId, botId) => {
          if (!this.core.sessions.has(sessionId)) return false
          const summary = this.core.sessions.summary(sessionId)
          return (
            summary.origin === 'bot_main' &&
            summary.archivedAt === null &&
            summary.bot?.botId === botId
          )
        },
        isSessionRunning: (sessionId) => this.core.sessions.isSessionWorking(sessionId),
        isMarkedUnread: (sessionId) => this.core.sessions.isMarkedUnread(sessionId),
        workActivity: (sessionId) => this.core.sessions.workActivity(sessionId),
        sessionHoldReason: (sessionId) => this.core.sessions.sessionHoldReason(sessionId),
        isSessionWaiting: (sessionId) => this.core.sessions.isSessionWaiting(sessionId),
        isChatDirectlyWaiting: (sessionId) => this.core.sessions.isChatDirectlyWaiting(sessionId),
        ...this.core.sessions.runningTurns.forBots,
        workState: (sessionId) => {
          if (!this.core.sessions.has(sessionId)) return null
          const summary = this.core.sessions.summary(sessionId)
          return {
            status: summary.status,
            permissionCount: summary.permissionCount,
            error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            workPending: summary.workPending === true,
            agentId: summary.agentId,
            ...(summary.botOutsideOnly ? { outsideOnly: true as const } : {}),
            outsideTurns: true as const,
            ...(summary.botDroppedCalls ? { droppedCalls: summary.botDroppedCalls } : {}),
            ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
            ...(summary.pinnedAt !== null ? { pinnedAt: summary.pinnedAt } : {}),
            ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
          }
        },
        isSessionInFront: (sessionId) => this.core.sessions.showing(sessionId).length > 0,
        shownChanged: (sessionId) => this.core.sessions.syncShown(sessionId),
        markRead: (sessionId) => this.core.sessions.noteSeen(sessionId),
        opened: (sessionId) => this.core.sessions.noteOpened(sessionId),
        messaged: (sessionId) => this.core.sessions.dropUnreadMark(sessionId),
        countWorkingSessions: () => this.core.sessions.countWorkingSessions(),
        upsertReceiptJob: (sessionId, botId, job) =>
          this.core.sessions.upsertBotReceiptJob(sessionId, botId, job),
        upsertRequestCard: (sessionId, draft, adds) =>
          this.core.sessions.upsertBotRequestCard(sessionId, draft, adds),
        pendingTargetAsks: (botId) => this.core.sessions.pendingBotTargetAsks(botId),
        botWorkChange: (sessionId) => this.core.sessions.botWorkChange(sessionId),
        worktreeState: (sessionId) => this.core.sessions.worktreeState(sessionId),
        isBotWorktreeMerged: (sessionId) => this.core.sessions.isBotWorktreeMerged(sessionId),
        removeBotWorktree: (sessionId, why, options) =>
          this.core.sessions.removeBotWorktree(sessionId, why, options),
        addHandoffEntry: (sessionId, params) =>
          this.core.sessions.addBotHandoffEntry(sessionId, params),
        updateHandoffEntry: (sessionId, entryId, changes) =>
          this.core.sessions.updateBotHandoffEntry(sessionId, entryId, changes),
      },
      channelPlugins: {
        installedChannels: () => this.parts.plugins.plugins.botChannels(),
        deliver: async (pluginId, trigger, event, payload) => {
          await this.parts.plugins.readyPluginHost.activate(pluginId, trigger)
          await this.parts.plugins.pluginHost.deliverEvent(pluginId, event, payload)
        },
        hook: async (pluginId, trigger, event, payload) => {
          await this.parts.plugins.readyPluginHost.activate(pluginId, trigger)
          return this.parts.plugins.pluginHost.hook(pluginId, event, payload, 'call')
        },
        hookReply: async (pluginId, trigger, event, payload, deadline = 'call') => {
          await this.parts.plugins.readyPluginHost.activate(pluginId, trigger)
          return this.parts.plugins.pluginHost.hookReply(pluginId, event, payload, deadline)
        },
        lendFiles: (pluginId, files, use) =>
          this.parts.plugins.outboundFiles.lend(pluginId, files, use),
      },
      remote: (call) => this.parts.remote.botRemoteCall(call),
      onRemoteEventsNeeded: (needed) =>
        this.options.send({ type: 'host:bot-remote-events', needed }),
      memoryCount: async (botId) =>
        (await this.parts.memory.memory.list({ layer: 'bot', botId }).catch(() => [])).length,
      memoryIndex: (botId, sessionId) =>
        this.parts.memory.memory.botEnabled &&
        !this.parts.service.artifactService.isMemoryGroupDisabled()
          ? this.parts.memory.memory.botIndex(
              botId,
              this.parts.service.artifactService.memoryAccessFor(sessionId ?? null) ?? true,
            )
          : Promise.resolve(''),
      globalMemoryEnabled: () => this.parts.memory.memory.enabled,
      fetchProject: async (projectPath) => {
        await this.parts.git.git?.fetch(projectPath)
      },
      revealPath: (targetPath, isDirectory) => this.parts.files.revealPath(targetPath, isDirectory),
      media: (real, info) => this.parts.files.media.grantFile(real, info, null, true),
      describeMedia: (real, info) => this.parts.files.media.describe(real, info, true),
      emit: (event) => this.core.broadcast(event),
      memoryDir: (botId) => this.parts.memory.memory.botFolder(botId),
      disableRoutines: (botId) => this.parts.routines.routines.disableForBot(botId),
      routineReportPolicy: (routineId) => this.parts.routines.routines.reportPolicyOf(routineId),
      notify: ({ mainSessionId, title, body }) =>
        this.parts.notices.attend({
          type: 'host:attention',
          sessionId: mainSessionId,
          kind: 'turn-ended',
          soundScenario: 'bot',
          title,
          body,
          front: this.parts.clients.front(mainSessionId),
        }),
      channelCredentials: {
        loaded: () => this.parts.secrets.channelSecretsLoaded(),
        get: (connectionId) => this.parts.secrets.channelSecret(connectionId),
        set: (connectionId, values) => this.parts.secrets.askBotChannelSecret(connectionId, values),
      },
      legacyChannelSettings: {
        read: (pluginId, fields) => {
          if (!this.parts.plugins.secretsLoaded()) return null
          const secrets = this.parts.plugins.secretsOf(pluginId)
          const plain = this.parts.plugins.plugins.storedValues(pluginId)
          const out: Record<string, string> = {}
          for (const field of fields) {
            const value = field.type === 'secret' ? secrets[field.key] : plain[field.key]
            if (typeof value === 'string' && value.trim() !== '') out[field.key] = value.trim()
          }
          return out
        },
        clear: async (pluginId, fields) => {
          for (const field of fields) {
            if (field.type !== 'secret' || !this.parts.plugins.hasSecret(pluginId, field.key))
              continue
            await this.parts.plugins.askPluginSecret(pluginId, field.key, null)
          }
        },
      },
      webhooks: {
        secret: (entryId) => this.parts.secrets.webhookSecret(entryId),
        setSecret: (entryId, secret) => this.parts.secrets.askBotWebhookSecret(entryId, secret),
        baseUrl: () => this.resolvedWebhookInfo().baseUrl,
        source: () => {
          const mode = this.resolvedWebhookInfo().mode
          return mode === 'none' ? null : mode
        },
        unavailable: () => this.resolvedWebhookInfo().unavailable ?? null,
        changed: () => this._webhookConnector.sync(),
        fetch: net,
      },
      log,
    })
    this._webhookConnector = new WebhookConnector({
      url: connectorUrl,
      hostId: () => {
        this.webhookHost ??= webhookHostId(path.join(options.userDataPath, 'bot-webhooks.json'))
        const pending = this.webhookHost
        pending.catch(() => {
          if (this.webhookHost === pending) this.webhookHost = null
        })
        return pending
      },
      token: async () => {
        const res = await this.parts.remote.botRemoteCall({ kind: 'account_context' })
        return parseBotAccountContext(res, os.hostname()).accessToken
      },
      target: async () => {
        const res = await this.parts.remote.botRemoteCall({ kind: 'account_context' })
        const ctx = parseBotAccountContext(res, os.hostname())
        if (ctx.webhookRoute !== undefined) {
          return ctx.webhookRoute
            ? {
                url: ctx.webhookRoute.url,
                token: ctx.webhookRoute.token,
                pin: ctx.webhookRoute.pin ?? null,
              }
            : null
        }
        return { url: connectorUrl(), token: ctx.accessToken, pin: null }
      },
      entryIds: () => this._bots.webhookIds(),
      onCall: (call) => this._bots.handleWebhookCall(call),
      open: async (url, headers, pin) => {
        if (pin) {
          // The user's own relay is reached directly, with its certificate pinned.
          // eslint-disable-next-line kettu/one-way-out
          return new WebSocket(url, {
            headers,
            handshakeTimeout: 15_000,
            maxPayload: 512 * 1024,
            createConnection: ((opts: tls.ConnectionOptions) =>
              pinnedConnect(opts, pin)) as unknown as typeof nodeNet.createConnection,
          })
        }
        const agent = await this.core.network.socketAgent(new URL(url))
        // eslint-disable-next-line kettu/one-way-out -- it goes through the agent made for it.
        const socket = new WebSocket(url, {
          headers,
          handshakeTimeout: 15_000,
          maxPayload: 512 * 1024,
          ...(agent ? { agent } : {}),
        })
        socket.once('close', () => agent?.destroy())
        return socket
      },
      log: (level, message) => writeLog(level, 'bots', message),
    })
    this.accountId = options.accountId ?? null
    this.webhookRoute = options.settings.webhookRoute
    this.syncWebhookRoute()

    const migratorRunner = new MigratorRunner({
      cacheDir: path.join(options.userDataPath, 'cache', 'kettu-migrate'),
      nodeRuntime: options.nodeRuntime,
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      getEnv: () => this.core.env.agentEnv('claude-code'),
      fetchImpl: options.migratorFetch ?? this.core.network.fetchFor('claude-code'),
      ...(options.migratorReleaseBaseUrl ? { releaseBaseUrl: options.migratorReleaseBaseUrl } : {}),
      ...(options.migratorPinned ? { pinned: options.migratorPinned } : {}),
      log: (level, message) => writeLog(level, 'migration', message),
    })
    this.migration = new MigrationService({
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      env: () => this.core.env.agentEnv('claude-code'),
      runner: migratorRunner,
      listProjects: () => this.core.projects.list(),
      addProject: (folderPath) => this.core.projects.add(folderPath),
      updateProjectScripts: async (projectPath, scripts) => {
        const record = this.core.projects.find(projectPath)
        if (!record) throw notFound(`Project ${projectPath} not found`)
        return this.core.projects.update(record, { scripts })
      },
      listAgents: () =>
        this.core.agents
          .statuses()
          .filter((status) => status.registered)
          .map((status) => ({
            id: status.id,
            harnessId: harnessOf(status.id),
            disabled: status.disabled === true,
            configDir: this.core.agents.configFolder(status.id),
          })),
      defaultAgentId: () => this.core.settings.defaultAgent,
      findImportedSession: (lookup) => this.core.sessions.findImportedSession(lookup),
      importSession: (params) => this.core.sessions.importSession(params),
      readSessionTurns: (source) => this.parts.sessions.importDiscovery.extractTurns(source),
      listBots: async () => (await this.bots.list()).bots,
      createBot: (draft) => this.bots.create(draft),
      writeBotWorkspaceFiles: (botId, files) => this.bots.importWorkspaceFiles(botId, files),
      saveBotMemory: (scope, id, draft, by) => this.parts.memory.memory.save(scope, id, draft, by),
      createRoutine: (draft) => this.parts.routines.routines.create(draft),
      onProgress: (progress) => this.core.hub.broadcast({ type: 'migration.progress', progress }),
      log: (level, message) => writeLog(level, 'migration', message),
    })
    this.parts.memory.memory.onChange((scope) => {
      if (scope?.layer !== 'bot') return
      void this._bots.onBotMemoryChanged(scope.botId).catch((error: unknown) => {
        log(
          'warn',
          `Failed to refresh Bot memory count for ${scope.botId}: ${(error as Error).message}`,
        )
      })
    })
  }

  /** Resolves the effective public webhook route summary (settings push or legacy account fallback). */
  private resolvedWebhookInfo(): NonNullable<HostSettings['webhookRoute']> {
    if (this.webhookRoute) return this.webhookRoute
    if (this.accountId !== null) {
      return { mode: 'official', baseUrl: `${connectorUrl()}/hooks/`, unavailable: null }
    }
    return { mode: 'none', baseUrl: null, unavailable: null }
  }

  /** Updates `WebhookConnector` route key so switching Official <-> Own Relay reconnects immediately. */
  private syncWebhookRoute(): void {
    const info = this.resolvedWebhookInfo()
    if (info.mode === 'own-relay' && info.baseUrl) {
      this._webhookConnector.setRoute(`own:${info.baseUrl}`)
    } else if (info.mode === 'official' && this.accountId !== null) {
      this._webhookConnector.setRoute(`official:${this.accountId}`)
    } else {
      this._webhookConnector.setRoute(null)
    }
  }

  /** `host:account`: updates the active Kettu account scoping artifact ownership and isolation. */
  setAccount(accountId: string | null): void {
    void this.parts.artifacts.artifacts.setAccount(accountId)
    if (accountId === this.accountId) return
    this.accountId = accountId
    this.syncWebhookRoute()
    void this.bots.refreshViews().catch((error: unknown) => {
      writeLog('warn', 'bots', `Could not refresh Bots after the account changed: ${String(error)}`)
    })
  }

  /** Tells main whether Bot work runs here, which keeps the computer from idle sleep. */
  syncBotWorking(): void {
    const working = this.core.sessions.hasWorkingBotWork()
    if (working === this.botWorking) return
    this.botWorking = working
    this.options.send({ type: 'host:bot-work-working', working })
  }

  /** Why no run may start now: a project's folder is being changed. Null when they may. */
  runsHeld(): string | null {
    return this.parts.lifecycle.folderChange.held ? t('project.folderChanging') : null
  }

  /** 统一受理权限响应：`bot_work` 先经 BotManager 走幂等锁、并发槽位与主对话双向消卡链路，其余交由会话层处理。 */
  async respondPermission(
    sessionId: string,
    requestId: string,
    answer:
      { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues },
    from?: FromDevice,
  ): Promise<void> {
    if (this.core.sessions.isBotWork(sessionId)) {
      const handled = await this._bots.answerWorkPermissionFromUser(
        sessionId,
        requestId,
        answer,
        from,
      )
      if (handled) return
    }
    await this.core.sessions.respond(sessionId, requestId, answer, from)
  }

  /** Allow once from a request's notification; a request already answered elsewhere is left. */
  answerPermission(sessionId: string, requestId: string, optionId: string): void {
    void this.respondPermission(sessionId, requestId, { optionId }).catch((error: unknown) => {
      this.core.diagnostics.log(
        'info',
        `A notification's answer was not taken: ${(error as Error).message}`,
      )
    })
  }

  /** `host:bot-remote-event`: delivers remote host online/offline and session state updates. */
  botRemoteEvent(event: BotRemoteEvent): void {
    void this._bots.onRemoteEvent(event)
  }

  handlers(): HandlersOf<
    `avatarPacks.${string}` | `bots.${string}` | `migration.${string}` | `permissions.${string}`
  > {
    return {
      'bots.list': () => this._bots.list(),
      'bots.get': ({ botId }) => this._bots.get(botId),
      'bots.show': ({ botId, chatSessionId, opened }, { portId }) =>
        this.bots.show(botId, portId, chatSessionId ?? null, opened),
      'bots.create': (draft) => this._bots.create(draft),
      'bots.update': ({ botId, changes }) => this._bots.update(botId, changes),
      'bots.delete': ({ botId, keepSessions }) => this._bots.delete(botId, keepSessions ?? true),
      // A paired device's answer crosses the encrypted channel, which caps one message.
      'bots.export': async ({ botId }, { device }) => {
        const limit = device ? BOT_MOVE_MAX_BYTES : BOT_EXPORT_MAX_BYTES
        const { fileName, bytes } = await this._bots.export(botId, limit)
        return { fileName, bytes: toArrayBuffer(bytes) }
      },
      'bots.setPaused': ({ botId, paused }) => this._bots.setPaused(botId, paused),
      'bots.sendMain': (params, { portId, device }) =>
        this._bots.sendMain(params, { portId, device: fromDevice(device) }),
      'bots.resetMain': ({ botId }) => this._bots.resetMain(botId),
      'bots.newChat': ({ botId }) => this._bots.newChat(botId),
      'bots.sendChat': ({ requestId, ...params }, { portId, device }) => {
        const send = () => this.bots.sendChat(params, { portId, device: fromDevice(device) })
        const again = async (sessionId: string | null) => ({
          sessionId: sessionId!,
          bot: await this.bots.get(params.botId),
        })
        return this.core.sessions.sends.onceFor(
          params.botId,
          requestId,
          send,
          again,
          (r) => r.sessionId,
        )
      },
      'bots.archiveChat': ({ botId, chatId }) => this._bots.archiveChat(botId, chatId),
      'bots.deleteChat': ({ botId, chatId }) => this._bots.deleteChat(botId, chatId),
      'bots.renameChat': ({ botId, chatId, title }) => this._bots.renameChat(botId, chatId, title),
      'bots.setDefaultChat': ({ botId, chatId }) => this._bots.setDefaultChat(botId, chatId),
      'bots.restoreChat': ({ botId, chatId }) => this._bots.restoreChat(botId, chatId),
      'bots.setChatLevel': ({ botId, chatId, level }) =>
        this._bots.setChatLevel(botId, chatId, level),
      'bots.dispatch': (params) =>
        this._bots.dispatch({
          ...params,
          source: params.sourceSessionId
            ? {
                kind: 'mention',
                sessionId: params.sourceSessionId,
                hostId: params.sourceHostId ?? null,
              }
            : { kind: 'main' },
        }),
      'bots.retryPending': ({ requestId }) => this._bots.retryPending(requestId),
      'bots.cancelRequest': ({ requestId }) => this._bots.cancelRequest(requestId),
      'bots.deliveryAction': ({ requestId, action, expected }) =>
        this.bots.deliveryAction(requestId, action, expected),
      'bots.moveRequest': ({ requestId, hostId }) => this._bots.moveRequest(requestId, hostId),
      'bots.moveToFront': ({ requestId }) => this._bots.moveToFront(requestId),
      'bots.moveHome': ({ botId, hostId }) => this._bots.moveHome(botId, hostId),
      'bots.moveIn': (bundle, { device }) => {
        // Only another computer moving its Bot here sends this, never a window of this one.
        if (!device) throw new HostError('restricted', 'A Bot moves in only from another computer.')
        return this._bots.moveIn(bundle, device.id)
      },
      'bots.archiveDone': ({ botId }) => this._bots.archiveDone(botId),
      'bots.archiveRequests': ({ requestIds }) => this._bots.archiveRequests(requestIds),
      'bots.cleanupRequests': ({ requestIds }) => this._bots.cleanupRequests(requestIds),
      'bots.unarchiveRequests': ({ requestIds }) => this._bots.unarchiveRequests(requestIds),
      'bots.deleteRequests': ({ requestIds }) => this._bots.deleteRequests(requestIds),
      'bots.answerChange': (
        { sessionId, entryId, decision, keepSessions, createdBotId },
        { device },
      ) =>
        this.core.sessions.answerBotChange(
          sessionId,
          entryId,
          decision,
          keepSessions,
          fromDevice(device),
          createdBotId,
        ),
      'bots.dismissIdle': ({ botIds }) => this._bots.dismissIdle(botIds),
      'bots.uploadAvatar': ({ botId, mimeType, dataBase64, crop }) =>
        this._bots.uploadAvatar(botId, mimeType, dataBase64, crop),
      'bots.readAvatar': ({ botId, file }) => this.bots.readAvatar(botId, file),
      'bots.listTargets': async (params) => ({
        targets: await this._bots.listTargets(params?.botId, undefined, {
          allowCached: !params?.force,
        }),
      }),
      'bots.checkFolder': ({ hostId, path }) => this._bots.checkFolder({ hostId, path }),
      // The user's own @handle in a composer reaches even a private Bot.
      'bots.handoff': ({ requestId, ...params }) =>
        this.core.sessions.sends.onceSame(params.botId, requestId, () =>
          this.bots.handoff({ ...params, byUser: true }),
        ),
      'bots.detachSession': ({ sessionId }) => this._bots.detachSession(sessionId),
      'bots.copyAsMySession': ({ sessionId }) => this._bots.copyAsMySession(sessionId),
      'bots.channelsList': () => this._bots.listChannels(),
      'bots.channelConfigure': ({ channelKey, config }) =>
        this._bots.configureChannel(channelKey, config),
      'bots.channelBind': ({ botId, channelKey, binding }) =>
        this._bots.bindChannel(botId, channelKey, binding),
      'bots.channelTest': ({ channelKey, botId }) => this._bots.testChannel(channelKey, botId),
      'bots.channelPairStart': ({ channelKey, botId }) =>
        this._bots.startChannelPairing(channelKey, botId),
      'bots.channelConnect': ({ botId, channelKey, credentials }) =>
        this._bots.connectChannel(botId, channelKey, credentials),
      'bots.channelDisconnect': ({ botId, channelKey }) =>
        this._bots.disconnectChannel(botId, channelKey),
      'bots.channelOwnerUnbind': async ({ botId, channelKey, ownerId }) => {
        await this._bots.unbindChannelOwner(botId, channelKey, ownerId)
        return { ok: true as const }
      },
      'bots.channelGroupAnswer': async ({ botId, channelKey, chatId, join }) => {
        await this._bots.answerChannelGroup(botId, channelKey, chatId, join)
        return { ok: true as const }
      },
      'bots.channelGroupRemove': async ({ botId, channelKey, chatId }) => {
        await this._bots.removeChannelGroup(botId, channelKey, chatId)
        return { ok: true as const }
      },
      'bots.channelReplyAnswer': ({ botId, replyId, action, text }) =>
        this._bots.answerChannelReply(botId, replyId, action, text),
      'bots.webhookCreate': ({ botId, webhook }) => this._bots.createWebhook(botId, webhook),
      'bots.webhookUpdate': ({ botId, webhookId, changes }) =>
        this._bots.updateWebhook(botId, webhookId, changes),
      'bots.webhookRotate': ({ botId, webhookId }) =>
        this._bots.rotateWebhookSecret(botId, webhookId),
      'bots.webhookRemove': ({ botId, webhookId }) => this._bots.removeWebhook(botId, webhookId),
      'bots.workspaceList': ({ botId, path }) => this._bots.listWorkspace(botId, path),
      'bots.workspaceRead': ({ botId, path }, { device }) =>
        this._bots.readWorkspaceFile(botId, path, device !== null) as Promise<
          HostResult<'bots.workspaceRead'>
        >,
      'bots.workspaceClean': ({ botId, path }) => this._bots.cleanWorkspace(botId, path),
      'bots.workspaceReveal': ({ botId, path }, { device }) =>
        this._bots.revealWorkspace(botId, path, { remote: device !== null }),
      'bots.spaceList': ({ botId }) => this._bots.listSpace(botId),
      'bots.spaceAdd': ({ botId, name, bytes }) =>
        this._bots.addToSpace(botId, name, new Uint8Array(bytes)),
      'bots.memoryProposals': ({ botId }) => this._bots.listMemoryProposals(botId),
      'bots.answerMemoryProposal': ({ botId, sessionId, entryId, decision }, { device }) =>
        this._bots.answerMemoryProposal(botId, sessionId, entryId, () =>
          memoryCall(() =>
            this.core.sessions.answerMemory(sessionId, entryId, decision, fromDevice(device)),
          ),
        ),
      'permissions.respond': async (
        { sessionId, requestId, optionId, note, answers, values },
        { device },
      ) => {
        const answer = answers
          ? { answers }
          : values
            ? { values }
            : { optionId: optionId!, ...(note === undefined ? {} : { note }) }
        return this.respondPermission(sessionId, requestId, answer, fromDevice(device))
      },
      'bots.chats': (params) => this.bots.pages.chats(params),
      'bots.requests': (params) => this.bots.pages.requests(params),
      'bots.keptWork': ({ botId }) => this.bots.pages.keptWork(botId),
      'bots.webhookCalls': (params) => this.bots.pages.webhookCalls(params),
      'bots.channelGroups': (params) => this.bots.pages.channelGroups(params),
      'bots.prepareChat': (params, { portId }) => this.bots.prepareChat(params, portId),
      'bots.discardPrepared': (params, { portId }) => this.bots.discardPrepared(params, portId),
      'bots.listCommands': ({ botId, agentId, model }) =>
        this.bots.listCommands(botId, {
          ...(agentId !== undefined ? { agentId } : {}),
          ...(model !== undefined ? { model } : {}),
        }),
      'bots.groups': () => this.bots.groups.list(),
      'bots.createGroup': ({ name, botIds }) => this.bots.groups.create(name, botIds),
      'bots.renameGroup': ({ id, name }) => this.bots.groups.rename(id, name),
      'bots.deleteGroup': ({ id }) => this.bots.groups.delete(id),
      'bots.reorderGroups': ({ ids }) => this.bots.groups.reorder(ids),
      'bots.setGroup': ({ botId, groupId }) => this.bots.groups.assign(botId, groupId),
      'bots.applyPackAvatar': ({ botId, packId, avatarId, palette, bundle }) =>
        this.bots.applyPackAvatar(botId, packId, avatarId, palette, bundle),
      'avatarPacks.list': async () => ({ packs: await this.bots.avatarPacks.list() }),
      'avatarPacks.installFolder': ({ path: folderPath }) =>
        this.bots.avatarPacks.installFromFolder(folderPath),
      'avatarPacks.installMarketplace': async ({ id }) => {
        const { listing, files } = await this.parts.market.marketCommunity.download(
          id,
          'avatar-pack',
        )
        const outcome = await this.bots.avatarPacks.installFromFiles(
          files.map((f) => ({ path: f.path, bytes: new Uint8Array(f.data) })),
          {
            kind: 'marketplace',
            listingId: listing.id,
            handle: listing.handle,
            slug: listing.slug,
            version: listing.version,
          },
          { expectedVersion: listing.version },
        )
        if (!outcome.ok) {
          throw new HostError(
            'invalid_params',
            outcome.problems[0]?.message ?? 'Invalid avatar pack package.',
          )
        }
        await this.parts.market.marketCommunity.count(listing.id, listing.version, 'install')
        return { pack: outcome.pack }
      },
      'avatarPacks.remove': ({ id }) => this.bots.avatarPacks.remove(id),
      'avatarPacks.asset': async ({ packId, path: assetPath }) => {
        const dataUrl = await this.bots.avatarPacks.readAssetDataUrl(packId, assetPath)
        return dataUrl ? { dataUrl } : null
      },
      'avatarPacks.readAvatar': async ({ packId, avatarId }) => {
        const bundle = await this.bots.avatarPacks.readAvatarBundle(packId, avatarId)
        return bundle ? { bundle } : null
      },
      'avatarPacks.previewAsset': async ({ asset }) => {
        const dataUrl = await this.parts.market.marketIcons.waitedAvatarAsset(asset)
        return dataUrl ? { dataUrl } : null
      },
      'bots.grantConfirm': ({ botId, grant }) => this.bots.confirmGrant(botId, grant),
      'migration.detect': () => this.migration.detect(),
      'migration.cacheStatus': () => this.migration.cacheStatus(),
      'migration.clearCache': () => this.migration.clearCache(),
      'migration.scan': (params) => this.migration.scan(params),
      'migration.cancelScan': ({ scanId }) => this.migration.cancelScan(scanId),
      'migration.inspectOffline': (params) => this.migration.inspectOffline(params),
      'migration.apply': (params) => this.migration.apply(params),
    }
  }

  /** The webhook route changed in the settings. */
  webhookRouteChanged(route: HostSettings['webhookRoute']): void {
    this.webhookRoute = route
    this.syncWebhookRoute()
  }
}
