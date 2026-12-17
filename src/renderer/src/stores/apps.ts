// The apps made in Kettu, per host: what the Apps page, an open app, the side panel's tabs and
// Search show. Read on demand and again when the host says they changed.

import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { AppRequests, AppSummary } from '@shared/mini-apps'
import type { HostMethod } from '@shared/agent-host'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { useWindowHosts } from './window-host'

/** A request of the apps on a host; null is this computer. */
export function appRequest<M extends keyof AppRequests>(
  hostId: string | null,
  method: M,
  params: AppRequests[M]['params'],
): Promise<AppRequests[M]['result']> {
  // The requests join the host's contract with the apps themselves; their types are in mini-apps.
  return hostAt(hostId, method as HostMethod, params as never) as Promise<unknown> as Promise<
    AppRequests[M]['result']
  >
}

export interface HostApps {
  /** Null until read once. */
  list: AppSummary[] | null
  error: string | null
  /** The host's Kettu is older than apps. */
  unsupported: boolean
}

interface AppsStore {
  byHost: Record<string, HostApps>
}

export const useAppsStore = create<AppsStore>()(() => ({ byHost: {} }))

/** Each host's latest read, so an older one that answers late changes nothing. */
const latest = new Map<string, number>()

function put(key: string, patch: Partial<HostApps>): void {
  useAppsStore.setState((s) => {
    const was = s.byHost[key] ?? { list: null, error: null, unsupported: false }
    return { byHost: { ...s.byHost, [key]: { ...was, ...patch } } }
  })
}

export async function loadApps(hostId: string | null): Promise<void> {
  const key = hostId ?? ''
  const read = (latest.get(key) ?? 0) + 1
  latest.set(key, read)
  try {
    const list = await appRequest(hostId, 'apps.list', {})
    if (latest.get(key) === read) put(key, { list, error: null, unsupported: false })
  } catch (error) {
    if (latest.get(key) !== read) return
    if (errorCode(error) === 'unknown_method')
      put(key, { list: [], error: null, unsupported: true })
    else put(key, { error: errorMessage(error) })
  }
}

/** The host's apps changed, or it connected again: reads what was read before. */
export function appsChanged(hostId: string | null): void {
  if (useAppsStore.getState().byHost[hostId ?? '']) void loadApps(hostId)
}

/** Puts an app a request answered with into the list, ahead of the event that says the same. */
export function receiveApp(hostId: string | null, app: AppSummary): void {
  const key = hostId ?? ''
  const list = useAppsStore.getState().byHost[key]?.list ?? []
  const at = list.findIndex((other) => other.id === app.id)
  put(key, { list: at < 0 ? [...list, app] : list.map((other, i) => (i === at ? app : other)) })
}

export function forgetApp(hostId: string | null, appId: string): void {
  const key = hostId ?? ''
  const list = useAppsStore.getState().byHost[key]?.list
  if (list) put(key, { list: list.filter((app) => app.id !== appId) })
}

/** An app's name as last read, or null. */
export function appNamed(hostId: string | null, appId: string): string | null {
  const list = useAppsStore.getState().byHost[hostId ?? '']?.list
  return list?.find((app) => app.id === appId)?.manifest.name ?? null
}

/** The host's apps; reads them the first time. */
export function useHostApps(hostId: string | null): HostApps | undefined {
  const own = useAppsStore((s) => s.byHost[hostId ?? ''])
  useEffect(() => {
    if (!useAppsStore.getState().byHost[hostId ?? '']) void loadApps(hostId)
  }, [hostId])
  return own
}

export interface PlacedApp {
  hostId: string | null
  app: AppSummary
}

/** The apps of the hosts the window shows, the one changed last first. */
export function useWindowApps(): {
  hosts: (string | null)[]
  apps: PlacedApp[]
  /** Every host's list was read, or could not be. */
  loaded: boolean
  failed: { hostId: string | null; error: string }[]
  /** Hosts whose Kettu is too old for apps. */
  old: (string | null)[]
} {
  const hosts = useWindowHosts()
  const byHost = useAppsStore((s) => s.byHost)
  useEffect(() => {
    for (const hostId of hosts) {
      if (!useAppsStore.getState().byHost[hostId ?? '']) void loadApps(hostId)
    }
  }, [hosts])
  return useMemo(() => {
    const read = hosts.map((hostId) => ({ hostId, own: byHost[hostId ?? ''] }))
    return {
      hosts,
      apps: read
        .flatMap(({ hostId, own }) => (own?.list ?? []).map((app) => ({ hostId, app })))
        .sort((a, b) => b.app.updatedAt - a.app.updatedAt),
      loaded: read.every(({ own }) => own !== undefined),
      failed: read.flatMap(({ hostId, own }) => (own?.error ? [{ hostId, error: own.error }] : [])),
      old: read.flatMap(({ hostId, own }) => (own?.unsupported ? [hostId] : [])),
    }
  }, [hosts, byHost])
}
