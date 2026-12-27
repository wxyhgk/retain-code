// What the Sessions page knows of each computer's archived sessions.

import { useShallow } from 'zustand/react/shallow'
import {
  archivedHostKey,
  createLazyArchivedPagination,
  useArchivedStatsStore,
  type LazyArchivedPagination,
} from '@renderer/stores/archived-sessions'
import { archivedSessions, useSessionsStore } from '@renderer/stores/sessions'

/** Each computer's pages, which a restore or a deletion takes its rows out of at once. */
export interface ArchivedPages {
  of(hostId: string | null): LazyArchivedPagination
  prune(ids: readonly string[]): void
}

export function createArchivedPages(): ArchivedPages {
  const pages = new Map<string | null, LazyArchivedPagination>()
  return {
    of(hostId) {
      let page = pages.get(hostId)
      if (!page) pages.set(hostId, (page = createLazyArchivedPagination(hostId)))
      return page
    },
    prune: (ids) => pages.forEach((page) => page.pruneIds(ids)),
  }
}

/** How many archived sessions these computers have, as far as they said. */
export function useArchivedCount(hosts: readonly (string | null)[]): number {
  const stats = useArchivedStatsStore(
    useShallow((s) => hosts.map((hostId) => s.byHost[archivedHostKey(hostId)]?.topLevel ?? null)),
  )
  const old = useSessionsStore((s) =>
    hosts.reduce(
      (sum, hostId, i) => (stats[i] === null ? sum + archivedSessions(s.byId, hostId).length : sum),
      0,
    ),
  )
  return stats.reduce<number>((sum, count) => sum + (count ?? 0), old)
}
