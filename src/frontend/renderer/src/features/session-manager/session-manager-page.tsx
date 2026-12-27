// The Sessions page: every session of the computers the sidebar shows, by project, with the ones
// left alone for a while and the archived ones apart, and several of them handled at once.

import {
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  Archive03Icon,
  ArrowUpDownIcon,
  Delete02Icon,
  Folder02Icon,
  PinIcon,
  PinOffIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Project, SessionSummary } from '@shared/agent-host'
import { SearchField } from '@renderer/components/affect/app-shell'
import { GlideList } from '@renderer/components/glide-list'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { Glyph, MenuGlyph, PAGE_TITLE, PageHead } from '@renderer/features/shell'
import {
  archivePickedWithUndo,
  DeleteSessionDialog,
  pinPicked,
  quickArchiveSession,
  RemoveProjectDialog,
  restorePicked,
  runSessionMenuAccelerator,
  SessionMenuItems,
} from '@renderer/features/sidebar'
import { sessionHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { openNewSession, openSession, openSettingsRow } from '@renderer/stores/view'
import { ArchivedList, SkeletonRows } from './archived-list'
import { createArchivedPages, useArchivedCount } from './archived-pages'
import { LiveList } from './live-list'
import { inPlace, matches, sorted, useManagedSessions } from './model'
import { placeKey, setSort, SORTS, usePlaceStore, type Place, type Sort } from './place'
import { Places } from './places'
import './session-manager.css'

const ALL: Place = { kind: 'all' }
const NONE: ReadonlySet<string> = new Set()
const nothing = () => {}

/** Something done to the picked sessions, in the bar and in their menu. */
interface Action {
  id: string
  label: string
  icon: IconSvgElement
  destructive?: boolean
  run: () => void
}

export default function SessionManagerPage() {
  const { t } = useTranslation('sidebar')
  const { sessions, projects, hosts } = useManagedSessions()
  const loaded = useSessionsStore((s) => s.loaded)
  const { place: kept, query, sort } = usePlaceStore()
  const place = usableOf(kept, projects, hosts)
  const words = useDeferredValue(query.trim())
  const quietDays = useSettingsStore((s) => s.settings.appearance.sidebarQuietDays)
  const now = useNow()
  const archivedCount = useArchivedCount(hosts)
  const [pages] = useState(createArchivedPages)

  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState(NONE)
  const [anchor, setAnchor] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const [menuFor, setMenuFor] = useState<SessionSummary | readonly string[] | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const renameNext = useRef<string | null>(null)
  const [deleting, setDeleting] = useState<{ ids: string[]; open: boolean } | null>(null)
  const [removing, setRemoving] = useState<{ project: Project; open: boolean } | null>(null)

  const archived = place.kind === 'archived'
  const rows = useMemo(
    () =>
      archived
        ? []
        : sorted(
            sessions.filter(
              (row) => inPlace(row, place) && matches(row.title, row.project?.name, words),
            ),
            sort,
          ),
    [archived, sessions, place, words, sort],
  )
  // A session that left the list meanwhile, on its own or in the sidebar, is no longer picked.
  const chosen = useMemo(
    () =>
      archived ? [...picked] : rows.map((row) => row.summary.id).filter((id) => picked.has(id)),
    [archived, rows, picked],
  )
  const selecting = picking || chosen.length > 0

  const stop = useCallback(() => {
    setPicking(false)
    setPicked(NONE)
    setAnchor(null)
  }, [])
  const go = (next: Place) => {
    stop()
    usePlaceStore.setState({ place: next })
  }

  /** The rows in the order they are drawn, which for archived ones only the list knows. */
  const drawn = useCallback(
    (): string[] =>
      archived
        ? [...(list.current?.querySelectorAll<HTMLElement>('[data-session]') ?? [])].map(
            (row) => row.dataset['session']!,
          )
        : rows.map((row) => row.summary.id),
    [archived, rows],
  )

  const press = useCallback(
    (event: MouseEvent, summary: SessionSummary) => {
      const { id } = summary
      if (event.shiftKey && anchor !== null) {
        const order = drawn()
        const [a, b] = [order.indexOf(anchor), order.indexOf(id)].sort((x, y) => x - y) as [
          number,
          number,
        ]
        if (a >= 0) {
          setPicked((before) => new Set([...before, ...order.slice(a, b + 1)]))
          return
        }
      }
      if (selecting || event.shiftKey || (isMac ? event.metaKey : event.ctrlKey)) {
        setAnchor(id)
        setPicked((before) => {
          const next = new Set(before)
          if (!next.delete(id)) next.add(id)
          return next
        })
        return
      }
      if (summary.archivedAt) {
        useSessionsStore.getState().upsert(summary, { hydrated: true })
        void hydrateSessionSummary(id, sessionHost(id), { includeFamily: true })
      }
      openSession(id, summary.projectPath)
    },
    [drawn, selecting, anchor],
  )

  const restore = useCallback(
    (ids: readonly string[]) => {
      void restorePicked(ids).then((done) => {
        pages.prune(done)
        stop()
      })
    },
    [pages, stop],
  )
  const tool = useCallback(
    (summary: SessionSummary) => {
      if (summary.archivedAt) restore([summary.id])
      else quickArchiveSession(summary)
    },
    [restore],
  )
  const askDelete = (ids: readonly string[]) => {
    // The dialog names what goes with them, which it reads from the store.
    void Promise.all(
      archived
        ? ids.map((id) => hydrateSessionSummary(id, sessionHost(id), { includeFamily: true }))
        : [],
    ).then(() => setDeleting({ ids: [...ids], open: true }))
  }

  const actionsFor = (ids: readonly string[]): Action[] => {
    const remove: Action = {
      id: 'delete',
      label: t('row.delete'),
      icon: Delete02Icon,
      destructive: true,
      run: () => askDelete(ids),
    }
    if (archived) {
      return [
        {
          id: 'restore',
          label: t('manager.restore'),
          icon: Undo02Icon,
          run: () => restore(ids),
        },
        remove,
      ]
    }
    const pinned = rows
      .filter((row) => ids.includes(row.summary.id))
      .every((row) => row.summary.pinnedAt !== null)
    return [
      {
        id: 'pin',
        label: pinned ? t('row.unpin') : t('row.pin'),
        icon: pinned ? PinOffIcon : PinIcon,
        run: () =>
          void pinPicked(ids, !pinned).then((done) => {
            if (done) stop()
          }),
      },
      {
        id: 'archive',
        label: t('row.archive'),
        icon: Archive03Icon,
        run: () =>
          void archivePickedWithUndo(ids, []).then((done) => {
            if (done) stop()
          }),
      },
      remove,
    ]
  }

  const openMenu = (event: MouseEvent) => {
    const id = (event.target as Element).closest<HTMLElement>('[data-session]')?.dataset['session']
    const summary = rows.find((row) => row.summary.id === id)?.summary
    if (!id || (!summary && !archived)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    setMenuFor(chosen.length > 1 && chosen.includes(id) ? chosen : (summary ?? [id]))
  }

  const project =
    place.kind === 'project' ? projects.find((it) => it.path === place.path) : undefined
  const several = hosts.length > 1
  const empty = !loaded ? false : archived ? archivedCount === 0 : rows.length === 0
  const firstDeleting = deleting?.ids[0]

  return (
    <div
      className="kettu-sm"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || !selecting) return
        event.preventDefault()
        stop()
      }}
    >
      <PageHead icon={Folder02Icon} title={t('manager.title')} />
      <h1 className={PAGE_TITLE}>{t('manager.title')}</h1>
      <div className="kettu-sm__body">
        <Places
          sessions={sessions}
          projects={projects}
          hosts={hosts}
          archived={archivedCount}
          current={placeKey(place)}
          onGo={go}
        />
        <section className="kettu-sm__main">
          <div className="kettu-sm__tools">
            <SearchField
              placeholder={t('manager.search')}
              width={240}
              value={query}
              onChange={(next) => {
                setPicked(NONE)
                usePlaceStore.setState({ query: next })
              }}
            />
            <span className="min-w-0 flex-1" />
            {place.kind === 'quiet' && quietDays !== null && (
              <Button
                variant="ghost"
                size="sm"
                className="kettu-sm__days"
                onClick={() => openSettingsRow('layout', null, 'sidebar-quiet-days')}
              >
                {t('manager.quietAfter', { count: quietDays })}
              </Button>
            )}
            {!archived && <SortMenu sort={sort} />}
            <Button
              variant={selecting ? 'secondary' : 'ghost'}
              size="sm"
              aria-pressed={selecting}
              onClick={() => (selecting ? stop() : setPicking(true))}
            >
              {t('manager.pick')}
            </Button>
          </div>
          <ContextMenu
            onOpenChangeComplete={(open) => {
              if (open) return
              setMenuFor(null)
              setRenaming(renameNext.current)
              renameNext.current = null
            }}
          >
            <ContextMenuTrigger
              render={
                <GlideList
                  ref={list}
                  rows=".kettu-sm-row:not([aria-hidden])"
                  className="kettu-sm__list"
                  onContextMenuCapture={openMenu}
                />
              }
            >
              {!loaded && <SkeletonRows />}
              {loaded && !archived && (
                <LiveList
                  key={`${placeKey(place)}:${words}`}
                  rows={rows}
                  sort={sort}
                  now={now}
                  picked={picked}
                  picking={selecting}
                  showProject={place.kind !== 'project' && place.kind !== 'no-project'}
                  hostNamed={several && (place.kind === 'all' || place.kind === 'quiet')}
                  renaming={renaming}
                  onRenamed={() => setRenaming(null)}
                  onPress={press}
                  onTool={tool}
                />
              )}
              {archived &&
                hosts.map((hostId) => (
                  <ArchivedList
                    key={hostId ?? ''}
                    hostId={hostId}
                    named={several}
                    query={words}
                    pages={pages}
                    now={now}
                    picked={picked}
                    picking={selecting}
                    onPress={press}
                    onTool={tool}
                  />
                ))}
              {empty && (
                <NoSessions
                  title={
                    words !== '' && !archived
                      ? t('manager.noMatch', { query: words })
                      : place.kind === 'quiet'
                        ? t('manager.emptyQuiet')
                        : archived
                          ? t('manager.emptyArchived')
                          : t('manager.empty')
                  }
                >
                  {project && words === '' && (
                    <>
                      <Button size="sm" onClick={() => openNewSession(project.path, null)}>
                        {t('manager.newSession')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setRemoving({ project, open: true })}
                      >
                        {t('manager.removeProject')}
                      </Button>
                    </>
                  )}
                </NoSessions>
              )}
            </ContextMenuTrigger>
            {menuFor && (
              <ContextMenuContent
                onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
                finalFocus={() => renameNext.current === null}
              >
                {'length' in menuFor ? (
                  actionsFor(menuFor).map((action) => (
                    <DropdownMenuItem
                      key={action.id}
                      variant={action.destructive ? 'destructive' : 'default'}
                      onClick={action.run}
                    >
                      <MenuGlyph icon={action.icon} />
                      {action.label}
                    </DropdownMenuItem>
                  ))
                ) : (
                  <SessionMenuItems
                    summary={menuFor}
                    onRename={() => {
                      renameNext.current = menuFor.id
                    }}
                    onNewSubSession={nothing}
                    onDelete={() => askDelete([menuFor.id])}
                  />
                )}
              </ContextMenuContent>
            )}
          </ContextMenu>
          {chosen.length > 0 && (
            <div className="kettu-sm__bar" role="toolbar" aria-label={t('manager.pick')}>
              <span aria-live="polite" className="kettu-sm__picked">
                {t('manager.picked', { count: chosen.length })}
              </span>
              <Button variant="ghost" size="sm" onClick={() => setPicked(new Set(drawn()))}>
                {t('manager.selectAll')}
              </Button>
              <span className="kettu-sm__rule" aria-hidden="true" />
              {actionsFor(chosen).map((action) => (
                <Button
                  key={action.id}
                  variant="ghost"
                  size="sm"
                  className={action.destructive ? 'text-danger' : undefined}
                  onClick={action.run}
                >
                  <Glyph icon={action.icon} size={14} />
                  {action.label}
                </Button>
              ))}
              <span className="kettu-sm__rule" aria-hidden="true" />
              <Button variant="ghost" size="sm" onClick={stop}>
                {t('manager.cancel')}
              </Button>
            </div>
          )}
        </section>
      </div>
      {deleting && firstDeleting && (
        <DeleteSessionDialog
          sessionId={firstDeleting}
          title={titleOf(firstDeleting)}
          ids={deleting.ids}
          open={deleting.open}
          onOpenChange={(open) => setDeleting({ ...deleting, open })}
          onDeleted={() => {
            pages.prune(deleting.ids)
            stop()
          }}
        />
      )}
      {removing && (
        <RemoveProjectDialog
          project={removing.project}
          open={removing.open}
          onOpenChange={(open) => {
            setRemoving({ ...removing, open })
            if (!open) go(ALL)
          }}
        />
      )}
    </div>
  )
}

/** The place, or every session once its project or computer is no longer listed. */
function usableOf(
  place: Place,
  projects: readonly Project[],
  hosts: readonly (string | null)[],
): Place {
  const listed =
    place.kind === 'project'
      ? projects.some((it) => it.path === place.path) && hosts.includes(hostOfPath(place.path))
      : !('hostId' in place) || hosts.includes(place.hostId)
  return listed ? place : ALL
}

function titleOf(id: string): string {
  const summary = useSessionsStore.getState().byId[id]
  return summary ? sessionTitle(summary) : ''
}

function SortMenu({ sort }: { sort: Sort }) {
  const { t } = useTranslation('sidebar')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="sm" aria-label={t('manager.sort')} />}
      >
        <Glyph icon={ArrowUpDownIcon} size={14} />
        {t(`manager.sorts.${sort}`)}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={sort} onValueChange={(next) => setSort(next as Sort)}>
          {SORTS.map((it) => (
            <DropdownMenuRadioItem key={it} value={it} closeOnClick>
              {t(`manager.sorts.${it}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function NoSessions({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Glyph icon={Folder02Icon} />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
      {children && <EmptyContent className="flex-row justify-center">{children}</EmptyContent>}
    </Empty>
  )
}
