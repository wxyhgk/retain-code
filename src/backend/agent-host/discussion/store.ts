// The notes of each discussion, kept in `state/discussions.json` until their session is deleted.
// Their text is never logged.

import path from 'node:path'
import {
  MAX_NOTES,
  NOTE_CHARS,
  NOTE_QUOTE_CHARS,
  type DiscussionNote,
  type NoteAnchor,
} from '@shared/discussion'
import { JsonFile, type LogFn } from '../storage'

export interface DiscussionsFile {
  version: 1
  notes: DiscussionNote[]
}

const MAX_ID_CHARS = 256
const MAX_PATH_CHARS = 4096
/** Over all sessions; the notes of the sessions quiet for longest go first. */
const MAX_TOTAL = 5000

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0

function parseAnchor(value: unknown): NoteAnchor | null {
  if (typeof value !== 'object' || value === null) return null
  const {
    kind,
    quote,
    projectPath,
    path: file,
    lines,
    entryId,
    start,
    end,
  } = value as Record<string, unknown>
  if (!isText(quote, NOTE_QUOTE_CHARS)) return null
  if (kind === 'reply') {
    if (!isText(entryId, MAX_ID_CHARS) || !isCount(start) || !isCount(end)) return null
    return { kind, entryId, start, end, quote }
  }
  if (kind !== 'file' || !isText(projectPath, MAX_PATH_CHARS)) return null
  if (!isText(file, MAX_PATH_CHARS)) return null
  const [first, last] = Array.isArray(lines) ? (lines as unknown[]) : []
  if (lines !== null && (!isCount(first) || !isCount(last))) return null
  return {
    kind,
    projectPath,
    path: file,
    lines: lines === null ? null : [first as number, last as number],
    quote,
  }
}

function parseNote(value: unknown): DiscussionNote | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, sessionId, guest, text, anchor, settled, at } = value as Record<string, unknown>
  if (!isText(id, MAX_ID_CHARS) || !isText(sessionId, MAX_ID_CHARS)) return null
  if (!isText(text, NOTE_CHARS) || typeof settled !== 'boolean' || !isCount(at)) return null
  const by = guest as { id?: unknown; name?: unknown; agent?: unknown } | null
  if (by !== null && (!isText(by?.id, MAX_ID_CHARS) || !isText(by.name, MAX_ID_CHARS))) return null
  // A comment whose place does not read is still what someone said.
  return {
    id,
    sessionId,
    guest: by && {
      id: by.id as string,
      name: by.name as string,
      ...(by.agent === true ? { agent: true } : {}),
    },
    text,
    anchor: parseAnchor(anchor),
    settled,
    at,
  }
}

export function parseDiscussionsFile(data: Record<string, unknown>): DiscussionsFile | string {
  if (!Array.isArray(data.notes)) return '"notes" must be a list'
  const notes = data.notes.map(parseNote).filter((note) => note !== null)
  return { version: 1, notes }
}

export class DiscussionStore {
  private readonly file: JsonFile<DiscussionsFile>
  /** Every session's notes, oldest first. */
  private readonly bySession = new Map<string, DiscussionNote[]>()
  private readonly ready: Promise<void>

  constructor(
    userDataPath: string,
    log: LogFn,
    private readonly now: () => number = Date.now,
  ) {
    this.file = new JsonFile<DiscussionsFile>({
      file: path.join(userDataPath, 'state', 'discussions.json'),
      version: 1,
      migrations: {},
      parse: parseDiscussionsFile,
      empty: () => ({ version: 1, notes: [] }),
      log,
      compact: true,
    })
    this.ready = this.file.load().then(
      ({ notes }) => {
        for (const note of notes) this.of(note.sessionId).push(note)
      },
      (error: unknown) => {
        // Unreadable now, not gone: nothing is written over it.
        this.file.readOnly = true
        log('warn', `Could not read the discussions: ${(error as Error).message}`)
      },
    )
  }

  async list(sessionId: string): Promise<DiscussionNote[]> {
    await this.ready
    return [...(this.bySession.get(sessionId) ?? [])]
  }

  /**
   * Keeps a note, and answers with it and those that went for it. One whose id is there already
   * was sent twice: it stays as it is, and `added` says so. `check` sees those before it and may
   * throw, with nothing written in between.
   */
  async add(
    note: Omit<DiscussionNote, 'at' | 'settled'>,
    check?: (before: readonly DiscussionNote[]) => void,
  ): Promise<{ note: DiscussionNote; added: boolean; dropped: DiscussionNote[] }> {
    await this.ready
    const notes = this.of(note.sessionId)
    const before = notes.find(({ id }) => id === note.id)
    if (before) return { note: before, added: false, dropped: [] }
    check?.(notes)
    // In the order they came, also after the clock was set back.
    const added: DiscussionNote = {
      ...note,
      settled: false,
      at: Math.max(this.now(), (notes.at(-1)?.at ?? 0) + 1),
    }
    notes.push(added)
    const dropped: DiscussionNote[] = []
    while (notes.length > MAX_NOTES) {
      const settled = notes.findIndex((item) => item.settled)
      dropped.push(...notes.splice(Math.max(settled, 0), 1))
    }
    this.trim(note.sessionId)
    this.save()
    return { note: added, added: true, dropped }
  }

  /** Keeps what was said beside a session elsewhere, for the session made of it here. */
  async bring(sessionId: string, notes: readonly DiscussionNote[]): Promise<void> {
    await this.ready
    if (notes.length === 0) return
    this.of(sessionId).push(...notes.slice(-MAX_NOTES).map((note) => ({ ...note, sessionId })))
    this.trim(sessionId)
    this.save()
  }

  async settle(sessionId: string, id: string, settled: boolean): Promise<DiscussionNote | null> {
    await this.ready
    const notes = this.of(sessionId)
    const at = notes.findIndex((note) => note.id === id)
    const note = notes[at]
    if (!note) return null
    const next = { ...note, settled }
    notes[at] = next
    this.save()
    return next
  }

  async remove(sessionId: string, id: string): Promise<boolean> {
    await this.ready
    const notes = this.of(sessionId)
    const at = notes.findIndex((note) => note.id === id)
    if (at < 0) return false
    notes.splice(at, 1)
    this.save()
    return true
  }

  /** Forgets the discussion of a session that was deleted. */
  async sessionRemoved(sessionId: string): Promise<void> {
    await this.ready
    const had = (this.bySession.get(sessionId)?.length ?? 0) > 0
    this.bySession.delete(sessionId)
    if (had) this.save()
  }

  async flush(): Promise<void> {
    await this.ready
    await this.file.flush()
  }

  private of(sessionId: string): DiscussionNote[] {
    const notes = this.bySession.get(sessionId) ?? []
    this.bySession.set(sessionId, notes)
    return notes
  }

  /** Drops whole discussions, those quiet for longest first, while there are too many notes. */
  private trim(current: string): void {
    let total = 0
    for (const notes of this.bySession.values()) total += notes.length
    if (total <= MAX_TOTAL) return
    const quietest = [...this.bySession]
      .filter(([id]) => id !== current)
      .sort(([, a], [, b]) => (a.at(-1)?.at ?? 0) - (b.at(-1)?.at ?? 0))
    for (const [id, notes] of quietest) {
      if (total <= MAX_TOTAL) return
      total -= notes.length
      this.bySession.delete(id)
    }
  }

  private save(): void {
    this.file.save({ version: 1, notes: [...this.bySession.values()].flat() })
  }
}
