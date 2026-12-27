// One computer's archived sessions on the Sessions page, read a page at a time as they are
// scrolled to. A computer from before that sent them all with its list.

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { observeNearView } from '@renderer/features/session'
import { HostStateText, useHostLabel } from '@renderer/features/sidebar'
import { learnSessionHosts } from '@renderer/lib/host'
import {
  archivedHostKey,
  buildLazyArchivedPageKey,
  buildLazyArchivedPageParams,
  canPaginateLazyArchived,
  useArchivedStatsStore,
  useHostSupportsArchivedLazy,
} from '@renderer/stores/archived-sessions'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import {
  archivedSessions,
  isBeingDeleted,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import type { ArchivedPages } from './archived-pages'
import { matches } from './model'
import { SessionLine, type SessionLineProps } from './session-line'

const PAGE_SIZE = 50
/** The filter for No project, which this page never sets. */
const NO_PROJECT = '\0'

type RowHandlers = Pick<SessionLineProps, 'now' | 'picking' | 'onPress' | 'onTool'>

export function ArchivedList({
  hostId,
  named,
  query,
  pages,
  picked,
  ...handlers
}: RowHandlers & {
  hostId: string | null
  /** Whether the computer's name heads its sessions, as with several of them. */
  named: boolean
  query: string
  pages: ArchivedPages
  picked: ReadonlySet<string>
}) {
  const { t } = useTranslation('sidebar')
  const label = useHostLabel(hostId)
  const page = pages.of(hostId)
  const state = useSyncExternalStore(page.subscribe, page.getState)
  const lazy = useHostSupportsArchivedLazy(hostId)
  const host = useOtherHost(hostId)
  const away = isAway(host?.connection ?? null)
  const version = useArchivedStatsStore((s) => s.version[archivedHostKey(hostId)] ?? 0)
  const projects = useProjectsStore((s) => s.projects)
  const old = useSessionsStore(useShallow((s) => (lazy ? [] : archivedSessions(s.byId, hostId))))
  // Gone at once, as in the sidebar, and back when its host refuses.
  const leaving = useSessionsStore(
    useShallow(() =>
      state.items.flatMap(({ summary: { id } }) => (isBeingDeleted(id) ? [id] : [])),
    ),
  )
  const pageKey = buildLazyArchivedPageKey(hostId, null, null, query, version)

  useEffect(() => {
    if (!lazy || away) {
      page.pause(hostId)
      return
    }
    const params = buildLazyArchivedPageParams(null, null, query, NO_PROJECT, PAGE_SIZE)
    page.loadPage({ hostId, pageKey, params })
    return () => page.cancel()
  }, [page, lazy, away, hostId, query, pageKey])

  useEffect(() => {
    if (hostId === null || state.items.length === 0) return
    learnSessionHosts(
      hostId,
      state.items.map((item) => item.summary.id),
    )
  }, [hostId, state.items])

  const rows = useMemo(
    () =>
      (lazy ? state.items.map((item) => item.summary) : old).flatMap((summary) => {
        const project = summary.scratch
          ? t('project.noProject')
          : (findProjectForSession(projects, summary)?.name ?? '')
        const title = sessionTitle(summary)
        if (leaving.includes(summary.id)) return []
        return lazy || matches(title, project, query) ? [{ summary, title, project }] : []
      }),
    [lazy, state.items, old, leaving, projects, query, t],
  )

  const more = useRef<HTMLDivElement>(null)
  const canLoadMore = lazy && !away && canPaginateLazyArchived(state, hostId, pageKey)
  useEffect(() => {
    const end = more.current
    if (!end || !canLoadMore || state.loadingMore || state.error !== null) return
    return observeNearView(end, end.closest('.kettu-sm__list'), page.loadMore)
  }, [canLoadMore, state.loadingMore, state.error, page])

  const loading = lazy && !away && state.settledPageKey !== pageKey && rows.length === 0
  const none = rows.length === 0 && !loading && state.error === null
  if (none && !away && query === '') return null
  return (
    <section aria-label={label}>
      {named && <h2 className="kettu-sm__label">{label}</h2>}
      {loading && <SkeletonRows />}
      {none && (
        <p className="kettu-sm__note">
          {away && host ? <HostStateText host={host} /> : t('manager.noMatch', { query })}
        </p>
      )}
      {rows.map(({ summary, title, project }) => (
        <SessionLine
          key={summary.id}
          summary={summary}
          title={title}
          hostId={hostId}
          project={project}
          hostNamed={false}
          at={summary.archivedAt ?? summary.updatedAt}
          picked={picked.has(summary.id)}
          {...handlers}
        />
      ))}
      <div ref={more} />
      {state.error !== null && (
        <p role="alert" className="kettu-sm__error">
          <span>{state.error}</span>
          <Button variant="outline" size="sm" onClick={page.retry}>
            {t('manager.retry')}
          </Button>
        </p>
      )}
    </section>
  )
}

const SKELETON_WIDTHS = ['w-2/5', 'w-1/2', 'w-1/3', 'w-3/5', 'w-2/5']

export function SkeletonRows() {
  return SKELETON_WIDTHS.map((width, i) => (
    <div key={i} className="kettu-sm-row" aria-hidden="true">
      <Skeleton className="size-4 rounded-sm" />
      <Skeleton className={`h-3 ${width}`} />
    </div>
  ))
}
