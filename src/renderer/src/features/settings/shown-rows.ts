import type { SettingId } from '@shared/settings-catalog'
import type { SettingsSection } from '@renderer/stores/view'
import type { RowDef, SectionDef } from './model'

/**
 * What a page shows at once; its other rows wait under More. A section not named here shows every
 * row it has.
 */
const FIRST: Partial<Record<SettingsSection, readonly SettingId[]>> = {
  appearance: [
    'appearance.theme',
    'appearance.color-mode',
    'appearance.zoom',
    'appearance.text-size',
    'appearance.code-size',
  ],
  conversation: [
    'general.send-key',
    'general.running-send',
    'general.thought-expand',
    'general.auto-expand-tools',
  ],
  notifications: [
    'notifications.permission',
    'notifications.turn-ended',
    'notifications.error',
    'notifications.sound',
  ],
  remote: [
    'remote.remote',
    'remote.devices',
    'remote.add-device',
    'remote.host-name',
    'hosts.hosts',
    'hosts.add-host',
    'hosts.account-hosts',
    'hosts.web-host',
  ],
  agents: ['agents.agents', 'agents.add-agent', 'general.default-agent'],
  permissions: ['general.strict-permissions', 'general.agent-passwords', 'computer-use.enabled'],
  storage: ['storage.archived', 'advanced.storage'],
  devtools: ['git.git', 'git.gh', 'git.new-session-workspace', 'terminal.shell'],
}

/**
 * Rows hardly anyone changes, which keep their default unless asked for: no page lists them, and
 * the search and agents still find and change them.
 */
const QUIET: ReadonlySet<SettingId> = new Set<SettingId>([
  'appearance.effort-style',
  'appearance.effort-glow',
  'appearance.sidebar-hover',
  'appearance.sidebar-auto-follow',
  'appearance.close-side-panel-with-last-tab',
  'appearance.sidebar-pins',
  'conversation.auto-hide-floating-board',
  'conversation.restore-attachments-on-cancel',
  'conversation.prompt-cache-expiry-notice',
  'general.prompt-cache-drop-notice',
  'general.auto-expand-depth',
  'general.outline-summaries',
  'general.localize-upstream-titles',
  'general.session-title-constraints',
  'git.autofix-max-failures',
])

/** A page's rows as it draws them; `asked` is a row something led to, which shows even when quiet. */
export function splitRows(
  section: SectionDef,
  asked: string | null,
): { first: RowDef[]; more: RowDef[] } {
  const listed = section.rows.filter(
    (row) => !row.searchOnly && (!QUIET.has(row.setting) || row.id === asked),
  )
  const ids = FIRST[section.id as SettingsSection]
  if (!ids) return { first: listed, more: [] }
  const first = listed.filter((row) => ids.includes(row.setting))
  // A page none of whose first rows apply here, as on another system, shows the rest at once.
  if (first.length === 0) return { first: listed, more: [] }
  return { first, more: listed.filter((row) => !ids.includes(row.setting)) }
}
