// Plugins, their views, settings and channels, plus links, commands and roles.

import { FILE_EDITOR_ID } from '@shared/file-editors'
import { type HostParams } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { isAgentId } from '@shared/thread'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import {
  PLUGIN_ID,
  PLUGIN_ITEM_NAME,
  PLUGIN_SECRET_BYTES,
  PLUGIN_SETTING_CHARS,
  PLUGIN_SETTING_KEY,
  PLUGIN_TOKEN,
  type PluginSource,
} from '@shared/plugins'
import {
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
} from '../roles/format'
import {
  PLUGIN_CHANNEL_ID,
  PLUGIN_NOTICE_KINDS,
  isPluginNoticeKind,
  type PluginNoticeKind,
} from '@shared/plugin-channels'
import {
  PLUGIN_ACTION_ID,
  PLUGIN_VIEW_ID,
  PLUGIN_VIEW_LIMITS,
  type PluginFormValues,
  type PluginViewParams,
} from '@shared/plugin-views'
import { PLUGIN_REF_ID, PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import {
  parseFormValues,
  parseParams as parseViewParams,
  ViewDataError,
} from '../plugin-runtime/view-data'
import {
  ID_CHARS,
  URL_CHARS,
  absolutePath,
  fields,
  flag,
  listingId,
  none,
  optionalString,
  string,
  type Fields,
  type Validators,
} from './shared'

/** Where a plugin comes from: a folder on the host, a github.com URL or a listing. */
function pluginSource(value: unknown, platform: Platform): PluginSource {
  const o = fields(value)
  if (o.kind === 'local') return { kind: 'local', path: absolutePath(o, 'path', platform) }
  if (o.kind === 'github') {
    const url = string(o, 'url', URL_CHARS).trim()
    if (!url.startsWith('https://github.com/') || /\s/.test(url)) {
      throw invalidParams('url must be a https://github.com/ address')
    }
    return { kind: 'github', url }
  }
  if (o.kind === 'kettu') return { kind: 'kettu', id: listingId(o) }
  throw invalidParams('source.kind must be local, github or kettu')
}

function installedPlugin(params: unknown): { pluginId: string } {
  const id = string(fields(params), 'pluginId', ID_CHARS)
  if (!PLUGIN_ID.test(id)) throw invalidParams('pluginId is not a plugin')
  return { pluginId: id }
}

/** The plugin and view a request names, and the parameters the view is opened with. */
function pluginView(params: unknown): { pluginId: string; viewId: string } {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const viewId = string(o, 'viewId', 64)
  if (!PLUGIN_VIEW_ID.test(viewId)) throw invalidParams('viewId is not a view')
  return { pluginId, viewId }
}

function pluginEditor(params: unknown): HostParams<'plugins.editorPage'> {
  const { pluginId } = installedPlugin(params)
  const editorId = string(fields(params), 'editorId', 64)
  if (!FILE_EDITOR_ID.test(editorId)) throw invalidParams('editorId is not an id')
  return { pluginId, editorId }
}

function pluginActionRun(params: unknown): HostParams<'plugins.actionRun'> {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const actionId = string(o, 'actionId', 64)
  if (!PLUGIN_ACTION_ID.test(actionId)) throw invalidParams('actionId is not an id')
  return { pluginId, actionId }
}

function viewParams(params: unknown): PluginViewParams {
  try {
    return parseViewParams(fields(params).params, 'params')
  } catch (error) {
    if (error instanceof ViewDataError) throw invalidParams(error.message)
    throw error
  }
}

function refId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_REF_ID.test(value)) throw invalidParams(`${key} is not an id`)
  return value
}

function pluginViewAction(params: unknown): HostParams<'plugins.viewAction'> {
  const o = fields(params)
  const action = string(o, 'action', 64)
  if (!PLUGIN_ACTION_ID.test(action)) throw invalidParams('action is not an id')
  const row = optionalString(o, 'row', PLUGIN_VIEW_LIMITS.rowId)
  let values: PluginFormValues | undefined
  if (o.values !== undefined) {
    try {
      values = parseFormValues(o.values, 'values')
    } catch (error) {
      if (error instanceof ViewDataError) throw invalidParams(error.message)
      throw error
    }
  }
  return {
    ...pluginView(params),
    params: viewParams(params),
    action,
    ...(row === undefined ? {} : { row }),
    ...(values === undefined ? {} : { values }),
  }
}

function pluginSettingKey(o: Fields): string {
  const key = string(o, 'key', 64)
  if (!PLUGIN_SETTING_KEY.test(key)) throw invalidParams('key is not a setting key')
  return key
}

function pluginChannelKinds(params: unknown): HostParams<'plugins.setChannelKinds'> {
  const o = fields(params)
  const channel = string(o, 'channel', 64)
  if (!PLUGIN_CHANNEL_ID.test(channel)) throw invalidParams('channel is not a channel id')
  const { kinds } = o
  if (!Array.isArray(kinds) || kinds.length > PLUGIN_NOTICE_KINDS.length) {
    throw invalidParams('kinds must be a list of notice kinds')
  }
  for (const kind of kinds as unknown[]) {
    if (!isPluginNoticeKind(kind)) {
      throw invalidParams(`kinds takes only ${PLUGIN_NOTICE_KINDS.join(', ')}`)
    }
  }
  return { ...installedPlugin(params), channel, kinds: kinds as PluginNoticeKind[] }
}

/** The agents a plugin's tools go to: "all", or a list of agent ids. */
function pluginToolAgents(params: unknown): HostParams<'plugins.setToolAgents'> {
  const { agents } = fields(params)
  if (agents === 'all') return { ...installedPlugin(params), agents }
  if (!Array.isArray(agents) || agents.length > 64 || !agents.every(isAgentId)) {
    throw invalidParams('agents must be "all" or a list of agents')
  }
  return { ...installedPlugin(params), agents: [...new Set(agents)] }
}

function pluginToken(params: unknown): { token: string } {
  const token = string(fields(params), 'token', ID_CHARS)
  if (!PLUGIN_TOKEN.test(token)) throw invalidParams('token must name an inspected plugin')
  return { token }
}

function roleSlug(o: Record<string, unknown>, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_ITEM_NAME.test(value) || value.includes('..')) {
    throw invalidParams(t('roles.invalidSlug'))
  }
  return value
}

function roleNeedList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 20) {
    throw invalidParams(`${field} must be a list of at most 20 names`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
      throw invalidParams(`${field} must contain non-empty names of at most 200 characters`)
    }
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function roleSave(params: unknown): HostParams<'roles.save'> {
  const o = fields(params)
  const slug = roleSlug(o, 'slug')
  const previousSlug = o.previousSlug === undefined ? undefined : roleSlug(o, 'previousSlug')
  if (typeof o.title !== 'string') throw invalidParams('title must be a string')
  if (o.title.length > ROLE_TITLE_CHARS * 2) {
    throw invalidParams(t('validate.tooLong', { key: 'title', max: ROLE_TITLE_CHARS }))
  }
  let description: string | undefined
  if (o.description !== undefined) {
    if (typeof o.description !== 'string') throw invalidParams('description must be a string')
    if (o.description.length > ROLE_DESCRIPTION_CHARS * 2) {
      throw invalidParams(
        t('validate.tooLong', { key: 'description', max: ROLE_DESCRIPTION_CHARS }),
      )
    }
    description = o.description
  }
  let suggests: HostParams<'roles.save'>['suggests']
  if (o.suggests !== undefined) {
    const raw = fields(o.suggests)
    const next: NonNullable<HostParams<'roles.save'>['suggests']> = {}
    for (const key of ['agent', 'model', 'effort'] as const) {
      const value = raw[key]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string') throw invalidParams(`suggests.${key} must be a string`)
      if (value.length > ROLE_SUGGESTION_CHARS) {
        throw invalidParams(
          t('validate.tooLong', { key: `suggests.${key}`, max: ROLE_SUGGESTION_CHARS }),
        )
      }
      if (value.trim() !== '') next[key] = value
    }
    suggests = next
  }
  let needs: HostParams<'roles.save'>['needs']
  if (o.needs !== undefined) {
    const raw = fields(o.needs)
    needs = {
      skills: roleNeedList(raw.skills, 'needs.skills'),
      mcp: roleNeedList(raw.mcp, 'needs.mcp'),
    }
  }
  if (typeof o.body !== 'string') throw invalidParams('body must be a string')
  if (o.body.trim() === '') throw invalidParams(t('roles.noInstructions'))
  if (Buffer.byteLength(o.body, 'utf8') > ROLE_FILE_BYTES) {
    throw invalidParams(t('roles.tooLarge', { bytes: ROLE_FILE_BYTES }))
  }
  return {
    slug,
    ...(previousSlug !== undefined ? { previousSlug } : {}),
    title: o.title,
    ...(description !== undefined ? { description } : {}),
    ...(suggests !== undefined ? { suggests } : {}),
    ...(needs !== undefined ? { needs } : {}),
    body: o.body,
  }
}

export function pluginsValidators(platform: Platform) {
  return {
    'plugins.list': none,
    'plugins.inspect': (params) => ({ source: pluginSource(fields(params).source, platform) }),
    'plugins.install': pluginToken,
    'plugins.discard': pluginToken,
    'plugins.uninstall': installedPlugin,
    'plugins.setEnabled': (params) => ({
      ...installedPlugin(params),
      enabled: flag(fields(params), 'enabled'),
    }),
    'plugins.setSetting': (params) => {
      const o = fields(params)
      const value = o.value
      if (typeof value !== 'boolean' && typeof value !== 'string') {
        throw invalidParams('value must be a text or true or false')
      }
      if (typeof value === 'string' && value.length > PLUGIN_SETTING_CHARS) {
        throw invalidParams(t('validate.tooLong', { key: 'value', max: PLUGIN_SETTING_CHARS }))
      }
      return { ...installedPlugin(params), key: pluginSettingKey(o), value }
    },
    'plugins.setSecret': (params) => {
      const o = fields(params)
      const value = o.value ?? null
      if (value !== null && typeof value !== 'string') {
        throw invalidParams('value must be a text, or null to clear the secret')
      }
      if (value !== null && Buffer.byteLength(value) > PLUGIN_SECRET_BYTES) {
        throw invalidParams(t('validate.tooLong', { key: 'value', max: PLUGIN_SECRET_BYTES }))
      }
      if (value === '') throw invalidParams(t('validate.empty', { key: 'value' }))
      return { ...installedPlugin(params), key: pluginSettingKey(o), value }
    },
    'plugins.setChannelKinds': pluginChannelKinds,
    'plugins.setToolAgents': pluginToolAgents,
    'plugins.reload': installedPlugin,
    'plugins.checkUpdates': (params) =>
      params === undefined || params === null || fields(params).pluginId === undefined
        ? {}
        : installedPlugin(params),
    'plugins.applyUpdate': installedPlugin,
    'plugins.declineUpdate': installedPlugin,
    'plugins.rollBack': installedPlugin,
    'plugins.viewData': (params) => ({ ...pluginView(params), params: viewParams(params) }),
    'plugins.viewAction': pluginViewAction,
    'plugins.editorPage': pluginEditor,
    'plugins.actionRun': pluginActionRun,
    'plugins.refs': none,
    'plugins.mentionSearch': (params) => {
      const o = fields(params)
      const query = o.query
      if (typeof query !== 'string' || query.length > PLUGIN_REF_LIMITS.query) {
        throw invalidParams(`query must be text of at most ${PLUGIN_REF_LIMITS.query} characters`)
      }
      return { ...installedPlugin(params), source: refId(o, 'source'), query }
    },
    'plugins.linkCard': (params) => {
      const o = fields(params)
      return {
        ...installedPlugin(params),
        link: refId(o, 'link'),
        url: string(o, 'url', URL_CHARS),
      }
    },
    'links.preview': (params) => ({
      url: string(fields(params), 'url', URL_CHARS),
    }),
    'plugins.resources': (params) => {
      const { kind } = fields(params)
      if (kind !== 'commands' && kind !== 'roles' && kind !== 'themes' && kind !== 'templates') {
        throw invalidParams('kind must be commands, roles, themes or templates')
      }
      return { kind }
    },
    'plugins.templates': none,
    'plugins.logs': installedPlugin,
    'plugins.clearLogs': installedPlugin,
    'plugins.pendingProjectAdds': none,
    'plugins.answerProjectAdd': (params) => {
      const o = fields(params)
      return { requestId: string(o, 'requestId', ID_CHARS), allow: flag(o, 'allow') }
    },
    'commands.list': none,
    'roles.list': none,
    'roles.listEditable': none,
    'roles.save': roleSave,
    'roles.delete': (params) => ({ slug: roleSlug(fields(params), 'slug') }),
  } satisfies Partial<Validators>
}
