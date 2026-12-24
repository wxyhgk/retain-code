// /plugins: the installed plugins, whether each is on, and the settings each declares. A secret
// reads only as set or not set, and only the user's own page sets it.

import { type PluginSettingType, settingFromScalar, settingTakes } from '@shared/plugin-settings'
import type { ControlJson, ControlNode } from '@shared/control-tree'
import { pluginState, type InstalledKettuPlugin, type PluginSetting } from '@shared/plugins'
import { ControlError, type ControlProvider } from '../registry'

export interface PluginsProviderDeps {
  plugins: {
    list(): Promise<InstalledKettuPlugin[]>
    setEnabled(id: string, enabled: boolean): Promise<unknown>
    setSetting(id: string, key: string, value: unknown): Promise<unknown>
  }
  /** Whether the user left the Marketplace's tools on for agents. */
  on(): boolean
}

/**
 * What only the user sets: secrets, where a plugin sends its requests and with them its secrets, and
 * the files it may read.
 */
const USERS_OWN: ReadonlySet<PluginSettingType> = new Set(['secret', 'url', 'folder', 'file'])

function settingNode(plugin: InstalledKettuPlugin, setting: PluginSetting): ControlNode {
  const path = `/plugins/${plugin.id}/settings/${setting.key}`
  const description = `${plugin.contents.title}: ${setting.title}`
  switch (setting.type) {
    case 'secret':
      return {
        path,
        kind: 'value',
        description: `${description}. A secret: only whether it is set`,
        schema: { enum: ['set', 'not set'] },
      }
    case 'boolean':
      return { path, kind: 'value', description, schema: { type: 'boolean' }, writable: true }
    case 'select':
      return {
        path,
        kind: 'value',
        description,
        schema: { enum: (setting.options ?? []).map((option) => option.value) },
        writable: true,
      }
    case 'string':
      return {
        path,
        kind: 'value',
        description,
        schema: { type: 'string', maxLength: 4000 },
        writable: true,
      }
    case 'url':
    case 'folder':
    case 'file':
      return { path, kind: 'value', description, schema: { type: 'string' } }
    case 'number':
      return {
        path,
        kind: 'value',
        description: `${description}. Takes ${settingTakes(setting)}`,
        schema: { type: ['number', 'null'] },
        writable: true,
      }
    default:
      return {
        path,
        kind: 'value',
        description: `${description}. Takes ${settingTakes(setting)}`,
        schema: { type: ['string', 'null'], maxLength: 4000 },
        writable: true,
      }
  }
}

export function pluginsProvider({ plugins, on }: PluginsProviderDeps): ControlProvider {
  const all = (): Promise<InstalledKettuPlugin[]> => {
    if (!on()) {
      throw new ControlError('unavailable', "The user switched the Marketplace's tools off.")
    }
    return plugins.list()
  }
  const find = async (id: string | undefined): Promise<InstalledKettuPlugin> => {
    const plugin = (await all()).find((each) => each.id === id)
    if (!plugin) throw new ControlError('unavailable', 'There is no such plugin.')
    return plugin
  }
  const settingOf = (plugin: InstalledKettuPlugin, key: string | undefined): PluginSetting => {
    const setting = plugin.contents.settings.find((each) => each.key === key)
    if (!setting) throw new ControlError('unavailable', 'The plugin has no such setting.')
    return setting
  }
  return {
    async list(segments) {
      if (segments.length === 0) {
        return (await all()).map((plugin) => ({
          path: `/plugins/${plugin.id}`,
          kind: 'directory',
          description: `${plugin.contents.title} (${pluginState(plugin)})`,
        }))
      }
      const plugin = await find(segments[0])
      const path = `/plugins/${plugin.id}`
      if (segments.length === 1) {
        return [
          { path: `${path}/info`, kind: 'value', description: plugin.contents.title },
          {
            path: `${path}/enabled`,
            kind: 'value',
            description: `Whether ${plugin.contents.title} is on, with its scripts and tools`,
            schema: { type: 'boolean' },
            writable: true,
            always: true,
          },
          ...(plugin.contents.settings.length > 0
            ? [{ path: `${path}/settings`, kind: 'directory' as const }]
            : []),
        ]
      }
      if (segments.length === 2 && segments[1] === 'settings') {
        return plugin.contents.settings.map((setting) => settingNode(plugin, setting))
      }
      return []
    },
    async read([id, part, key]): Promise<ControlJson> {
      const plugin = await find(id)
      if (part === 'enabled') return plugin.enabled
      if (part === 'info') {
        const { contents } = plugin
        return {
          title: contents.title,
          description: contents.description,
          version: contents.version,
          author: contents.author,
          origin: plugin.origin,
          development: plugin.development,
          state: pluginState(plugin),
        }
      }
      if (part !== 'settings') throw new ControlError('unavailable', 'A plugin has no such part.')
      const setting = settingOf(plugin, key)
      if (setting.type === 'secret') {
        return (plugin.secretsSet ?? []).includes(setting.key) ? 'set' : 'not set'
      }
      return plugin.values?.[setting.key] ?? null
    },
    async write([id, part, key], value) {
      const plugin = await find(id)
      if (part === 'enabled') {
        await plugins.setEnabled(plugin.id, value === true)
        return
      }
      const setting = settingOf(plugin, key)
      if (part !== 'settings' || USERS_OWN.has(setting.type)) {
        throw new ControlError('denied', 'Only the user changes that, on the plugin’s page.')
      }
      const read = settingFromScalar(setting, value)
      if ('error' in read) throw new ControlError('invalid_input', read.error)
      await plugins.setSetting(plugin.id, setting.key, read.value)
    },
  }
}
