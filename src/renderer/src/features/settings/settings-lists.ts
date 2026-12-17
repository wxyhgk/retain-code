import { useViewStore, type SettingsPart } from '@renderer/stores/view'

// The home page's own pages, held as its items, so Esc and Back lead from them to it.
export const ALL_SETTINGS = 'all'
export const CHANGED_SETTINGS = 'changed'

export function openSettingsList(list: typeof ALL_SETTINGS | typeof CHANGED_SETTINGS): void {
  useViewStore.setState({ settings: { open: true, section: null, item: list } })
}

type HomeName =
  | 'account'
  | 'computers'
  | 'updates'
  | 'agents'
  | 'keys'
  | 'permissions'
  | 'data'
  | 'appearance'
  | 'notifications'

/** The sections the home page leads to, under the plain names it gives them. */
export const HOME_NAMES: Partial<Record<SettingsPart, HomeName>> = {
  account: 'account',
  remote: 'computers',
  updates: 'updates',
  agents: 'agents',
  providers: 'keys',
  permissions: 'permissions',
  storage: 'data',
  appearance: 'appearance',
  notifications: 'notifications',
}
