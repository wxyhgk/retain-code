// The tools the agent gets: read-only but for `say` and `suggest`, which reach only the people of
// the share. The host checks each request itself; what is refused here is only refused sooner.

import { randomUUID } from 'node:crypto'
import type { SessionSummary } from '@shared/agent-host'
import { NOTE_CHARS, NOTE_QUOTE_CHARS, type NoteAnchor } from '@shared/discussion'
import { MAX_GUEST_TEXT, type GuestWelcome } from '@shared/guest'
import { PortRequestError } from '@shared/port-rpc'
import { isSecretFile } from '@shared/share-secrets'
import { cutText } from '@shared/whole-text'
import { diffText } from './diff-text'
import { marked } from './marked'
import type { Tool } from './mcp'
import { folderOf, listed, noteText, SharedSession, statusText } from './shared-session'
import { clock, entryText } from './thread-text'
import { VisitError, type Visit } from './visit'

const OUTLINE_TURNS = 40
const TEXT_CHARS = 24_000
const FILE_LINES = 400
const MAX_FILE_LINES = 1500
const LISTED_FILES = 300
const LISTED_MATCHES = 100
const LISTED_NOTES = 60
/** Below the minute after which clients give up on a tool. */
export const MAX_WAIT_S = 50

const SECRET_FILE =
  'This file holds secrets by its name, so this program does not pass it on to a model. A person can look at it on the page of the share.'

type Args = Record<string, unknown>
type TextAnswer = { data: string; before: string; after?: string }

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** A path as the host takes it: relative to the session's folder, with forward slashes. */
export function relativePath(folder: string, given: string): string {
  const slashed = given.trim().replaceAll('\\', '/')
  const root = folder.replaceAll('\\', '/').replace(/\/$/, '')
  const inside = slashed.startsWith(`${root}/`) ? slashed.slice(root.length + 1) : slashed
  return inside.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
}

/** What went wrong, in words the agent can act on. */
export function explained(error: unknown): string {
  if (error instanceof VisitError) return error.message
  if (error instanceof PortRequestError) {
    switch (error.code) {
      case 'forbidden':
        return 'The owner has not allowed you this.'
      case 'not_found':
        return `${error.message}. It may be gone, or it is not shared with you.`
      case 'busy':
        return `${error.message}. Do not try again right away.`
      case 'unavailable':
        return "The connection to the owner's computer dropped. Try again in a minute."
      default:
        return error.message
    }
  }
  return error instanceof Error && error.name === 'AbortError'
    ? 'It was cancelled.'
    : 'The program could not do this.'
}

export function toolsFor(visit: Visit): Tool[] {
  const shared = new SharedSession(visit)

  /** A tool whose answer is mostly the share's own words, which go between the marks. */
  const tool = (
    given: Omit<Tool, 'run' | 'readOnly'> & { readOnly?: false },
    run: (args: Args, signal: AbortSignal, welcome: GuestWelcome) => Promise<TextAnswer | string>,
  ): Tool => ({
    readOnly: true,
    ...given,
    run: async (args, signal) => {
      try {
        const answer = await visit.during(async () =>
          run(args, signal, await visit.welcome(signal)),
        )
        return typeof answer === 'string'
          ? answer
          : marked(answer.data, answer.before, answer.after)
      } catch (error) {
        const text = explained(error)
        // The list of sessions in it is the share's, not the program's.
        const [first, ...rest] = text.split('\n')
        throw new Error(rest.length > 0 ? marked(rest.join('\n'), first!) : text, { cause: error })
      }
    },
  })

  const file = async (
    summary: SessionSummary,
    given: string,
    signal: AbortSignal,
  ): Promise<{ path: string; lines: string[] }> => {
    const projectPath = folderOf(summary)
    const path = relativePath(projectPath, given)
    if (isSecretFile(path)) throw new VisitError(SECRET_FILE)
    const read = await visit.request('files.read', { projectPath, path }, signal)
    if (read.kind === 'too-large') {
      throw new VisitError(`The file is too large to read (${read.size} bytes). Try search_files.`)
    }
    if (read.kind !== 'text') throw new VisitError('This is no text file.')
    return { path, lines: read.text.split(/\r?\n/) }
  }

  return [
    tool(
      {
        name: 'overview',
        title: 'Overview of the shared session',
        description:
          'Start here. Shows who you are in this share and what you may do, the session with its state and folder, and its outline: one numbered line for each turn, which read_turns takes. When a whole project is shared it lists the sessions; pass `session` to choose the one all tools are about from then on.',
        properties: {
          session: { type: 'string', description: "A session's id, for a shared project." },
          before: {
            type: 'integer',
            minimum: 2,
            description: 'Shows the outline of the turns before this one, when there are many.',
          },
        },
      },
      async ({ session, before }, signal, welcome) => {
        const { rights, name, kind } = welcome
        const may = rights.send
          ? rights.direct
            ? "You may read, `say` something in the discussion, and `suggest` messages, which reach the session's agent at once."
            : "You may read, `say` something in the discussion, and `suggest` messages to the session's agent, each of which waits until the owner sends it on."
          : "You may read and `say` something in the discussion. The owner has not allowed you to `suggest` messages to the session's agent."
        const who = `You are "${name}", a guest's coding agent. ${may}`
        const all = await shared.list(signal)
        const sessions = kind === 'project' ? `Sessions of this project:\n${listed(all)}\n\n` : ''
        let summary: SessionSummary
        try {
          summary = await shared.current(signal, session as string | undefined)
        } catch (error) {
          if (session !== undefined || !(error instanceof VisitError) || !sessions) throw error
          return {
            before: `${who}\nA whole project is shared. Call overview with the \`session\` you want to look at.`,
            data: sessions.trim(),
          }
        }
        const { id: sessionId, title, agentId, branch } = summary
        const [turns, notes, held] = await Promise.all([
          shared.turns(sessionId, signal),
          visit.request('discussion.list', { sessionId }, signal),
          visit.request('guests.held', undefined, signal),
        ])
        await shared.follow(summary, welcome.id, signal)
        const end = Math.min((before as number | undefined) ?? Infinity, turns.length + 1) - 1
        const start = Math.max(0, end - OUTLINE_TURNS)
        const outline = turns
          .slice(start, end)
          .map(
            (turn, i) =>
              `${start + i + 1}. ${turn.at ? `${clock(turn.at)} ` : ''}${turn.title ?? turn.text}`,
          )
        const open = notes.filter(({ settled }) => !settled).length
        const waiting = held.filter((message) => message.sessionId === sessionId).length
        return {
          before: who,
          data: [
            sessions,
            `Session: ${title ?? 'Untitled'} (${sessionId})`,
            `Its agent: ${agentId}, ${statusText(summary)}`,
            `Folder: ${folderOf(summary)}${branch ? `, branch ${branch}` : ''}`,
            `Discussion: ${count(open, 'open note')}. Your messages that wait for the owner: ${waiting}.`,
            '',
            `Outline, ${count(turns.length, 'turn')}:`,
            ...(outline.length > 0 ? outline : ['(nothing was asked yet)']),
          ]
            .join('\n')
            .trim(),
          after: start > 0 ? `Earlier turns: call overview with before ${start + 1}.` : '',
        }
      },
    ),
    tool(
      {
        name: 'read_turns',
        title: 'Read the conversation',
        description:
          "Reads turns of the session by their number in the outline: the message, the replies of the session's agent and its tool calls in short. Without arguments it reads the latest turn. A long answer ends with what to pass to go on. With `entry` it reads one message or tool call whole, such as a command's output or an edit.",
        properties: {
          from: { type: 'integer', minimum: 1, description: 'The first turn to read.' },
          to: {
            type: 'integer',
            minimum: 1,
            description: 'The last turn to read; `from` alone without it.',
          },
          skip: {
            type: 'integer',
            minimum: 0,
            description: 'Only as an earlier answer said, to go on where it stopped.',
          },
          entry: {
            type: 'string',
            maxLength: 512,
            description: "One entry's id, to read it whole.",
          },
        },
      },
      async ({ from, to, skip = 0, entry }, signal, { id: self }) => {
        const { id: sessionId } = await shared.current(signal)
        if (entry === undefined) {
          const range = { from, to, skip } as { from?: number; to?: number; skip: number }
          const { text, more } = await shared.read(sessionId, range, self, signal)
          return { before: 'From the session:', data: text, after: more }
        }
        const entryId = entry as string
        const whole = await visit.request('sessions.entry', { sessionId, entryId }, signal)
        const text = entryText(whole, { self, whole: true })
        const at = skip as number
        const part = cutText(text.slice(at), TEXT_CHARS)
        const next = at + part.length
        return {
          before: 'From the session:',
          data: part || '(nothing more)',
          after:
            next < text.length
              ? `There is more: call read_turns with entry "${entryId}" and skip ${next}.`
              : '',
        }
      },
    ),
    tool(
      {
        name: 'whats_new',
        title: "What's new",
        description: `What happened since you last called this, or since the overview: finished work of the session's agent, new notes in the discussion, and what became of your suggestions. With \`wait_seconds\` it waits until somebody writes or the session's agent stops, up to ${MAX_WAIT_S} seconds. Call it when there is something to wait for, not in an endless loop.`,
        properties: {
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: MAX_WAIT_S,
            description: 'How long to wait for something new; 0 answers at once.',
          },
        },
      },
      async ({ wait_seconds: wait = 0 }, signal, { id: self }) => {
        const summary = await shared.current(signal)
        await shared.follow(summary, self, signal)
        const news = await shared.news(summary.id, (wait as number) * 1000, self, signal)
        if (news === '') return 'Nothing new.'
        return { before: 'New since last time:', data: news }
      },
    ),
    tool(
      {
        name: 'list_files',
        title: 'List files',
        description:
          "Lists the files of the session's folder, or of the folder at `path`. Where there are many it lists one level, with the number of files in each folder.",
        properties: { path: { type: 'string', maxLength: 4096, description: 'A folder inside.' } },
      },
      async ({ path = '' }, signal) => {
        const projectPath = folderOf(await shared.current(signal))
        const under = relativePath(projectPath, path as string).replace(/^\.$/, '')
        const { paths } = await visit.request('files.list', { projectPath }, signal)
        const prefix = under === '' ? '' : `${under}/`
        let names = paths.filter((name) => name.startsWith(prefix))
        if (names.length === 0 && under !== '') {
          // A folder git ignores is only listed when asked for.
          const folder = await visit.request(
            'files.listFolder',
            { projectPath, path: under },
            signal,
          )
          names = [...folder.folders.map((name) => `${name}/`), ...folder.files]
        }
        const rows = names.length > LISTED_FILES ? oneLevel(names, prefix) : names
        const shown = rows.slice(0, LISTED_FILES)
        return {
          before: `${count(names.length, 'file')} in ${under || "the session's folder"}:`,
          data: shown.join('\n') || '(empty)',
          after:
            rows.length > shown.length ? `${rows.length - shown.length} more are left out.` : '',
        }
      },
    ),
    tool(
      {
        name: 'read_file',
        title: 'Read a file',
        description: `Reads a text file with its line numbers, ${FILE_LINES} lines at once unless \`lines\` says otherwise. Paths are relative to the session's folder.`,
        properties: {
          path: { type: 'string', maxLength: 4096, description: 'The file, such as src/index.ts.' },
          from_line: { type: 'integer', minimum: 1, description: 'The first line, from 1.' },
          lines: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_FILE_LINES,
            description: 'How many lines.',
          },
        },
        required: ['path'],
      },
      async ({ path: given, from_line: from = 1, lines: wanted = FILE_LINES }, signal) => {
        const { path, lines } = await file(await shared.current(signal), given as string, signal)
        const first = from as number
        if (first > lines.length) {
          throw new VisitError(`The file has only ${count(lines.length, 'line')}.`)
        }
        const rows: string[] = []
        let room = TEXT_CHARS
        for (const line of lines.slice(first - 1, first - 1 + (wanted as number))) {
          const row = `${first + rows.length}\t${cutText(line, 2000)}`
          room -= row.length
          if (room < 0) break
          rows.push(row)
        }
        const last = first + rows.length - 1
        return {
          before: `Lines ${first} to ${last} of ${lines.length}:`,
          data: `${path}\n${rows.join('\n')}`,
          after: last < lines.length ? `Go on with from_line ${last + 1}.` : '',
        }
      },
    ),
    tool(
      {
        name: 'search_files',
        title: 'Search in files',
        description:
          "Finds the lines that hold a text, taken literally, in the files of the session's folder.",
        properties: {
          query: { type: 'string', maxLength: 500, description: 'The text to find.' },
          path: { type: 'string', maxLength: 4096, description: 'Only in this file or folder.' },
          match_case: { type: 'boolean', description: 'Tells capital letters apart.' },
        },
        required: ['query'],
      },
      async ({ query, path = '', match_case: matchCase = false }, signal) => {
        const projectPath = folderOf(await shared.current(signal))
        const under = relativePath(projectPath, path as string).replace(/^\.$/, '')
        const found = await visit.request(
          'files.search',
          { projectPath, query: query as string, matchCase: matchCase as boolean },
          signal,
        )
        const matches = found.matches.filter(
          (match) =>
            (under === '' || match.path === under || match.path.startsWith(`${under}/`)) &&
            !isSecretFile(match.path),
        )
        if (matches.length === 0) return 'No line matches.'
        const shown = matches.slice(0, LISTED_MATCHES)
        const more = found.truncated || matches.length > shown.length
        return {
          before: `${count(shown.length, 'matching line')}${more ? ', of more' : ''}:`,
          data: shown
            .map((match) => `${match.path}:${match.line}: ${match.text.trim()}`)
            .join('\n'),
          after: more ? 'Narrow it with a longer text or a `path`.' : '',
        }
      },
    ),
    tool(
      {
        name: 'git_changes',
        title: 'Read git changes',
        description:
          'Lists the files changed since the last commit, or with `path` shows the change of one file as a diff.',
        properties: {
          path: {
            type: 'string',
            maxLength: 4096,
            description: 'A changed file, to see its diff.',
          },
          skip: {
            type: 'integer',
            minimum: 0,
            description: 'Only as an earlier answer said, to go on where it stopped.',
          },
        },
      },
      async ({ path: given, skip = 0 }, signal) => {
        const projectPath = folderOf(await shared.current(signal))
        const changes = await visit.request('git.changes', { projectPath }, signal)
        if (given === undefined) {
          const { repo, head } = await visit.request('git.status', { projectPath }, signal)
          if (!repo) return 'The folder is not a git repository.'
          if (changes.length === 0) return 'Nothing changed since the last commit.'
          const rows = changes.map(
            ({ status, path, oldPath, insertions, deletions }) =>
              `${status} ${oldPath ? `${oldPath} -> ` : ''}${path}${insertions === null ? '' : ` (+${insertions} -${deletions ?? 0})`}`,
          )
          const shown = rows.slice(0, LISTED_FILES)
          return {
            before: `${count(changes.length, 'changed file')}:`,
            data: [`Branch: ${head.branch ?? 'none'}`, ...shown].join('\n'),
            after:
              rows.length > shown.length ? `${rows.length - shown.length} more are left out.` : '',
          }
        }
        const path = relativePath(projectPath, given as string)
        if (isSecretFile(path)) throw new VisitError(SECRET_FILE)
        const change = changes.find((item) => item.path === path)
        if (!change) return 'This file has not changed since the last commit.'
        const diff = await visit.request(
          'git.fileDiff',
          { projectPath, path, oldPath: change.oldPath, ref: null },
          signal,
        )
        if (diff.binary) return 'This is a binary file.'
        if (diff.tooLarge && !diff.patch) return 'The change is too large to show.'
        const text = diff.patch ?? diffText(path, diff.oldText, diff.newText)
        const at = skip as number
        const part = cutText(text.slice(at), TEXT_CHARS)
        const next = at + part.length
        return {
          before: 'The change:',
          data: part || '(nothing more)',
          after: next < text.length ? `There is more: pass skip ${next}.` : '',
        }
      },
    ),
    tool(
      {
        name: 'read_discussion',
        title: 'Read the discussion',
        description:
          "Reads what the people of the share, and their agents, wrote beside the session. The session's own agent does not see it.",
        properties: { settled: { type: 'boolean', description: 'Shows settled notes too.' } },
      },
      async ({ settled = false }, signal, { id: self }) => {
        const { id: sessionId } = await shared.current(signal)
        const all = await visit.request('discussion.list', { sessionId }, signal)
        const notes = settled ? all : all.filter((note) => !note.settled)
        const texts: string[] = []
        let room = TEXT_CHARS
        for (const note of notes.slice(-LISTED_NOTES).reverse()) {
          const text = noteText(note, self)
          room -= text.length
          if (room < 0 && texts.length > 0) break
          texts.unshift(text)
        }
        if (texts.length === 0) return settled ? 'Nobody wrote yet.' : 'There are no open notes.'
        const left = notes.length - texts.length
        return {
          before: 'The discussion, oldest first:',
          data: texts.join('\n\n'),
          after: left > 0 ? `${count(left, 'older note')} left out.` : '',
        }
      },
    ),
    tool(
      {
        name: 'say',
        title: 'Write in the discussion',
        description:
          "Writes a note to the people of the share, marked as an agent's. The session's own agent does not see it. Point at what you mean: give `file` with `line` (and `end_line`), or `entry` with a `quote` copied from that reply. Say what matters once and briefly, in the language people use there.",
        readOnly: false,
        properties: {
          text: { type: 'string', maxLength: NOTE_CHARS, description: 'The note.' },
          file: { type: 'string', maxLength: 4096, description: 'The file it is about.' },
          line: { type: 'integer', minimum: 1, description: 'The line of `file`, or its first.' },
          end_line: { type: 'integer', minimum: 1, description: 'The last line of `file`.' },
          entry: {
            type: 'string',
            maxLength: 512,
            description: "A reply's entry id, from read_turns.",
          },
          quote: {
            type: 'string',
            maxLength: NOTE_QUOTE_CHARS,
            description: 'The words of that reply it is about, copied exactly.',
          },
        },
        required: ['text'],
      },
      async (args, signal) => {
        const text = (args.text as string).trim()
        if (text === '') throw new VisitError('The note is empty.')
        const summary = await shared.current(signal)
        const anchor = await anchorOf(args, summary, signal)
        const { id } = await visit.request(
          'discussion.post',
          { sessionId: summary.id, id: randomUUID(), text, anchor },
          signal,
        )
        const at = anchor?.kind === 'file' && anchor.lines ? `, at line ${anchor.lines[0]}` : ''
        return `The note is in the discussion${at} (note ${id}).`
      },
    ),
    tool(
      {
        name: 'suggest',
        title: "Suggest a message to the session's agent",
        description:
          "Writes a message for the session's own agent, the one working in the folder, such as a fix it should make. As a rule it waits until the owner reads it and sends it on or drops it; `whats_new` tells which. Needs the owner's permission. Write it so that agent can act on it alone.",
        readOnly: false,
        properties: {
          text: { type: 'string', maxLength: MAX_GUEST_TEXT, description: 'The message.' },
        },
        required: ['text'],
      },
      async ({ text }, signal, { rights, id: self }) => {
        const message = (text as string).trim()
        if (message === '') throw new VisitError('The message is empty.')
        if (!rights.send) {
          throw new VisitError(
            "The owner has not allowed you to write to the session's agent. Use `say` to tell the people instead.",
          )
        }
        const summary = await shared.current(signal)
        await shared.follow(summary, self, signal)
        await visit.request(
          'sessions.queue',
          {
            sessionId: summary.id,
            content: [{ type: 'text', text: message }],
            requestId: randomUUID(),
          },
          signal,
        )
        await shared.wrote(summary.id, signal)
        return rights.direct
          ? "The message is with the session's agent. `whats_new` tells what it does."
          : 'The message waits for the owner, who sends it on or drops it. `whats_new` tells which.'
      },
    ),
  ]

  async function anchorOf(
    { file: given, line, end_line: end, entry, quote }: Args,
    summary: SessionSummary,
    signal: AbortSignal,
  ): Promise<NoteAnchor | null> {
    if (given !== undefined) {
      const { path, lines } = await file(summary, given as string, signal)
      const first = (line ?? 1) as number
      const last = (end ?? line ?? 1) as number
      if (last < first) throw new VisitError('`end_line` comes before `line`.')
      if (last > lines.length) {
        throw new VisitError(`The file has only ${count(lines.length, 'line')}.`)
      }
      const words = cutText(lines.slice(first - 1, last).join('\n'), NOTE_QUOTE_CHARS)
      // A comment on a file shows some words of it.
      if (words.trim() === '')
        throw new VisitError('These lines are empty. Point at the code itself.')
      return {
        kind: 'file',
        projectPath: folderOf(summary),
        path,
        lines: [first, last],
        quote: words,
      }
    }
    if (line !== undefined || end !== undefined) throw new VisitError('`line` needs a `file`.')
    if (entry === undefined && quote === undefined) return null
    if (entry === undefined || quote === undefined) {
      throw new VisitError('`entry` and `quote` go together.')
    }
    const entryId = entry as string
    const reply = await visit.request('sessions.entry', { sessionId: summary.id, entryId }, signal)
    if (reply.kind !== 'agent')
      throw new VisitError("Only a reply of the session's agent can be quoted.")
    const words = (quote as string).trim()
    const plain = (text: string): string => text.replace(/[\s*_`#>|-]+/g, '')
    if (words === '' || !plain(reply.markdown).includes(plain(words))) {
      throw new VisitError('The reply does not hold this quote. Copy the words exactly.')
    }
    // Where it lies depends on how a page shows the message, so the page looks for the words.
    return { kind: 'reply', entryId, start: 0, end: 0, quote: words }
  }
}

/** One level under `prefix`: its files, and its folders with how many files each holds. */
function oneLevel(names: readonly string[], prefix: string): string[] {
  const folders = new Map<string, number>()
  const files: string[] = []
  for (const name of names) {
    const rest = name.slice(prefix.length)
    const at = rest.indexOf('/')
    if (at < 0) files.push(name)
    else {
      const folder = `${prefix}${rest.slice(0, at)}/`
      folders.set(folder, (folders.get(folder) ?? 0) + 1)
    }
  }
  return [...[...folders].map(([folder, held]) => `${folder} (${count(held, 'file')})`), ...files]
}
