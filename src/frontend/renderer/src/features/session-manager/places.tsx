// The Sessions page's list of places: all, quiet and archived, then each computer's projects.

import { useMemo, type ReactNode } from 'react'
import {
  Archive03Icon,
  Clock01Icon,
  FolderLibraryIcon,
  Message01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { GlideList } from '@renderer/components/glide-list'
import { Glyph, NO_PROJECT_ICON, ProjectMark } from '@renderer/features/shell'
import { useHostLabel } from '@renderer/features/sidebar'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { hostProjectGroups, useProjectsStore } from '@renderer/stores/projects'
import { useSettingsStore } from '@renderer/stores/settings'
import { inPlace, type ManagedSession } from './model'
import { placeKey, type Place } from './place'

export function Places({
  sessions,
  projects,
  hosts,
  archived,
  current,
  onGo,
}: {
  sessions: readonly ManagedSession[]
  projects: readonly Project[]
  hosts: readonly (string | null)[]
  archived: number
  /** The key of the place shown. */
  current: string
  onGo: (place: Place) => void
}) {
  const { t } = useTranslation('sidebar')
  const hidesQuiet = useSettingsStore((s) => s.settings.appearance.sidebarQuietDays !== null)
  const quiet = useMemo(() => sessions.filter((row) => row.quiet).length, [sessions])
  return (
    <GlideList
      rows=".ui-as-side__item"
      className="kettu-sm__places"
      role="navigation"
      aria-label={t('manager.places')}
    >
      <PlaceRow
        place={{ kind: 'all' }}
        icon={<Glyph icon={Message01Icon} />}
        name={t('manager.all')}
        count={sessions.length}
        current={current}
        onGo={onGo}
      />
      {hidesQuiet && (
        <PlaceRow
          place={{ kind: 'quiet' }}
          icon={<Glyph icon={Clock01Icon} />}
          name={t('manager.quiet')}
          count={quiet}
          current={current}
          onGo={onGo}
        />
      )}
      <PlaceRow
        place={{ kind: 'archived' }}
        icon={<Glyph icon={Archive03Icon} />}
        name={t('manager.archived')}
        count={archived}
        current={current}
        onGo={onGo}
      />
      {hosts.map((hostId) => (
        <HostPlaces
          key={hostId ?? ''}
          hostId={hostId}
          named={hosts.length > 1}
          sessions={sessions}
          projects={projects}
          current={current}
          onGo={onGo}
        />
      ))}
    </GlideList>
  )
}

function HostPlaces({
  hostId,
  named,
  sessions,
  projects,
  current,
  onGo,
}: {
  hostId: string | null
  /** Whether the computer's name heads its projects, as with several of them. */
  named: boolean
  sessions: readonly ManagedSession[]
  projects: readonly Project[]
  current: string
  onGo: (place: Place) => void
}) {
  const { t } = useTranslation('sidebar')
  const label = useHostLabel(hostId)
  const groups = useProjectsStore((s) => hostProjectGroups(s.projectGroups, hostId))
  const counts = useMemo(() => {
    const found = new Map<string, number>()
    for (const row of sessions) {
      if (row.hostId !== hostId) continue
      const key = row.project?.path ?? ''
      found.set(key, (found.get(key) ?? 0) + 1)
    }
    return found
  }, [sessions, hostId])
  const own = useMemo(
    () =>
      projects
        .filter((project) => hostOfPath(project.path) === hostId)
        .sort((a, b) => (counts.get(b.path) ?? 0) - (counts.get(a.path) ?? 0)),
    [projects, hostId, counts],
  )
  const noProject = counts.get('') ?? 0
  if (own.length === 0 && noProject === 0) return null

  const row = (project: Project, inGroup = false) => (
    <PlaceRow
      key={project.path}
      place={{ kind: 'project', path: project.path }}
      icon={<ProjectMark icon={project.icon} repo={isProjectRepository(project)} folderSize={18} />}
      name={project.name}
      count={counts.get(project.path) ?? 0}
      inGroup={inGroup}
      current={current}
      onGo={onGo}
    />
  )
  const groupIds = new Set(groups.map((group) => group.id))
  return (
    <>
      <span className="kettu-sm__label">{named ? label : t('nav.projects')}</span>
      {groups.map((group) => {
        const place: Place = { kind: 'group', hostId, id: group.id }
        return (
          <div key={group.id} className="contents">
            <PlaceRow
              place={place}
              icon={<Glyph icon={FolderLibraryIcon} />}
              name={group.name}
              count={sessions.filter((it) => inPlace(it, place)).length}
              current={current}
              onGo={onGo}
            />
            {own.filter((project) => project.groupId === group.id).map((it) => row(it, true))}
          </div>
        )
      })}
      {own
        .filter((project) => !project.groupId || !groupIds.has(project.groupId))
        .map((project) => row(project))}
      {noProject > 0 && (
        <PlaceRow
          place={{ kind: 'no-project', hostId }}
          icon={<Glyph icon={NO_PROJECT_ICON} />}
          name={t('project.noProject')}
          count={noProject}
          current={current}
          onGo={onGo}
        />
      )}
    </>
  )
}

function PlaceRow({
  place,
  icon,
  name,
  count,
  inGroup = false,
  current,
  onGo,
}: {
  place: Place
  icon: ReactNode
  name: string
  count: number
  inGroup?: boolean
  current: string
  onGo: (place: Place) => void
}) {
  return (
    <button
      type="button"
      className="ui-as-side__item"
      aria-current={current === placeKey(place) ? 'page' : undefined}
      data-in-group={inGroup || undefined}
      title={name}
      onClick={() => onGo(place)}
    >
      {icon}
      <span className="ui-as-side__text">{name}</span>
      <span className="kettu-sm-count">{count}</span>
    </button>
  )
}
