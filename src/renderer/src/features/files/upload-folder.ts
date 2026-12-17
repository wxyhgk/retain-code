// Folders a browser hands over, from a drop or its folder picker, read into the files in them so
// they can be uploaded one by one where no path can be granted.

import { i18n } from '@renderer/lib/i18n'

/** A folder's contents, by paths relative to it with `/`; a folder comes before what is in it. */
export interface FolderContents {
  folders: string[]
  files: { path: string; read: () => Promise<File> }[]
}

// Each file is a request of its own, so a folder such as `node_modules` is refused, not begun.
const ENTRY_LIMIT = 5_000
const DEPTH_LIMIT = 40

const tooMany = () =>
  new Error(i18n.t('files:upload.folderTooLarge', { limit: ENTRY_LIMIT.toLocaleString() }))

function entriesOf(folder: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = folder.createReader()
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = []
    // A read gives a batch at a time, and none once it has given them all.
    const more = () =>
      reader.readEntries((batch) => {
        all.push(...batch)
        if (batch.length === 0 || all.length > ENTRY_LIMIT) resolve(all)
        else more()
      }, reject)
    more()
  })
}

/** What a dropped folder holds, without its `.git`, as a copied folder goes too. */
export async function readDroppedFolder(
  dropped: FileSystemDirectoryEntry,
  stopped: () => boolean,
): Promise<FolderContents> {
  const contents: FolderContents = { folders: [], files: [] }
  const walk = async (folder: FileSystemDirectoryEntry, at: string, depth: number) => {
    for (const entry of await entriesOf(folder)) {
      if (stopped()) return
      if (entry.name === '.git') continue
      if (contents.folders.length + contents.files.length >= ENTRY_LIMIT || depth > DEPTH_LIMIT) {
        throw tooMany()
      }
      const path = at + entry.name
      if (entry.isDirectory) {
        contents.folders.push(path)
        await walk(entry as FileSystemDirectoryEntry, `${path}/`, depth + 1)
      } else {
        const file = entry as FileSystemFileEntry
        contents.files.push({
          path,
          read: () => new Promise((resolve, reject) => file.file(resolve, reject)),
        })
      }
    }
  }
  await walk(dropped, '', 1)
  return contents
}

/** What the files the browser's folder picker gave are in, which leaves out empty folders. */
export function readPickedFolder(files: readonly File[]): FolderContents {
  const folders = new Set<string>()
  const contents: FolderContents = { folders: [], files: [] }
  for (const file of files) {
    const segments = file.webkitRelativePath.split('/').slice(1)
    if (segments.length === 0 || segments.includes('.git')) continue
    for (let depth = 1; depth < segments.length; depth++) {
      folders.add(segments.slice(0, depth).join('/'))
    }
    contents.files.push({ path: segments.join('/'), read: () => Promise.resolve(file) })
    if (folders.size + contents.files.length > ENTRY_LIMIT) throw tooMany()
  }
  contents.folders.push(...folders)
  return contents
}

/** Whether this browser can pick a folder; the ones on phones mostly cannot. */
export const canChooseFolder = (): boolean => 'webkitdirectory' in HTMLInputElement.prototype

/** The files of the folder picked in the browser's picker, opened while the click lasts. */
export function chooseFolderFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.webkitdirectory = true
    input.addEventListener('change', () => resolve([...(input.files ?? [])]), { once: true })
    input.addEventListener('cancel', () => resolve([]), { once: true })
    input.click()
  })
}
