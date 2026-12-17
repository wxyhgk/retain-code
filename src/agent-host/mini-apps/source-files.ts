// An app's source files: what a checkpoint copies and what a change counts in. Packages, build
// output and git's own folder are left out, and no link is followed.

import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'

const SKIPPED = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.vite',
  '.cache',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'target',
])

export const SOURCE_FILES = 5_000
export const SOURCE_FILE_BYTES = 5 * 1024 * 1024

export interface SourceFile {
  /** From the app's folder, `/`-separated. */
  path: string
  size: number
  mode: number
}

export interface SourceList {
  files: SourceFile[]
  folders: string[]
  /** The newest change of a file or a folder. */
  updatedAt: number
  /** It holds more files than are read. */
  more: boolean
}

/** Files over SOURCE_FILE_BYTES are left out; they are data, not source. */
export async function sourceFiles(root: string): Promise<SourceList> {
  const list: SourceList = { files: [], folders: [], updatedAt: 0, more: false }
  const waiting = ['']
  while (waiting.length > 0) {
    const under = waiting.shift()!
    const entries = await readdir(path.join(root, under), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (SKIPPED.has(entry.name.toLowerCase()) || entry.name === '.DS_Store') continue
      const relative = under === '' ? entry.name : `${under}/${entry.name}`
      if (!entry.isDirectory() && !entry.isFile()) continue
      if (list.files.length + list.folders.length >= SOURCE_FILES) {
        list.more = true
        return list
      }
      const info = await lstat(path.join(root, relative)).catch(() => null)
      if (!info) continue
      if (info.isDirectory()) {
        list.folders.push(relative)
        waiting.push(relative)
      } else if (info.isFile() && info.size <= SOURCE_FILE_BYTES) {
        list.files.push({ path: relative, size: info.size, mode: info.mode & 0o777 })
      } else continue
      list.updatedAt = Math.max(list.updatedAt, Math.round(info.mtimeMs))
    }
  }
  return list
}
