// The send_message tool: a message to another session, and a Bot's message with its grant.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import { callerLevelOfRank, grantLevelRank } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import type { FromBot, FromSession } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import { isRanked, modeRank } from '../turns/started-mode'
import { type Args, hostArg, id, now, report, text } from './args'
import type { SessionToolsDeps, ToolDelivery, ToolSession, ToolSessionOrigin } from './deps'
import { mapHostError, notAllowed, SessionToolError } from './errors'
import type { SessionToolParts } from './parts'
import { result, titleOf } from './results'

const LEVEL_NAMES: Record<BotGrantLevel, string> = {
  read: 'read-only',
  write: 'read-write files',
  commands: 'read-write + commands',
  full: 'full access',
}

export class SessionSends {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'botReportsWorkTo'
      | 'botSender'
      | 'dispatcher'
      | 'handoffFollowUp'
      | 'name'
      | 'rearmBotWork'
      | 'requestBotGrant'
      | 'send'
      | 'sendFromBot'
      | 'starterRank'
    >,
    private readonly parts: Pick<SessionToolParts, 'bots' | 'targets'>,
  ) {}

  async send(caller: Caller, o: Args): Promise<CallToolResult> {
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
        const reportFlag =
          this.deps.botReportsWorkTo?.(remoteHost.hostId, sid, ownerId) === true ? false : reported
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
      throw notAllowed('Use handoff_to_bot instead of sending directly to a Bot main conversation.')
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
        const botReportFlag =
          isCollaborativeOwnWork &&
          this.deps.botReportsWorkTo?.(null, session.id, caller.sessionId) === true
            ? false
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
      session.origin === 'bot_work' &&
      this.deps.botReportsWorkTo?.(null, session.id, ownerId) === true
        ? false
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
    remoteHost: HostBridgeTarget | null,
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
