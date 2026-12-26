// The send_message tool: a message to another session, and a Bot's message with its grant.

import { PRODUCT_NAME } from '@shared/product'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import { callerLevelOfRank, grantLevelRank } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import type { HostBridgeRef } from '@shared/host-dispatch'
import type { FromBot, FromSession, AgentId } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import {
  isRanked,
  modeRank,
  startedCeiling,
  unrankedCeiling,
  FULL_ACCESS_RANK,
  startableModes,
  type RankedHarness,
  unrankedModeAllowed,
  inheritedMode,
  STARTED_MAX,
  normalizeModeAlias,
} from '../turns/started-mode'
import {
  type Args,
  hostArg,
  id,
  now,
  report,
  text,
  agent,
  option,
  mode,
  summarizeArg,
  omitted,
} from './args'
import { mapHostError, notAllowed, SessionToolError, invalid, notFound, busy } from './errors'
import type { SessionToolParts } from './parts'
import type {
  SessionToolsDeps,
  ToolDelivery,
  ToolSession,
  ToolSessionOrigin,
  ToolSwitchAgentResult,
} from './types'
import {
  result,
  titleOf,
  summaryToToolSession,
  modeText,
  choicesText,
  worktreeText,
  infoOf,
} from './text'
import { SessionAsks } from './asks'
import { followUpReport, botChatRefusal } from './bot-replies'
import { type StartPick, remotePickedValues } from '../turns/started-options'
import { isAncestorOf, WORKING } from './status'
import type { ModeRank } from '@shared/permission-modes'
import { LEVEL_NAMES } from './schema'
import { callingPlugin, pastCeiling } from './plugin-caller'
import type { SessionDispatcher } from '../lifecycle/session-dispatcher'

export class SessionSends {
  private readonly asks: SessionAsks

  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'agentLabel'
      | 'agentOptions'
      | 'agents'
      | 'botFolderWork'
      | 'botFolderWorkLevel'
      | 'botReportsWorkTo'
      | 'botSender'
      | 'canHandOff'
      | 'choices'
      | 'dispatcher'
      | 'handoffFollowUp'
      | 'info'
      | 'isDirectUserTurn'
      | 'mode'
      | 'name'
      | 'rearmBotWork'
      | 'requestBotGrant'
      | 'send'
      | 'sendFromBot'
      | 'starterRank'
      | 'switchAgent'
    >,
    private readonly parts: Pick<SessionToolParts, 'bots' | 'picks' | 'targets'>,
  ) {
    this.asks = new SessionAsks(deps, parts)
  }

  async send(caller: Caller, o: Args): Promise<CallToolResult> {
    const asker = this.asks.asker(caller, o)
    if (asker) return this.asks.ask(caller, asker, o)
    const ownerId = this.parts.targets.ownerId(caller)
    const external = caller.external !== undefined
    const value = text(o, 'text')
    const reported = external ? false : report(o)
    const urgent = now(o)
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    const botId = this.parts.bots.callerBot(caller)

    if (remoteHost && remoteHost.hostId) {
      let targetId = await this.parts.targets.resolveRemoteExternalTarget(
        caller,
        remoteHost,
        id(o, true)!,
        'send messages to',
      )
      let bot: FromBot | undefined
      let ownWorkBot: FromBot | undefined
      let remoteBotSession: ToolSession | null = null
      let remoteWantedLevel: BotGrantLevel = 'read'
      let remoteOrigin: ToolSessionOrigin | undefined
      let remoteSessionError: string | null = null
      let remoteWorktreeGone = false
      const ownerDirect = botId ? this.parts.bots.isOwnerDirectBot(caller) : false
      if (botId) {
        const { session, mode } = await this.parts.bots.inspectForBot(remoteHost, targetId, caller)
        targetId = session.id
        remoteBotSession = session
        remoteOrigin = session.origin
        remoteSessionError = session.error ?? null
        remoteWorktreeGone = session.worktreeGone === true
        const harness = harnessOf(session.agentId)
        const rank = mode && isRanked(harness) ? modeRank(harness, mode.id) : null
        remoteWantedLevel = callerLevelOfRank(rank)
        const level = await this.parts.bots.guardBot(
          caller,
          botId,
          session,
          remoteHost,
          'send',
          remoteWantedLevel,
        )
        if (level !== null) {
          bot = this.fromBot(botId, level)
        } else if (session.origin === 'bot_work' && session.botId === botId) {
          ownWorkBot = this.fromBot(
            botId,
            this.parts.bots.botLevelFor(caller, session, remoteHost) ?? 'commands',
          )
        }
      }
      const allowBotNow = Boolean(bot && ownerDirect && bot.level !== 'read')
      // 鉴权通过后、实际跨主机投递前，若目标可能是本机 Bot 派发的远端工作会话，显式重新武装任务状态。
      const shouldRearm =
        !bot && (!botId || remoteOrigin === 'bot_work' || remoteOrigin === undefined)
      const sendTo = async (sid: string, activeBot?: FromBot): Promise<ToolDelivery> => {
        const rearmed = shouldRearm ? await this.deps.rearmBotWork?.(remoteHost.hostId, sid) : null
        const reportFlag = followUpReport(
          this.deps,
          remoteHost.hostId,
          sid,
          ownerId,
          reported,
          rearmed,
        )
        const useNow = activeBot ? urgent && ownerDirect && activeBot.level !== 'read' : urgent
        const attributedBot = activeBot ?? ownWorkBot
        try {
          return await this.deps.dispatcher!.sendRemoteFromTool({
            originSessionId: ownerId,
            targetHost: remoteHost,
            targetSessionId: sid,
            text: value,
            now: useNow,
            report: reportFlag,
            ...(attributedBot ? { bot: attributedBot } : {}),
            ...(!activeBot && ownWorkBot ? { ownBotWork: true } : {}),
          })
        } catch (error) {
          await rearmed?.rollback().catch(() => {})
          throw error
        }
      }
      let delivery: ToolDelivery
      try {
        const res = await this.parts.targets.withRemoteNotFoundFallback(
          caller,
          remoteHost,
          targetId,
          (sid) => sendTo(sid, bot),
        )
        targetId = res.id
        delivery = res.value
      } catch (error) {
        if (
          bot &&
          botId &&
          remoteBotSession &&
          this.isBotGrantTooNarrowError(error) &&
          this.deps.requestBotGrant
        ) {
          const upgraded = await this.requestUpgradeForNarrowBotGrant(
            caller,
            remoteBotSession,
            remoteHost,
            bot.level,
            remoteWantedLevel,
          )
          bot = this.fromBot(botId, upgraded)
          try {
            const res = await this.parts.targets.withRemoteNotFoundFallback(
              caller,
              remoteHost,
              targetId,
              (sid) => sendTo(sid, bot),
            )
            targetId = res.id
            delivery = res.value
          } catch (retryError) {
            mapHostError(retryError, {
              worktreeGone: remoteWorktreeGone,
              sessionError: remoteSessionError,
            })
          }
        } else {
          mapHostError(error, {
            worktreeGone: remoteWorktreeGone,
            sessionError: remoteSessionError,
          })
        }
      }
      const label = `session ${targetId} on "${remoteHost.name}"`
      if (bot) return this.botSent(label, targetId, bot, delivery, urgent, allowBotNow)
      const message =
        delivery.delivered === 'sent'
          ? `Sent to ${label}.`
          : delivery.delivered === 'steered'
            ? `Sent into the running turn of ${label}.`
            : delivery.delivered === 'interrupted'
              ? `Stopped the running turn of ${label}; your message goes first in its next one.`
              : delivery.reason
                ? `Could not send it now (${delivery.reason}); queued for ${label}, it goes when its turn ends.`
                : `Queued for ${label}; it goes when its turn ends.`
      return result(message, {
        id: targetId,
        delivered: delivery.delivered,
        ...(delivery.reason ? { reason: delivery.reason } : {}),
      })
    }

    const session = this.parts.targets.localTarget(caller, id(o, true))
    this.parts.targets.ensureExternalOwnership(caller, session, 'send messages to')
    if (session.id === caller.sessionId) {
      throw notAllowed('You cannot send a message to your own session.')
    }
    if (session.origin === 'bot_main') {
      throw notAllowed(botChatRefusal(this.deps.canHandOff?.(caller.sessionId) === true))
    }
    if (session.origin === 'bot_work' && this.deps.handoffFollowUp) {
      let delivery: ToolDelivery | null
      try {
        delivery = await this.deps.handoffFollowUp(caller.sessionId, session.id, value, urgent)
      } catch (error) {
        mapHostError(error)
      }
      if (delivery) {
        const label = `"${titleOf(session)}" (id: ${session.id})`
        const suffix =
          'as a follow-up for the job you handed over; its answer still comes back here as one report.'
        const message =
          delivery.delivered === 'sent'
            ? `Sent to ${label} ${suffix}`
            : delivery.delivered === 'steered'
              ? `Sent into the running turn of ${label} ${suffix}`
              : delivery.delivered === 'interrupted'
                ? `Stopped the running turn of ${label}; your message goes first in its next one ${suffix}`
                : delivery.reason
                  ? `Could not send it now (${delivery.reason}); queued for ${label} ${suffix}`
                  : `Queued for ${label}; it goes when its turn ends, ${suffix}`
        return result(message, {
          id: session.id,
          delivered: delivery.delivered,
          ...(delivery.reason ? { reason: delivery.reason } : {}),
        })
      }
    }
    if (botId) {
      const wantedLevel = callerLevelOfRank(this.deps.starterRank(session.id))
      let level = await this.parts.bots.guardBot(caller, botId, session, null, 'send', wantedLevel)
      const isCollaborativeOwnWork =
        level === null &&
        session.origin === 'bot_work' &&
        session.botId === botId &&
        session.botVisibility === 'project'
      if (isCollaborativeOwnWork) {
        level = this.parts.bots.botLevelFor(caller, session, null)
      }
      if (level !== null) {
        if (!this.deps.sendFromBot) {
          throw notAllowed("Writing into the user's sessions is not available on this host.")
        }
        const ownerDirect = this.parts.bots.isOwnerDirectBot(caller)
        const allowNow = ownerDirect && level !== 'read'
        const rearmed = isCollaborativeOwnWork
          ? await this.deps.rearmBotWork?.(null, session.id)
          : null
        const botReportFlag = isCollaborativeOwnWork
          ? followUpReport(this.deps, null, session.id, caller.sessionId, reported, rearmed)
          : reported
        const sendBotMessage = async (activeLevel: BotGrantLevel) => {
          const bot = this.fromBot(botId, activeLevel)
          const from: FromSession = {
            sessionId: caller.sessionId,
            title: this.deps.name(caller.sessionId),
            ...(botReportFlag ? {} : { report: false }),
            bot,
          }
          const useNow = urgent && ownerDirect && activeLevel !== 'read'
          const delivery = useNow
            ? await this.deps.sendFromBot!(session.id, value, from, { now: true })
            : await this.deps.sendFromBot!(session.id, value, from)
          return { bot, delivery }
        }
        let sent: { bot: FromBot; delivery: ToolDelivery }
        try {
          sent = await sendBotMessage(level)
        } catch (error) {
          if (this.isBotGrantTooNarrowError(error) && this.deps.requestBotGrant) {
            try {
              const upgraded = await this.requestUpgradeForNarrowBotGrant(
                caller,
                session,
                null,
                level,
                wantedLevel,
              )
              sent = await sendBotMessage(upgraded)
            } catch (retryError) {
              await rearmed?.rollback().catch(() => {})
              if (retryError instanceof SessionToolError) throw retryError
              mapHostError(retryError, {
                worktreeGone: session.worktreeGone === true,
                sessionError: session.error ?? null,
              })
            }
          } else {
            await rearmed?.rollback().catch(() => {})
            mapHostError(error, {
              worktreeGone: session.worktreeGone === true,
              sessionError: session.error ?? null,
            })
          }
        }
        return this.botSent(
          `"${titleOf(session)}" (id: ${session.id})`,
          session.id,
          sent.bot,
          sent.delivery,
          urgent,
          allowNow,
        )
      }
    }
    // 鉴权通过且未走 handoffFollowUp / sendFromBot 时，向本地 bot_work 返工前显式重新武装任务状态。
    const rearmed =
      session.origin === 'bot_work' ? await this.deps.rearmBotWork?.(null, session.id) : null
    const localReportFlag =
      session.origin === 'bot_work'
        ? followUpReport(this.deps, null, session.id, ownerId, reported, rearmed)
        : reported
    const ownWorkBot =
      botId && session.origin === 'bot_work' && session.botId === botId
        ? this.fromBot(botId, this.parts.bots.botLevelFor(caller, session, null) ?? 'commands')
        : undefined
    let delivery: ToolDelivery
    try {
      delivery = await this.deps.send(
        session.id,
        value,
        {
          sessionId: ownerId,
          title: caller.external ? caller.external.label : this.deps.name(caller.sessionId),
          ...(localReportFlag ? {} : { report: false }),
          ...(ownWorkBot ? { bot: ownWorkBot } : {}),
        },
        urgent,
      )
    } catch (error) {
      await rearmed?.rollback().catch(() => {})
      mapHostError(error, {
        worktreeGone: session.worktreeGone === true,
        sessionError: session.error ?? null,
      })
    }
    const { delivered, reason } = delivery
    const title = titleOf(session)
    const label = `"${title}" (id: ${session.id})`
    const message =
      delivered === 'sent'
        ? `Sent to ${label}.`
        : delivered === 'steered'
          ? `Sent into the running turn of ${label}.`
          : delivered === 'interrupted'
            ? `Stopped the running turn of ${label}; your message goes first in its next one.`
            : reason
              ? `Could not send it now (${reason}); queued for ${label}, it goes when its turn ends.`
              : `Queued for ${label}; it goes when its turn ends.`
    return result(message, { id: session.id, delivered, ...(reason ? { reason } : {}) })
  }

  /** Switches an existing idle local or paired-host session's agent or options in place. */
  async switchAgent(caller: Caller, o: Args): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const external = caller.external !== undefined
    const rawTargetId = id(o, true)!
    const askedAgent = agent(o)
    const pick: StartPick = {
      model: option(o, 'model'),
      effort: option(o, 'effort'),
      serviceTier: option(o, 'service_tier'),
    }
    const rawWantedMode = mode(o)
    const summarize = summarizeArg(o)
    const followUpText = omitted(o.text) ? undefined : text(o, 'text')
    const reported = external ? false : report(o)

    if (
      askedAgent === undefined &&
      pick.model === undefined &&
      pick.effort === undefined &&
      pick.serviceTier === undefined &&
      rawWantedMode === undefined
    ) {
      throw invalid(
        'Specify at least one of agent, model, effort, service_tier, or mode to switch.',
      )
    }

    const callerInfo = external ? null : this.deps.info(caller.sessionId)
    if (!external && !callerInfo) throw notFound(caller.sessionId)
    if (
      callerInfo &&
      callerInfo.startedBy !== null &&
      callerInfo.origin !== 'bot_work' &&
      callerInfo.origin !== 'bot_main'
    ) {
      throw notAllowed(
        'A session started by another session cannot switch another session’s agent or model.',
      )
    }

    const botId = this.parts.bots.callerBot(caller)
    const isProjectBotRoutine =
      callerInfo?.origin === 'routine' &&
      botId !== null &&
      this.deps.botFolderWork?.(caller.sessionId) !== true
    const isProjectBotWork =
      callerInfo?.origin === 'bot_work' && this.deps.botFolderWork?.(caller.sessionId) !== true
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    if ((isProjectBotWork || isProjectBotRoutine) && remoteHost !== null) {
      throw notAllowed(
        "A Bot work session in a project may only switch local sub-sessions inside that project; only work in the Bot's own folder may reach paired computers.",
      )
    }

    if (remoteHost && remoteHost.hostId) {
      return this.switchAgentRemote(caller, ownerId, botId, remoteHost, {
        rawTargetId,
        askedAgent,
        pick,
        rawWantedMode,
        summarize,
        followUpText,
        reported,
      })
    }

    const session = this.parts.targets.localTarget(caller, rawTargetId)
    this.parts.targets.ensureExternalOwnership(caller, session, 'switch')
    if (!external && session.id === caller.sessionId) {
      throw notAllowed('You cannot switch your own session.')
    }
    if (session.origin === 'bot_main') {
      throw notAllowed('You cannot switch a Bot main conversation.')
    }
    if (session.origin === 'subagent') {
      throw notFound(session.id)
    }
    if (!external && isAncestorOf(caller.sessionId, session.id, (sid) => this.deps.info(sid))) {
      throw notAllowed('You cannot switch an ancestor session.')
    }
    if (!botId && session.origin === 'bot_work' && session.botVisibility !== 'project') {
      throw notAllowed('You cannot switch another Bot’s private work session.')
    }
    if ((isProjectBotWork || isProjectBotRoutine) && session.startedBy !== ownerId) {
      throw notAllowed(
        'A Bot work session in a project may only switch sub-sessions that it started.',
      )
    }

    let botUserLevel: BotGrantLevel | null = null
    let effectiveBotGrant: BotGrantLevel | null = null
    if (botId) {
      const targetRank = this.deps.starterRank(session.id)
      const wantedLevel = callerLevelOfRank(targetRank)
      botUserLevel = await this.parts.bots.guardBot(
        caller,
        botId,
        session,
        null,
        'manage',
        wantedLevel,
      )
      // The Bot's own folder needs no grant, so its work keeps the level it was given.
      const folderLevel =
        session.origin === 'bot_work' && session.botId === botId
          ? (this.deps.botFolderWorkLevel?.(session.id, botId) ?? null)
          : null
      effectiveBotGrant =
        botUserLevel ??
        folderLevel ??
        this.parts.bots.botLevelFor(caller, session, null) ??
        'commands'
    }

    if (session.archived) {
      throw notAllowed(
        `"${titleOf(session)}" is archived. Call unarchive_session first before switching its agent or model.`,
      )
    }
    if (WORKING.has(session.status)) throw busy(session)
    if (session.worktreeGone) {
      throw new SessionToolError(
        'not_allowed',
        session.error ??
          "This session's worktree and its branch were removed, so it cannot be switched.",
        { worktree_gone: true },
      )
    }
    if (!this.deps.switchAgent) {
      throw notAllowed('Switching a session agent in place is not available on this host.')
    }

    const targetAgentId = askedAgent ?? session.agentId
    this.parts.picks.checkAgent(targetAgentId)
    const targetHarness = harnessOf(targetAgentId)
    const targetRanked = this.parts.picks.isRankedTarget(targetHarness)
    const targetAgentName =
      this.deps.agents().find((status) => status.id === targetAgentId)?.name ??
      this.deps.agentLabel?.(targetAgentId) ??
      targetAgentId

    const { starter: callerStarter, scope } = await this.parts.picks.standing(
      caller,
      targetAgentId,
      {
        projectPath: session.projectPath,
        sessionId: session.id,
      },
    )
    const botGrantRank: ModeRank | null =
      effectiveBotGrant !== null ? ((grantLevelRank(effectiveBotGrant) + 1) as ModeRank) : null
    const baseCeiling: ModeRank = targetRanked
      ? scope === 'same-scope'
        ? startedCeiling(callerStarter, targetHarness, null, 'same-scope')
        : startedCeiling(
            callerStarter,
            targetHarness,
            (await this.parts.picks.agentModeOf(targetAgentId, caller.sessionId))?.mode ?? null,
            'cross-scope',
          )
      : unrankedCeiling(callerStarter, scope)
    const effectiveCeiling: ModeRank =
      botGrantRank !== null ? (Math.min(baseCeiling, botGrantRank) as ModeRank) : baseCeiling
    const allowFullAccess =
      targetRanked &&
      scope === 'same-scope' &&
      effectiveCeiling >= FULL_ACCESS_RANK &&
      this.parts.picks.allowsFullAccess(targetAgentId)

    let resolvedRankedMode: string | undefined
    let unrankedModeEntry: { optionId: string; value: string } | undefined
    if (rawWantedMode !== undefined) {
      const resolved = await this.parts.picks.resolveWantedMode(
        targetAgentId,
        rawWantedMode,
        {
          starter:
            botGrantRank !== null
              ? callerStarter !== null
                ? (Math.min(callerStarter, botGrantRank) as ModeRank)
                : botGrantRank
              : callerStarter,
          scope,
        },
        caller,
      )
      if (resolved.kind === 'ranked') {
        const allowed = startableModes(targetHarness as RankedHarness, effectiveCeiling, {
          allowFullAccess,
        })
        if (!allowed.includes(resolved.mode)) {
          const rank = modeRank(targetHarness as RankedHarness, resolved.mode) ?? 1
          const reason =
            botGrantRank !== null && rank > botGrantRank
              ? `exceeds this Bot's ${LEVEL_NAMES[effectiveBotGrant!]} grant ceiling`
              : callingPlugin(caller) !== null && rank > effectiveCeiling
                ? pastCeiling(caller, effectiveCeiling)
                : scope !== 'same-scope' &&
                    modeRank(targetHarness as RankedHarness, resolved.mode) === FULL_ACCESS_RANK
                  ? 'full access is not allowed across this scope'
                  : !allowFullAccess &&
                      modeRank(targetHarness as RankedHarness, resolved.mode) === FULL_ACCESS_RANK
                    ? `${targetAgentName} does not offer full access in this environment`
                    : "exceeds your session's permission ceiling"
          throw notAllowed(
            `${targetAgentName} mode ${resolved.mode} cannot be set here: ${reason}.`,
          )
        }
        resolvedRankedMode = resolved.mode
      } else {
        if (!unrankedModeAllowed(resolved.value, effectiveCeiling)) {
          throw notAllowed(
            `${targetAgentName} mode ${resolved.value} ${pastCeiling(caller, effectiveCeiling)}.`,
          )
        }
        unrankedModeEntry = { optionId: resolved.optionId, value: resolved.value }
      }
    }

    const currentMode = await this.deps.mode(session.id)
    const currentChoices = await this.deps.choices(session.id)
    const currentHarness = harnessOf(session.agentId)
    const targetCurrentRank: ModeRank | null =
      this.deps.starterRank(session.id) ??
      (currentMode && isRanked(currentHarness) ? modeRank(currentHarness, currentMode.id) : null)

    let options: Record<string, string | boolean> = {}
    const hasPick =
      pick.model !== undefined || pick.effort !== undefined || pick.serviceTier !== undefined
    if (hasPick) {
      let seedCarried: Record<string, string | boolean> = {}
      let seededModelKey: string | undefined
      if (targetAgentId === session.agentId && pick.model === undefined && currentChoices.model) {
        const modelOpt = this.deps
          .agentOptions(targetAgentId)
          ?.config.find((opt) => opt.category === 'model' && opt.type === 'select')
        if (modelOpt) {
          seedCarried = { [modelOpt.id]: currentChoices.model.id }
          seededModelKey = modelOpt.id
        }
      }
      options = await this.parts.picks.picked(targetAgentId, seedCarried, pick)
      if (seededModelKey !== undefined && pick.model === undefined) {
        delete options[seededModelKey]
      }
    }
    if (unrankedModeEntry) {
      options = { ...options, [unrankedModeEntry.optionId]: unrankedModeEntry.value }
    }

    const crossAgent = targetAgentId !== session.agentId
    let modeLowered = false
    if (crossAgent && resolvedRankedMode === undefined && targetRanked) {
      const desiredRank: ModeRank =
        targetCurrentRank !== null
          ? (Math.min(targetCurrentRank, effectiveCeiling) as ModeRank)
          : effectiveCeiling
      const clampedMode = inheritedMode(targetHarness, desiredRank, {
        allowFullAccess: desiredRank >= FULL_ACCESS_RANK && allowFullAccess,
      })
      resolvedRankedMode = clampedMode
      const clampedRank = modeRank(targetHarness, clampedMode) ?? 1
      modeLowered = targetCurrentRank !== null && clampedRank < targetCurrentRank
    }

    let bot: FromBot | undefined
    let ownWorkBot: FromBot | undefined
    let from: FromSession | undefined
    let botUserSession = false
    let rearmed: { rollback(): Promise<void> } | null = null

    if (botId && botUserLevel !== null) {
      bot = this.fromBot(botId, botUserLevel)
      botUserSession = true
      from = {
        sessionId: caller.sessionId,
        title: this.deps.name(caller.sessionId),
        ...(reported ? {} : { report: false }),
        bot,
      }
    } else if (followUpText !== undefined) {
      if (session.origin === 'bot_work') {
        rearmed = (await this.deps.rearmBotWork?.(null, session.id)) ?? null
      }
      const localReportFlag =
        session.origin === 'bot_work'
          ? followUpReport(this.deps, null, session.id, ownerId, reported, rearmed)
          : reported
      ownWorkBot =
        botId && session.origin === 'bot_work' && session.botId === botId
          ? this.fromBot(botId, effectiveBotGrant ?? 'commands')
          : undefined
      from = {
        sessionId: ownerId,
        title: external ? caller.external!.label : this.deps.name(caller.sessionId),
        ...(localReportFlag ? {} : { report: false }),
        ...(ownWorkBot ? { bot: ownWorkBot } : {}),
      }
    }

    let outcome: ToolSwitchAgentResult
    try {
      outcome = await this.deps.switchAgent(session.id, {
        agentId: targetAgentId,
        ...(Object.keys(options).length > 0 ? { options } : {}),
        ...(resolvedRankedMode !== undefined ? { mode: resolvedRankedMode } : {}),
        maxRank: effectiveCeiling,
        ...(summarize ? { summarize: true } : {}),
        ...(followUpText !== undefined ? { text: followUpText } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(botUserSession ? { botUserSession: true } : {}),
      })
    } catch (error) {
      await rearmed?.rollback().catch(() => {})
      mapHostError(error, {
        sessionError: session.error ?? null,
      })
    }

    const updated =
      this.deps.info(session.id) ??
      summaryToToolSession(outcome.summary, session.startedBy === ownerId, ownerId)
    return this.formatSwitchAgentResult({
      updated,
      ownerId,
      external,
      outcome,
      modeLowered,
      bot,
      followUpSent: followUpText !== undefined,
      reported,
    })
  }

  private async switchAgentRemote(
    caller: Caller,
    ownerId: string,
    botId: string | null,
    remoteHost: HostBridgeRef,
    params: {
      rawTargetId: string
      askedAgent?: AgentId
      pick: StartPick
      rawWantedMode?: string
      summarize: boolean
      followUpText?: string
      reported: boolean
    },
  ): Promise<CallToolResult> {
    const external = caller.external !== undefined
    const dispatcher = this.deps.dispatcher!
    let targetId = await this.parts.targets.resolveRemoteExternalTarget(
      caller,
      remoteHost,
      params.rawTargetId,
      'switch',
    )

    let inspected: Awaited<ReturnType<SessionDispatcher['inspectRemoteSession']>>
    try {
      const res = await this.parts.targets.withRemoteNotFoundFallback(
        caller,
        remoteHost,
        targetId,
        (sid) => dispatcher.inspectRemoteSession(remoteHost.hostId!, sid),
      )
      targetId = res.id
      inspected = res.value
    } catch (error) {
      mapHostError(error, { host: remoteHost })
    }

    const remoteSession = summaryToToolSession(
      inspected.summary,
      dispatcher.isRemoteStartedBy(ownerId, remoteHost.hostId!, targetId),
      ownerId,
    )
    if (remoteSession.origin === 'bot_main') {
      throw notAllowed('You cannot switch a Bot main conversation.')
    }
    if (remoteSession.origin === 'subagent') {
      throw notFound(targetId)
    }
    if (
      !botId &&
      remoteSession.origin === 'bot_work' &&
      remoteSession.botVisibility !== 'project'
    ) {
      throw notAllowed('You cannot switch another Bot’s private work session.')
    }

    const currentHarness = harnessOf(remoteSession.agentId)
    const targetCurrentRank: ModeRank | null =
      inspected.mode && isRanked(currentHarness)
        ? modeRank(currentHarness, inspected.mode.id)
        : null

    let botUserLevel: BotGrantLevel | null = null
    let effectiveBotGrant: BotGrantLevel | null = null
    if (botId) {
      const wantedLevel = callerLevelOfRank(targetCurrentRank)
      botUserLevel = await this.parts.bots.guardBot(
        caller,
        botId,
        remoteSession,
        remoteHost,
        'manage',
        wantedLevel,
      )
      effectiveBotGrant =
        botUserLevel ?? this.parts.bots.botLevelFor(caller, remoteSession, remoteHost) ?? 'commands'
    }

    if (remoteSession.archived) {
      throw notAllowed(
        `"${titleOf(remoteSession)}" on "${remoteHost.name}" is archived. Call unarchive_session first before switching its agent or model.`,
      )
    }
    if (WORKING.has(remoteSession.status)) throw busy(remoteSession)
    if (remoteSession.worktreeGone) {
      throw new SessionToolError(
        'not_allowed',
        remoteSession.error ??
          `Session "${titleOf(remoteSession)}" on "${remoteHost.name}" has a removed worktree and cannot be switched.`,
        { worktree_gone: true, host_id: remoteHost.hostId, host_name: remoteHost.name },
      )
    }

    const targetAgentId = params.askedAgent ?? remoteSession.agentId
    let catalog: Awaited<ReturnType<SessionDispatcher['listRemoteAgents']>>
    try {
      catalog = await dispatcher.listRemoteAgents(remoteHost.hostId!, targetAgentId)
    } catch (error) {
      mapHostError(error, { host: remoteHost })
    }
    const chosenAgent = catalog.agents.find((entry) => entry.id === targetAgentId)
    if (!chosenAgent) {
      throw new SessionToolError(
        'not_found',
        `No agent ${targetAgentId} on "${remoteHost.name}". Call list_agents(host: "${remoteHost.hostId}") to see available agents.`,
      )
    }
    if (chosenAgent.status === 'not_installed') {
      throw notAllowed(`${chosenAgent.name} is not installed on "${remoteHost.name}".`)
    }

    const targetHarness = harnessOf(chosenAgent.id)
    const targetRanked = this.parts.picks.isRankedTarget(targetHarness, chosenAgent)
    if (
      targetAgentId === remoteSession.agentId &&
      params.pick.model === undefined &&
      params.pick.effort !== undefined &&
      inspected.choices.model !== null &&
      chosenAgent.models !== null
    ) {
      const currentModelEntry = chosenAgent.models.find((m) => m.id === inspected.choices.model!.id)
      if (currentModelEntry && currentModelEntry.efforts !== null) {
        if (currentModelEntry.efforts.length === 0) {
          throw invalid(
            `${chosenAgent.name}'s model ${currentModelEntry.id} on "${remoteHost.name}" offers no choice of effort. Leave effort out.`,
          )
        }
        if (!currentModelEntry.efforts.includes(params.pick.effort)) {
          throw invalid(
            `${chosenAgent.name}'s model ${currentModelEntry.id} on "${remoteHost.name}" has no effort ${params.pick.effort}. Its efforts: ${currentModelEntry.efforts.join(', ')}.`,
          )
        }
      }
    }
    const picked = remotePickedValues(chosenAgent, params.pick, remoteHost.name)
    if ('error' in picked) throw invalid(picked.error)
    const options: Record<string, string | boolean> = { ...picked.options }

    const { starter: callerStarter, scope } = await this.parts.picks.standing(
      caller,
      chosenAgent.id,
      {
        projectPath: remoteSession.projectPath,
        hostId: remoteHost.hostId,
      },
    )
    const botGrantRank: ModeRank | null =
      effectiveBotGrant !== null ? ((grantLevelRank(effectiveBotGrant) + 1) as ModeRank) : null
    const baseCeiling: ModeRank = targetRanked
      ? scope === 'same-scope'
        ? (callerStarter ?? FULL_ACCESS_RANK)
        : chosenAgent.startMode !== undefined
          ? startedCeiling(callerStarter, targetHarness, chosenAgent.startMode, 'cross-scope')
          : (Math.min(callerStarter ?? STARTED_MAX, STARTED_MAX) as ModeRank)
      : unrankedCeiling(callerStarter, scope)
    const effectiveCeiling: ModeRank =
      botGrantRank !== null ? (Math.min(baseCeiling, botGrantRank) as ModeRank) : baseCeiling
    const allowRemoteFull =
      targetRanked &&
      scope === 'same-scope' &&
      effectiveCeiling >= FULL_ACCESS_RANK &&
      chosenAgent.offersFullAccess

    let resolvedMode: string | undefined
    if (params.rawWantedMode !== undefined) {
      if (!targetRanked) {
        const unrankedModes = chosenAgent.modes ?? []
        if (unrankedModes.length === 0) {
          throw notAllowed(
            `The mode of ${chosenAgent.name} on "${remoteHost.name}" cannot be chosen here. Leave mode out.`,
          )
        }
        const trimmed = params.rawWantedMode.trim()
        const lower = trimmed.toLowerCase()
        const matched =
          unrankedModes.find((m) => m.id === trimmed) ??
          unrankedModes.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower)
        if (!matched) {
          throw notAllowed(
            `${chosenAgent.name} on "${remoteHost.name}" has no mode ${params.rawWantedMode}.`,
          )
        }
        if (!unrankedModeAllowed(matched.id, effectiveCeiling)) {
          throw notAllowed(
            `${chosenAgent.name} on "${remoteHost.name}" mode ${matched.id} ${pastCeiling(caller, effectiveCeiling)}.`,
          )
        }
        options.mode = matched.id
        resolvedMode = matched.id
      } else {
        const normalized = normalizeModeAlias(targetHarness, params.rawWantedMode)
        if (!startableModes(targetHarness, FULL_ACCESS_RANK).includes(normalized)) {
          throw notAllowed(
            `${chosenAgent.name} on "${remoteHost.name}" has no mode ${params.rawWantedMode}.`,
          )
        }
        const allowed = startableModes(targetHarness, effectiveCeiling, {
          allowFullAccess: allowRemoteFull,
        })
        if (!allowed.includes(normalized)) {
          const rank = modeRank(targetHarness, normalized) ?? 1
          const reason =
            botGrantRank !== null && rank > botGrantRank
              ? `exceeds this Bot's ${LEVEL_NAMES[effectiveBotGrant!]} grant ceiling`
              : callingPlugin(caller) !== null && rank > effectiveCeiling
                ? pastCeiling(caller, effectiveCeiling)
                : scope !== 'same-scope' && modeRank(targetHarness, normalized) === FULL_ACCESS_RANK
                  ? 'full access is not allowed across this scope'
                  : !allowRemoteFull && modeRank(targetHarness, normalized) === FULL_ACCESS_RANK
                    ? `${chosenAgent.name} on "${remoteHost.name}" does not offer full access`
                    : "exceeds your session's permission ceiling"
          throw notAllowed(
            `${chosenAgent.name} on "${remoteHost.name}" mode ${normalized} cannot be set here: ${reason}.`,
          )
        }
        resolvedMode = normalized
      }
    }

    const crossAgent = targetAgentId !== remoteSession.agentId
    let modeLowered = false
    if (crossAgent && resolvedMode === undefined && targetRanked) {
      const desiredRank: ModeRank =
        targetCurrentRank !== null
          ? (Math.min(targetCurrentRank, effectiveCeiling) as ModeRank)
          : effectiveCeiling
      const clampedMode = inheritedMode(targetHarness, desiredRank, {
        allowFullAccess: desiredRank >= FULL_ACCESS_RANK && allowRemoteFull,
      })
      resolvedMode = clampedMode
      const clampedRank = modeRank(targetHarness, clampedMode) ?? 1
      modeLowered = targetCurrentRank !== null && clampedRank < targetCurrentRank
    }

    let bot: FromBot | undefined
    let ownWorkBot: FromBot | undefined
    let botUserSession = false
    if (botId && botUserLevel !== null) {
      bot = this.fromBot(botId, botUserLevel)
      botUserSession = true
    } else if (botId && remoteSession.origin === 'bot_work' && remoteSession.botId === botId) {
      ownWorkBot = this.fromBot(botId, effectiveBotGrant ?? 'commands')
    }

    const shouldRearm =
      params.followUpText !== undefined &&
      !bot &&
      (!botId || remoteSession.origin === 'bot_work' || remoteSession.origin === undefined)
    const rearmed = shouldRearm
      ? ((await this.deps.rearmBotWork?.(remoteHost.hostId, targetId)) ?? null)
      : null
    const reportFlag =
      params.followUpText !== undefined
        ? this.deps.botReportsWorkTo?.(remoteHost.hostId, targetId, ownerId) === true
          ? false
          : params.reported
        : false
    const attributedBot = bot ?? ownWorkBot

    let outcome: ToolSwitchAgentResult
    try {
      outcome = await dispatcher.switchRemoteSessionAgentFromTool({
        originSessionId: ownerId,
        targetHost: remoteHost,
        targetSessionId: targetId,
        agentId: chosenAgent.id,
        agentName: chosenAgent.name,
        ...(Object.keys(options).length > 0 ? { options } : {}),
        ...(resolvedMode !== undefined ? { mode: resolvedMode } : {}),
        maxRank: effectiveCeiling,
        ...(params.summarize ? { summarize: true } : {}),
        ...(params.followUpText !== undefined ? { text: params.followUpText } : {}),
        report: reportFlag,
        ...(attributedBot ? { bot: attributedBot } : {}),
        ...(botUserSession ? { botUserSession: true } : {}),
      })
    } catch (error) {
      await rearmed?.rollback().catch(() => {})
      mapHostError(error, {
        host: remoteHost,
        sessionError: remoteSession.error ?? null,
      })
    }

    const updated = summaryToToolSession(
      outcome.summary,
      dispatcher.isRemoteStartedBy(ownerId, remoteHost.hostId!, targetId),
      ownerId,
    )
    return this.formatSwitchAgentResult({
      updated,
      ownerId,
      external,
      outcome,
      modeLowered,
      bot,
      remote: { hostId: remoteHost.hostId!, hostName: remoteHost.name },
      followUpSent: params.followUpText !== undefined,
      reported: reportFlag,
    })
  }

  private formatSwitchAgentResult(params: {
    updated: ToolSession
    ownerId: string
    external: boolean
    outcome: ToolSwitchAgentResult
    modeLowered: boolean
    bot?: FromBot
    remote?: { hostId: string | null; hostName: string }
    followUpSent: boolean
    reported: boolean
  }): CallToolResult {
    const {
      updated,
      ownerId,
      external,
      outcome,
      modeLowered,
      bot,
      remote,
      followUpSent,
      reported,
    } = params
    const where = remote ? ` on "${remote.hostName}"` : ''
    const agentChanged = outcome.previousAgentId !== updated.agentId
    const lead = agentChanged
      ? `Switched "${titleOf(updated)}" (id: ${updated.id}${where}) from ${outcome.previousAgentId} to ${updated.agentId}`
      : outcome.switched
        ? `Updated "${titleOf(updated)}" (id: ${updated.id}, agent: ${updated.agentId}${where})`
        : `"${titleOf(updated)}" (id: ${updated.id}, agent: ${updated.agentId}${where}) already matches the requested configuration`
    const details = `${modeText(outcome.mode)}${choicesText(outcome.choices)}${worktreeText(updated)}.`
    const loweredNote = modeLowered
      ? " Permission mode was narrowed to stay within your session's permission ceiling."
      : ''
    let followUpNote = ''
    if (followUpSent && outcome.delivery) {
      const botNote = bot
        ? ` Its turn runs at most ${LEVEL_NAMES[bot.level]}, and no wider than the session's own mode.`
        : ''
      const reportNote = external
        ? ' Use get_session or read_session_history to check progress and read the reply.'
        : reported
          ? ` ${PRODUCT_NAME} will report back when its turn ends; do not poll in a loop.`
          : ''
      followUpNote =
        outcome.delivery.delivered === 'queued'
          ? ` Queued the follow-up prompt.${botNote}${reportNote}`
          : ` Sent the follow-up prompt.${botNote}${reportNote}`
    }
    return result(`${lead}${details}${loweredNote}${followUpNote}`, {
      ...infoOf(updated, ownerId, undefined, outcome.mode, outcome.choices, remote),
      previous_agent: outcome.previousAgentId,
      switched: outcome.switched,
      ...(modeLowered ? { mode_lowered: true } : {}),
      ...(outcome.delivery
        ? {
            delivered: outcome.delivery.delivered,
            ...(outcome.delivery.reason ? { reason: outcome.delivery.reason } : {}),
          }
        : {}),
      ...(bot ? { level: bot.level } : {}),
    })
  }

  /** Who the Bot is, for its message in the user's session, and the level it had. */
  private fromBot(botId: string, level: BotGrantLevel): FromBot {
    const sender = this.deps.botSender?.(botId)
    return {
      id: botId,
      name: sender?.name ?? 'Bot',
      ...(sender?.avatar ? { avatar: sender.avatar } : {}),
      level,
    }
  }

  /** Whether `error` indicates `botTurnPlan === null` (target session mode exceeds the Bot's grant). */
  private isBotGrantTooNarrowError(error: unknown): boolean {
    if (error instanceof HostError) {
      const data = error.data as { botGrantTooNarrow?: unknown } | undefined
      if (data?.botGrantTooNarrow === true) return true
    }
    if (error instanceof Error) {
      return error.message.includes("to this Bot's level in this session")
    }
    return false
  }

  /** Prompts a grant upgrade card when a target session's mode exceeds the Bot's current project grant. */
  private async requestUpgradeForNarrowBotGrant(
    caller: Caller,
    session: ToolSession,
    remoteHost: HostBridgeRef | null,
    currentLevel: BotGrantLevel,
    wantedLevel: BotGrantLevel,
  ): Promise<BotGrantLevel> {
    const projectPath = session.projectOwner ?? session.projectPath
    const targetLevel: BotGrantLevel =
      grantLevelRank(wantedLevel) > grantLevelRank(currentLevel) ? wantedLevel : 'full'
    const refused = await this.deps.requestBotGrant!(
      caller.sessionId,
      { hostId: remoteHost?.hostId ?? null, projectPath },
      targetLevel,
      `Upgrade access to work with "${titleOf(session)}" (currently ${LEVEL_NAMES[currentLevel]})`,
    )
    if (refused !== null) throw notAllowed(refused)
    const upgraded = this.parts.bots.botLevelFor(caller, session, remoteHost)
    if (!upgraded || grantLevelRank(upgraded) <= grantLevelRank(currentLevel)) {
      throw notAllowed(
        `This Bot's grant for ${projectPath} was not widened beyond ${LEVEL_NAMES[currentLevel]}.`,
      )
    }
    return upgraded
  }

  /** What a Bot is told after writing into one of the user's sessions. */
  private botSent(
    label: string,
    targetId: string,
    bot: FromBot,
    delivery: ToolDelivery,
    urgent: boolean,
    allowNow = false,
  ): CallToolResult {
    const at = `at most ${LEVEL_NAMES[bot.level]}, and no wider than the session's own mode`
    const reason =
      urgent && !allowNow
        ? "a Bot's message cannot interrupt the user's turn at this grant/entry level"
        : delivery.reason
    const message =
      delivery.delivered === 'steered'
        ? `Sent into the running turn of ${label}; its turn runs ${at}.`
        : delivery.delivered === 'interrupted'
          ? `Stopped the running turn of ${label}; the Bot's message goes first in its next turn, ${at}.`
          : delivery.delivered === 'queued'
            ? reason
              ? `Could not send it now (${reason}); queued for the user's session ${label}; it starts a turn of its own once the session is idle, ${at}.`
              : `Queued for the user's session ${label}; it starts a turn of its own once the session is idle, ${at}.`
            : `Sent to the user's session ${label}; its turn runs ${at}.`
    return result(message, {
      id: targetId,
      delivered: delivery.delivered,
      level: bot.level,
      ...(reason ? { reason } : {}),
    })
  }
}
