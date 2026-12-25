// How much disk a folder takes. `du` counts a dependency folder's hundred thousand files in a
// second or two without this process's file threads; Windows has no such program.

import { lstat, opendir } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { Exec } from '../git/exec'
import { limiter } from '../system/map-limit'

const DU_TIMEOUT_MS = 100_000
const FILES_AT_ONCE = 16

/** Two at a time, so measuring many never keeps the disk from the agents. */
const inLine = limiter(2)

/** The bytes the folder takes, or null when it cannot be told. */
export function folderSize(folder: string, exec: Exec, platform: Platform): Promise<number | null> {
  return inLine(() => (platform === 'win32' ? walked(folder) : counted(folder, exec)))
}

async function counted(folder: string, exec: Exec): Promise<number | null> {
  const result = await exec('du', ['-sk', folder], { timeoutMs: DU_TIMEOUT_MS, priority: 'low' })
  if (result.failure === 'timeout' || result.failure === 'killed') return null
  // It still tells the total when some file in it could not be read.
  const kilobytes = /^(\d+)\s/.exec(result.stdout)?.[1]
  return kilobytes === undefined ? null : Number(kilobytes) * 1024
}

async function walked(root: string): Promise<number | null> {
  let total = 0
  const folders = [root]
  try {
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
      let files: string[] = []
      const add = async (): Promise<void> => {
        const sizes = await Promise.all(files.map((file) => lstat(file).catch(() => null)))
        files = []
        for (const info of sizes) total += info?.size ?? 0
      }
      const dir = await opendir(folder).catch((error: unknown) => {
        if (folder === root) throw error
        return null
      })
      if (!dir) continue
      for await (const entry of dir) {
        const target = path.join(folder, entry.name)
        if (entry.isDirectory()) folders.push(target)
        else if (entry.isFile() && files.push(target) >= FILES_AT_ONCE) await add()
      }
      await add()
    }
    return total
  } catch {
    return null
  }
}
