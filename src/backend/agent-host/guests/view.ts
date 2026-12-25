// What a guest sees of a session, made field by field from the thread. Whatever is not picked here
// never leaves the host, so a kind of entry or a field added later is not a guest's by accident.

import { diffLinesMyers, hunksOfDiff, hunkTextToLines, type DiffLineOp } from '@shared/diff-hunks'
import type {
  GuestAuthor,
  GuestChange,
  GuestDiff,
  GuestEntry,
  GuestOption,
  GuestStatus,
} from '@shared/guest'
import { GUEST_CHANNEL } from '@shared/from-channel'
import type {
  DiffContent,
  FromChannel,
  Patch,
  PendingPermission,
  QueuedPrompt,
  SessionStatus,
  ThreadEntry,
  ToolEntry,
  UserContent,
} from '@shared/thread'
import { cutText } from '@shared/whole-text'
import { ALLOW_PERMISSIONS_TURN } from '../codex/approvals'

const INPUT_CHARS = 4_000
const OUTPUT_CHARS = 8_000
const DIFF_CHARS = 12_000
const TITLE_CHARS = 500
/** Unchanged lines shown around a changed one. */
const CONTEXT_LINES = 3

export function statusOf(status: SessionStatus): GuestStatus {
  if (status === 'running') return 'working'
  if (status === 'awaiting_permission') return 'asking'
  return status === 'failed' || status === 'auth_required' ? 'failed' : 'idle'
}

function authorOf(from: {
  channel?: FromChannel
  from?: unknown
  kettu?: true
  approval?: true
}): GuestAuthor {
  const { channel } = from
  if (channel) {
    return channel.channelKey === GUEST_CHANNEL
      ? { kind: 'guest', name: channel.senderLabel ?? '' }
      : { kind: 'other' }
  }
  return from.from || from.kettu ? { kind: 'other' } : { kind: 'owner' }
}

const textOf = (content: readonly UserContent[]): string =>
  content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')

export function queuedView(item: QueuedPrompt): { by: GuestAuthor; text: string } {
  return { by: authorOf(item), text: cutText(textOf(item.content), TITLE_CHARS) }
}

/**
 * The answers a guest may give: to allow or refuse this once. What an agent asks of its user, such
 * as a question, a form or a plan to approve, and what would hold for longer is the owner's.
 */
export function guestOptions(permission: PendingPermission, entry: ToolEntry): GuestOption[] {
  const { questions, elicitation, plan, options } = permission
  if (questions || elicitation || plan || entry.question !== undefined) return []
  if (entry.planVersion !== undefined || entry.toolKind === 'switch_mode') return []
  return options.flatMap(({ id, name, kind }) =>
    (kind === 'allow_once' && id !== ALLOW_PERMISSIONS_TURN) || kind === 'reject_once'
      ? [{ id, name: cutText(name, TITLE_CHARS), allows: kind === 'allow_once' }]
      : [],
  )
}

/** The changed lines of one part of a file, each with its sign, and a few around them. */
function changedLines(oldText: string, newText: string, atEnd: boolean): DiffLineOp[] {
  const lines = (text: string): string[] => (text === '' ? [] : hunkTextToLines(text, atEnd))
  const before = lines(oldText)
  const after = lines(newText)
  return (
    diffLinesMyers(before, after) ?? [
      ...before.map((line) => ({ type: 'delete' as const, line })),
      ...after.map((line) => ({ type: 'insert' as const, line })),
    ]
  )
}

const SIGNS = { equal: ' ', delete: '-', insert: '+' } as const

function diffView(diff: DiffContent): GuestDiff {
  const parts = hunksOfDiff(diff) ?? [
    { oldText: diff.oldText ?? '', newText: diff.newText, atEnd: false },
  ]
  let added = 0
  let removed = 0
  const shown: string[] = []
  for (const { oldText, newText, atEnd } of parts) {
    const ops = changedLines(oldText, newText, atEnd === true)
    const near = new Set<number>()
    ops.forEach(({ type }, index) => {
      if (type === 'equal') return
      if (type === 'insert') added++
      else removed++
      for (let at = index - CONTEXT_LINES; at <= index + CONTEXT_LINES; at++) near.add(at)
    })
    let last = -1
    ops.forEach(({ type, line }, index) => {
      if (!near.has(index)) return
      if (shown.length > 0 && last !== index - 1) shown.push('')
      last = index
      shown.push(`${SIGNS[type]}${line}`)
    })
  }
  const lines = shown.join('\n')
  const fits = lines !== '' && lines.length <= DIFF_CHARS
  return { path: diff.path, added, removed, ...(fits ? { lines } : {}) }
}

function toolView(entry: ToolEntry): GuestEntry {
  const { permission, permissionResult: result, rawInput } = entry
  const output = entry.content
    .flatMap((part) => (part.type === 'markdown' ? [part.markdown] : []))
    .join('\n')
  const diffs = entry.content.flatMap((part) => (part.type === 'diff' ? [diffView(part)] : []))
  return {
    kind: 'tool',
    id: entry.id,
    title: cutText(entry.title, TITLE_CHARS),
    toolKind: entry.toolKind,
    status: entry.status,
    ...(rawInput ? { input: cutText(rawInput, INPUT_CHARS) } : {}),
    ...(output ? { output: cutText(output, OUTPUT_CHARS) } : {}),
    ...(diffs.length > 0 ? { diffs } : {}),
    ...(permission
      ? {
          request: { requestId: permission.requestId, options: guestOptions(permission, entry) },
        }
      : {}),
    ...(typeof result === 'object' && result !== null
      ? { answer: { kind: result.kind, ...(result.device ? { by: result.device.name } : {}) } }
      : result
        ? { answer: { kind: 'cancelled' as const } }
        : {}),
  }
}

/** The entry as a guest sees it; null for one that is not theirs to see. */
export function entryView(entry: ThreadEntry): GuestEntry | null {
  switch (entry.kind) {
    case 'user': {
      // What Kettu wrote to the agent, and the answer a card already shows, are no messages.
      if (entry.approval || entry.kettu) return null
      return {
        kind: 'user',
        id: entry.id,
        by: authorOf(entry),
        text: textOf(entry.content),
        attachments: entry.content.filter((part) => part.type === 'ref').length,
        ...(entry.at !== undefined ? { at: entry.at } : {}),
      }
    }
    case 'agent':
      return {
        kind: 'agent',
        id: entry.id,
        markdown: entry.markdown,
        streaming: entry.streaming,
      }
    case 'tool':
      return toolView(entry)
    case 'plan':
      return {
        kind: 'plan',
        id: entry.id,
        items: entry.items.map(({ content, status }) => ({
          text: content,
          done: status === 'completed',
        })),
      }
    case 'notice':
      return {
        kind: 'notice',
        id: entry.id,
        severity: entry.severity,
        title: entry.title,
        ...(entry.description ? { description: entry.description } : {}),
      }
    default:
      return null
  }
}

/**
 * What a batch of the thread's patches changes for a guest. `now` gives an entry as it is after the
 * batch, so an entry that changed in several ways is sent once, whole; only a reply that merely
 * grew is sent as the text it grew by. `state` tells whether what surrounds the thread changed.
 */
export function changesOf(
  patches: readonly Patch[],
  now: (id: string) => ThreadEntry | undefined,
): { changes: GuestChange[]; state: boolean } {
  const whole = new Set<string>()
  let state = false
  for (const patch of patches) {
    if (patch.op === 'entry.add') whole.add(patch.entry.id)
    else if (patch.op === 'entry.update' || patch.op === 'entry.appendOutput') whole.add(patch.id)
  }
  const changes: GuestChange[] = []
  const put = new Set<string>()
  const putNow = (id: string): void => {
    if (put.has(id)) return
    put.add(id)
    const entry = now(id)
    const view = entry && entryView(entry)
    if (view) changes.push({ op: 'put', entry: view })
  }
  for (const patch of patches) {
    switch (patch.op) {
      case 'entry.add':
        putNow(patch.entry.id)
        break
      case 'entry.update':
      case 'entry.appendOutput':
        putNow(patch.id)
        break
      case 'entry.appendText':
        if (whole.has(patch.id)) putNow(patch.id)
        // Thoughts grow the same way, and stay with the owner.
        else if (now(patch.id)?.kind === 'agent') {
          changes.push({ op: 'text', id: patch.id, text: patch.text })
        }
        break
      case 'thread.reset':
        changes.push({ op: 'reset' })
        put.clear()
        break
      case 'thread.truncate':
        changes.push({ op: 'cut', id: patch.id })
        break
      case 'session.update':
        state = true
        break
    }
  }
  return { changes, state }
}
