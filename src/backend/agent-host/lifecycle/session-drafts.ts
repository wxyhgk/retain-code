// Each session's unsent composer text, kept beside the session index in `state/session-drafts.json`
// so that it follows the user between windows and paired devices. The last edit wins. The text is
// never logged.

import path from 'node:path'
import { SESSION_DRAFT_CHARS, type SessionDraft } from '@shared/session-drafts'
import { JsonFile, type LogFn } from '../storage'

interface DraftRecord {
  text: string
  at: number
  /** The device that wrote it, or `WINDOWS`. */
  by: string
}

export interface SessionDraftsFile {
  version: 1
  drafts: Record<string, DraftRecord>
}

/** The writer of a draft typed in one of this computer's own windows. */
export const WINDOWS = 'host'

const MAX_DRAFTS = 200
const MAX_TOTAL_CHARS = 1_000_000
const MAX_CLEARED = 500
const MAX_CLEARED_AGE_MS = 30 * 24 * 60 * 60 * 1000
const MAX_ID_CHARS = 128

function parseRecord(value: unknown): DraftRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { text, at, by } = value as Record<string, unknown>
  if (typeof text !== 'string' || text.length > SESSION_DRAFT_CHARS) return null
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return null
  if (typeof by !== 'string' || by.length === 0 || by.length > MAX_ID_CHARS) return null
  return { text, at, by }
}

export function parseSessionDraftsFile(data: Record<string, unknown>): SessionDraftsFile | string {
  const { drafts } = data
  if (typeof drafts !== 'object' || drafts === null || Array.isArray(drafts)) {
    return '"drafts" must be an object'
  }
  const kept: [string, DraftRecord][] = []
  for (const [sessionId, value] of Object.entries(drafts)) {
    const record = parseRecord(value)
    if (record && sessionId.length > 0 && sessionId.length <= MAX_ID_CHARS) {
      kept.push([sessionId, record])
    }
  }
  return { version: 1, drafts: Object.fromEntries(kept) }
}

export class SessionDraftStore {
  private readonly file: JsonFile<SessionDraftsFile>
  private readonly now: () => number
  private readonly records = new Map<string, DraftRecord>()
  /** Sessions removed before the file was read. */
  private readonly gone = new Set<string>()
  private loaded = false
  private readonly ready: Promise<void>

  constructor(userDataPath: string, log: LogFn, now: () => number = Date.now) {
    this.now = now
    this.file = new JsonFile<SessionDraftsFile>({
      file: path.join(userDataPath, 'state', 'session-drafts.json'),
      version: 1,
      migrations: {},
      parse: parseSessionDraftsFile,
      empty: () => ({ version: 1, drafts: {} }),
      log,
      compact: true,
    })
    this.ready = this.file.load().then(
      (data) => {
        for (const [id, record] of Object.entries(data.drafts)) this.records.set(id, record)
        this.loaded = true
        if (this.gone.size > 0) this.remove([...this.gone])
        this.gone.clear()
      },
      (error: unknown) => {
        // Unreadable now, not gone: nothing is written over it.
        this.file.readOnly = true
        this.loaded = true
        log('warn', `Could not read the session drafts: ${(error as Error).message}`)
      },
    )
  }

  /**
   * Every draft, the cleared ones too, so a device that still holds an old text learns it was sent.
   * Those of sessions that are gone are dropped, unless none is left: then the session index itself
   * may have failed to load.
   */
  async list(exists: (sessionId: string) => boolean): Promise<SessionDraft[]> {
    await this.ready
    const known = [...this.records].filter(([id]) => exists(id))
    if (known.length > 0) this.remove([...this.records.keys()].filter((id) => !exists(id)))
    return known.map(([sessionId, { text, at }]) => ({ sessionId, text, at }))
  }

  /**
   * Keeps `text`, last edited `ageMs` ago by its writer, unless another writer edited the draft
   * since. Answers with the draft as it is now, and whether its text changed.
   */
  async set(
    sessionId: string,
    text: string,
    ageMs: number,
    by: string,
  ): Promise<{ draft: SessionDraft; changed: boolean }> {
    await this.ready
    const held = this.records.get(sessionId)
    const next = text.trim() === '' ? '' : text
    const editedAt = Math.max(0, this.now() - ageMs)
    if (!held && next === '')
      return { draft: { sessionId, text: '', at: editedAt }, changed: false }
    if (held && held.by !== by && held.at > editedAt) {
      return { draft: { sessionId, text: held.text, at: held.at }, changed: false }
    }
    const at = held ? Math.max(editedAt, held.at + 1) : editedAt
    this.records.set(sessionId, { text: next, at, by })
    this.trim()
    this.save()
    return { draft: { sessionId, text: next, at }, changed: (held?.text ?? '') !== next }
  }

  /** Forgets the drafts of sessions that were removed. */
  remove(sessionIds: readonly string[]): void {
    if (!this.loaded) {
      for (const id of sessionIds) this.gone.add(id)
      return
    }
    let removed = false
    for (const id of sessionIds) removed = this.records.delete(id) || removed
    if (removed) this.save()
  }

  async flush(): Promise<void> {
    await this.ready
    await this.file.flush()
  }

  /** Drops the oldest drafts past the limits, and what was cleared long ago. */
  private trim(): void {
    const oldest = this.now() - MAX_CLEARED_AGE_MS
    let written = 0
    let chars = 0
    let cleared = 0
    const newestFirst = [...this.records].sort(([, a], [, b]) => b.at - a.at)
    for (const [id, { text, at }] of newestFirst) {
      const keep = text
        ? ++written <= MAX_DRAFTS && (chars += text.length) <= MAX_TOTAL_CHARS
        : ++cleared <= MAX_CLEARED && at >= oldest
      if (!keep) this.records.delete(id)
    }
  }

  private save(): void {
    this.file.save({ version: 1, drafts: Object.fromEntries(this.records) })
  }
}
