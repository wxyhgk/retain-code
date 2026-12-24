// The market: MCP servers, skills, connections, publishing and community listings.

import type { McpImportChoice } from '@shared/mcp-discovery'
import {
  catalogSkillId,
  SKILL_NAME,
  skillRepositoryId,
  type ExternalSkillConflictStrategy,
  type SkillSource,
} from '@shared/marketplace'
import { MAX_TOOLS_OFF } from '@shared/mcp-insight'
import { isTerminalTarget, type McpTerminalTarget } from '@shared/mcp-terminal'
import {
  DIRECTORY_CURSOR,
  HANDLE,
  LISTING_ABOUT_CHARS,
  LISTING_DESCRIPTION_CHARS,
  LISTING_ID,
  LISTING_NAME_CHARS,
  LISTING_NOTES_CHARS,
  VERSION,
  isPublishableKind,
  type ListingChange,
  type ListingVisibility,
  type MarketDirectorySort,
  type MarketRuntimeTier,
} from '@shared/market-publish'
import type { Platform } from '@shared/platform'
import { isAgentId, type AgentId } from '@shared/thread'
import { invalidParams } from '../errors'
import { bundleToken } from '../marketplace/bundles'
import {
  ID_CHARS,
  URL_CHARS,
  absolutePath,
  agentId,
  fields,
  libraryServerId,
  listingId,
  none,
  optionalFlag,
  optionalString,
  sessionId,
  string,
  time,
  type Fields,
  type Validators,
} from './shared'
import { sentBytes } from '@shared/attachments'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'

// The Marketplace's search, which the registry matches against server names.
const MARKET_QUERY_MIN = 3
const MARKET_QUERY_MAX = 100

// What a bundle's install form sends for its arguments: values by user_config key.
const BUNDLE_VALUES = 64
const BUNDLE_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const BUNDLE_VALUE_CHARS = 16_384

function terminalTarget(o: Fields): McpTerminalTarget {
  const value = string(o, 'target', ID_CHARS)
  if (!isTerminalTarget(value)) throw invalidParams('target is not an agent or an app')
  return value
}

/** Params that hold at most a `refresh` flag, which skips a cache. */
function marketRead(params: unknown): { refresh?: boolean; cached?: boolean } {
  const o = params === undefined || params === null ? {} : fields(params)
  const refresh = optionalFlag(o, 'refresh')
  const cached = optionalFlag(o, 'cached')
  return {
    ...(refresh === undefined ? {} : { refresh }),
    ...(cached === undefined ? {} : { cached }),
  }
}

// What a report to the Kettu Marketplace says at most, as the service takes it.
const REPORT_CHARS = 2_000

/** A server Kettu keeps: a registry name, `manual:` and a UUID, or `kettu:` and a listing id. */
function mcpChoices(params: unknown): { choices: McpImportChoice[] } {
  const { choices } = fields(params)
  if (!Array.isArray(choices) || choices.length === 0 || choices.length > 100) {
    throw invalidParams('Choose between 1 and 100 MCP servers.')
  }
  return {
    choices: choices.map((value: unknown) => {
      const row = fields(value)
      const id = string(row, 'id', ID_CHARS)
      const name = string(row, 'name', 48)
      const sourceId = row.sourceId === undefined ? undefined : string(row, 'sourceId', 64)
      const another = optionalFlag(row, 'another')
      const { agents } = row
      if (agents !== 'all' && (!Array.isArray(agents) || agents.length > 250)) {
        throw invalidParams('Pick all agents or a list of agents.')
      }
      return {
        id,
        name,
        sourceId,
        another,
        agents:
          agents === 'all' ? agents : agents.map((agent: unknown) => agentId({ agentId: agent })),
      }
    }),
  }
}

/** Which of a server's calls to read: metadata only, so nothing here reaches a server. */
function mcpCallQuery(params: unknown): import('@shared/mcp-insight').McpCallQuery {
  const o = fields(params)
  const query: import('@shared/mcp-insight').McpCallQuery = { serverId: libraryServerId(o) }
  const failed = optionalFlag(o, 'failed')
  if (failed !== undefined) query.failed = failed
  if (o.since !== undefined) query.since = time(o, 'since')
  if (o.before !== undefined) query.before = time(o, 'before')
  const text = optionalString(o, 'query', 200)
  if (text !== undefined) query.query = text
  if (o.limit !== undefined) {
    const limit = o.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw invalidParams('limit must be a whole number from 1 to 500')
    }
    query.limit = limit
  }
  return query
}

function marketServerId(o: Fields): string {
  const id = string(o, 'serverId', ID_CHARS)
  if (
    !/^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/.test(id) &&
    !/^manual:[0-9a-f-]{36}$/.test(id) &&
    !(id.startsWith('kettu:') && LISTING_ID.test(id.slice('kettu:'.length)))
  ) {
    throw invalidParams('serverId is not a server Kettu keeps')
  }
  return id
}

// A token as RFC 9110 defines a field name.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const PROBE_HEADERS = 64
const HEADER_VALUE_CHARS = 4_096

/** A URL being added by hand, as the settings would keep it. */
function serverUrl(o: Fields): string {
  const url = string(o, 'url', URL_CHARS)
  const parsed = URL.parse(url)
  if (
    !parsed ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname ||
    /\s/.test(url)
  ) {
    throw invalidParams('url must be an http or https URL')
  }
  return url
}

/** The headers typed for a server, each named once and on one line, as a request may send them. */
function probeHeaders(raw: unknown): { name: string; value: string }[] {
  if (!Array.isArray(raw) || raw.length > PROBE_HEADERS) {
    throw invalidParams(`headers must list at most ${PROBE_HEADERS} headers`)
  }
  const seen = new Set<string>()
  return raw.map((entry) => {
    const o = fields(entry)
    const name = string(o, 'name', 128)
    if (!HEADER_NAME.test(name)) throw invalidParams('A header name is not a token')
    if (seen.has(name.toLowerCase())) throw invalidParams(`The header ${name} is named twice`)
    seen.add(name.toLowerCase())
    const { value } = o
    if (typeof value !== 'string' || value.length > HEADER_VALUE_CHARS || /[\0\r\n]/.test(value)) {
      throw invalidParams(`The header ${name} must have a value of one line`)
    }
    return { name, value }
  })
}

/** Where a skill to add comes from: the catalog, a github.com URL or a folder on the host. */
function skillSource(value: unknown, platform: Platform): SkillSource {
  const o = fields(value)
  if (o.kind === 'catalog') {
    const id = string(o, 'id', ID_CHARS)
    if (!catalogSkillId(id)) throw invalidParams('id is not a skill of the catalog')
    return { kind: 'catalog', id }
  }
  if (o.kind === 'github') {
    const url = string(o, 'url', URL_CHARS).trim()
    if (!url.startsWith('https://github.com/') || /\s/.test(url)) {
      throw invalidParams('url must be a https://github.com/ address')
    }
    return { kind: 'github', url }
  }
  if (o.kind === 'local') return { kind: 'local', path: absolutePath(o, 'path', platform) }
  if (o.kind === 'kettu') return { kind: 'kettu', id: listingId(o) }
  throw invalidParams('source.kind must be catalog, github, local or kettu')
}

function listingVersion(o: Fields): string {
  const version = string(o, 'version', 64)
  if (!VERSION.test(version)) throw invalidParams('version is not a version such as 1.2.0')
  return version
}

function publisherHandle(o: Fields, key: string): string | undefined {
  const handle = optionalString(o, key, 32)
  if (handle !== undefined && !HANDLE.test(handle)) {
    throw invalidParams(`${key} must be lowercase letters, digits and hyphens`)
  }
  return handle
}

/** One line of a listing, such as its name: not empty, without a line break. */
function listingLine(o: Fields, key: string, max: number): string | undefined {
  const value = optionalString(o, key, max)
  if (value !== undefined && (value.trim() === '' || /[\r\n]/.test(value))) {
    throw invalidParams(`${key} must be one line of text`)
  }
  return value
}

const LISTING_VISIBILITIES: readonly unknown[] = ['public', 'private', 'unlisted']

function listingChange(value: unknown): ListingChange {
  const o = fields(value)
  const name = listingLine(o, 'name', LISTING_NAME_CHARS)
  const description = listingLine(o, 'description', LISTING_DESCRIPTION_CHARS)
  if (
    o.about !== undefined &&
    (typeof o.about !== 'string' || o.about.length > LISTING_ABOUT_CHARS)
  ) {
    throw invalidParams(`about must be a string of at most ${LISTING_ABOUT_CHARS} characters`)
  }
  if (o.visibility !== undefined && !LISTING_VISIBILITIES.includes(o.visibility)) {
    throw invalidParams('visibility must be public, private or unlisted')
  }
  const change: ListingChange = {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(o.about !== undefined ? { about: o.about as string } : {}),
    ...(o.visibility !== undefined ? { visibility: o.visibility as ListingVisibility } : {}),
  }
  if (Object.keys(change).length === 0) throw invalidParams('change names nothing to change')
  return change
}

export function marketValidators(platform: Platform) {
  return {
    'mcp.status': none,
    'mcp.retry': none,
    'mcp.rotateExternalToken': none,
    'market.catalog': marketRead,
    'market.search': (params) => {
      const query = fields(params).query
      const trimmed = typeof query === 'string' ? query.trim() : ''
      if (
        trimmed.length < MARKET_QUERY_MIN ||
        trimmed.length > MARKET_QUERY_MAX ||
        /\p{Cc}/u.test(trimmed)
      ) {
        throw invalidParams(
          `query must be ${MARKET_QUERY_MIN} to ${MARKET_QUERY_MAX} characters on one line`,
        )
      }
      return { query: trimmed }
    },
    'market.keys': none,
    'market.discoverMcp': none,
    'market.mcpTerminal': none,
    'market.mcpTerminalPlan': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalOn': (params) => {
      const o = fields(params)
      const planId = string(o, 'planId', 64)
      if (!/^[0-9a-f]{64}$/.test(planId)) throw invalidParams('planId is not a plan')
      return { target: terminalTarget(o), planId }
    },
    'market.mcpTerminalOffPlan': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalOff': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalDrift': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalResolve': (params) => {
      const o = fields(params)
      const choices = fields(o.choices)
      const out: Record<string, 'file' | 'kettu'> = {}
      const names = Object.keys(choices)
      if (names.length > 1000) throw invalidParams('choices names too many entries')
      for (const name of names) {
        const choice = choices[name]
        if (name.length > 256 || (choice !== 'file' && choice !== 'kettu')) {
          throw invalidParams('choices must map entry names to "file" or "kettu"')
        }
        out[name] = choice
      }
      return { target: terminalTarget(o), choices: out }
    },
    'market.mcpTerminalBackups': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalRestore': (params) => {
      const o = fields(params)
      const backupId = string(o, 'backupId', 64)
      if (!/^[0-9a-f-]{36}$/.test(backupId)) throw invalidParams('backupId is not a backup')
      return { target: terminalTarget(o), backupId }
    },
    'market.dismissMcpNotice': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.importMcp': mcpChoices,
    'market.previewMcp': (params) => ({ text: string(fields(params), 'text', 131072) }),
    'market.addMcp': mcpChoices,
    'market.checkMcp': (params) => ({ serverId: marketServerId(fields(params)) }),
    'market.mcpChecks': none,
    'market.connect': (params) => {
      const o = fields(params)
      const openOnHost = optionalFlag(o, 'openOnHost')
      return {
        serverId: marketServerId(o),
        ...(openOnHost === undefined ? {} : { openOnHost }),
      }
    },
    'market.openConnect': (params) => {
      const loginId = string(fields(params), 'loginId', ID_CHARS)
      if (!/^[0-9a-f-]{36}$/.test(loginId)) throw invalidParams('loginId is not a login of Connect')
      return { loginId }
    },
    'market.detectSignIn': (params) => {
      const o = fields(params)
      return { url: serverUrl(o), headers: probeHeaders(o.headers) }
    },
    'market.cancelConnect': (params) => {
      const loginId = string(fields(params), 'loginId', ID_CHARS)
      if (!/^[0-9a-f-]{36}$/.test(loginId)) throw invalidParams('loginId is not a login of Connect')
      return { loginId }
    },
    'market.disconnect': (params) => ({ serverId: marketServerId(fields(params)) }),
    'market.connections': none,
    'market.mcpInsight': (params) => {
      if (params === undefined || params === null) return {}
      const o = fields(params)
      return o.serverId === undefined ? {} : { serverId: libraryServerId(o) }
    },
    'market.mcpInstances': (params) => ({ serverId: libraryServerId(fields(params)) }),
    'market.mcpCalls': mcpCallQuery,
    'market.mcpLogs': (params) => ({ serverId: libraryServerId(fields(params)) }),
    'market.mcpToolChanges': none,
    'market.mcpToolDiff': (params) => ({ serverId: libraryServerId(fields(params)) }),
    'market.acceptMcpTools': (params) => {
      const o = fields(params)
      const names = o.names
      if (!Array.isArray(names) || names.length > MAX_TOOLS_OFF) {
        throw invalidParams(`names must be a list of at most ${MAX_TOOLS_OFF} tool names`)
      }
      for (const name of names) {
        if (typeof name !== 'string' || name.length === 0 || name.length > 128) {
          throw invalidParams('names must hold tool names of 1 to 128 characters')
        }
      }
      return { serverId: libraryServerId(o), names: [...new Set(names as string[])] }
    },
    'market.mcpStop': (params) => {
      const o = fields(params)
      const instance = string(o, 'instance', 32)
      if (!/^i\d+$/.test(instance)) throw invalidParams('instance is not an instance id')
      return { serverId: libraryServerId(o), instance }
    },
    'market.ownPlugins': (params) => {
      const refresh = optionalFlag(
        params === undefined || params === null ? {} : fields(params),
        'refresh',
      )
      return refresh === undefined ? {} : { refresh }
    },
    'market.skills': marketRead,
    'market.skillRepository': (params) => {
      const o = fields(params)
      const id = string(o, 'id', ID_CHARS)
      if (!skillRepositoryId(id)) throw invalidParams('id is not a repository such as owner/repo')
      const refresh = optionalFlag(o, 'refresh')
      return { id, ...(refresh === undefined ? {} : { refresh }) }
    },
    'market.addSkill': (params) => ({ source: skillSource(fields(params).source, platform) }),
    'market.skillFiles': (params) => {
      const o = fields(params)
      const id = string(o, 'id', ID_CHARS)
      const kind = o.kind
      if (kind !== undefined && kind !== 'installed' && kind !== 'builtin' && kind !== 'local') {
        throw invalidParams('kind must be installed, builtin or local')
      }
      const path = o.path !== undefined ? absolutePath(o, 'path', platform) : undefined
      return {
        id,
        ...(kind !== undefined ? { kind } : {}),
        ...(path !== undefined ? { path } : {}),
      }
    },
    'market.reloadSkill': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.previewLocalSkill': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'market.importExternalSkill': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      let agents: 'all' | AgentId[] | undefined
      if (o.agents !== undefined) {
        if (o.agents === 'all') {
          agents = 'all'
        } else if (Array.isArray(o.agents) && o.agents.length <= 64) {
          const list: AgentId[] = []
          for (const item of o.agents) {
            if (typeof item !== 'string' || !isAgentId(item)) {
              throw invalidParams('agents must contain known agent ids')
            }
            list.push(item)
          }
          agents = [...new Set(list)]
        } else {
          throw invalidParams('agents must be "all" or a list of agent ids')
        }
      }
      const conflict = o.conflict
      if (
        conflict !== undefined &&
        conflict !== 'check' &&
        conflict !== 'replace' &&
        conflict !== 'rename'
      ) {
        throw invalidParams('conflict must be check, replace or rename')
      }
      const newName = optionalString(o, 'newName', 64)
      if (newName !== undefined && !SKILL_NAME.test(newName)) {
        throw invalidParams('newName must be a valid skill name')
      }
      return {
        path,
        ...(agents !== undefined ? { agents } : {}),
        ...(conflict !== undefined ? { conflict: conflict as ExternalSkillConflictStrategy } : {}),
        ...(newName !== undefined ? { newName } : {}),
      }
    },
    'market.checkSkillUpdates': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      if (o.ids === undefined) return {}
      if (!Array.isArray(o.ids) || o.ids.length > 200) {
        throw invalidParams('ids must be a list of at most 200 skill ids')
      }
      const ids: string[] = []
      for (const raw of o.ids) {
        if (typeof raw !== 'string' || raw.length === 0 || raw.length > ID_CHARS) {
          throw invalidParams('ids must contain valid skill ids')
        }
        ids.push(raw)
      }
      return { ids: [...new Set(ids)] }
    },
    'market.builtinSkills': none,
    'market.skillTerminal': none,
    'market.setSkillTerminal': (params) => {
      const o = fields(params)
      if (typeof o.on !== 'boolean') throw invalidParams('on must be a boolean')
      return { agentId: agentId(o), on: o.on }
    },
    'market.commandsAndRoles': none,
    'market.answerMcpChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'market.undoMcpChange': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'market.answerExtensionChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'market.undoExtensionChange': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'market.answerPublish': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'later') {
        throw invalidParams('decision must be confirm or later')
      }
      if (o.visibility !== undefined && o.visibility !== 'public' && o.visibility !== 'private') {
        throw invalidParams('visibility must be public or private')
      }
      if (
        o.notes !== undefined &&
        (typeof o.notes !== 'string' || o.notes.length > LISTING_NOTES_CHARS)
      ) {
        throw invalidParams(`notes must be a string of at most ${LISTING_NOTES_CHARS} characters`)
      }
      const handle = optionalString(o, 'handle', 32)
      if (handle !== undefined && !HANDLE.test(handle)) {
        throw invalidParams('handle must be lowercase letters, digits and hyphens')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.visibility !== undefined ? { visibility: o.visibility } : {}),
        ...(o.notes !== undefined ? { notes: o.notes as string } : {}),
        ...(handle !== undefined ? { handle } : {}),
      }
    },
    'market.publishDrafts': none,
    'market.discardPublishDraft': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.community': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const q = optionalString(o, 'q', MARKET_QUERY_MAX)?.trim()
      if (q !== undefined && /\p{Cc}/u.test(q)) throw invalidParams('q must be on one line')
      const kind = o.kind
      if (kind !== undefined && !isPublishableKind(kind)) {
        throw invalidParams('kind must be skill, workflow, mcp-server, agent-plugin or theme')
      }
      const cursor = optionalString(o, 'cursor', 256)
      if (cursor !== undefined && !DIRECTORY_CURSOR.test(cursor)) {
        throw invalidParams('cursor must be one the directory gave')
      }
      const category = optionalString(o, 'category', 64)?.trim()
      if (category !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(category)) {
        throw invalidParams('category must be letters, digits, hyphens or underscores')
      }
      const publisher = optionalString(o, 'publisher', 64)?.trim()
      if (publisher !== undefined && !HANDLE.test(publisher)) {
        throw invalidParams('publisher must be a valid publisher handle')
      }
      const sort = o.sort
      if (sort !== undefined && sort !== 'popular' && sort !== 'recent' && sort !== 'official') {
        throw invalidParams('sort must be popular, recent or official')
      }
      const runtimeTier = o.runtimeTier
      if (
        runtimeTier !== undefined &&
        runtimeTier !== 1 &&
        runtimeTier !== 2 &&
        runtimeTier !== 3
      ) {
        throw invalidParams('runtimeTier must be 1, 2 or 3')
      }
      const refresh = optionalFlag(o, 'refresh')
      return {
        ...(q ? { q } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(category ? { category } : {}),
        ...(publisher ? { publisher } : {}),
        ...(sort !== undefined ? { sort: sort as MarketDirectorySort } : {}),
        ...(runtimeTier !== undefined ? { runtimeTier: runtimeTier as MarketRuntimeTier } : {}),
        ...(cursor ? { cursor } : {}),
        ...(refresh !== undefined ? { refresh } : {}),
      }
    },
    'market.communityListing': (params) => ({ id: listingId(fields(params)) }),
    'market.communityWorkflow': (params) => ({ id: listingId(fields(params)) }),
    'market.communityInstalled': (params) => {
      const refresh = optionalFlag(
        params === undefined || params === null ? {} : fields(params),
        'refresh',
      )
      return refresh === undefined ? {} : { refresh }
    },
    'market.addCommunityWorkflow': (params) => {
      const o = fields(params)
      const approve = optionalFlag(o, 'approve')
      return { id: listingId(o), ...(approve !== undefined ? { approve } : {}) }
    },
    'market.reportCommunity': (params) => {
      const o = fields(params)
      const message = string(o, 'message', REPORT_CHARS).trim()
      if (message === '') throw invalidParams('message must say what the problem is')
      return { id: listingId(o), message }
    },
    'market.bundlePrepare': (params) => ({ id: listingId(fields(params)) }),
    'market.bundlePrepareLocal': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'market.bundleCommit': (params) => {
      const o = fields(params)
      if (!bundleToken(o.token)) throw invalidParams('token must name a staged bundle')
      const values = o.values
      if (typeof values !== 'object' || values === null || Array.isArray(values)) {
        throw invalidParams('values must be an object')
      }
      const entries = Object.entries(values)
      if (entries.length > BUNDLE_VALUES) throw invalidParams('values has too many entries')
      for (const [key, value] of entries) {
        if (!BUNDLE_KEY.test(key)) throw invalidParams('values must be keyed by user_config keys')
        if (
          typeof value !== 'string' ||
          value.length > BUNDLE_VALUE_CHARS ||
          value.includes('\0')
        ) {
          throw invalidParams(
            `values.${key} must be a string of at most ${BUNDLE_VALUE_CHARS} characters`,
          )
        }
      }
      return { token: o.token, values: Object.fromEntries(entries) as Record<string, string> }
    },
    'market.bundleCancel': (params) => {
      const o = fields(params)
      if (!bundleToken(o.token)) throw invalidParams('token must name a staged bundle')
      return { token: o.token }
    },
    'market.account': none,
    'market.published': none,
    'market.setPublisher': (params) => {
      const handle = publisherHandle(fields(params), 'handle')
      if (handle === undefined) throw invalidParams('handle must be a string')
      return { handle }
    },
    'market.updateListing': (params) => {
      const o = fields(params)
      return { id: listingId(o), change: listingChange(o.change) }
    },
    'market.withdrawVersion': (params) => {
      const o = fields(params)
      return { id: listingId(o), version: listingVersion(o) }
    },
    'market.deleteListing': (params) => ({ id: listingId(fields(params)) }),
    'market.versionFiles': (params) => {
      const o = fields(params)
      return { id: listingId(o), version: listingVersion(o) }
    },
    'market.checkFolder': (params) => {
      const o = fields(params)
      const draftId = optionalString(o, 'draftId', ID_CHARS)
      return {
        path: absolutePath(o, 'path', platform),
        ...(draftId !== undefined ? { draftId } : {}),
      }
    },
    'market.inspectGithub': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (url.includes('\0')) throw invalidParams('url contains a NUL character')
      return { url }
    },
    'market.inspectLocal': (params) => ({ path: absolutePath(fields(params), 'path', platform) }),
    'market.installGithubTheme': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (url.includes('\0')) throw invalidParams('url contains a NUL character')
      if (o.use !== undefined && typeof o.use !== 'boolean') {
        throw invalidParams('use must be a boolean')
      }
      return { url, ...(o.use !== undefined ? { use: o.use } : {}) }
    },
    'market.installLocalTheme': (params) => {
      const o = fields(params)
      if (o.use !== undefined && typeof o.use !== 'boolean') {
        throw invalidParams('use must be a boolean')
      }
      return {
        path: absolutePath(o, 'path', platform),
        ...(o.use !== undefined ? { use: o.use } : {}),
      }
    },
    'market.localThemes': none,
    'market.checkGithubPublish': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (url.includes('\0')) throw invalidParams('url contains a NUL character')
      let subpath: string | undefined
      if (o.subpath !== undefined) {
        if (typeof o.subpath !== 'string' || o.subpath.length > 512) {
          throw invalidParams('subpath must be a string of at most 512 characters')
        }
        if (
          o.subpath.includes('\0') ||
          o.subpath.includes('\\') ||
          o.subpath.startsWith('/') ||
          o.subpath.split('/').some((part) => part === '..')
        ) {
          throw invalidParams('subpath contains an unsafe path segment')
        }
        subpath = o.subpath
      }
      return { url, ...(subpath !== undefined ? { subpath } : {}) }
    },
    'market.checkZipPublish': (params) => {
      const o = fields(params)
      const fileName = string(o, 'fileName', 256)
      if (fileName.includes('\0') || fileName.includes('/') || fileName.includes('\\')) {
        throw invalidParams('fileName must be a plain file name')
      }
      const dataBase64 = string(o, 'dataBase64', sentBytes(THEME_PACKAGE_MAX_BYTES))
      return { fileName, dataBase64 }
    },
    'market.discardPublishStaging': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'market.convertFolder': (params) => ({ path: absolutePath(fields(params), 'path', platform) }),
    'market.convertListing': (params) => ({ id: listingId(fields(params)) }),
    'market.publishFolder': (params) => {
      const o = fields(params)
      const draftId = optionalString(o, 'draftId', ID_CHARS)
      if (o.visibility !== undefined && o.visibility !== 'public' && o.visibility !== 'private') {
        throw invalidParams('visibility must be public or private')
      }
      if (
        o.notes !== undefined &&
        (typeof o.notes !== 'string' || o.notes.length > LISTING_NOTES_CHARS)
      ) {
        throw invalidParams(`notes must be a string of at most ${LISTING_NOTES_CHARS} characters`)
      }
      const handle = publisherHandle(o, 'handle')
      return {
        path: absolutePath(o, 'path', platform),
        ...(draftId !== undefined ? { draftId } : {}),
        ...(o.visibility !== undefined ? { visibility: o.visibility } : {}),
        ...(o.notes !== undefined ? { notes: o.notes as string } : {}),
        ...(handle !== undefined ? { handle } : {}),
      }
    },
  } satisfies Partial<Validators>
}
