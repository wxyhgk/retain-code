// Bots: their drafts and changes, chats, requests, channels, webhooks and workspaces.

import {
  BOT_AVATAR_MIME_TYPES,
  BOT_DESCRIPTION_CHARS,
  BOT_MAX_AUTHORIZED_HOSTS,
  BOT_MAX_GRANTS,
  BOT_MAX_TARGETS,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  BOT_MAX_PRIVATE_EXCEPTIONS,
  BOT_WEBHOOK_AUTH_HEADER_CHARS,
  BOT_WEBHOOK_ID_RE,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  BOT_WEBHOOK_URL_CHARS,
  isBotAuthorizedHost,
  isBotGrant,
  isBotWebhookAuthMode,
  normalizeBotAvatar,
  isBotHandle,
  isBotSyncMode,
  isBotTargetMode,
  isBotTargetRef,
  isBotUnassignedTargetPolicy,
  normalizeBotChannelConfig,
  BOT_CHANNEL_REPLY_CHARS,
  BOT_CHAT_TITLE_CHARS,
  normalizeBotChannels,
  parseBotChannelProject,
  normalizeBotCreatedBy,
  normalizeBotLimits,
  BOT_SPACE_ADD_MAX_BYTES,
  type BotAvatarMimeType,
  type BotChannelBindingPatch,
  type BotChannelConfig,
  type BotChanges,
  type BotChatStart,
  type BotDraft,
  type BotGrant,
  type BotGrantLevel,
  type BotMoveBundle,
  type BotMoveFile,
  type BotWebhookInput,
} from '@shared/bots'
import { isBotDeliveryAction } from '@shared/bot-delivery'
import {
  isBotChannelReplyLength,
  isBotChannelReplySend,
  parseBotChannelKey,
} from '@shared/plugin-bot-channels'
import { isWorkflowPermissionMode, type WorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import { isPermissionScope } from '@shared/routines'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import {
  ID_CHARS,
  PATH_CHARS,
  TEXT_CHARS,
  agentId,
  bytes,
  fields,
  flag,
  grantLevel,
  memoryDecision,
  none,
  optionalString,
  promptContent,
  relativePath,
  sessionId,
  string,
  type Fields,
  type Validators,
} from './shared'
import { optionalFlag } from './shared'
import { isBotGrantLevel } from '@shared/bots'

function botChannelKeyField(o: Fields): string {
  const channelKey = string(o, 'channelKey', 160)
  if (!parseBotChannelKey(channelKey)) {
    throw invalidParams('channelKey must be a plugin Bot channel key')
  }
  return channelKey
}

/** 校验 Bot 专属工作域的相对路径：禁止 NUL、绝对路径以及任何 `..` 穿越段。 */
function botWorkspacePath(o: Fields, key: string, platform: Platform): string {
  const value = relativePath(o, key, platform)
  if (value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must stay inside Bot workspace`)
  }
  return value
}

/** 可选的 Bot 专属工作域相对路径（省略或空字符串表示工作域根目录）。 */
function optionalBotWorkspacePath(o: Fields, key: string, platform: Platform): string | undefined {
  if (o[key] === undefined || o[key] === '') return undefined
  return botWorkspacePath(o, key, platform)
}

/** Validates an optional string field with a maximum length. */
function boundedText(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string' || value.length > max) {
    throw invalidParams(`${key} must be a string of at most ${max} characters`)
  }
  return value
}

function webhookId(o: Fields): string {
  const value = string(o, 'webhookId', 64)
  if (!BOT_WEBHOOK_ID_RE.test(value)) throw invalidParams('webhookId must name a webhook entry')
  return value
}

/** Highest grant level an external entry (webhook or channel) may reach. */
function externalMaxLevel(value: unknown): BotGrantLevel {
  if (!isBotGrantLevel(value)) {
    throw invalidParams('maxLevel must be read, write, commands or full')
  }
  return value
}

/** A webhook entry's fields; `partial` lets each be left out, as a change does. */
function botWebhookInput(raw: unknown, partial: boolean): Partial<BotWebhookInput> {
  const o = fields(raw)
  const out: Partial<BotWebhookInput> = {}
  if (!partial || o.name !== undefined) out.name = string(o, 'name', BOT_WEBHOOK_NAME_CHARS)
  if (!partial || o.instruction !== undefined) {
    out.instruction = string(o, 'instruction', BOT_WEBHOOK_INSTRUCTION_CHARS)
  }
  if (o.maxLevel !== undefined) out.maxLevel = externalMaxLevel(o.maxLevel)
  if (o.callbackUrl !== undefined) {
    out.callbackUrl =
      o.callbackUrl === null ? null : boundedText(o, 'callbackUrl', BOT_WEBHOOK_URL_CHARS)
  }
  if (o.enabled !== undefined) out.enabled = flag(o, 'enabled')
  if (o.authMode !== undefined) {
    if (!isBotWebhookAuthMode(o.authMode)) {
      throw invalidParams('authMode must be signature, token or none')
    }
    out.authMode = o.authMode
  }
  if (o.authHeader !== undefined) {
    out.authHeader =
      o.authHeader === null ? null : boundedText(o, 'authHeader', BOT_WEBHOOK_AUTH_HEADER_CHARS)
  }
  if (o.project !== undefined) {
    if (o.project === null) {
      out.project = null
    } else {
      const project = parseBotChannelProject(o.project)
      if (!project) throw invalidParams('project must name a project with its path')
      out.project = project
    }
  }
  return out
}

/** Validates a Bot's whole list of grants. */
function botGrants(value: unknown): BotGrant[] {
  if (!Array.isArray(value) || value.length > BOT_MAX_GRANTS || !value.every(isBotGrant)) {
    throw invalidParams(`grants must be a list of at most ${BOT_MAX_GRANTS} valid grants`)
  }
  return value
}

function botChatStart(value: unknown): BotChatStart {
  const o = fields(value)
  for (const key of Object.keys(o)) {
    if (key !== 'agentId' && key !== 'model' && key !== 'effort' && key !== 'mode') {
      throw invalidParams(`Unknown chat start option "${key}"`)
    }
  }
  return {
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
    ...(o.model === undefined ? {} : { model: o.model === null ? null : string(o, 'model', 200) }),
    ...(o.effort === undefined
      ? {}
      : { effort: o.effort === null ? null : string(o, 'effort', 200) }),
    ...(o.mode === undefined ? {} : { mode: o.mode === null ? null : string(o, 'mode', 200) }),
  }
}

/** Validates input parameters for creating a Bot. */
function botDraft(value: unknown): BotDraft {
  const o = fields(value)
  const name = string(o, 'name', BOT_NAME_CHARS)
  const handle = string(o, 'handle', 32).toLowerCase()
  if (!isBotHandle(handle)) {
    throw invalidParams('handle must start with a letter or digit and use a-z, 0-9, -, _')
  }
  const description =
    o.description === undefined ? undefined : boundedText(o, 'description', BOT_DESCRIPTION_CHARS)
  const avatar = o.avatar === undefined ? undefined : normalizeBotAvatar(o.avatar)
  if (avatar === null) throw invalidParams('avatar is invalid')
  if (
    o.authorizedHosts !== undefined &&
    (!Array.isArray(o.authorizedHosts) ||
      o.authorizedHosts.length > BOT_MAX_AUTHORIZED_HOSTS ||
      !o.authorizedHosts.every(isBotAuthorizedHost))
  ) {
    throw invalidParams('authorizedHosts must be a list of valid computer/project permissions')
  }
  if (
    o.unassignedTargetPolicy !== undefined &&
    !isBotUnassignedTargetPolicy(o.unassignedTargetPolicy)
  ) {
    throw invalidParams('unassignedTargetPolicy must be ask or deny')
  }
  if (o.targetMode !== undefined && !isBotTargetMode(o.targetMode)) {
    throw invalidParams('targetMode must be local, selected, or all')
  }
  if (
    o.targets !== undefined &&
    (!Array.isArray(o.targets) ||
      o.targets.length > BOT_MAX_TARGETS ||
      !o.targets.every(isBotTargetRef))
  ) {
    throw invalidParams('targets must be a list of valid computer/project references')
  }
  if (o.scope !== undefined && !isPermissionScope(o.scope)) {
    throw invalidParams('scope is invalid')
  }
  let ownerPermissionMode: WorkflowPermissionMode | null | undefined
  if (o.ownerPermissionMode !== undefined) {
    if (o.ownerPermissionMode === null) {
      ownerPermissionMode = null
    } else if (isWorkflowPermissionMode(o.ownerPermissionMode)) {
      ownerPermissionMode = o.ownerPermissionMode
    } else {
      throw invalidParams(
        'ownerPermissionMode must be ask, accept-edits, auto, full-access or null',
      )
    }
  }
  const limits =
    o.limits === undefined
      ? undefined
      : normalizeBotLimits(fields(o.limits) as Partial<BotDraft['limits']>)
  const roleMarkdown =
    o.roleMarkdown === undefined ? undefined : boundedText(o, 'roleMarkdown', BOT_ROLE_CHARS)
  const createdBy = o.createdBy === undefined ? undefined : normalizeBotCreatedBy(o.createdBy)
  if (o.createdBy !== undefined && !createdBy) {
    throw invalidParams('createdBy is invalid')
  }
  return {
    name,
    handle,
    ...(description === undefined ? {} : { description }),
    ...(avatar ? { avatar } : {}),
    agentId: agentId(o),
    ...(o.model === undefined ? {} : { model: o.model === null ? null : string(o, 'model', 200) }),
    ...(o.effort === undefined
      ? {}
      : { effort: o.effort === null ? null : string(o, 'effort', 200) }),
    ...(o.chatLevel === undefined ? {} : { chatLevel: grantLevel(o.chatLevel) }),
    ...(o.showWorkInProjects === undefined
      ? {}
      : { showWorkInProjects: flag(o, 'showWorkInProjects') }),
    ...(o.syncMode === undefined
      ? {}
      : isBotSyncMode(o.syncMode)
        ? { syncMode: o.syncMode }
        : (() => {
            throw invalidParams('syncMode must be single_host or replica')
          })()),
    ...(o.grants === undefined ? {} : { grants: botGrants(o.grants) }),
    ...(o.authorizedHosts === undefined ? {} : { authorizedHosts: o.authorizedHosts }),
    ...(o.unassignedTargetPolicy === undefined
      ? {}
      : { unassignedTargetPolicy: o.unassignedTargetPolicy }),
    ...(o.targetMode === undefined ? {} : { targetMode: o.targetMode }),
    ...(o.targets === undefined ? {} : { targets: o.targets }),
    ...(o.scope === undefined ? {} : { scope: o.scope }),
    ...(ownerPermissionMode === undefined ? {} : { ownerPermissionMode }),
    ...(limits === undefined ? {} : { limits }),
    ...(roleMarkdown === undefined ? {} : { roleMarkdown }),
    ...(createdBy ? { createdBy } : {}),
  }
}

/** Validates partial update parameters for editing a Bot. */
function botChanges(value: unknown): BotChanges {
  const o = fields(value)
  const known = new Set([
    'name',
    'handle',
    'description',
    'avatar',
    'agentId',
    'model',
    'effort',
    'grants',
    'authorizedHosts',
    'unassignedTargetPolicy',
    'targetMode',
    'targets',
    'scope',
    'ownerPermissionMode',
    'limits',
    'paused',
    'roleMarkdown',
    'expectedRoleHash',
    'chatLevel',
    'notify',
    'collab',
    'showWorkInProjects',
    'syncMode',
  ])
  for (const key of Object.keys(o)) {
    if (!known.has(key)) throw invalidParams(`Unknown Bot change "${key}"`)
  }
  const changes: BotChanges = {}
  if (o.name !== undefined) changes.name = string(o, 'name', BOT_NAME_CHARS)
  if (o.handle !== undefined) {
    const handle = string(o, 'handle', 32).toLowerCase()
    if (!isBotHandle(handle)) {
      throw invalidParams('handle must start with a letter or digit and use a-z, 0-9, -, _')
    }
    changes.handle = handle
  }
  if (o.description !== undefined) {
    changes.description = boundedText(o, 'description', BOT_DESCRIPTION_CHARS)
  }
  if (o.avatar !== undefined) {
    const avatar = normalizeBotAvatar(o.avatar)
    if (!avatar) throw invalidParams('avatar is invalid')
    changes.avatar = avatar
  }
  if (o.agentId !== undefined) changes.agentId = agentId(o)
  if (o.chatLevel !== undefined) {
    changes.chatLevel = o.chatLevel === null ? null : grantLevel(o.chatLevel)
  }
  if (o.model !== undefined) {
    changes.model = o.model === null ? null : string(o, 'model', 200)
  }
  if (o.effort !== undefined) {
    changes.effort = o.effort === null ? null : string(o, 'effort', 200)
  }
  if (o.grants !== undefined) changes.grants = botGrants(o.grants)
  if (o.authorizedHosts !== undefined) {
    if (
      !Array.isArray(o.authorizedHosts) ||
      o.authorizedHosts.length > BOT_MAX_AUTHORIZED_HOSTS ||
      !o.authorizedHosts.every(isBotAuthorizedHost)
    ) {
      throw invalidParams('authorizedHosts must be a list of valid computer/project permissions')
    }
    changes.authorizedHosts = o.authorizedHosts
  }
  if (o.unassignedTargetPolicy !== undefined) {
    if (!isBotUnassignedTargetPolicy(o.unassignedTargetPolicy)) {
      throw invalidParams('unassignedTargetPolicy must be ask or deny')
    }
    changes.unassignedTargetPolicy = o.unassignedTargetPolicy
  }
  if (o.targetMode !== undefined) {
    if (!isBotTargetMode(o.targetMode)) {
      throw invalidParams('targetMode must be local, selected, or all')
    }
    changes.targetMode = o.targetMode
  }
  if (o.targets !== undefined) {
    if (
      !Array.isArray(o.targets) ||
      o.targets.length > BOT_MAX_TARGETS ||
      !o.targets.every(isBotTargetRef)
    ) {
      throw invalidParams('targets must be a list of valid computer/project references')
    }
    changes.targets = o.targets
  }
  if (o.scope !== undefined) {
    if (!isPermissionScope(o.scope)) throw invalidParams('scope is invalid')
    changes.scope = o.scope
  }
  if (o.ownerPermissionMode !== undefined) {
    if (o.ownerPermissionMode === null) {
      changes.ownerPermissionMode = null
    } else if (isWorkflowPermissionMode(o.ownerPermissionMode)) {
      changes.ownerPermissionMode = o.ownerPermissionMode
    } else {
      throw invalidParams(
        'ownerPermissionMode must be ask, accept-edits, auto, full-access or null',
      )
    }
  }
  if (o.limits !== undefined) {
    changes.limits = fields(o.limits) as BotChanges['limits']
  }
  if (o.paused !== undefined) changes.paused = flag(o, 'paused')
  if (o.roleMarkdown !== undefined) {
    changes.roleMarkdown = boundedText(o, 'roleMarkdown', BOT_ROLE_CHARS)
  }
  if (o.expectedRoleHash !== undefined) {
    const hash = string(o, 'expectedRoleHash', 128)
    if (!/^[a-f0-9]{64}$/i.test(hash)) {
      throw invalidParams('expectedRoleHash must be a 64-character hex SHA-256 hash')
    }
    changes.expectedRoleHash = hash.toLowerCase()
  }
  if (o.notify !== undefined) {
    const notify = fields(o.notify)
    const moments = ['waiting', 'done', 'failed'] as const
    for (const key of Object.keys(notify)) {
      if (!(moments as readonly string[]).includes(key)) {
        throw invalidParams(`Unknown notification "${key}"`)
      }
    }
    changes.notify = {}
    for (const key of moments) {
      if (notify[key] !== undefined) changes.notify[key] = flag(notify, key)
    }
  }
  if (o.collab !== undefined) {
    const collab = fields(o.collab)
    for (const key of Object.keys(collab)) {
      if (key !== 'acceptHandoffs' && key !== 'private' && key !== 'exceptions') {
        throw invalidParams(`Unknown collaboration setting "${key}"`)
      }
    }
    changes.collab = {}
    if (collab.acceptHandoffs !== undefined) {
      changes.collab.acceptHandoffs = flag(collab, 'acceptHandoffs')
    }
    if (collab.private !== undefined) changes.collab.private = flag(collab, 'private')
    if (collab.exceptions !== undefined) {
      const list = collab.exceptions
      if (!Array.isArray(list) || list.length > BOT_MAX_PRIVATE_EXCEPTIONS) {
        throw invalidParams('exceptions must be a list of Bot ids.')
      }
      changes.collab.exceptions = list.map((id) => {
        if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
          throw invalidParams('exceptions must be a list of Bot ids.')
        }
        return id
      })
    }
  }
  if (o.showWorkInProjects !== undefined) {
    changes.showWorkInProjects = flag(o, 'showWorkInProjects')
  }
  if (o.syncMode !== undefined) {
    if (!isBotSyncMode(o.syncMode)) {
      throw invalidParams('syncMode must be single_host or replica')
    }
    changes.syncMode = o.syncMode
  }
  return changes
}

/** A moved Bot's shape; the Bot manager reads its definition and requests as it reads its own. */
function botMoveBundle(params: unknown): BotMoveBundle {
  const o = fields(params)
  const files = (key: string): BotMoveFile[] => {
    const list = o[key]
    if (!Array.isArray(list) || list.length > 100_000) throw invalidParams(`${key} must be a list`)
    return list.map((item) => {
      const f = fields(item)
      return { path: string(f, 'path', 1024), data: string(f, 'data', 32 * 1024 * 1024) }
    })
  }
  const bot = o.bot
  if (typeof bot !== 'object' || bot === null || Array.isArray(bot)) {
    throw invalidParams('bot must be an object')
  }
  if (!Array.isArray(o.requests) || o.requests.length > 10_000) {
    throw invalidParams('requests must be a list')
  }
  let avatar: BotMoveBundle['avatar'] = null
  if (o.avatar !== null && o.avatar !== undefined) {
    const a = fields(o.avatar)
    avatar = { fileName: string(a, 'fileName', 64), data: string(a, 'data', 200_000) }
  }
  return {
    toHostId: string(o, 'toHostId', ID_CHARS),
    bot: bot as BotMoveBundle['bot'],
    roleMarkdown: typeof o.roleMarkdown === 'string' ? o.roleMarkdown : '',
    avatar,
    memory: files('memory'),
    workspace: files('workspace'),
    requests: o.requests as BotMoveBundle['requests'],
  }
}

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
      const force = optionalFlag(o, 'force')
      if (botId === undefined && force === undefined) return undefined
      return {
        ...(botId !== undefined ? { botId } : {}),
        ...(force !== undefined ? { force } : {}),
      }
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
