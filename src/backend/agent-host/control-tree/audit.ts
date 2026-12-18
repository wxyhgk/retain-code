// The control tree's record on disk: who read, wrote or ran which path and how it ended, never a
// value or an input. Two files of at most `LIMIT` bytes each; the older one goes when the newer is
// full. After RetainNote's capability audit (MIT, Peng Yu Yan).

import { constants } from 'node:fs'
import { appendFile, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  CONTROL_AUDIT_LIMIT,
  CONTROL_PATH_CHARS,
  type ControlAuditKind,
  type ControlAuditRecord,
} from '@shared/control-tree'
import type { LogFn } from '../storage'

const LIMIT = 512 * 1024
const KINDS: ReadonlySet<ControlAuditKind> = new Set(['read', 'write', 'run', 'grant', 'end'])
const OUTCOMES: ReadonlySet<ControlAuditRecord['outcome']> = new Set([
  'ok',
  'unavailable',
  'denied',
  'invalid_input',
  'conflict',
  'failed',
])

function parsed(line: string): ControlAuditRecord | null {
  let value: Record<string, unknown>
  try {
    value = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null // A line cut by a crash.
  }
  const { at, kind, path, outcome, sessionId, computer, granted } = value ?? {}
  if (
    typeof at !== 'number' ||
    !KINDS.has(kind as ControlAuditKind) ||
    typeof path !== 'string' ||
    !OUTCOMES.has(outcome as ControlAuditRecord['outcome'])
  ) {
    return null
  }
  return {
    at,
    kind: kind as ControlAuditKind,
    path,
    outcome: outcome as ControlAuditRecord['outcome'],
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    ...(typeof computer === 'string' ? { computer } : {}),
    ...(granted === true ? { granted: true } : {}),
  }
}

export class ControlAudit {
  private readonly file: string
  private queue: Promise<void> = Promise.resolve()
  private failed = false

  constructor(
    userDataPath: string,
    private readonly log: LogFn,
    private readonly limit = LIMIT,
  ) {
    this.file = path.join(userDataPath, 'state', 'control-audit.jsonl')
  }

  /** Adds a record in turn; a disk that refuses it is logged once and never fails the call. */
  add(record: ControlAuditRecord): void {
    // Only the fields of a record go to disk, whatever else the object carries.
    const line: ControlAuditRecord = {
      at: record.at,
      kind: record.kind,
      path: record.path.slice(0, CONTROL_PATH_CHARS),
      outcome: record.outcome,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record.computer ? { computer: record.computer } : {}),
      ...(record.granted ? { granted: true } : {}),
    }
    this.queue = this.queue
      .then(() => this.write(`${JSON.stringify(line)}\n`))
      .catch((error: unknown) => {
        if (!this.failed) {
          this.log('warn', `Could not write the control tree's record: ${(error as Error).message}`)
        }
        this.failed = true
      })
  }

  /** The newest records before a time, newest first. */
  async list(
    options: { before?: number; limit?: number } = {},
  ): Promise<{ records: ControlAuditRecord[]; more: boolean }> {
    await this.queue
    const limit = Math.min(options.limit ?? CONTROL_AUDIT_LIMIT, CONTROL_AUDIT_LIMIT)
    const lines = [...(await this.lines(`${this.file}.1`)), ...(await this.lines(this.file))]
    const records = lines
      .flatMap((line) => parsed(line) ?? [])
      .filter((record) => options.before === undefined || record.at < options.before)
    return { records: records.slice(-limit).reverse(), more: records.length > limit }
  }

  async flush(): Promise<void> {
    await this.queue
  }

  private async write(line: string): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true })
    const size = await stat(this.file).then(
      (found) => found.size,
      () => 0,
    )
    if (size > 0 && size + line.length > this.limit) {
      await rm(`${this.file}.1`, { force: true })
      await rename(this.file, `${this.file}.1`)
    }
    await appendFile(this.file, line, {
      flag:
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      mode: 0o600,
    })
  }

  private async lines(file: string): Promise<string[]> {
    const handle = await open(file, 'r').catch(() => null)
    if (!handle) return []
    try {
      if ((await handle.stat()).size > this.limit * 2) return []
      return (await handle.readFile('utf8')).split('\n').filter(Boolean)
    } finally {
      await handle.close()
    }
  }
}
