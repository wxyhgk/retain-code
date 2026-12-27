/** The days without activity after which the sidebar may leave a session to the Sessions page. */
export const SIDEBAR_QUIET_DAYS = [3, 7, 14, 30] as const
export type SidebarQuietDays = (typeof SIDEBAR_QUIET_DAYS)[number]
