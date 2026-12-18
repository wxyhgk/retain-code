// Which permission question a window shows for the apps on its screen: only what an app's manifest
// names and the user has not allowed yet, whatever else its page or a host says.

import { APP_PERMISSIONS, wantedPermissions } from './mini-apps'
import type { AppPermission, AppSummary } from './mini-apps'

export interface AppAsk {
  hostId: string | null
  app: AppSummary
  permission: AppPermission
  /** A page waits for the answer; false when the user's own click led here. */
  waiting: boolean
}

/** An app on screen in this window, by its computer and id. */
export interface ShownApp {
  hostId: string | null
  appId: string
}

export interface AskedPermission extends ShownApp {
  permission: AppPermission
}

/**
 * The question to show now: the user's own first, then what a page of an app on screen waits for.
 * Only what the app's manifest names is ever asked, whatever else the page or the host says.
 */
export function nextAsk(
  shown: readonly ShownApp[],
  byHost: Readonly<Record<string, { list: readonly AppSummary[] | null }>>,
  asked: AskedPermission | null,
): AppAsk | null {
  const find = ({ hostId, appId }: ShownApp): AppSummary | undefined =>
    byHost[hostId ?? '']?.list?.find((app) => app.id === appId)
  const open = (app: AppSummary, permission: AppPermission): boolean =>
    !app.problem &&
    wantedPermissions(app.manifest).includes(permission) &&
    !app.allowed.includes(permission)
  if (asked) {
    const app = find(asked)
    if (app && open(app, asked.permission)) {
      return { hostId: asked.hostId, app, permission: asked.permission, waiting: false }
    }
  }
  for (const place of shown) {
    const app = find(place)
    const permission = APP_PERMISSIONS.find((p) => app?.asking?.includes(p) && open(app, p))
    if (app && permission) return { hostId: place.hostId, app, permission, waiting: true }
  }
  return null
}
