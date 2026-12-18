// The compiled code of the daemon, its hosts and the CLI, kept on disk so none compiles its bundle
// at each start. Node.js checks each entry against its source; a host gets the folder in a
// variable, which Node.js reads as it starts.

import { statSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { enableCompileCache, flushCompileCache } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { version } from '../../../package.json'
import { dataPath } from './paths'

const NODE_ENV = 'NODE_COMPILE_CACHE'
/** Tells a host that the cache is the daemon's, so one the user set is left to what it starts. */
const OWN_ENV = 'KETTU_COMPILE_CACHE'
const FOLDER = 'compile-cache'
/** Late enough that what starting up compiles is in it. */
const WRITE_AFTER_MS = 15_000

/**
 * Turns the cache on for this process, the `kettu` command given. Only the daemon starts one, in a
 * data folder that is there, and only the folder's owner reads it: what it holds is run as code.
 */
export function openCompileCache(command: string | undefined): void {
  if (process.env[NODE_ENV] || process.env.NODE_DISABLE_COMPILE_CACHE) return
  try {
    const { platform, env } = process
    const data = dataPath({ platform, home: os.homedir(), env, cwd: process.cwd() })
    const folder = path.join(data, FOLDER, version)
    const runs = command === 'run' || command === 'serve'
    if (statSync(runs ? data : folder).uid !== process.getuid?.()) return
    enableCompileCache(folder)
    if (runs) setTimeout(flushCompileCache, WRITE_AFTER_MS).unref()
  } catch {
    // No folder yet, or none that can be read: the code is compiled, as without a cache.
  }
}

/**
 * The variables that give a host the cache of this version of the daemon; none when the user's own
 * environment names one. Each version has a folder of its own, and the others are deleted.
 */
export function compileCacheEnv(
  dataPath: string,
  version: string,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  if (env[NODE_ENV] || env.NODE_DISABLE_COMPILE_CACHE) return {}
  const folder = path.join(dataPath, FOLDER)
  void removeOthers(folder, version)
  return { [NODE_ENV]: path.join(folder, version), [OWN_ENV]: '1' }
}

async function removeOthers(folder: string, version: string): Promise<void> {
  const names = await readdir(folder).catch(() => [] as string[])
  await Promise.all(
    names
      .filter((name) => name !== version)
      .map((name) =>
        rm(path.join(folder, name), { recursive: true, force: true }).catch(() => undefined),
      ),
  )
}

/**
 * Removes the cache's variables from a host's environment, which agents and shells get, and writes
 * the cache once the host has started: one that is killed would otherwise leave none.
 */
export function ownCompileCache(): void {
  if (process.env[OWN_ENV] !== '1') return
  delete process.env[OWN_ENV]
  delete process.env[NODE_ENV]
  setTimeout(flushCompileCache, WRITE_AFTER_MS).unref()
}
