// The files a device or a guest reads: which part of one was asked for, and opening the one the
// agent host authorized.

import { open, realpath, type FileHandle } from 'node:fs/promises'

/** The part of a file a `media.read` asks for, or why its numbers are not one. */
export function mediaRange(params: unknown): { offset: number; length: number | null } | string {
  const { offset, length } = (typeof params === 'object' && params !== null ? params : {}) as {
    offset?: unknown
    length?: unknown
  }
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (offset !== undefined && !count(offset)) return 'offset must be a whole number of bytes'
  if (length !== undefined && !count(length)) return 'length must be a whole number of bytes'
  return {
    offset: (offset as number | undefined) ?? 0,
    length: (length as number | undefined) ?? null,
  }
}

/**
 * The file the agent host authorized, open, when it is still a regular file at the same real
 * path; null otherwise, as when it was swapped for a link since.
 */
export async function openMedia(
  real: string,
): Promise<{ handle: FileHandle; size: number; mtimeMs: number; ctimeMs: number } | null> {
  try {
    if ((await realpath(real)) !== real) return null
    const handle = await open(real, 'r')
    const info = await handle.stat().catch(() => null)
    if (info?.isFile()) {
      return { handle, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs }
    }
    await handle.close()
    return null
  } catch {
    return null
  }
}
