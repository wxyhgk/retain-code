// A session's entries as text an agent reads: who said what, and each tool call in a line or two.
// Whatever is cut or left out names the entry that reads it whole.

import { isGuestAgent } from '@shared/from-channel'
import { cutText } from '@shared/whole-text'
import type { AnyToolContent, ThreadEntry, ToolEntry, UserContent } from '@shared/thread'
import { hideSecrets } from '@shared/share-secrets'
import { diffText } from './diff-text'

/** The most characters of one message, and of what one tool call put out, among others. */
const MESSAGE_CHARS = 6000
const OUTPUT_CHARS = 500
const INPUT_CHARS = 300
const THOUGHT_CHARS = 200

export interface Shown {
  /** The guest this program is, whose messages are the agent's own. */
  self: string
  /** The entry on its own, with nothing cut. */
  whole?: boolean
}

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>

/** `text` with keys and passwords in it hidden, since it goes on to another model's provider. */
const safe = (text: string): string => hideSecrets(text).text

const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${cutText(line, max)}...` : line
}

export function clock(at: number | undefined): string {
  return at === undefined ? '' : new Date(at).toISOString().slice(0, 16).replace('T', ' ') + 'Z'
}

export function userText(content: readonly UserContent[]): string {
  return content
    .map((part) => {
      if (part.type === 'text') return part.text
      const { ref } = part
      if (ref.kind === 'attachment') return `[file: ${ref.attachment.name}]`
      if ('name' in ref && ref.name) return `[${ref.kind}: ${ref.name}]`
      return `[${ref.kind}]`
    })
    .join('\n')
}

/** Who wrote a message to the session's agent. */
export function writerOf(entry: UserEntry, self: string): string {
  const { channel, from, kettu } = entry
  if (kettu) return 'the app'
  if (from) return "another session's agent"
  if (!channel) return 'the owner'
  if (channel.chatId === self) return 'you'
  const name = channel.senderLabel ?? 'someone'
  return isGuestAgent(channel) ? `${name} (a guest's agent)` : `${name} (a guest)`
}

const DONE: Record<ToolEntry['status'], string> = {
  pending: 'waiting',
  in_progress: 'running',
  completed: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
}

function outputText(item: AnyToolContent, max: number): string {
  if (item.type === 'digest') {
    return item.of === 'diff'
      ? `edited ${item.path} (+${item.added ?? '?'} -${item.removed ?? '?'})`
      : `${item.lines} lines of output, left out`
  }
  if (item.type === 'ref') return `[${item.ref.kind}]`
  if (item.type === 'diff') {
    return max === Infinity
      ? diffText(item.path, item.oldText, item.newText, item.hunks)
      : `edited ${item.path}`
  }
  const text = safe(item.markdown).trim()
  if (text.length <= max) return text
  // A failure says why at its end.
  return `${cutText(text, max / 2)}\n... ${text.length - max} characters left out ...\n${text.slice(-max / 2)}`
}

function toolText(entry: ToolEntry, { whole }: Shown): string {
  const { id, title, status, permission, question, rawInput, permissionResult } = entry
  const input = rawInput && rawInput.trim() !== title.trim() ? safe(rawInput) : ''
  const lines = [`- Tool: ${oneLine(safe(title), INPUT_CHARS)} [${DONE[status]}] (entry ${id})`]
  if (question) lines.push(`  asks: ${question}`)
  if (permission) lines.push('  waits for the owner to answer')
  if (permissionResult === 'cancelled') lines.push('  the request was not answered')
  else if (typeof permissionResult === 'object' && permissionResult) {
    const { kind, name, note } = permissionResult
    lines.push(`  answered: ${name ?? kind.replace('_', ' ')}${note ? `, "${note}"` : ''}`)
  }
  if (input) lines.push(whole ? input : `  input: ${oneLine(input, INPUT_CHARS)}`)
  for (const item of entry.content as readonly AnyToolContent[]) {
    const text = outputText(item, whole ? Infinity : OUTPUT_CHARS)
    if (text) lines.push(whole ? text : text.replace(/^/gm, '  '))
  }
  return lines.join('\n')
}

function message(text: string, id: string, { whole }: Shown): string {
  const shown = safe(text).trim()
  if (whole || shown.length <= MESSAGE_CHARS) return shown
  return `${cutText(shown, MESSAGE_CHARS)}\n... cut here; read_turns with entry "${id}" gives it whole`
}

/** One entry; empty for what says nothing by itself. */
export function entryText(entry: ThreadEntry, shown: Shown): string {
  const { id } = entry
  switch (entry.kind) {
    case 'user': {
      if (entry.approval) return ''
      const at = entry.at ? ` at ${clock(entry.at)}` : ''
      const head = `Message from ${writerOf(entry, shown.self)}${at} (entry ${id}):`
      return `${head}\n${message(userText(entry.content), id, shown)}`
    }
    case 'agent': {
      if (entry.markdown.trim() === '') return ''
      const unfinished = entry.streaming ? ', still writing' : ''
      return `The session's agent${unfinished} (entry ${id}):\n${message(entry.markdown, id, shown)}`
    }
    case 'thought': {
      const text = safe(entry.markdown)
      return shown.whole ? text : text.trim() && `- Thought: ${oneLine(text, THOUGHT_CHARS)}`
    }
    case 'tool':
      return toolText(entry, shown)
    case 'plan':
      return ['- Plan:', ...entry.items.map((item) => `  [${item.status}] ${item.content}`)].join(
        '\n',
      )
    case 'subagent':
    case 'session_started':
      return `- Started another agent, session ${entry.sessionId}`
    case 'session_message':
      return `- A message from another session's agent:\n${message(userText(entry.content), id, shown)}`
    case 'notice':
      return `- Notice: ${[entry.title, entry.description].filter(Boolean).join(': ')}`
    case 'compaction':
      return '- The conversation was summarized here to make room'
    case 'turn_end':
      return entry.stopReason === 'end_turn' ? '' : `- The turn ended: ${entry.stopReason}`
    case 'git':
      return `- Git: ${gitText(entry)}`
    default: {
      const title = 'title' in entry && typeof entry.title === 'string' ? `: ${entry.title}` : ''
      return `- ${entry.kind.replaceAll('_', ' ')}${title}`
    }
  }
}

function gitText(entry: Extract<ThreadEntry, { kind: 'git' }>): string {
  switch (entry.event) {
    case 'commit':
      return `committed ${entry.commits.map(({ subject }) => `"${subject}"`).join(', ')}`
    case 'push':
      return `pushed ${entry.count} to ${entry.upstream}`
    case 'branch':
      return `on branch ${entry.branch}`
    case 'pull_request':
      return `opened ${entry.url}`
  }
}
