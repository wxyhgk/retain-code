// Pictures pasted or dropped into a Markdown file's text, saved in an `images` folder beside the
// file and linked from where they were put.

import { StateEffect, StateField, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { ATTACHMENT_BYTES } from '@shared/attachments'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { loadFiles, setDirty, type Buffer } from '@renderer/stores/files'
import { parseRootFileTabId } from './multi-root'
import { joinPath, nameOf } from './paths'

const FOLDER = 'images'

const KINDS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
}

const picturesIn = (data: DataTransfer | null): File[] =>
  Array.from(data?.files ?? []).filter((file) => file.type in KINDS)

/** Where pictures still being saved go, followed through the edits made meanwhile. */
const addPlace = StateEffect.define<{ key: symbol; at: number }>()
const dropPlace = StateEffect.define<symbol>()
const places = StateField.define<ReadonlyMap<symbol, number>>({
  create: () => new Map(),
  update: (value, tr) => {
    if (value.size === 0 && tr.effects.length === 0) return value
    const next = new Map([...value].map(([key, at]) => [key, tr.changes.mapPos(at, 1)]))
    for (const effect of tr.effects) {
      if (effect.is(addPlace)) next.set(effect.value.key, effect.value.at)
      if (effect.is(dropPlace)) next.delete(effect.value)
    }
    return next
  },
})

/** A name for the picture: its own, or for a pasted one, which the system names, the time. */
function pictureName(file: File, pasted: boolean): string {
  const now = new Date()
  const two = (n: number): string => String(n).padStart(2, '0')
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
  const own = pasted ? '' : file.name.replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|[\]()#%]+/g, '-')
  return `${own || `pasted-${day}-${time}`}.${KINDS[file.type]}`
}

/** Saves `file` under the first free name in the images folder; returns the path from the file. */
async function save(root: string, folder: string, file: File, name: string): Promise<string> {
  const images = joinPath(folder, FOLDER)
  await host('files.create', { projectPath: root, path: images, kind: 'folder' }).catch(
    (error: unknown) => {
      if (errorCode(error) !== 'conflict') throw error
    },
  )
  const dot = name.lastIndexOf('.')
  for (let copy = 1; ; copy++) {
    const free = copy === 1 ? name : `${name.slice(0, dot)}-${copy}${name.slice(dot)}`
    try {
      const bytes = await file.arrayBuffer()
      await host('files.upload', {
        projectPath: root,
        path: joinPath(images, free),
        source: { bytes },
      })
      return `${FOLDER}/${free}`
    } catch (error) {
      if (errorCode(error) !== 'conflict' || copy === 100) throw error
    }
  }
}

async function putPictures(
  view: EditorView,
  projectPath: string,
  buffer: Buffer,
  files: File[],
  at: number,
  pasted: boolean,
): Promise<void> {
  const { root, path } = parseRootFileTabId(projectPath, buffer.path)
  const folder = path.slice(0, Math.max(0, path.length - nameOf(path).length - 1))
  const key = Symbol('picture')
  view.dispatch({ effects: addPlace.of({ key, at }) })
  const links: string[] = []
  try {
    for (const file of files) {
      if (file.size > ATTACHMENT_BYTES) {
        toast(i18n.t('files:picture.tooLarge', { name: file.name }), undefined, { tone: 'warning' })
        continue
      }
      const saved = await save(root, folder, file, pictureName(file, pasted))
      links.push(`![](${encodeURI(saved)})`)
    }
  } catch (error) {
    toast(i18n.t('files:picture.failed'), undefined, {
      tone: 'warning',
      description: errorMessage(error),
    })
  }
  // The file may have left the view meanwhile, and then only its buffer takes the links.
  const shown = buffer.view?.state.field(places, false)?.has(key) ? buffer.view : null
  const state = shown?.state ?? buffer.state
  const place = state.field(places, false)?.get(key)
  if (place === undefined) return
  const insert = state.toText(links.join(state.lineBreak))
  const change = {
    ...(insert.length > 0 && { changes: { from: place, insert } }),
    ...(insert.length > 0 && pasted && { selection: { anchor: place + insert.length } }),
    effects: dropPlace.of(key),
    userEvent: 'input.paste',
  }
  if (shown) shown.dispatch(change)
  else {
    buffer.state = state.update(change).state
    setDirty(projectPath, buffer.path, !buffer.state.doc.eq(buffer.base))
  }
  if (links.length > 0) void loadFiles(root)
}

/** Takes pictures put into the text of `buffer`, a Markdown file's. */
export function pastePictures(projectPath: string, buffer: Buffer): Extension {
  const take = (
    event: Event,
    view: EditorView,
    data: DataTransfer | null,
    at: () => number,
    pasted: boolean,
  ): boolean => {
    const files = view.state.readOnly ? [] : picturesIn(data)
    // Copied from a page or a document, a picture comes with the text around it, which is wanted.
    if (files.length === 0 || (pasted && data?.types.includes('text/plain'))) return false
    event.preventDefault()
    void putPictures(view, projectPath, buffer, files, at(), pasted)
    return true
  }
  return [
    places,
    EditorView.domEventHandlers({
      paste: (event, view) =>
        take(event, view, event.clipboardData, () => view.state.selection.main.head, true),
      drop: (event, view) =>
        take(
          event,
          view,
          event.dataTransfer,
          () =>
            view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
            view.state.selection.main.head,
          false,
        ),
    }),
  ]
}
