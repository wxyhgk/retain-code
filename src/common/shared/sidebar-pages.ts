// The pages of the sidebar and the order the user gave them. Kettu's own have a fixed name; one a
// plugin adds is named by the plugin and its entry, the same on every computer it is installed on.
// The stored order keeps the name of a page that is not there now, so a plugin that is turned off,
// or removed and installed again, comes back where the user had put it.

import { isPluginSlotKey, type PluginSlotKey } from './plugin-slot-key'

/** The pages with a place of their own in the default order, top to bottom. */
export const SIDEBAR_PAGES = [
  'overview',
  'notes',
  'artifacts',
  'apps',
  'routines',
  'marketplace',
  'usage',
  'remoteDesktop',
] as const
export type OwnSidebarPage = (typeof SIDEBAR_PAGES)[number]
/** The pages that wait under More until the user puts them in the menu. */
export const HIDDEN_SIDEBAR_PAGES = [
  'notes',
  'artifacts',
  'apps',
  'marketplace',
  'usage',
  'remoteDesktop',
] as const satisfies readonly OwnSidebarPage[]
/** A page a plugin adds. */
export type PluginSidebarPage = PluginSlotKey
export type SidebarPage = OwnSidebarPage | PluginSidebarPage

export { isPluginSlotKey as isPluginSidebarPage }

export function isOwnSidebarPage(value: unknown): value is OwnSidebarPage {
  return (SIDEBAR_PAGES as readonly unknown[]).includes(value)
}

export function isSidebarPage(value: unknown): value is SidebarPage {
  return isOwnSidebarPage(value) || isPluginSlotKey(value)
}

/** The pages of a stored list, each once; anything else, such as a later version's, dropped. */
export function readSidebarPages(value: unknown): SidebarPage[] {
  return Array.isArray(value) ? [...new Set<unknown>(value)].filter(isSidebarPage) : []
}

/** A stored order, with each of Kettu's pages it lacks put back after the page it follows by default. */
export function readSidebarOrder(value: unknown): SidebarPage[] {
  const order = readSidebarPages(value)
  SIDEBAR_PAGES.forEach((page, i) => {
    if (order.includes(page)) return
    const before = i === 0 ? -1 : order.indexOf(SIDEBAR_PAGES[i - 1]!)
    order.splice(before + 1, 0, page)
  })
  return order
}

/** Whether a list is an order as it is stored: each of Kettu's pages once, and plugins' between. */
export function isSidebarOrder(value: unknown): value is SidebarPage[] {
  return (
    isSidebarPageList(value) && SIDEBAR_PAGES.every((page) => (value as unknown[]).includes(page))
  )
}

/** Whether a list holds only pages, each at most once. */
export function isSidebarPageList(value: unknown): value is SidebarPage[] {
  return Array.isArray(value) && value.every(isSidebarPage) && new Set(value).size === value.length
}

/** The user's order with the pages it does not name yet at its end, as plugins bring them. */
export function fullSidebarOrder(
  order: readonly SidebarPage[],
  there: readonly SidebarPage[],
): SidebarPage[] {
  return [...order, ...there.filter((page) => !order.includes(page))]
}

/** Whether Kettu's pages are in the order they first come in. */
export function isDefaultOrder(order: readonly SidebarPage[]): boolean {
  return order.every((page, i) => page === SIDEBAR_PAGES[i])
}

/** Whether the pages under More are the ones that first come there. */
export function isDefaultHidden(hidden: readonly SidebarPage[]): boolean {
  return (
    hidden.length === HIDDEN_SIDEBAR_PAGES.length &&
    HIDDEN_SIDEBAR_PAGES.every((page) => hidden.includes(page))
  )
}

/** Whether the order and the hidden pages are as they first come; plugins' come after Kettu's. */
export function isDefaultSidebar(
  order: readonly SidebarPage[],
  hidden: readonly SidebarPage[],
): boolean {
  return isDefaultHidden(hidden) && isDefaultOrder(order)
}
