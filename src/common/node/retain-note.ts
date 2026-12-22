// What tells RetainNote's folder from another: its package's name and its server's program.

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readJsonFile } from './json-file'

/** RetainNote's server, from its folder; slashes work on every platform. */
export const RETAIN_NOTE_SERVER = 'src/retainnote/serve.mjs'

export async function isRetainNote(folder: string): Promise<boolean> {
  const read = await readJsonFile(join(folder, 'package.json'))
  if (read.kind !== 'ok' || typeof read.value !== 'object' || read.value === null) return false
  if ((read.value as { name?: unknown }).name !== 'retainnote') return false
  const server = await stat(join(folder, RETAIN_NOTE_SERVER)).catch(() => null)
  return server?.isFile() === true
}
