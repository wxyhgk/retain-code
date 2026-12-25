// The place this window shows, as others are told it, and how the window is taken to another's.

import { isAbsolutePath } from '@shared/file-location'
import type { PresencePlace, PresenceSpot } from '@shared/presence'
import { isNarrowWindow } from '@renderer/features/shell'
import { openDiff, openFile } from '@renderer/stores/files'
import { changesOf, fileLines, threadPlace, type FileLines } from '@renderer/stores/reading-places'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  closeSidePanel,
  openSession,
  shownDoc,
  shownFileTab,
  shownSidePane,
  toggleSidePane,
  useViewStore,
  type DocTab,
} from '@renderer/stores/view'

type View = ReturnType<typeof useViewStore.getState>
type FileTab = Extract<DocTab, { kind: 'file' }>

/** The session in front; null under Settings and on every other page. */
export function sessionInFront(view: View = useViewStore.getState()): string | null {
  return view.main.kind === 'session' && !view.settings.open ? view.main.sessionId : null
}

const projectOf = (sessionId: string): string | null =>
  useSessionsStore.getState().byId[sessionId]?.projectPath ?? null

/** What the session's side panel shows of the tabs kept for it. */
function shownTab(view: View, sessionId: string): DocTab | undefined {
  return shownSidePane(view, sessionId) === 'files'
    ? shownFileTab(view, sessionId)
    : shownDoc(view, sessionId)
}

/** The side panel leaves no room for the thread beside it. */
export function panelCovers(view: View = useViewStore.getState()): boolean {
  return view.sidePaneMaximized || isNarrowWindow()
}

function fileSpot(projectPath: string, tab: FileTab): PresenceSpot | null {
  const path = tab.filePath ?? tab.id
  // A file of the agent's own folder is in no project.
  if (tab.agent || isAbsolutePath(path)) return null
  const lines = fileLines(projectPath, tab.id)
  return {
    kind: 'file',
    projectPath: tab.root ?? projectPath,
    path,
    top: lines?.top() ?? null,
    line: lines?.line() ?? null,
  }
}

function panelSpot(view: View, sessionId: string): PresenceSpot | null {
  const projectPath = projectOf(sessionId)
  if (projectPath === null) return null
  const pane = shownSidePane(view, sessionId)
  if (pane === 'discussion') return { kind: 'discussion' }
  if (pane === 'git') {
    const list = changesOf(sessionId)
    return {
      kind: 'changes',
      projectPath: list?.projectPath ?? projectPath,
      path: list?.path ?? null,
    }
  }
  const tab = shownTab(view, sessionId)
  if (tab?.kind === 'file') return fileSpot(projectPath, tab)
  if (tab?.kind !== 'diff') return null
  const { path, oldPath, ref, projectFile, repoPath } = tab
  return {
    kind: 'diff',
    projectPath: repoPath ?? projectPath,
    ownRepo: repoPath !== undefined,
    path,
    oldPath,
    ref,
    file: projectFile,
  }
}

/** Where the reader is: in the side panel while that is what they use, else in the thread. */
export function placeInFront(inPanel: boolean): PresencePlace | null {
  const view = useViewStore.getState()
  const sessionId = sessionInFront(view)
  if (sessionId === null) return null
  const panel =
    shownSidePane(view, sessionId) && (inPanel || panelCovers(view))
      ? panelSpot(view, sessionId)
      : null
  if (panel) return { sessionId, spot: panel }
  const at = threadPlace(sessionId)
  return { sessionId, spot: at === undefined ? null : { kind: 'thread', at } }
}

/** What the window shows, without where in it, to tell when the reader goes somewhere else. */
export function viewKey(): string {
  const view = useViewStore.getState()
  const sessionId = sessionInFront(view)
  if (sessionId === null) return view.settings.open ? 'settings' : view.main.kind
  const tab = shownTab(view, sessionId)
  return [sessionId, shownSidePane(view, sessionId) ?? '', tab ? `${tab.kind}:${tab.id}` : ''].join(
    '\0',
  )
}

/** Whether the window shows the place already, but for where in it. */
export function shows({ sessionId, spot }: PresencePlace): boolean {
  const view = useViewStore.getState()
  if (sessionInFront(view) !== sessionId) return false
  if (!spot) return true
  if (spot.kind === 'thread') return !shownSidePane(view, sessionId) || !panelCovers(view)
  const mine = panelSpot(view, sessionId)
  if (mine?.kind !== spot.kind) return false
  if (mine.kind === 'file' && spot.kind === 'file') {
    return mine.projectPath === spot.projectPath && mine.path === spot.path
  }
  if (mine.kind === 'diff' && spot.kind === 'diff') {
    return mine.projectPath === spot.projectPath && mine.path === spot.path && mine.ref === spot.ref
  }
  return true
}

/** Opens the place; false for a session this window does not have. */
export function goTo({ sessionId, spot }: PresencePlace): boolean {
  const projectPath = projectOf(sessionId)
  if (projectPath === null) return false
  if (sessionInFront() !== sessionId) openSession(sessionId, projectPath)
  switch (spot?.kind) {
    case undefined:
      break
    case 'thread':
      closeSidePanel(sessionId)
      break
    case 'discussion':
      toggleSidePane(sessionId, 'discussion', true)
      break
    case 'changes':
      toggleSidePane(sessionId, 'git', true)
      break
    case 'file':
      openFile(projectPath, spot.path, null, {
        fromPanel: true,
        preview: true,
        ...(spot.projectPath === projectPath ? {} : { root: spot.projectPath }),
      })
      break
    case 'diff':
      openDiff(
        projectPath,
        {
          path: spot.path,
          oldPath: spot.oldPath,
          ref: spot.ref,
          projectFile: spot.file,
          ...(spot.ownRepo ? { repoPath: spot.projectPath } : {}),
        },
        { fromPanel: true, preview: true },
      )
  }
  return true
}

/** The file the side panel shows, once it is on screen, by the folder and path others know it by. */
export function shownLines(): { projectPath: string; path: string; lines: FileLines } | null {
  const view = useViewStore.getState()
  const sessionId = sessionInFront(view)
  const projectPath = sessionId === null ? null : projectOf(sessionId)
  if (sessionId === null || projectPath === null) return null
  const tab = shownTab(view, sessionId)
  if (tab?.kind !== 'file' || tab.agent) return null
  const lines = fileLines(projectPath, tab.id)
  return lines && { projectPath: tab.root ?? projectPath, path: tab.filePath ?? tab.id, lines }
}
