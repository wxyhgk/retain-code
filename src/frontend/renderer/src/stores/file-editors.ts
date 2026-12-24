import { randomId } from '@shared/random-id'
import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { editorFit, editorsFor, fileTypeKey, type FileEditorDecl } from '@shared/file-editors'
import type { FileContent } from '@shared/files'
import type { PluginTexts } from '@shared/plugins'
import { readFileHead } from '@renderer/lib/file-bytes'
import { hostAt } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { readJson, writeJson } from '@renderer/lib/storage'
import { usePluginSurfaces, type PluginEditorSurface } from './plugin-surfaces'

export type BuiltinEditorId = 'table' | 'notebook' | 'json'

/** An editor the Files pane can open a file with, of a plugin or of Kettu's own. */
export interface FileEditor extends Pick<
  FileEditorDecl,
  'extensions' | 'filenames' | 'priority' | 'content' | 'contains'
> {
  /** What a choice names it by: the plugin and its editor, or Kettu's own. */
  key: string
  builtin: BuiltinEditorId | null
  /** A plugin's: its texts and whose it is. */
  title: PluginTexts
  plugin: string | null
  /** Changes when its page may have, so an open one starts over. */
  revision: string
  page(): Promise<string>
}

/** The choice of Kettu's own viewer or text editor over every other. */
export const NO_EDITOR = 'kettu'

const BUILTIN: FileEditor[] = [
  builtin(
    'table',
    ['.csv', '.tsv'],
    'default',
    () => import('../features/files/editors/table.html?raw'),
  ),
  builtin(
    'notebook',
    ['.ipynb'],
    'default',
    () => import('../features/files/editors/notebook.html?raw'),
  ),
  builtin(
    'json',
    ['.json', '.geojson', '.webmanifest'],
    'option',
    () => import('../features/files/editors/json.html?raw'),
  ),
]

function builtin(
  id: BuiltinEditorId,
  extensions: string[],
  priority: FileEditorDecl['priority'],
  load: () => Promise<{ default: string }>,
): FileEditor {
  return {
    key: `builtin:${id}`,
    builtin: id,
    title: {},
    plugin: null,
    extensions,
    filenames: [],
    priority,
    content: 'text',
    revision: '',
    page: () => load().then((module) => module.default),
  }
}

const CHOICES_KEY = 'file-editors'

interface FileEditorsStore {
  /** By file type, the key of the editor the user picked for it on this device. */
  choices: Record<string, string>
}

function savedChoices(): Record<string, string> {
  const saved = readJson<unknown>(CHOICES_KEY, {})
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {}
  return Object.fromEntries(
    Object.entries(saved).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

export const useFileEditorsStore = create<FileEditorsStore>()(() => ({ choices: savedChoices() }))

/** Opens files of this one's type with `key` from now on. */
export function chooseFileEditor(path: string, key: string): void {
  const choices = { ...useFileEditorsStore.getState().choices, [fileTypeKey(path)]: key }
  useFileEditorsStore.setState({ choices })
  writeJson(CHOICES_KEY, choices)
}

const ofPlugin = (hostId: string | null, surface: PluginEditorSurface): FileEditor[] =>
  surface.editors.map((editor) => ({
    key: `plugin:${surface.pluginId}/${editor.id}`,
    builtin: null,
    title: editor.title,
    plugin: surface.title,
    extensions: editor.extensions,
    filenames: editor.filenames,
    priority: editor.priority,
    content: editor.content,
    contains: editor.contains,
    revision: surface.revision,
    page: () =>
      hostAt(hostId, 'plugins.editorPage', {
        pluginId: surface.pluginId,
        editorId: editor.id,
      }).then(({ html }) => html),
  }))

/**
 * The start of a file, for editors that look for a text there: from the text in hand, else read
 * from the host once `asked`. Null until then, and empty for one that cannot be read.
 */
function useHead(
  projectPath: string,
  path: string,
  content: FileContent | null,
  asked: boolean,
): string | null {
  const [read, setRead] = useState<{ of: FileContent; head: string } | null>(null)
  const missing = asked && content !== null && content.kind !== 'text' ? content : null
  useEffect(() => {
    if (!missing) return
    let gone = false
    readFileHead(projectPath, path)
      .catch(() => '')
      .then((head) => {
        if (!gone) setRead({ of: missing, head })
      })
    return () => {
      gone = true
    }
  }, [missing, projectPath, path])
  if (content?.kind === 'text') return content.text
  return missing && read?.of === missing ? read.head : null
}

/**
 * The editors that open a file of a project, plugins' before Kettu's own, and the one it opens
 * with: the user's pick for its type, else the first that opens its files by itself. `pending`
 * while the start of the file is read to tell. An agent's own file gives only the text in hand.
 */
export function useFileEditors(
  projectPath: string,
  path: string,
  content: FileContent | null,
  agent: boolean,
): { editors: FileEditor[]; chosen: FileEditor | null; pending: boolean } {
  const hostId = hostOfPath(projectPath)
  const surfaces = usePluginSurfaces(hostId).editors
  const choice = useFileEditorsStore((s) => s.choices[fileTypeKey(path)])
  const all = useMemo(
    () => [...surfaces.flatMap((surface) => ofPlugin(hostId, surface)), ...BUILTIN],
    [surfaces, hostId],
  )
  const asked = useMemo(
    () => !agent && all.some((editor) => editor.contains && editorFit(editor, path) > 0),
    [all, path, agent],
  )
  const head = useHead(projectPath, path, content, asked)
  return useMemo(() => {
    const editors = editorsFor(all, path, head)
    const picked = editors.find((editor) => editor.key === choice)
    const first = editors.find((editor) => editor.priority === 'default')
    return {
      editors,
      chosen: choice === NO_EDITOR ? null : (picked ?? first ?? null),
      pending: asked && content !== null && head === null,
    }
  }, [all, path, choice, head, asked, content])
}

/** A file's page editor in a window of its own over the app, which stays as the user moves on. */
export interface FloatingEditor {
  id: string
  projectPath: string
  /** The file as the files store names it. */
  path: string
  editorKey: string
  minimized: boolean
  /** Higher is in front. */
  raised: number
}

/** How many files may float at once; floating one more closes the oldest. */
export const FLOATING_EDITORS = 4

interface FloatingEditorsStore {
  /** In the order they first floated, which never changes: moving a window's page in the
   * document would start it again. */
  floating: FloatingEditor[]
}

export const useFloatingEditorsStore = create<FloatingEditorsStore>()(() => ({ floating: [] }))

let raised = 0
const floatingOf = () => useFloatingEditorsStore.getState().floating
const setFloating = (floating: FloatingEditor[]) => useFloatingEditorsStore.setState({ floating })
const changeFloating = (id: string, change: Partial<FloatingEditor>) =>
  setFloating(floatingOf().map((item) => (item.id === id ? { ...item, ...change } : item)))

export const floatingOfFile = (
  floating: readonly FloatingEditor[],
  projectPath: string,
  path: string,
): FloatingEditor | undefined =>
  floating.find((item) => item.projectPath === projectPath && item.path === path)

/** Opens the file in a floating window of `editorKey`, or brings its window to the front. */
export function floatEditor(projectPath: string, path: string, editorKey: string): void {
  const current = floatingOfFile(floatingOf(), projectPath, path)
  if (current) {
    changeFloating(current.id, { editorKey, minimized: false, raised: ++raised })
    return
  }
  const kept = floatingOf()
  const oldest = kept.length >= FLOATING_EDITORS ? kept[0] : undefined
  setFloating([
    ...kept.filter((item) => item !== oldest),
    {
      id: randomId(),
      projectPath,
      path,
      editorKey,
      minimized: false,
      raised: ++raised,
    },
  ])
}

export const raiseFloating = (id: string): void => {
  const item = floatingOf().find((other) => other.id === id)
  if (item && (item.minimized || item.raised !== raised)) {
    changeFloating(id, { minimized: false, raised: ++raised })
  }
}

export const minimizeFloating = (id: string): void => changeFloating(id, { minimized: true })

export const closeFloating = (id: string): void =>
  setFloating(floatingOf().filter((item) => item.id !== id))
