// Handing an app to an agent: the message goes into a composer for the user to send, in a session
// that works in the app's folder, with the app beside it. What the app and its processes wrote is
// quoted inside a data block, so their text cannot pass for the user's.

import type { AppSummary } from '@shared/mini-apps'
import { emitAppEvent } from '@renderer/app/events'
import {
  flushDraft,
  newSessionDraftId,
  readDraft,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { isPhoneWindow } from '@renderer/features/shell/narrow'
import { i18n } from '@renderer/lib/i18n'
import { onHost } from '@renderer/lib/host-paths'
import { appRequest, receiveApp } from '@renderer/stores/apps'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  closeSidePanel,
  newSessionPanel,
  openAppTab,
  openNewSession,
  openSession,
  toggleSidePane,
} from '@renderer/stores/view'
import { troubleText } from './trouble-text'

const NAME_CHARS = 24

/** The app's folder as the window names it, with the computer it is on. */
export function appFolder(hostId: string | null, app: Pick<AppSummary, 'folder'>): string {
  return onHost(hostId, app.folder)
}

/** A name until the agent gives one: the start of what the user asked for. */
export function nameFrom(description: string): string {
  const line = description
    .trim()
    .split(/[\n.,;:!?。，；：！？]/)[0]!
    .trim()
  const chars = Array.from(line)
  if (chars.length <= NAME_CHARS) return line || i18n.t('apps:make.untitled')
  return `${chars
    .slice(0, NAME_CHARS - 1)
    .join('')
    .trim()}…`
}

/** The folder joins the projects under the app's name, so a session can work in it. */
async function asProject(hostId: string | null, app: AppSummary): Promise<string> {
  const { projects, add, update } = useProjectsStore.getState()
  const folder = appFolder(hostId, app)
  const known = projects.find((project) => project.path === folder && !project.archivedAt)
  if (known) return known.path
  const { path } = await add(folder)
  await update(path, { name: app.manifest.name })
  return path
}

/** Opens the app's last session, or New session in its folder; the panel and draft that has. */
function openWork(project: string): { panel: string; draft: string } {
  const last = Object.values(useSessionsStore.getState().byId)
    .filter(
      (session) =>
        session.projectPath === project &&
        session.archivedAt === null &&
        session.origin !== 'subagent' &&
        !session.prepared,
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (last) {
    openSession(last.id, project)
    return { panel: last.id, draft: last.id }
  }
  openNewSession(project, null)
  return { panel: newSessionPanel(project), draft: newSessionDraftId({ projectPath: project }) }
}

/** The draft with the message at its end, once: asking again before sending brings it up to date. */
function joined(held: string, text: string): string {
  const mark = /\n(kettu-data-[0-9a-f]{16})\n/.exec(held)?.[1]
  const start = held.indexOf(i18n.t('apps:prompt.fix'))
  if (mark && start >= 0 && /\nkettu-data-[0-9a-f]{16}$/.test(text)) {
    const end = held.lastIndexOf(mark) + mark.length
    return held.slice(0, start) + text + held.slice(end)
  }
  if (!held.trim()) return text
  return held.includes(text.trim()) ? held : `${held}\n\n${text}`
}

/** Opens a session in the app's folder with the app beside it and `text` in its composer. */
async function workOn(hostId: string | null, app: AppSummary, text: string): Promise<void> {
  const project = await asProject(hostId, app)
  const { panel, draft } = openWork(project)
  writeDraft(draft, joined(readDraft(draft), text))
  flushDraft(draft)
  openAppTab(panel, hostId, app.id)
  // A phone shows one at a time: the message to send first, the app a tap away.
  if (isPhoneWindow()) closeSidePanel(panel)
  emitAppEvent({ kind: 'draft-written', draft, focus: true })
}

/** Makes an app for what the user described, and hands the description to an agent. */
export async function makeApp(hostId: string | null, description: string): Promise<void> {
  const app = await appRequest(hostId, 'apps.create', {
    name: nameFrom(description),
    template: 'page',
  })
  receiveApp(hostId, app)
  await workOn(
    hostId,
    app,
    i18n.t('apps:prompt.make', {
      description: description.trim(),
      interpolation: { escapeValue: false },
    }),
  )
}

/** Saves a checkpoint, then lets the user say what to change. */
export async function changeApp(hostId: string | null, app: AppSummary): Promise<void> {
  await appRequest(hostId, 'apps.checkpoint', {
    id: app.id,
    label: i18n.t('apps:checkpoints.beforeChange'),
  })
  await workOn(hostId, app, i18n.t('apps:prompt.change'))
}

/** Saves a checkpoint, then hands over the app's errors and recent log. */
export async function fixApp(hostId: string | null, app: AppSummary): Promise<void> {
  const { lines, errors } = await appRequest(hostId, 'apps.logs', { id: app.id })
  await appRequest(hostId, 'apps.checkpoint', {
    id: app.id,
    label: i18n.t('apps:checkpoints.beforeFix'),
  })
  await workOn(hostId, app, troubleText(app, errors, lines))
}

/** The app's files, in the Files pane beside a session in its folder. */
export async function showSource(hostId: string | null, app: AppSummary): Promise<void> {
  const { panel } = openWork(await asProject(hostId, app))
  toggleSidePane(panel, 'files', true)
}

/** Takes a removed app's folder off the projects; its sessions stay. */
export async function dropProject(hostId: string | null, app: AppSummary): Promise<void> {
  const { projects, remove } = useProjectsStore.getState()
  const folder = appFolder(hostId, app)
  if (projects.some((project) => project.path === folder)) await remove(folder)
}
