// /settings: the rows of Kettu's Settings page an agent may change through the tree, by section.
// Only what is listed here is reachable, and it is how Kettu looks, sounds and lays itself out.
// Left out on purpose: permissions, passwords, agents, providers, proxies, the browser, remote
// access, memory, updates, and the notifications that tell the user an agent waits for them.

import { PRODUCT_NAME } from '@shared/product'
import type { ControlJson, ControlNode } from '@shared/control-tree'
import type { SettingId } from '@shared/settings-catalog'
import type { SettingRow, SettingsTools } from '../../settings/tools'
import { ControlError, type ControlProvider } from '../registry'

export const CONTROL_SETTINGS = [
  'general.language',
  'general.send-key',
  'general.running-send',
  'general.new-session-list',
  'general.restore',
  'general.confirm-quit',
  'general.session-titles',
  'general.prompt-suggestions',
  'general.localize-upstream-titles',
  'general.outline-summaries',
  'general.prompt-cache-drop-notice',
  'general.thought-expand',
  'general.auto-expand-tools',
  'general.auto-expand-depth',
  'general.auto-collapse-after-turn',
  'general.tray-icon',
  'conversation.auto-hide-floating-board',
  'conversation.guided-questions',
  'conversation.restore-prompt-on-cancel',
  'conversation.restore-attachments-on-cancel',
  'conversation.prompt-cache-expiry-notice',
  'appearance.color-mode',
  'appearance.app-icon',
  'appearance.tray-icon-style',
  'appearance.tray-icon-color',
  'appearance.effort-style',
  'appearance.effort-glow',
  'appearance.zoom',
  'appearance.text-size',
  'appearance.code-size',
  'appearance.font-ui',
  'appearance.font-ui-cjk',
  'appearance.font-prose',
  'appearance.font-prose-cjk',
  'appearance.font-code',
  'appearance.font-code-cjk',
  'appearance.conversation-width',
  'appearance.code-block-wrap',
  'appearance.code-block-expand',
  'appearance.always-on-top',
  'appearance.toolbar-history',
  'appearance.toolbar-pin',
  'appearance.toolbar-search',
  'appearance.toolbar-activity',
  'appearance.toolbar-new-session',
  'appearance.toolbar-overview',
  'appearance.toolbar-all-history',
  'appearance.toolbar-terminal',
  'appearance.toolbar-settings',
  'appearance.sidebar-hover',
  'appearance.sidebar-auto-follow',
  'appearance.close-side-panel-with-last-tab',
  'appearance.sidebar-overview',
  'appearance.sidebar-artifacts',
  'appearance.sidebar-routines',
  'appearance.sidebar-marketplace',
  'appearance.sidebar-usage',
  'appearance.sidebar-remoteDesktop',
  'appearance.reduce-motion',
  'notifications.turn-ended',
  'notifications.routines',
  'notifications.updates',
  'notifications.plan-limits',
  'notifications.sound-timing',
  'notifications.sound.turn-ended',
  'notifications.sound.subtask',
  'usage.sidebar',
  'usage.token-unit',
  'terminal.font-family',
  'terminal.font-size',
  'terminal.ctrl-copy-paste',
] as const satisfies readonly SettingId[]

/** `appearance.color-mode` is `/settings/appearance/color-mode`. */
function pathOf(id: SettingId): string {
  const at = id.indexOf('.')
  return `/settings/${id.slice(0, at)}/${id.slice(at + 1)}`
}

function schemaOf(row: SettingRow): NonNullable<ControlNode['schema']> {
  switch (row.kind) {
    case 'switch':
      return { type: 'boolean' }
    case 'choice':
      return {
        enum: (row.options ?? []).map((option) => option.value),
        description: (row.options ?? [])
          .map((option) => `${JSON.stringify(option.value)}: ${option.label}`)
          .join(', '),
      }
    case 'number': {
      const number = {
        type: 'integer',
        ...(row.min === undefined ? {} : { minimum: row.min }),
        ...(row.max === undefined ? {} : { maximum: row.max }),
      }
      return row.nullable ? { anyOf: [number, { type: 'null' }] } : number
    }
    default:
      return { type: 'string', ...(row.chars === undefined ? {} : { maxLength: row.chars }) }
  }
}

export interface SettingsProviderDeps {
  settings: Pick<SettingsTools, 'rows' | 'set'>
  /** Whether the user left Kettu's own settings tools on for agents. */
  on(): boolean
}

export function settingsProvider({ settings, on }: SettingsProviderDeps): ControlProvider {
  const allowed = (): readonly (typeof CONTROL_SETTINGS)[number][] => {
    if (!on()) {
      throw new ControlError(
        'unavailable',
        `The user switched ${PRODUCT_NAME}'s settings tools off.`,
      )
    }
    return CONTROL_SETTINGS
  }
  const idOf = (segments: string[]): SettingId => {
    const id = allowed().find((each) => pathOf(each) === `/settings/${segments.join('/')}`)
    if (!id) throw new ControlError('unavailable', 'There is no such setting here.')
    return id
  }
  return {
    async list(segments) {
      const ids = allowed()
      if (segments.length === 0) {
        const rows = await settings.rows(ids)
        return [...new Set(rows.map(({ id }) => id.slice(0, id.indexOf('.'))))].map((section) => ({
          path: `/settings/${section}`,
          kind: 'directory',
        }))
      }
      if (segments.length > 1) return []
      const rows = await settings.rows(ids.filter((id) => id.startsWith(`${segments[0]}.`)))
      return rows.map((row) => ({
        path: pathOf(row.id),
        kind: 'value',
        description: row.description ? `${row.name}. ${row.description}` : row.name,
        schema: schemaOf(row),
        writable: true,
        permission: 'confirm',
        ...(row.always ? { always: true } : {}),
      }))
    },
    async read(segments): Promise<ControlJson> {
      const [row] = await settings.rows([idOf(segments)])
      if (!row) throw new ControlError('unavailable', 'This computer has no such setting.')
      return row.value
    },
    async write(segments, value) {
      await settings.set(idOf(segments), value)
    },
  }
}
