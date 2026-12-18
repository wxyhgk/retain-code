import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { useElsewhereStore } from '@renderer/stores/elsewhere'
import { useOtherHosts } from '@renderer/stores/hosts'
import { shownLayoutSessions, useViewStore } from '@renderer/stores/view'
import { viewerNames } from '@renderer/stores/viewers'
import { useWebHostStore } from '@renderer/stores/web-host'

/**
 * The sessions the user's other devices have in front, with the names of those devices, but for
 * the ones this window shows already.
 */
export function useOpenElsewhere(): ReadonlyMap<string, string> {
  const { t } = useTranslation('sidebar')
  const byHost = useElsewhereStore((s) => s.byHost)
  const others = useOtherHosts()
  const served = useWebHostStore((s) => s.host?.name)
  const here = useViewStore(useShallow(shownLayoutSessions))
  return useMemo(() => {
    const names = new Map<string, string[]>()
    for (const [hostId, clients] of Object.entries(byHost)) {
      const host = hostId ? others.find(({ id }) => id === hostId)?.name : served
      for (const { viewer, sessionIds } of clients) {
        const [name] = viewerNames([viewer], host ?? t('hosts.unknown'))
        for (const id of sessionIds) {
          if (name && !here.includes(id)) names.set(id, [...(names.get(id) ?? []), name])
        }
      }
    }
    return new Map([...names].map(([id, list]) => [id, list.join(', ')]))
  }, [byHost, others, served, here, t])
}
