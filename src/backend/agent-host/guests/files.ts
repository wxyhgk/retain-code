// The files of a shared project as a guest browses them: folders and text files inside it alone,
// by their real paths, and never the ones that hold secrets or the repository's own data.

import { open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { GuestFile } from '@shared/guest'
import { checkPreviewRelativePath, checkPreviewSegments } from '@shared/html-preview'
import type { Platform } from '@shared/platform'
import { isInside, samePath } from '../../../common/node/paths'
import { HostError } from '../errors'
import { decodeText, NO_CHOICE } from '../text-encoding/decode'

const MAX_ENTRIES = 1_000
const MAX_FILE_BYTES = 512 * 1024

const missing = (): HostError => new HostError('not_found', 'There is no such file')

/** The real path of what `relative` names in the project; one answer for all that is not shown. */
async function resolve(project: string, relative: string, platform: Platform): Promise<string> {
  const base = await realpath(project).catch(() => null)
  if (base === null) throw missing()
  if (relative === '') return base
  const checked = checkPreviewRelativePath(relative, platform)
  if (!checked.ok) throw missing()
  const real = await realpath(path.join(base, ...checked.segments)).catch(() => null)
  if (real === null || !(isInside(real, base, platform) || samePath(real, base, platform))) {
    throw missing()
  }
  // A link inside the project may lead to a file whose own name is one that is not shown.
  const segments = path.relative(base, real).split(path.sep)
  if (real !== base && !checkPreviewSegments(segments, platform).ok) throw missing()
  return real
}

export async function guestFiles(
  project: string,
  relative: string,
  platform: Platform,
): Promise<GuestFile[]> {
  const folder = await resolve(project, relative, platform)
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => {
    throw missing()
  })
  return entries
    .filter((entry) => entry.isDirectory() || entry.isFile())
    .filter(({ name }) => checkPreviewSegments([name], platform).ok)
    .map((entry) => ({ name: entry.name, folder: entry.isDirectory() }))
    .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name))
    .slice(0, MAX_ENTRIES)
}

export async function guestFile(
  project: string,
  relative: string,
  platform: Platform,
): Promise<{ text: string | null }> {
  if (relative === '') throw missing()
  const file = await resolve(project, relative, platform)
  const handle = await open(file, 'r').catch(() => {
    throw missing()
  })
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw missing()
    if (info.size > MAX_FILE_BYTES) return { text: null }
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(info.size), 0, info.size, 0)
    return { text: decodeText(buffer.subarray(0, bytesRead), NO_CHOICE)?.text ?? null }
  } finally {
    await handle.close()
  }
}
