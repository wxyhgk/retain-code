// Claude Code's flag settings and MCP server configs go to it as files only the user can read:
// the SDK writes inline settings and `mcpServers` onto its command line, which every account on
// the computer can read, and they may hold a key, a token or the address its requests go to.

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { FlagSettings, McpServerConfig } from './sdk'

/** The folder of the files in Kettu's data, which the host empties as it starts. */
export function flagSettingsFolder(userDataPath: string): string {
  return path.join(userDataPath, 'claude-settings')
}

async function writePrivateJson(dir: string, data: unknown): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // A folder that was already there keeps its mode otherwise.
  await chmod(dir, 0o700)
  const file = path.join(dir, `${randomUUID()}.json`)
  await writeFile(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  return file
}

/** Writes `settings` to a new file in `dir` that only the user can read, and gives its path. */
export async function writeFlagSettings(dir: string, settings: FlagSettings): Promise<string> {
  return await writePrivateJson(dir, settings)
}

/** Writes `mcpServers` as a `--mcp-config` file in `dir` that only the user can read. */
export async function writeMcpConfig(
  dir: string,
  mcpServers: Record<string, McpServerConfig>,
): Promise<string> {
  return await writePrivateJson(dir, { mcpServers })
}

export async function removeFlagSettings(file: string): Promise<void> {
  await rm(file, { force: true })
}

/**
 * Removes the files a host run left behind, as when it ended before its processes did, but for
 * the ones in `used`, whose processes go on.
 */
export async function clearFlagSettings(
  dir: string,
  used: ReadonlySet<string> = new Set(),
): Promise<void> {
  if (used.size === 0) return rm(dir, { recursive: true, force: true })
  const names = await readdir(dir)
  const left = names.map((name) => path.join(dir, name)).filter((file) => !used.has(file))
  await Promise.all(left.map((file) => rm(file, { recursive: true, force: true })))
}
