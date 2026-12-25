// The session the agent looks at: which one of a shared project it is, its turns, and what came
// since the agent last asked.

import type { HeldGuestMessage, OutlineEntry, SessionSummary } from '@shared/agent-host'
import type { DiscussionNote, NoteAnchor } from '@shared/discussion'
import type { PageWindow, QueuedPrompt, ThreadEntry } from '@shared/thread'
import { clock, entryText, userText, writerOf } from './thread-text'
import { VisitError, type Visit } from './visit'

/** The most characters of thread text in one answer. */
const TURN_CHARS = 24_000
const NEWS_CHARS = 16_000
/** Between two looks while waiting, however often the host says that something moved. */
const LOOK_MS = 2000
const LISTED_SESSIONS = 40

/** What the agent was told of a session. */
interface Seen {
  /** The turn its latest entries are of. */
  turn: number
  status: SessionSummary['status']
  /** The entries of that turn told so far, by id, as they read. */
  entries: Map<string, string>
  /** Each note, and whether it was settled. */
  notes: Map<string, boolean>
  held: HeldGuestMessage[]
}

interface Look {
  parts: string[]
  /** Worth an answer at once: somebody wrote, or the session's agent came to a stop. */
  urgent: boolean
  seen: Seen
}

const STATUS: Record<SessionSummary['status'], string> = {
  starting: 'starting',
  auth_required: 'waiting for the owner to sign in',
  ready: 'idle',
  running: 'working on a turn',
  awaiting_permission: 'waiting for the owner to allow something',
  failed: 'stopped with a problem',
  closed: 'closed, read only',
}
export const statusText = (summary: SessionSummary): string => STATUS[summary.status]

const isBusy = (status: SessionSummary['status']): boolean =>
  status === 'running' || status === 'starting'

/** The folder the session works in, which its files' paths are relative to. */
export function folderOf({ projectPath, worktree }: SessionSummary): string {
  return worktree ? (worktree.cwd ?? worktree.path) : projectPath
}

/** Entries that may still change, which are told once they are done. */
function isUnfinished(entry: ThreadEntry): boolean {
  if (entry.kind === 'agent' || entry.kind === 'thought') return entry.streaming
  if (entry.kind === 'compaction') return entry.status === 'in_progress'
  if (entry.kind !== 'tool' || entry.permission) return false
  return entry.status === 'pending' || entry.status === 'in_progress'
}

export function anchorText(anchor: NoteAnchor): string {
  const quote = anchor.quote.replace(/^/gm, '  > ')
  if (anchor.kind === 'reply') return `  on a reply (entry ${anchor.entryId}):\n${quote}`
  const [first, last] = anchor.lines ?? []
  const lines =
    first === undefined ? '' : first === last ? `, line ${first}` : `, lines ${first}-${last}`
  return `  on ${anchor.path}${lines}:\n${quote}`
}

export function noteText(
  { id, guest, text, anchor, settled, at }: DiscussionNote,
  self: string,
): string {
  const who =
    guest === null
      ? 'the owner'
      : guest.id === self
        ? 'you'
        : `${guest.name} (a guest${guest.agent ? "'s agent" : ''})`
  const head = `- ${who} at ${clock(at)}${settled ? ', settled' : ''} (note ${id}):`
  return [head, ...(anchor ? [anchorText(anchor)] : []), text.replace(/^/gm, '  ')].join('\n')
}

export class SharedSession {
  private chosen: string | null = null
  private readonly seen = new Map<string, Seen>()

  constructor(private readonly visit: Visit) {}

  async list(signal: AbortSignal): Promise<SessionSummary[]> {
    const all = await this.visit.request('sessions.list', {}, signal)
    return all.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** The session the tools are about, or `wanted` from now on. */
  async current(signal: AbortSignal, wanted?: string): Promise<SessionSummary> {
    const all = await this.list(signal)
    const find = (id: string): SessionSummary | undefined => all.find((item) => item.id === id)
    if (wanted !== undefined) {
      const found = find(wanted)
      if (!found) throw new VisitError(`No session "${wanted}" is shared with you.\n${listed(all)}`)
      this.chosen = found.id
      return found
    }
    const kept = this.chosen === null ? undefined : find(this.chosen)
    if (kept) return kept
    const own = all.filter(({ parentId }) => parentId === null)
    if (own.length === 1) return own[0]!
    if (own.length === 0) throw new VisitError('No session is in this share yet.')
    throw new VisitError(
      `This share is a project with several sessions. Call \`overview\` with the \`session\` you want to look at.\n${listed(all)}`,
    )
  }

  async turns(sessionId: string, signal: AbortSignal): Promise<OutlineEntry[]> {
    return (await this.visit.request('sessions.outline', { sessionId }, signal)).entries
  }

  /** The entries of turn `turn`, from 1; what came before the first message is of the first. */
  async entries(
    sessionId: string,
    turns: readonly OutlineEntry[],
    turn: number,
    signal: AbortSignal,
  ): Promise<ThreadEntry[]> {
    const before = turns[turn]?.pos ?? Number.MAX_SAFE_INTEGER
    let from: number | null = turn <= 1 ? 0 : turns[turn - 1]!.pos
    const entries: ThreadEntry[] = []
    while (from !== null) {
      const page: PageWindow = await this.visit.request(
        'sessions.pageWindow',
        { sessionId, before, from, alignTurn: false },
        signal,
      )
      entries.push(...page.entries)
      from = page.newer !== null && page.newer > from ? page.newer : null
    }
    return entries
  }

  /** Turns `from` to `to` as text, as many as fit, and where to go on. */
  async read(
    sessionId: string,
    range: { from?: number; to?: number; skip: number },
    self: string,
    signal: AbortSignal,
  ): Promise<{ text: string; more: string }> {
    const turns = await this.turns(sessionId, signal)
    const count = Math.max(turns.length, 1)
    const from = range.from ?? range.to ?? count
    if (from > count) throw new VisitError(`The session has only ${count} turns so far.`)
    const to = Math.min(range.to ?? from, count)
    if (to < from) throw new VisitError('`to` comes before `from`.')
    const parts: string[] = []
    let room = TURN_CHARS
    for (let turn = from; turn <= to; turn++) {
      const texts = (await this.entries(sessionId, turns, turn, signal))
        .map((entry) => entryText(entry, { self }))
        .filter(Boolean)
      parts.push(`## Turn ${turn} of ${count}`)
      const skip = turn === from ? range.skip : 0
      for (let at = skip; at < texts.length; at++) {
        room -= texts[at]!.length
        if (room < 0 && at > skip) {
          return { text: parts.join('\n\n'), more: goOn(turn, to, at) }
        }
        parts.push(texts[at]!)
      }
      if (room < 0 && turn < to) return { text: parts.join('\n\n'), more: goOn(turn + 1, to, 0) }
    }
    return { text: parts.join('\n\n'), more: '' }
  }

  /** Counts what is there now as told, unless the agent already follows the session. */
  async follow(summary: SessionSummary, self: string, signal: AbortSignal): Promise<void> {
    if (this.seen.has(summary.id)) return
    this.seen.set(summary.id, (await this.look(summary.id, null, self, signal)).seen)
  }

  /** Remembers a suggestion just written, to tell later what became of it. */
  async wrote(sessionId: string, signal: AbortSignal): Promise<void> {
    const held = await this.visit.request('guests.held', undefined, signal)
    const seen = this.seen.get(sessionId)
    if (!seen) return
    const known = new Set(seen.held.map(({ id }) => id))
    seen.held.push(...held.filter((item) => item.sessionId === sessionId && !known.has(item.id)))
  }

  /** What came since the last time, waiting up to `waitMs` for something worth telling. */
  async news(
    sessionId: string,
    waitMs: number,
    self: string,
    signal: AbortSignal,
  ): Promise<string> {
    const until = Date.now() + waitMs
    let moved: boolean
    let wake = (): void => {}
    const stop = this.visit.onEvent((event) => {
      const mine =
        event === null ||
        event.type === 'guests.held' ||
        (event.type === 'session.summary' && event.summary.id === sessionId) ||
        (event.type === 'session.removed' && event.sessionId === sessionId) ||
        (event.type === 'discussion.note' && event.note.sessionId === sessionId)
      if (!mine) return
      moved = true
      wake()
    })
    try {
      for (;;) {
        moved = false
        const before = this.seen.get(sessionId) ?? null
        const { parts, urgent, seen } = await this.look(sessionId, before, self, signal)
        if (urgent || Date.now() >= until) {
          this.seen.set(sessionId, seen)
          return parts.join('\n\n')
        }
        await pause(Math.min(LOOK_MS, until - Date.now()), signal)
        const left = until - Date.now()
        if (!moved && left > 0) {
          const woken = new Promise<void>((resolve) => (wake = resolve))
          await Promise.race([woken, pause(left, signal)])
        }
        signal.throwIfAborted()
      }
    } finally {
      stop()
    }
  }

  /** The session against what the agent was told of it; with nothing told, all of it is known. */
  private async look(
    sessionId: string,
    before: Seen | null,
    self: string,
    signal: AbortSignal,
  ): Promise<Look> {
    const [all, turns, notes, held] = await Promise.all([
      this.list(signal),
      this.turns(sessionId, signal),
      this.visit.request('discussion.list', { sessionId }, signal),
      this.visit.request('guests.held', undefined, signal),
    ])
    const summary = all.find(({ id }) => id === sessionId)
    if (!summary) throw new VisitError('This session is no longer in the share.')
    const { status } = summary
    const last = Math.max(turns.length, 1)
    const seen: Seen = {
      turn: last,
      status,
      entries: new Map(),
      notes: new Map(notes.map(({ id, settled }) => [id, settled])),
      held: held.filter((message) => message.sessionId === sessionId),
    }
    const parts: string[] = []
    const fresh: ThreadEntry[] = []
    let room = NEWS_CHARS
    let left: number | null = null
    // An edit of an earlier message may have cut turns away.
    for (let turn = Math.min(before?.turn ?? last, last); turn <= last; turn++) {
      for (const entry of await this.entries(sessionId, turns, turn, signal)) {
        if (isUnfinished(entry)) continue
        const text = entryText(entry, { self })
        if (turn === last) seen.entries.set(entry.id, text)
        if (!before || text === '' || before.entries.get(entry.id) === text) continue
        fresh.push(entry)
        if (entry.kind === 'user' && writerOf(entry, self) === 'you') continue
        room -= text.length
        if (room < 0) left ??= turn
        else parts.push(before.entries.has(entry.id) ? `(changed) ${text}` : text)
      }
    }
    if (!before) return { parts, urgent: false, seen }
    if (left !== null) parts.push(`(More came than fits here: read_turns with from ${left}.)`)
    if (parts.length > 0) parts.unshift('## In the session')

    const said = notes.filter(({ id, guest }) => !before.notes.has(id) && guest?.id !== self)
    const settled = notes.filter(
      ({ id, guest, settled }) => settled && before.notes.get(id) === false && guest?.id === self,
    )
    if (said.length > 0) {
      parts.push('## In the discussion', ...said.map((note) => noteText(note, self)))
    }
    for (const { id } of settled) parts.push(`- Your note ${id} was settled.`)

    const gone = before.held.filter(({ id }) => !held.some((message) => message.id === id))
    if (gone.length > 0) {
      const queue = (await this.visit.request('sessions.snapshot', { sessionId }, signal)).session
        .queue
      parts.push('## Your suggestions')
      for (const { text } of gone) parts.push(outcome(text, fresh, queue, self))
    }
    const stopped = !isBusy(status) && (parts.length > 0 || before.status !== status)
    if (before.status !== status) parts.push(`The session's agent is now ${STATUS[status]}.`)
    return { parts, urgent: said.length + settled.length + gone.length > 0 || stopped, seen }
  }
}

function goOn(from: number, to: number, skip: number): string {
  const rest = [
    `from ${from}`,
    ...(to > from ? [`to ${to}`] : []),
    ...(skip ? [`skip ${skip}`] : []),
  ]
  return `There is more: call read_turns with ${rest.join(', ')}.`
}

/** What became of a suggestion that waits no more. */
function outcome(
  text: string,
  fresh: readonly ThreadEntry[],
  queue: readonly QueuedPrompt[],
  self: string,
): string {
  const start = `"${text.replace(/\s+/g, ' ').slice(0, 80)}"`
  const same = (content: QueuedPrompt['content']): boolean =>
    userText(content).trim() === text.trim()
  const sent = fresh.some(
    (entry) => entry.kind === 'user' && writerOf(entry, self) === 'you' && same(entry.content),
  )
  if (sent) return `- The owner sent this one on, and the session's agent has it: ${start}`
  const queued = queue.some(({ channel, content }) => channel?.chatId === self && same(content))
  return queued
    ? `- The owner sent this one on; it waits for the running turn to end: ${start}`
    : `- This one waits no more and was not sent on: ${start}`
}

export function listed(sessions: readonly SessionSummary[]): string {
  const own = sessions.filter(({ parentId }) => parentId === null)
  const rows = own
    .slice(0, LISTED_SESSIONS)
    .map(
      (item) =>
        `- ${item.id}: ${item.title ?? 'Untitled'} [${statusText(item)}, ${clock(item.updatedAt)}]`,
    )
  if (own.length > rows.length) rows.push(`... and ${own.length - rows.length} older ones`)
  return rows.join('\n')
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
