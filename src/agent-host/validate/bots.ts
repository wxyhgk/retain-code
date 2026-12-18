// Bots: their drafts and changes, chats, requests, channels, webhooks and workspaces.

import {
  BOT_AVATAR_MIME_TYPES,
  normalizeBotChannelConfig,
  BOT_CHANNEL_REPLY_CHARS,
  BOT_CHAT_TITLE_CHARS,
  normalizeBotChannels,
  parseBotChannelProject,
  BOT_SPACE_ADD_MAX_BYTES,
  type BotAvatarMimeType,
  type BotChannelBindingPatch,
  type BotChannelConfig,
  type BotWebhookInput,
} from '@shared/bots'
import { isBotDeliveryAction } from '@shared/bot-delivery'
import {
  isBotChannelReplyLength,
  isBotChannelReplySend,
  parseBotChannelKey,
} from '@shared/plugin-bot-channels'
import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import {
  ID_CHARS,
  PATH_CHARS,
  TEXT_CHARS,
  agentId,
  botChanges,
  botChannelKeyField,
  botChatStart,
  botDraft,
  botMoveBundle,
  botWebhookInput,
  botWorkspacePath,
  boundedText,
  bytes,
  externalMaxLevel,
  fields,
  flag,
  grantLevel,
  memoryDecision,
  none,
  optionalBotWorkspacePath,
  optionalString,
  promptContent,
  sessionId,
  string,
  webhookId,
  type Validators,
} from './shared'

export function botsValidators(platform: Platform) {
  return {
    'bots.list': none,
    'bots.get': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.show': (params) => {
      const o = fields(params)
      return {
        botId: o.botId === null ? null : string(o, 'botId', ID_CHARS),
        ...(o.chatSessionId === undefined || o.chatSessionId === null
          ? {}
          : { chatSessionId: string(o, 'chatSessionId', ID_CHARS) }),
      }
    },
    'bots.create': (params) => botDraft(params),
    'bots.update': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        changes: botChanges(o.changes),
      }
    },
    'bots.delete': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(o.keepSessions === undefined ? {} : { keepSessions: flag(o, 'keepSessions') }),
      }
    },
    'bots.export': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.setPaused': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), paused: flag(o, 'paused') }
    },
    'bots.sendMain': (params) => {
      const o = fields(params)
      const text = boundedText(o, 'text', TEXT_CHARS)
      const content = o.content === undefined ? undefined : promptContent(o.content)
      if (content === undefined && text.trim() === '') {
        throw invalidParams(t('validate.promptEmpty'))
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        text,
        ...(content === undefined ? {} : { content }),
        ...(o.sourceSessionId === undefined
          ? {}
          : { sourceSessionId: string(o, 'sourceSessionId', ID_CHARS) }),
        ...(o.sourceHostId === undefined
          ? {}
          : {
              sourceHostId: o.sourceHostId === null ? null : string(o, 'sourceHostId', ID_CHARS),
            }),
        ...(o.start === undefined ? {} : { start: botChatStart(o.start) }),
      }
    },
    'bots.resetMain': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.newChat': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.sendChat': (params) => {
      const o = fields(params)
      const text = boundedText(o, 'text', TEXT_CHARS)
      const content = o.content === undefined ? undefined : promptContent(o.content)
      if (content === undefined && text.trim() === '') {
        throw invalidParams(t('validate.promptEmpty'))
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        chatId: string(o, 'chatId', ID_CHARS),
        text,
        ...(content === undefined ? {} : { content }),
        ...(o.start === undefined ? {} : { start: botChatStart(o.start) }),
      }
    },
    'bots.archiveChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.deleteChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.renameChat': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        chatId: string(o, 'chatId', ID_CHARS),
        title: typeof o.title === 'string' ? o.title.trim().slice(0, BOT_CHAT_TITLE_CHARS) : '',
      }
    },
    'bots.setDefaultChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.restoreChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.setChatLevel': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        chatId: string(o, 'chatId', ID_CHARS),
        level: grantLevel(o.level),
      }
    },
    'bots.dispatch': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        targetHostId: o.targetHostId === null ? null : string(o, 'targetHostId', ID_CHARS),
        projectPath: string(o, 'projectPath', PATH_CHARS),
        title: string(o, 'title', 160),
        prompt: string(o, 'prompt', 40_000),
        ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
        ...(o.model === undefined
          ? {}
          : { model: o.model === null ? null : string(o, 'model', 200) }),
        ...(o.worktree === undefined ? {} : { worktree: flag(o, 'worktree') }),
        ...(o.sourceSessionId === undefined
          ? {}
          : { sourceSessionId: string(o, 'sourceSessionId', ID_CHARS) }),
        ...(o.sourceHostId === undefined
          ? {}
          : {
              sourceHostId: o.sourceHostId === null ? null : string(o, 'sourceHostId', ID_CHARS),
            }),
      }
    },
    'bots.retryPending': (params) => ({ requestId: string(fields(params), 'requestId', ID_CHARS) }),
    'bots.cancelRequest': (params) => ({
      requestId: string(fields(params), 'requestId', ID_CHARS),
    }),
    'bots.deliveryAction': (params) => {
      const o = fields(params)
      if (!isBotDeliveryAction(o.action)) throw invalidParams('action is not a delivery action.')
      return { requestId: string(o, 'requestId', ID_CHARS), action: o.action }
    },
    'bots.moveRequest': (params) => {
      const o = fields(params)
      return {
        requestId: string(o, 'requestId', ID_CHARS),
        hostId: o.hostId === null ? null : string(o, 'hostId', ID_CHARS),
      }
    },
    'bots.moveToFront': (params) => ({
      requestId: string(fields(params), 'requestId', ID_CHARS),
    }),
    'bots.moveHome': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), hostId: string(o, 'hostId', ID_CHARS) }
    },
    'bots.moveIn': (params) => botMoveBundle(params),
    'bots.archiveDone': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.archiveRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > 200) {
        throw invalidParams('requestIds must be an array of at most 200 request IDs')
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.cleanupRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > 200) {
        throw invalidParams('requestIds must be an array of at most 200 request IDs')
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.unarchiveRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > 200) {
        throw invalidParams('requestIds must be an array of at most 200 request IDs')
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.deleteRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > 200) {
        throw invalidParams('requestIds must be an array of at most 200 request IDs')
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.answerChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.keepSessions === undefined ? {} : { keepSessions: flag(o, 'keepSessions') }),
        ...(o.createdBotId === undefined
          ? {}
          : { createdBotId: string(o, 'createdBotId', ID_CHARS) }),
      }
    },
    'bots.dismissIdle': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.botIds) || o.botIds.length > 200) {
        throw invalidParams('botIds must be an array of at most 200 Bot IDs')
      }
      const botIds: string[] = []
      for (const item of o.botIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each botId must be a non-empty string')
        }
        botIds.push(item.trim())
      }
      return { botIds }
    },
    'bots.uploadAvatar': (params) => {
      const o = fields(params)
      const mime = o.mimeType
      if (
        typeof mime !== 'string' ||
        !(BOT_AVATAR_MIME_TYPES as readonly string[]).includes(mime)
      ) {
        throw invalidParams('mimeType must be image/webp, image/png or image/jpeg')
      }
      const dataBase64 = string(o, 'dataBase64', 120_000)
      let crop: { x: number; y: number; scale: number } | undefined
      if (o.crop !== undefined) {
        const c = fields(o.crop)
        if (
          typeof c.x !== 'number' ||
          typeof c.y !== 'number' ||
          typeof c.scale !== 'number' ||
          !Number.isFinite(c.x) ||
          !Number.isFinite(c.y) ||
          !Number.isFinite(c.scale)
        ) {
          throw invalidParams('crop must have numeric x, y and scale')
        }
        crop = { x: c.x, y: c.y, scale: c.scale }
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        mimeType: mime as BotAvatarMimeType,
        dataBase64,
        ...(crop ? { crop } : {}),
      }
    },
    'bots.readAvatar': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.listTargets': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      const botId = optionalString(o, 'botId', ID_CHARS)
      return botId === undefined ? undefined : { botId }
    },
    'bots.checkFolder': (params) => {
      const o = fields(params)
      const rawPath = string(o, 'path', PATH_CHARS)
      if (!rawPath.trim() || rawPath.includes('\0')) {
        throw invalidParams('path must be a non-empty folder path')
      }
      return {
        hostId: o.hostId === null ? null : string(o, 'hostId', ID_CHARS),
        path: rawPath,
      }
    },
    'bots.handoff': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        sessionId: sessionId(o),
        text: string(o, 'text', TEXT_CHARS),
        ...(o.contextSummary === undefined
          ? {}
          : { contextSummary: boundedText(o, 'contextSummary', 8_000) }),
      }
    },
    'bots.detachSession': (params) => ({ sessionId: sessionId(fields(params)) }),
    'bots.copyAsMySession': (params) => ({ sessionId: sessionId(fields(params)) }),
    'bots.channelsList': none,
    'bots.channelConfigure': (params) => {
      const o = fields(params)
      const channelKey = string(o, 'channelKey', 160)
      if (!parseBotChannelKey(channelKey)) {
        throw invalidParams('channelKey must be a plugin Bot channel key')
      }
      const rawConfig = fields(o.config)
      const normalized = normalizeBotChannelConfig(rawConfig)
      const config: Partial<BotChannelConfig> = {}
      if ('enabled' in rawConfig) config.enabled = normalized.enabled
      if ('defaultBotId' in rawConfig) config.defaultBotId = normalized.defaultBotId
      if ('ownerIds' in rawConfig) config.ownerIds = normalized.ownerIds
      if ('allowGroupMention' in rawConfig) config.allowGroupMention = normalized.allowGroupMention
      if ('allowedChatIds' in rawConfig) config.allowedChatIds = normalized.allowedChatIds
      return { channelKey, config }
    },
    'bots.channelBind': (params) => {
      const o = fields(params)
      const botId = string(o, 'botId', ID_CHARS)
      const channelKey = string(o, 'channelKey', 160)
      if (!parseBotChannelKey(channelKey)) {
        throw invalidParams('channelKey must be a plugin Bot channel key')
      }
      const raw = fields(o.binding)
      const binding: BotChannelBindingPatch = {}
      if ('enabled' in raw) binding.enabled = raw.enabled === true
      if ('replyMode' in raw) {
        // Clients from before group replies could wait sent `summary` or `full`: sent at that length.
        if (isBotChannelReplyLength(raw.replyMode)) {
          binding.replyMode = 'auto'
          binding.replyLength = raw.replyMode
        } else if (isBotChannelReplySend(raw.replyMode)) {
          binding.replyMode = raw.replyMode
        } else {
          throw invalidParams('replyMode must be review_first, auto or kettu_only')
        }
      }
      if ('replyLength' in raw) {
        if (!isBotChannelReplyLength(raw.replyLength)) {
          throw invalidParams('replyLength must be summary or full')
        }
        binding.replyLength = raw.replyLength
      }
      if ('start' in raw) {
        if (raw.start === null) binding.start = null
        else {
          const start = botChatStart(raw.start)
          if (!start.agentId) throw invalidParams('start must name an agent')
          binding.start = start
        }
      }
      if ('project' in raw) {
        if (raw.project === null) binding.project = null
        else {
          const project = parseBotChannelProject(raw.project)
          if (!project) throw invalidParams('project must name a host and a path')
          binding.project = project
        }
      }
      if ('scope' in raw) {
        const normalized = normalizeBotChannels({
          [channelKey]: { enabled: true, scope: raw.scope },
        })
        binding.scope = normalized[channelKey]?.scope ?? []
      }
      if (raw.maxLevel !== undefined) binding.maxLevel = externalMaxLevel(raw.maxLevel)
      return { botId, channelKey, binding }
    },
    'bots.channelTest': (params) => {
      const o = fields(params)
      const botId = optionalString(o, 'botId', ID_CHARS)
      return { channelKey: botChannelKeyField(o), ...(botId ? { botId } : {}) }
    },
    'bots.channelPairStart': (params) => {
      const o = fields(params)
      const botId = optionalString(o, 'botId', ID_CHARS)
      return { channelKey: botChannelKeyField(o), ...(botId ? { botId } : {}) }
    },
    'bots.channelConnect': (params) => {
      const o = fields(params)
      const raw = fields(o.credentials)
      const entries = Object.entries(raw)
      if (entries.length > 16) throw invalidParams('Too many credentials')
      const credentials: Record<string, string> = {}
      for (const [key, value] of entries) {
        if (!/^[a-z][a-zA-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string') {
          throw invalidParams('credentials must be texts by field key')
        }
        if (value.length > 4096) throw invalidParams(`${key} is too long`)
        credentials[key] = value
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        credentials,
      }
    },
    'bots.channelDisconnect': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), channelKey: botChannelKeyField(o) }
    },
    'bots.channelOwnerUnbind': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        ownerId: string(o, 'ownerId', 200),
      }
    },
    'bots.channelGroupAnswer': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        chatId: string(o, 'chatId', 200),
        join: flag(o, 'join'),
      }
    },
    'bots.channelGroupRemove': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        chatId: string(o, 'chatId', 200),
      }
    },
    'bots.channelReplyAnswer': (params) => {
      const o = fields(params)
      if (o.action !== 'send' && o.action !== 'keep') {
        throw invalidParams('action must be send or keep')
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        replyId: string(o, 'replyId', ID_CHARS),
        action: o.action,
        ...(o.text === undefined ? {} : { text: string(o, 'text', BOT_CHANNEL_REPLY_CHARS) }),
      }
    },
    'bots.webhookCreate': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        webhook: botWebhookInput(o.webhook, false) as BotWebhookInput,
      }
    },
    'bots.webhookUpdate': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        webhookId: webhookId(o),
        changes: botWebhookInput(o.changes, true),
      }
    },
    'bots.webhookRotate': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), webhookId: webhookId(o) }
    },
    'bots.webhookRemove': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), webhookId: webhookId(o) }
    },
    'bots.workspaceList': (params) => {
      const o = fields(params)
      const rel = optionalBotWorkspacePath(o, 'path', platform)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(rel === undefined ? {} : { path: rel }),
      }
    },
    'bots.workspaceRead': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        path: botWorkspacePath(o, 'path', platform),
      }
    },
    'bots.workspaceClean': (params) => {
      const o = fields(params)
      const rel = optionalBotWorkspacePath(o, 'path', platform)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(rel === undefined ? {} : { path: rel }),
      }
    },
    'bots.workspaceReveal': (params) => {
      const o = fields(params)
      const rel = optionalBotWorkspacePath(o, 'path', platform)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(rel === undefined ? {} : { path: rel }),
      }
    },
    'bots.spaceList': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.spaceAdd': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        name: string(o, 'name', TEXT_CHARS),
        bytes: bytes(o, 'bytes', BOT_SPACE_ADD_MAX_BYTES),
      }
    },
    'bots.memoryProposals': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.answerMemoryProposal': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: memoryDecision(o),
      }
    },
  } satisfies Partial<Validators>
}
