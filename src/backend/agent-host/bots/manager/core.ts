// The state every part of the Bot manager shares: the Bots, their roles and requests, the store
// they are kept in, and the channel adapters.

import { type Bot, DEFAULT_BOT_GLOBAL_SETTINGS } from '@shared/bots'
import { BotChannelManager } from '../channels/manager'
import { type BotRoleSnapshot, BotStorage } from '../storage'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { WatchedMap } from '../manager-state'
import { RequestLedger } from '../request-ledger'
import { NO_CHANNEL_PLUGINS, memoryCredentials } from '../channel-errors'

export class BotCore {
  readonly storage: BotStorage
  readonly channels: BotChannelManager
  readonly bots = new WatchedMap<string, Bot>(() => this.parts.runtime.sshAccessChanged())

  /** Bots whose sessions are being taken down or let go; they may use no server any more. */
  readonly removing = new Set<string>()
  readonly roles = new Map<string, BotRoleSnapshot>()
  readonly requests = new RequestLedger(() => this.storage.requests)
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
      | 'records'
      | 'settings'
      | 'userDataPath'
    >,
    private readonly parts: Pick<
      BotParts,
      'channelInbound' | 'channelSettings' | 'inbound' | 'runtime' | 'views'
    >,
  ) {
    this.storage = new BotStorage(deps.userDataPath, deps.log, {
      ...(deps.records ? { records: deps.records } : {}),
      now: () => this.now(),
    })
    this.channels = new BotChannelManager({
      userDataPath: deps.userDataPath,
      locale: () => this.deps.locale?.() ?? this.deps.settings().locale ?? 'en',
      bots: () => [...this.bots.values()],
      botById: (botId) => this.bots.get(botId),
      plugins: deps.channelPlugins ?? NO_CHANNEL_PLUGINS,
      credentials: deps.channelCredentials ?? memoryCredentials(),
      lists: this.storage.records,
      ...(deps.legacyChannelSettings ? { legacy: deps.legacyChannelSettings } : {}),
      enableChannel: async (botId, channelKey) => {
        await this.parts.views.emitBotChanged(
          await this.parts.channelSettings.setChannelBinding(botId, channelKey, { enabled: true }),
        )
      },
      onAuthorizedMessage: (msg) => this.parts.channelInbound.take(msg),
      onStatusCommand: (botId, toOwner) => this.parts.inbound.formatStatusCommand(botId, toOwner),
      onStopCommand: (botId, where) => this.parts.channelInbound.stop(botId, where),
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
