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
} from '@shared/bots'
import { HostError, invalidParams, notFound } from '../../errors'
import { BotChannelError } from '../channels/manager'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { assertBotAgentUsable } from './helpers'
import type { BotParts } from './parts'

/** A channel error as the client is told it. */
function channelError(error: unknown): unknown {
  if (!(error instanceof BotChannelError)) return error
  return new HostError(
    error.code === 'unavailable' ? 'unavailable' : 'invalid_params',
    error.message,
    {
      reason: error.code,
    },
  )
}

export class BotChannelSettings {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'agents' | 'sessions' | 'settings'>,
    private readonly core: BotCore,
    private readonly parts: Pick<BotParts, 'lifecycle' | 'records' | 'views'>,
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
    if (patch.maxLevel !== undefined) await this.recapChannelChats(next, channelKey)
    return this.parts.views.emitBotChanged(next)
  }

  /** 渠道上限变更后，同步调整已打开的外部渠道对话权限级别。 */
  private async recapChannelChats(bot: Bot, channelKey: string): Promise<void> {
    for (const chat of botChats(bot)) {
      if (chat.archived || !chat.sessionId || !isBotOutsideChat(chat)) continue
      if (chat.channel?.channelKey !== channelKey) continue
      try {
        await this.deps.sessions.setBotChatLevel?.(chat.sessionId, botChatLevel(bot, chat))
      } catch (error) {
        // 渠道配置已落盘；若对话正处于运行或等待审批中导致无法立刻切换模式（例如 Antigravity 进出完全访问），跳过阻塞。
        if (!(error instanceof HostError && error.code === 'busy')) throw error
      }
      this.deps.sessions.markBotContextDirty?.(chat.sessionId)
    }
  }

  /** Writes a Bot's binding to a channel without resyncing the channels. */
  async setChannelBinding(
    botId: string,
    channelKey: string,
    patch: BotChannelBindingPatch,
  ): Promise<Bot> {
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const currentChannels = normalizeBotChannels(bot.channels)
    const prev = currentChannels[channelKey] ?? { enabled: false }
    const merged: BotChannelBinding = {
      ...prev,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.replyMode !== undefined ? { replyMode: patch.replyMode } : {}),
      ...(patch.replyLength !== undefined ? { replyLength: patch.replyLength } : {}),
      ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
      ...(patch.maxLevel !== undefined ? { maxLevel: patch.maxLevel } : {}),
      ...(patch.start ? { start: patch.start } : {}),
      ...(patch.project ? { project: patch.project } : {}),
    }
    if (patch.start === null) delete merged.start
    if (patch.project === null) delete merged.project
    currentChannels[channelKey] = merged
    const next: Bot = {
      ...bot,
      channels: normalizeBotChannels(currentChannels),
      updatedAt: this.core.now(),
    }
    await this.parts.records.writeBot(bot.id, () => this.core.storage.saveBotConfig(next))
    this.core.bots.set(bot.id, next)
    return next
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
    } catch (error) {
      throw channelError(error)
    }
  }
}
