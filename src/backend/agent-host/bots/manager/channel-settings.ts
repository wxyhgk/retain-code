// Setting up a Bot's channels: configured, bound, paired, connected, and the groups answered.

import {
  type Bot,
  type BotChannelBinding,
  type BotChannelBindingPatch,
  type BotChannelConfig,
  type BotChannelView,
  botChatLevel,
  botChats,
  type BotPairingCode,
  type BotView,
  isBotGrantLevel,
  isBotOutsideChat,
  normalizeBotChannels,
  upgradeBotGrantLevel,
  settleBotGrantHolds,
  type BotGrantRef,
  botGrantHold,
} from '@shared/bots'
import { HostError, invalidParams, notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { assertBotAgentUsable } from '../agent-checks'
import { channelError } from '../channel-errors'
import {
  suggestedRoleAccess,
  rolePatchOf,
  withRolePatch,
  BOT_OWNER_ROLE,
} from '@shared/bot-channel-roles'
import { withoutGrantHold } from '../grants'

export class BotChannelSettings {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'agents' | 'log' | 'sessions' | 'settings'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'lifecycle' | 'records' | 'views' | 'workLevels'
    >,
  ) {}

  /** Lists all installed plugin Bot channels with shared config and live connection state. */
  async listChannels(): Promise<BotChannelView[]> {
    await this.parts.lifecycle.load()
    return this.core.channels.listChannels()
  }

  /** Updates host-level shared config for an installed plugin Bot channel. */
  async configureChannel(
    channelKey: string,
    config: Partial<BotChannelConfig>,
  ): Promise<BotChannelView> {
    await this.parts.lifecycle.load()
    if (config.defaultBotId && !this.core.bots.has(config.defaultBotId)) {
      throw notFound(`Bot ${config.defaultBotId} not found`)
    }
    try {
      return await this.core.channels.configureChannel(channelKey, config)
    } catch (error) {
      throw channelError(error)
    }
  }

  /** Updates a single Bot's entry on an installed channel plugin: on or off, replies, ceiling, agent, project. */
  async bindChannel(
    botId: string,
    channelKey: string,
    patch: BotChannelBindingPatch,
  ): Promise<BotView> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    if (patch.maxLevel !== undefined && !isBotGrantLevel(patch.maxLevel)) {
      throw invalidParams('maxLevel must be read, write, commands or full')
    }
    if (patch.start?.agentId) {
      assertBotAgentUsable(patch.start.agentId, this.deps.agents(), this.deps.settings())
    }
    const next = await this.setChannelBinding(bot.id, channelKey, patch)
    await this.core.channels.syncAll()
    await this.recapChangedChannels(bot, next)
    return this.parts.views.emitBotChanged(next)
  }

  /**
   * Holds the open chats of a channel to what the owner lets people do in them now. The chat's own
   * mode, which only the owner's own messages run in, follows a change of the owner's level alone.
   */
  private async recapChannelChats(bot: Bot, channelKey: string, ownLevel = true): Promise<void> {
    const { sessions } = this.deps
    for (const chat of botChats(bot)) {
      if (chat.archived || !chat.sessionId || !isBotOutsideChat(chat)) continue
      if (chat.channel?.channelKey !== channelKey) continue
      try {
        if (ownLevel) await sessions.setBotChatLevel?.(chat.sessionId, botChatLevel(bot, chat))
        else await sessions.capBotChat?.(chat.sessionId)
      } catch (error) {
        // 渠道配置已落盘；若对话正处于运行或等待审批中导致无法立刻切换模式（例如 Antigravity 进出完全访问），跳过阻塞。
        if (!(error instanceof HostError && error.code === 'busy')) throw error
      }
      sessions.markBotContextDirty?.(chat.sessionId)
    }
    await this.parts.workLevels.lowerRunning()
  }

  /** The same for every channel whose roles or level a change of the Bot's settings touched. */
  async recapChangedChannels(before: Bot, next: Bot): Promise<void> {
    for (const [channelKey, binding] of Object.entries(next.channels ?? {})) {
      const was = before.channels?.[channelKey]
      const rolesOf = (item: BotChannelBinding | undefined) =>
        JSON.stringify([item?.access, item?.chatAccess])
      const ownLevel = was?.maxLevel !== binding.maxLevel
      if (!ownLevel && rolesOf(was) === rolesOf(binding)) continue
      await this.recapChannelChats(next, channelKey, ownLevel).catch((error: unknown) => {
        this.deps.log('warn', `Could not lower the chats of ${channelKey}: ${String(error)}`)
      })
    }
  }

  /** Writes a Bot's binding to a channel without resyncing the channels. */
  async setChannelBinding(
    botId: string,
    channelKey: string,
    patch: BotChannelBindingPatch,
  ): Promise<Bot> {
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    let saved: Bot | null = null
    await this.parts.records.writeBot(botId, async () => {
      const bot = this.core.bots.get(botId)
      if (!bot) throw notFound(`Bot ${botId} not found`)
      const currentChannels = normalizeBotChannels(bot.channels)
      const prev: BotChannelBinding = currentChannels[channelKey] ?? {
        enabled: false,
        access: suggestedRoleAccess(this.core.channels.rolesOf(channelKey, botId)),
      }
      const roles = rolePatchOf(patch)
      const before =
        !prev.access && Object.keys(roles).length > 0
          ? { ...prev, access: this.core.channels.accessBeforeRoles(bot, channelKey) }
          : prev
      const merged: BotChannelBinding = {
        ...before,
        ...withRolePatch(before, roles),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.replyMode !== undefined ? { replyMode: patch.replyMode } : {}),
        ...(patch.replyLength !== undefined ? { replyLength: patch.replyLength } : {}),
        ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
        ...(patch.maxLevel !== undefined ? { maxLevel: patch.maxLevel } : {}),
        ...(patch.start ? { start: patch.start } : {}),
        ...(patch.project ? { project: patch.project } : {}),
      }
      if (patch.maxLevel !== undefined && !patch.access && merged.access) {
        // From a client that predates roles, which knows only the owner's own level.
        merged.access = {
          ...merged.access,
          [BOT_OWNER_ROLE]: upgradeBotGrantLevel(patch.maxLevel) === 'full' ? 'act' : 'ask',
        }
      }
      if (patch.start === null) delete merged.start
      if (patch.project === null) delete merged.project
      currentChannels[channelKey] = merged
      const next: Bot = {
        ...bot,
        channels: normalizeBotChannels(currentChannels),
        updatedAt: this.core.now(),
      }
      const settled = settleBotGrantHolds(next)
      await this.core.storage.saveBotConfig(settled)
      this.core.bots.set(bot.id, settled)
      saved = settled
    })
    return saved!
  }

  /** Group chats of the entries on hold go back to reading, whatever mode they were left in. */
  async lowerHeldChats(bot: Bot): Promise<void> {
    for (const hold of bot.grantHolds ?? []) {
      if (hold.kind !== 'channel') continue
      await this.recapChannelChats(bot, hold.channelKey).catch((error: unknown) => {
        this.deps.log('warn', `Could not lower the chats of ${hold.channelKey}: ${String(error)}`)
      })
    }
  }

  /**
   * The user confirms an authorization an update raised: it takes effect at its current level.
   * Lowering or removing it through the usual changes settles the hold as well.
   */
  async confirmGrant(botId: string, ref: BotGrantRef): Promise<BotView> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    let saved: Bot | null = null
    await this.parts.records.writeBot(botId, async () => {
      const current = this.core.bots.get(botId)
      if (!current) throw notFound(`Bot ${botId} not found`)
      if (!botGrantHold(current, ref)) return
      const next = withoutGrantHold({ ...current, updatedAt: this.core.now() }, ref)
      await this.core.storage.saveBotConfig(next)
      this.core.bots.set(botId, next)
      saved = next
    })
    const changed = saved as Bot | null
    if (changed) {
      if (ref.kind === 'channel') await this.recapChannelChats(changed, ref.channelKey)
      for (const chatSession of this.parts.chats.openChatSessions(changed)) {
        this.deps.sessions.markBotContextDirty?.(chatSession)
      }
    }
    return this.parts.views.emitBotChanged(this.core.bots.get(botId)!)
  }

  /**
   * Runs a channel plugin's `botChannel.test` hook: on a Bot's own connection when `botId` is
   * given, else on a shared app's settings.
   */
  async testChannel(
    channelKey: string,
    botId?: string | null,
  ): Promise<{ ok: boolean; label?: string; error?: string; conflict?: boolean }> {
    await this.parts.lifecycle.load()
    return this.core.channels.testChannel(channelKey, botId)
  }

  /** Starts a 5-minute 6-digit `/pair <code>` code for a Bot's own connection or a shared app. */
  async startChannelPairing(channelKey: string, botId?: string | null): Promise<BotPairingCode> {
    await this.parts.lifecycle.load()
    try {
      return this.core.channels.startPairing(channelKey, botId)
    } catch (error) {
      throw channelError(error)
    }
  }

  /** Connects a Bot's own bot or app to a chat channel and turns the channel on for it. */
  async connectChannel(
    botId: string,
    channelKey: string,
    credentials: Readonly<Record<string, unknown>>,
  ): Promise<BotView> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    try {
      await this.core.channels.connect(botId, channelKey, credentials)
    } catch (error) {
      throw channelError(error)
    }
    const next = await this.setChannelBinding(botId, channelKey, { enabled: true })
    await this.core.channels.syncAll()
    return this.parts.views.emitBotChanged(next)
  }

  /** Disconnects a Bot's own bot or app, forgetting its credentials, and turns the channel off. */
  async disconnectChannel(botId: string, channelKey: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    await this.core.channels.disconnect(botId, channelKey)
    const next = await this.setChannelBinding(botId, channelKey, { enabled: false })
    await this.core.channels.syncAll()
    return this.parts.views.emitBotChanged(next)
  }

  /** Unbinds an owner account from a Bot's own connection. */
  async unbindChannelOwner(botId: string, channelKey: string, ownerId: string): Promise<void> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    try {
      await this.core.channels.unbindOwner(botId, channelKey, ownerId)
    } catch (error) {
      throw channelError(error)
    }
  }

  /** Lets a group that asked into one of a Bot's connections, or keeps it out. */
  async answerChannelGroup(
    botId: string,
    channelKey: string,
    chatId: string,
    join: boolean,
  ): Promise<void> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    try {
      await this.core.channels.answerGroup(botId, channelKey, chatId, join)
    } catch (error) {
      throw channelError(error)
    }
  }

  /** Takes a group off a Bot's connection; its chat stays and a later mention asks again. */
  async removeChannelGroup(botId: string, channelKey: string, chatId: string): Promise<void> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    try {
      await this.core.channels.removeGroup(botId, channelKey, chatId)
      if (this.core.bots.get(botId)?.channels?.[channelKey]?.chatAccess?.[chatId]) {
        await this.setChannelBinding(botId, channelKey, { chatAccess: { [chatId]: null } })
      }
    } catch (error) {
      throw channelError(error)
    }
  }
}
