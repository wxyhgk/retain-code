// The folders new worktrees go into.

import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { folderName, pathKey } from '../../../common/node/paths'

/** The folder beside the project, and the one in the home folder for when that is read-only. */
export function defaultWorktreeRoots(
  projectPath: string,
  homeDir: string,
  platform: Platform,
): { beside: string; fallback: string } {
  const p = platform === 'win32' ? path.win32 : path.posix
  const name = folderName(projectPath, platform)
  const hash = createHash('sha256').update(pathKey(projectPath, platform)).digest('hex').slice(0, 8)
  return {
    beside: p.join(p.dirname(projectPath), `${name}-worktrees`),
    fallback: p.join(homeDir, '.kettu', 'worktrees', `${name}-${hash}`),
  }
}
