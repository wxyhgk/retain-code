// What the sidebar leaves out because nobody touched it for a while; the Sessions page lists it.

import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Project, ProjectGroup } from '@shared/agent-host'
import { isGloballyPinned } from '@shared/session-pin'
import { shouldBypassSidebarRowLimit } from '@shared/sidebar-view'
import {
  draftedIds,
  newSessionDraftId,
  useDraftedSelector,
} from '@renderer/features/session/composer/drafts'
import { allPanes } from '@renderer/features/split'
import { ownedProjectFolders, useProjectsStore } from '@renderer/stores/projects'
import { isQuiet, useQuietCutoff } from '@renderer/stores/quiet-sessions'
import {
  projectGroupSummaries,
  projectListedSession,
  sessionArchived,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { listedTasks, useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'

/** The time before which rows are left out, or null while the status filters show every match. */
function useRowCutoff(): number | null {
  const filtered = useViewStore((s) => shouldBypassSidebarRowLimit(s.sessionStatusFilters))
  const cutoff = useQuietCutoff()
  return filtered ? null : cutoff
}

/** The sessions open in a pane, whose rows stay. */
function useOpenSessions(): readonly string[] {
  return useViewStore(
    useShallow((s) =>
      allPanes(s.layout).flatMap((pane) =>
        pane.view.kind === 'session' ? [pane.view.sessionId] : [],
      ),
    ),
  )
}

/**
 * A folder's rows in use: a row stays while it, or anything under it, is. A folder shown for
 * another reason, such as a pinned one, keeps its rows when none are, so it never looks empty.
 */
export function useRowsInUse(tree: SessionNode[]): SessionNode[] {
  const cutoff = useRowCutoff()
  const open = useOpenSessions()
  const draftKey = useDraftedSelector(
    (ids) =>
      tree
        .filter((node) => ids.has(node.summary.id))
        .map((node) => node.summary.id)
        .join('\0'),
    '',
  )
  return useMemo(() => {
    if (cutoff === null) return tree
    const kept = new Set([...open, ...draftKey.split('\0')])
    const inUse = (node: SessionNode): boolean =>
      kept.has(node.summary.id) || !isQuiet(node.summary, cutoff) || node.children.some(inUse)
    const rows = tree.filter(inUse)
    return rows.length > 0 && rows.length < tree.length ? rows : tree
  }, [tree, cutoff, open, draftKey])
}

/**
 * A computer's projects that still have a row to show or were opened lately, with the groups left
 * once the others are out, and whether its No project folder has one. A group that was empty anyway
 * stays.
 */
export function useProjectsInUse(
  projects: readonly Project[],
  groups: readonly ProjectGroup[],
  hostId: string | null,
): { projects: readonly Project[]; groups: readonly ProjectGroup[]; noProject: boolean } {
  const cutoff = useRowCutoff()
  const open = useOpenSessions()
  const allProjects = useProjectsStore((s) => s.projects)
  const draftKey = useDraftedSelector((ids) => [...ids].sort().join('\0'), '')
  const taskPaths = useTasksStore(
    useShallow((s) =>
      cutoff === null
        ? []
        : projects
            .filter(
              (project) =>
                listedTasks(s.summaries, ownedProjectFolders(project, allProjects)).length > 0,
            )
            .map((project) => project.path),
    ),
  )
  const quiet = useSessionsStore(
    useShallow((s) => {
      if (cutoff === null) return []
      const inUse = (project: Project | null) =>
        projectGroupSummaries(s.byId, project, hostId, allProjects).some(
          (summary) =>
            projectListedSession(summary) &&
            !isGloballyPinned(summary) &&
            !sessionArchived(s.byId, summary.id) &&
            (open.includes(summary.id) ||
              !isQuiet(summary, cutoff) ||
              draftedIds().has(summary.id)),
        )
      return [...projects, null]
        .filter((project) => !inUse(project))
        .map((project) => project?.path ?? '')
    }),
  )
  return useMemo(() => {
    if (cutoff === null) return { projects, groups, noProject: true }
    const drafts = new Set(draftKey.split('\0'))
    const out = new Set(quiet)
    const shown = projects.filter(
      (project) =>
        project.pinnedAt != null ||
        project.lastOpenedAt >= cutoff ||
        !out.has(project.path) ||
        taskPaths.includes(project.path) ||
        ownedProjectFolders(project, allProjects).some((projectPath) =>
          drafts.has(newSessionDraftId({ projectPath })),
        ),
    )
    const filled = new Set(shown.map((project) => project.groupId))
    return {
      projects: shown.length === projects.length ? projects : shown,
      groups: groups.filter(
        (group) => filled.has(group.id) || !projects.some((it) => it.groupId === group.id),
      ),
      noProject: !out.has('') || drafts.has(newSessionDraftId({ noProject: true, hostId })),
    }
  }, [cutoff, projects, groups, hostId, allProjects, quiet, taskPaths, draftKey])
}
