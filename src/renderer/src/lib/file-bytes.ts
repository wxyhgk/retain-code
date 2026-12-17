import { FILE_EDITOR_LIMITS } from '@shared/file-editors'
import { host } from './host'

async function readPart(projectPath: string, path: string, offset: number, length: number) {
  const { data, size } = await host('files.readBytes', { projectPath, path, offset, length })
  return { bytes: Uint8Array.from(atob(data), (char) => char.charCodeAt(0)), size }
}

/**
 * A file's bytes, read in parts, and its size; no bytes when it is larger than an editor takes or
 * once `stopped` says nobody waits for them. A file written meanwhile may come out mixed: the pane
 * hears of the change and reads it again.
 */
export async function readFileBytes(
  projectPath: string,
  path: string,
  stopped: () => boolean,
): Promise<{ bytes: ArrayBuffer | null; size: number }> {
  const { bytes: limit, chunk } = FILE_EDITOR_LIMITS
  const first = await readPart(projectPath, path, 0, chunk)
  const { size } = first
  if (size > limit) return { bytes: null, size }
  const whole = new Uint8Array(size)
  whole.set(first.bytes.subarray(0, size))
  let filled = first.bytes.length
  while (filled < size) {
    if (stopped()) return { bytes: null, size }
    const { bytes } = await readPart(projectPath, path, filled, Math.min(chunk, size - filled))
    if (bytes.length === 0) break
    whole.set(bytes, filled)
    filled += bytes.length
  }
  return { bytes: filled < size ? whole.slice(0, filled).buffer : whole.buffer, size }
}

/** The start of a file as text, for the editors that look for one there. */
export async function readFileHead(projectPath: string, path: string): Promise<string> {
  const { bytes } = await readPart(projectPath, path, 0, FILE_EDITOR_LIMITS.head)
  return new TextDecoder().decode(bytes)
}
