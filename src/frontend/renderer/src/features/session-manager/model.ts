// The sessions the Sessions page lists: the user's own, of the computers the sidebar shows.

import { useMemo } from 'react'
import type { Project, SessionSummary } from '@shared/agent-host'
import { useOtherHosts, shownHosts } from '@renderer/stores/hosts'
import { activeProjects, findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { isQuiet, useQuietCutoff } from '@renderer/stores/quiet-sessions'
import {
  hostOfSession,
  listedOrigin,
  sessionArchived,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import type { Place, Sort } from './place'

export interface ManagedSession {
  summary: SessionSummary
  title: string
  project: Project | null
  hostId: string | null
  quiet: boolean
}

/** The computers the sidebar's foot bar picked, this one being null. */
export function useManagedHosts(): readonly (string | null)[] {
  const hosts = useOtherHosts()
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  return useMemo(() => shownHosts(hosts, filter, [], workspaces), [hosts, filter, workspaces])
}

function isManaged(byId: Record<string, SessionSummary>, summary: SessionSummary): boolean {
  return (
    !summary.parentId &&
    !summary.empty &&
    summary.origin !== 'subagent' &&
    listedOrigin(summary) &&
    !sessionArchived(byId, summary.id)
  )
}

export function useManagedCount(): number {
  const hosts = useManagedHosts()
  return useSessionsStore((s) =>
    Object.values(s.byId).reduce(
      (count, summary) =>
        hosts.includes(hostOfSession(summary)) && isManaged(s.byId, summary) ? count + 1 : count,
      0,
    ),
  )
}

export function useManagedSessions(): {
  sessions: ManagedSession[]
  projects: Project[]
  hosts: readonly (string | null)[]
} {
  const byId = useSessionsStore((s) => s.byId)
  const allProjects = useProjectsStore((s) => s.projects)
  const hosts = useManagedHosts()
  const cutoff = useQuietCutoff()
  return useMemo(() => {
    const sessions: ManagedSession[] = []
    for (const summary of Object.values(byId)) {
      const hostId = hostOfSession(summary)
      if (!hosts.includes(hostId) || !isManaged(byId, summary)) continue
      sessions.push({
        summary,
        hostId,
        title: sessionTitle(summary),
        project: summary.scratch ? null : (findProjectForSession(allProjects, summary) ?? null),
        quiet: isQuiet(summary, cutoff),
      })
    }
    return { sessions, projects: activeProjects(allProjects), hosts }
  }, [byId, allProjects, hosts, cutoff])
}

export function inPlace(row: ManagedSession, place: Place): boolean {
  switch (place.kind) {
    case 'quiet':
      return row.quiet
    case 'project':
      return row.project?.path === place.path
    case 'group':
      return row.hostId === place.hostId && row.project?.groupId === place.id
    case 'no-project':
      return row.project === null && row.hostId === place.hostId
    default:
      return place.kind === 'all'
  }
}

export function sorted(rows: readonly ManagedSession[], sort: Sort): ManagedSession[] {
  const by = {
    activity: (a: ManagedSession, b: ManagedSession) => b.summary.updatedAt - a.summary.updatedAt,
    created: (a: ManagedSession, b: ManagedSession) => b.summary.createdAt - a.summary.createdAt,
    title: (a: ManagedSession, b: ManagedSession) => a.title.localeCompare(b.title),
  }
  return [...rows].sort(by[sort])
}

export function matches(title: string, project: string | undefined, query: string): boolean {
  const text = `${title}\n${project ?? ''}`.toLocaleLowerCase()
  return query
    .toLocaleLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word))
}
