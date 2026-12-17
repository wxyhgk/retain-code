// The roots of the control tree the user switched off, kept in the host's data folder.

import path from 'node:path'
import { CONTROL_ROOTS, type ControlRoot } from '@shared/control-tree'
import { JsonFile, type LogFn } from '../storage'

export interface ControlTreeFile {
  version: 1
  off: ControlRoot[]
}

const empty = (): ControlTreeFile => ({ version: 1, off: [] })

export function parseControlTreeFile(data: unknown): ControlTreeFile {
  const off = (data as { off?: unknown } | null)?.off
  return Array.isArray(off)
    ? { version: 1, off: CONTROL_ROOTS.filter((root) => off.includes(root)) }
    : empty()
}

export function controlTreeFile(userDataPath: string, log: LogFn): JsonFile<ControlTreeFile> {
  return new JsonFile<ControlTreeFile>({
    file: path.join(userDataPath, 'state', 'control-tree.json'),
    version: 1,
    migrations: {},
    parse: parseControlTreeFile,
    empty,
    debounceMs: 100,
    log,
  })
}
