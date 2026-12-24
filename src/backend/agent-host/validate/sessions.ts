// Sessions: listing, creating, reading, searching, organizing and removing them.

import {
  isSessionPinScope,
  MAX_ARCHIVED_LIST_LIMIT,
  THOUGHT_TRANSLATE_MAX_CHARS,
  type HostParams,
  type SessionPinScope,
} from '@shared/agent-host'
import { isBotSessionRef } from '@shared/bots'
import { isWorkflowPermissionMode, type WorkflowPermissionMode } from '@shared/permission-modes'
import { githubReferenceOf } from '@shared/git'
import type { Platform } from '@shared/platform'
import { isPermissionScope } from '@shared/routines'
import type { RemoteStarterRef } from '@shared/host-dispatch'
import { parseFromSession, type FromSession } from '@shared/thread'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { checkWorktreeBranch } from '../worktrees/names'
import { validateOptionalSessionProvider } from '../providers/agent-validate'
import {
  ACP_ID_CHARS,
  HASH,
  ID_CHARS,
  STAKED_SESSIONS,
  TEXT_CHARS,
  absolutePath,
  agentId,
  baseRef,
  configValues,
  fields,
  flag,
  languageTag,
  libraryServerId,
  none,
  optionalFlag,
  optionalLanguageTag,
  optionalString,
  position,
  promptContent,
  repositoryPaths,
  sessionId,
  shortcuts,
  string,
  type Validators,
} from './shared'

// A remote Bot work session's delivery note: the role file and a few lines around it.
const BOT_CONTEXT_CHARS = 24_000

// Sessions with a draft, which the one-time removal keeps.
const KEPT_SESSIONS = 10_000

// The panes a split view shows at most, which a window reports as in front.
const SHOWN_SESSIONS = 9

// What a search of the conversations takes: a few words.
const SEARCH_QUERY_CHARS = 200

// A request's byte ranges; a request holds a few dozen lines at most.
const RAW_HANDLE_CHARS = 16_384

/** `sessions.create`'s new worktree: where it is cut from, branch name, and selected repositories. */
function worktreeRequest(
  value: unknown,
  platform: Platform,
): { base: string; branch?: string; repositories?: string[] } {
  const o = fields(value)
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    base: baseRef(o, 'base'),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

export function sessionsValidators(platform: Platform) {
  const { session } = shortcuts(platform)
  return {
    'sessions.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const result: HostParams<'sessions.list'> = {}
      if (o.projectPath !== undefined) {
        result.projectPath = absolutePath(o, 'projectPath', platform)
      }
      if (o.since !== undefined) {
        if (typeof o.since !== 'number' || !Number.isSafeInteger(o.since) || o.since < 0) {
          throw invalidParams('since must be a non-negative safe integer')
        }
        result.since = o.since
      }
      const excludeArchived = optionalFlag(o, 'excludeArchived')
      if (excludeArchived !== undefined) result.excludeArchived = excludeArchived
      return result
    },
    'sessions.listArchived': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const result: HostParams<'sessions.listArchived'> = {}
      if (o.cursor !== undefined) {
        const cursor = string(o, 'cursor', ID_CHARS + 32)
        const sep = cursor.indexOf(':')
        const tsPart = sep > 0 ? cursor.slice(0, sep) : ''
        const idPart = sep > 0 ? cursor.slice(sep + 1) : ''
        if (
          sep <= 0 ||
          !/^\d{1,16}$/.test(tsPart) ||
          idPart.length === 0 ||
          idPart.length > ID_CHARS ||
          idPart.includes('\0')
        ) {
          throw invalidParams('cursor is invalid')
        }
        result.cursor = cursor
      }
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > MAX_ARCHIVED_LIST_LIMIT
        ) {
          throw invalidParams(`limit must be an integer between 1 and ${MAX_ARCHIVED_LIST_LIMIT}`)
        }
        result.limit = o.limit
      }
      if (o.projectPath !== undefined) {
        result.projectPath =
          o.projectPath === null ? null : absolutePath(o, 'projectPath', platform)
      }
      if (o.agentId !== undefined) {
        result.agentId = agentId(o)
      }
      if (o.query !== undefined) {
        if (typeof o.query !== 'string') throw invalidParams('query must be a string')
        if (o.query.includes('\0')) throw invalidParams('query cannot contain NUL')
        if (o.query.length > SEARCH_QUERY_CHARS) {
          throw invalidParams(t('validate.tooLong', { key: 'query', max: SEARCH_QUERY_CHARS }))
        }
        if (o.query.length > 0) result.query = o.query
      }
      const includeDescendants = optionalFlag(o, 'includeDescendants')
      if (includeDescendants !== undefined) result.includeDescendants = includeDescendants
      return result
    },
    'sessions.archivedStats': none,
    'sessions.summary': (params) => {
      const o = fields(params)
      const includeFamily = optionalFlag(o, 'includeFamily')
      return {
        sessionId: sessionId(o),
        ...(includeFamily !== undefined ? { includeFamily } : {}),
      }
    },
    'sessions.create': (params) => {
      const o = fields(params)
      const parentId = optionalString(o, 'parentId', ID_CHARS)
      const preparedId = optionalString(o, 'preparedId', ID_CHARS)
      const role = optionalString(o, 'role', ID_CHARS)
      const title = optionalString(o, 'title', 160)
      const language = optionalLanguageTag(o)
      const options = o.options === undefined ? undefined : configValues(o.options)
      const provider = validateOptionalSessionProvider(o.provider)
      let scope: import('@shared/routines').PermissionScope | undefined
      if (o.scope !== undefined) {
        if (!isPermissionScope(o.scope)) throw invalidParams('scope is invalid')
        scope = { level: o.scope.level, web: o.scope.web }
      }
      let permissionMode: WorkflowPermissionMode | null | undefined
      if (o.permissionMode !== undefined) {
        if (o.permissionMode === null) {
          permissionMode = null
        } else if (isWorkflowPermissionMode(o.permissionMode)) {
          permissionMode = o.permissionMode
        } else {
          throw invalidParams('permissionMode must be ask, accept-edits, auto, full-access or null')
        }
      }
      let bot: import('@shared/bots').BotSessionRef | undefined
      if (o.bot !== undefined) {
        if (!isBotSessionRef(o.bot) || o.bot.role !== 'work') {
          throw invalidParams('bot must be a valid Bot work session reference')
        }
        if (parentId !== undefined) {
          throw invalidParams('Bot work sessions cannot specify parentId')
        }
        bot = {
          botId: o.bot.botId,
          role: 'work',
          ...(o.bot.requestId !== undefined ? { requestId: o.bot.requestId } : {}),
          ...(o.bot.homeHostId !== undefined ? { homeHostId: o.bot.homeHostId } : {}),
          ...(o.bot.botName !== undefined ? { botName: o.bot.botName } : {}),
          ...(o.bot.botHandle !== undefined ? { botHandle: o.bot.botHandle } : {}),
          ...(o.bot.sourceKind !== undefined ? { sourceKind: o.bot.sourceKind } : {}),
          ...(o.bot.visibility !== undefined ? { visibility: o.bot.visibility } : {}),
        }
      }
      let from: FromSession | undefined
      if (o.from !== undefined) {
        const parsed = parseFromSession(o.from)
        if (!parsed) throw invalidParams('from must be a valid session origin')
        from = parsed
      }
      let remoteStartedBy: RemoteStarterRef | undefined
      if (o.remoteStartedBy !== undefined) {
        const ref = fields(o.remoteStartedBy)
        const refHostId = string(ref, 'hostId', ID_CHARS)
        const refSessionId = string(ref, 'sessionId', ID_CHARS)
        const refHostName = optionalString(ref, 'hostName', 256)
        remoteStartedBy = {
          hostId: refHostId,
          sessionId: refSessionId,
          ...(refHostName !== undefined ? { hostName: refHostName } : {}),
        }
      }
      const registerProject = optionalFlag(o, 'registerProject')
      // Only for the Bot work a home computer sends: the role file and how to deliver, at most.
      const botContext =
        bot !== undefined ? optionalString(o, 'botContext', BOT_CONTEXT_CHARS) : undefined
      return {
        agentId: agentId(o),
        // null: no project, so the host makes a scratch folder.
        projectPath: o.projectPath === null ? null : absolutePath(o, 'projectPath', platform),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(options !== undefined ? { options } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(o.prompt !== undefined ? { prompt: promptContent(o.prompt) } : {}),
        ...(preparedId !== undefined ? { preparedId } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(language !== undefined ? { language } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(bot !== undefined ? { bot } : {}),
        ...(botContext ? { botContext } : {}),
        ...(registerProject !== undefined ? { registerProject } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(remoteStartedBy !== undefined ? { remoteStartedBy } : {}),
        ...(o.worktree !== undefined ? { worktree: worktreeRequest(o.worktree, platform) } : {}),
      }
    },
    'sessions.prepare': (params) => {
      const o = fields(params)
      const parentId = optionalString(o, 'parentId', ID_CHARS)
      const options = o.options === undefined ? undefined : configValues(o.options)
      const provider = validateOptionalSessionProvider(o.provider)
      if (o.replace !== undefined && typeof o.replace !== 'boolean') {
        throw invalidParams('replace must be a boolean')
      }
      return {
        agentId: agentId(o),
        projectPath: o.projectPath === null ? null : absolutePath(o, 'projectPath', platform),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(options !== undefined ? { options } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(o.replace === true ? { replace: true } : {}),
      }
    },
    'sessions.discard': (params) => ({ sessionId: sessionId(fields(params)) }),
    'sessions.import': (params) => {
      const o = fields(params)
      return {
        agentId: agentId(o),
        projectPath: absolutePath(o, 'projectPath', platform),
        acpSessionId: string(o, 'acpSessionId', ACP_ID_CHARS),
        ...(o.fork === true ? { fork: true } : {}),
      }
    },
    'sessions.open': session,
    'sessions.snapshot': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        ...(o.from === undefined ? {} : { from: position(o, 'from') }),
      }
    },
    'sessions.page': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        before: position(o, 'before'),
        ...(o.from === undefined ? {} : { from: position(o, 'from') }),
      }
    },
    'sessions.pageWindow': (params) => {
      const o = fields(params)
      const before = position(o, 'before')
      const from = o.from === undefined ? undefined : position(o, 'from')
      const entryId = o.entryId === undefined ? undefined : string(o, 'entryId', ACP_ID_CHARS)
      if (from === undefined && entryId === undefined) {
        throw invalidParams('from or entryId is required')
      }
      const alignTurn = optionalFlag(o, 'alignTurn')
      return {
        sessionId: sessionId(o),
        before,
        ...(from === undefined ? {} : { from }),
        ...(entryId === undefined ? {} : { entryId }),
        ...(alignTurn === undefined ? {} : { alignTurn }),
      }
    },
    'sessions.entry': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS) }
    },
    'sessions.requests': session,
    'sessions.outline': session,
    'sessions.modelRequests': (params) => {
      const o = fields(params)
      // A byte offset into a session file, or OpenCode's base64url cursor.
      const before = optionalString(o, 'before', 1024)
      if (before !== undefined && !/^[A-Za-z0-9_-]+$/.test(before))
        throw invalidParams('before must be a position a page gave')
      return { sessionId: sessionId(o), ...(before === undefined ? {} : { before }) }
    },
    'sessions.modelRequestsOverview': session,
    'sessions.modelRequestRaw': (params) => {
      const o = fields(params)
      const raw = string(o, 'raw', RAW_HANDLE_CHARS)
      if (
        raw !== 'system' &&
        !/^\d+-\d+(,\d+-\d+)*$/.test(raw) &&
        !/^msg_[A-Za-z0-9_]+(,msg_[A-Za-z0-9_]+)*$/.test(raw)
      ) {
        throw invalidParams('raw must name records of a page')
      }
      const full = optionalFlag(o, 'full')
      return { sessionId: sessionId(o), raw, ...(full === undefined ? {} : { full }) }
    },
    'sessions.search': (params) => {
      const o = fields(params)
      const includeArchived = optionalFlag(o, 'includeArchived')
      return {
        query: string(o, 'query', SEARCH_QUERY_CHARS),
        ...(includeArchived === undefined ? {} : { includeArchived }),
      }
    },
    'sessions.find': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), query: string(o, 'query', SEARCH_QUERY_CHARS) }
    },
    'sessions.outputs': session,
    'sessions.outlineTitles': session,
    'sessions.translateThought': (params) => {
      const o = fields(params)
      const text = string(o, 'text', THOUGHT_TRANSLATE_MAX_CHARS)
      if (text.trim() === '') throw invalidParams(t('validate.empty', { key: 'text' }))
      const language = languageTag(o)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ACP_ID_CHARS),
        text,
        language,
      }
    },
    'sessions.watch': session,
    'sessions.unwatch': session,
    'sessions.show': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.sessionIds)) throw invalidParams('sessionIds must be a list')
      if (o.sessionIds.length > SHOWN_SESSIONS) {
        throw invalidParams(`sessionIds holds more than ${SHOWN_SESSIONS}`)
      }
      if (o.focused !== undefined && typeof o.focused !== 'boolean') {
        throw invalidParams('focused must be a boolean')
      }
      return {
        sessionIds: o.sessionIds.map((value) => sessionId({ sessionId: value })),
        ...(o.focused !== undefined ? { focused: o.focused } : {}),
      }
    },
    'sessions.elsewhere': none,
    'sessions.usages': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.sessionIds)) throw invalidParams('sessionIds must be a list')
      if (o.sessionIds.length > STAKED_SESSIONS) {
        throw invalidParams(`sessionIds holds more than ${STAKED_SESSIONS}`)
      }
      return {
        sessionIds: o.sessionIds.map((value) => sessionId({ sessionId: value })),
      }
    },
    'sessions.idleRelease': none,
    'sessions.dismissNotice': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS) }
    },
    'sessions.context': session,
    'sessions.contextEstimates': session,
    'sessions.blob': (params) => {
      const o = fields(params)
      const hash = string(o, 'hash', 64)
      if (!HASH.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
      return { sessionId: sessionId(o), hash }
    },
    'sessions.setConfigOption': (params) => {
      const o = fields(params)
      const value = o.value
      if (typeof value !== 'boolean' && typeof value !== 'string') {
        throw invalidParams('value must be a string or a boolean')
      }
      if (typeof value === 'string' && (value.length === 0 || value.length > TEXT_CHARS)) {
        throw invalidParams(`value must be 1 to ${TEXT_CHARS} characters`)
      }
      return { sessionId: sessionId(o), optionId: string(o, 'optionId', ID_CHARS), value }
    },
    'sessions.refreshModels': session,
    'sessions.applyMcp': session,
    'sessions.mcpServers': session,
    'sessions.mcpServer': (params) => {
      const o = fields(params)
      const action = o.action
      if (action !== 'reconnect' && action !== 'off' && action !== 'on') {
        throw invalidParams('action must be reconnect, off or on')
      }
      return { sessionId: sessionId(o), serverId: libraryServerId(o), action }
    },
    'sessions.rename': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), title: o.title === null ? null : string(o, 'title', 200) }
    },
    'sessions.regenerateTitle': (params) => {
      const o = fields(params)
      const language = optionalLanguageTag(o)
      return { sessionId: sessionId(o), ...(language === undefined ? {} : { language }) }
    },
    'sessions.close': session,
    'sessions.pin': (params) => {
      const o = fields(params)
      const pinned = flag(o, 'pinned')
      let scope: SessionPinScope | undefined
      if (o.scope !== undefined) {
        if (!isSessionPinScope(o.scope)) {
          throw invalidParams('scope must be global or project')
        }
        scope = o.scope
      }
      return {
        sessionId: sessionId(o),
        pinned,
        ...(scope === undefined ? {} : { scope }),
      }
    },
    'sessions.archive': (params) => {
      const o = fields(params)
      const subSessions = optionalFlag(o, 'subSessions')
      return { sessionId: sessionId(o), ...(subSessions === undefined ? {} : { subSessions }) }
    },
    'sessions.archiveCompletedSubsessions': (params) => {
      const o = fields(params)
      const includeFailed = optionalFlag(o, 'includeFailed')
      let excludeIds: string[] | undefined
      if (o.excludeIds !== undefined) {
        if (!Array.isArray(o.excludeIds) || o.excludeIds.length > 50) {
          throw invalidParams('excludeIds must be an array of at most 50 session ids')
        }
        excludeIds = o.excludeIds.map((item) => {
          if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
            throw invalidParams('excludeIds entries must be non-empty session ids')
          }
          return item.trim()
        })
      }
      return {
        sessionId: sessionId(o),
        ...(includeFailed === undefined ? {} : { includeFailed }),
        ...(excludeIds === undefined ? {} : { excludeIds }),
      }
    },
    'sessions.unarchive': session,
    'sessions.markUnread': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), unread: flag(o, 'unread') }
    },
    'sessions.dismissReference': (params) => {
      const o = fields(params)
      const url = string(o, 'url', 500)
      const ref = githubReferenceOf(url)
      if (!ref) throw invalidParams('url is not a GitHub reference')
      return { sessionId: sessionId(o), url: ref.url }
    },
    'sessions.delete': session,
    'sessions.takeReturned': (params) => {
      const o = fields(params)
      if (o.sessionId === undefined) return {}
      return { sessionId: o.sessionId === null ? null : sessionId(o) }
    },
    'sessions.removeEmpty': (params) => {
      const keep = fields(params).keep
      if (!Array.isArray(keep) || keep.length > KEPT_SESSIONS) {
        throw invalidParams(`keep must be an array of at most ${KEPT_SESSIONS} session ids`)
      }
      return {
        keep: keep.map((id: unknown, index) => {
          if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
            throw invalidParams(`keep[${index}] must be a session id`)
          }
          return id
        }),
      }
    },
    'sessions.removeAll': none,
    'sessions.setProvider': (params) => {
      const o = fields(params)
      const provider = validateOptionalSessionProvider(o.provider)
      if (provider === undefined) throw invalidParams('provider must be an object or null')
      const sameProtocol = optionalFlag(o, 'sameProtocol')
      return {
        sessionId: sessionId(o),
        provider,
        ...(sameProtocol !== undefined ? { sameProtocol } : {}),
      }
    },
  } satisfies Partial<Validators>
}
