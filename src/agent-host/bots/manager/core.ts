// The state every part of the Bot manager shares: the Bots, their roles and requests, the store
// they are kept in, and the channel adapters.

import { type Bot, type BotRequest, DEFAULT_BOT_GLOBAL_SETTINGS } from '@shared/bots'
import {
  type BotChannelCredentials,
  BotChannelManager,
  type BotChannelPluginTransport,
} from '../channels/manager'
import { type BotRoleSnapshot, BotStorage } from '../storage'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

const NO_CHANNEL_PLUGINS: BotChannelPluginTransport = {
  installedChannels: () => [],
  deliver: async () => {},
  hook: async () => [],
}

/** Where no key store is given, as in tests: credentials last as long as the process. */
function memoryCredentials(): BotChannelCredentials {
  const held = new Map<string, Readonly<Record<string, string>>>()
  return {
    loaded: () => true,
    get: (id) => held.get(id) ?? null,
    set: async (id, values) => {
      if (values) held.set(id, values)
      else held.delete(id)
    },
  }
}

export class BotCore {
  readonly storage: BotStorage
  readonly channels: BotChannelManager
  readonly bots = new Map<string, Bot>()
  readonly roles = new Map<string, BotRoleSnapshot>()
  readonly requests = new Map<string, BotRequest>()
  loaded = false
  disposed = false

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      | 'channelCredentials'
      | 'channelPlugins'
      | 'emit'
      | 'legacyChannelSettings'
      | 'locale'
      | 'log'
      | 'now'
      | 'settings'
      | 'userDataPath'
    >,
    private readonly parts: Pick<BotParts, 'channelSettings' | 'inbound' | 'views'>,
  ) {
    this.storage = new BotStorage(deps.userDataPath, deps.log)
    this.channels = new BotChannelManager({
      userDataPath: deps.userDataPath,
      locale: () => this.deps.locale?.() ?? this.deps.settings().locale ?? 'en',
      bots: () => [...this.bots.values()],
      botById: (botId) => this.bots.get(botId),
      plugins: deps.channelPlugins ?? NO_CHANNEL_PLUGINS,
      credentials: deps.channelCredentials ?? memoryCredentials(),
      ...(deps.legacyChannelSettings ? { legacy: deps.legacyChannelSettings } : {}),
      enableChannel: async (botId, channelKey) => {
        await this.parts.views.emitBotChanged(
          await this.parts.channelSettings.setChannelBinding(botId, channelKey, { enabled: true }),
        )
      },
      onAuthorizedMessage: (msg) => this.parts.inbound.handleExternalInbound(msg),
      onStatusCommand: (botId) => this.parts.inbound.formatStatusCommand(botId),
      onStopCommand: (botId, where) => this.parts.inbound.handleStopCommand(botId, where),
      onGroupsChanged: (botId) => {
        const bot = this.bots.get(botId)
        if (bot) void this.parts.views.emitBotChanged(bot)
      },
      onChannelsChanged: (channels) => this.deps.emit({ type: 'bot.channelsChanged', channels }),
      log: deps.log,
      now: deps.now,
    })
  }

  now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  globalSettings() {
    return this.deps.settings().bots ?? DEFAULT_BOT_GLOBAL_SETTINGS
  }
}
