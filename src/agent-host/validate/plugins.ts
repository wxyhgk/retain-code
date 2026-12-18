// Plugins, their views, settings and channels, plus links, commands and roles.

import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { PLUGIN_SECRET_BYTES, PLUGIN_SETTING_CHARS } from '@shared/plugins'
import { PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import {
  URL_CHARS,
  fields,
  flag,
  installedPlugin,
  none,
  pluginActionRun,
  pluginChannelKinds,
  pluginEditor,
  pluginSettingKey,
  pluginSource,
  pluginToken,
  pluginToolAgents,
  pluginView,
  pluginViewAction,
  refId,
  roleSave,
  roleSlug,
  string,
  viewParams,
  type Validators,
} from './shared'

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
    'commands.list': none,
    'roles.list': none,
    'roles.listEditable': none,
    'roles.save': roleSave,
    'roles.delete': (params) => ({ slug: roleSlug(fields(params), 'slug') }),
  } satisfies Partial<Validators>
}
