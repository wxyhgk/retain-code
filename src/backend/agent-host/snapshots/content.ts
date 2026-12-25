// What a snapshot holds of a thread: its turns, and of each the messages, the replies and, when
// asked for, the steps and the changes. Everything else stays out: thoughts, Kettu's own cards, the
// names of other people and sessions, and the discussion, which is no part of a thread.

import { diffHunkStats, compactDiffItem, structuredDiffToPatch } from '@shared/diff-hunks'
import { GUEST_CHANNEL } from '@shared/from-channel'
import { isSecretFile } from '@shared/share-secrets'
import type {
  SnapshotImage,
  SnapshotPart,
  SnapshotSender,
  SnapshotStepKind,
  SnapshotTurn,
} from '@shared/snapshot'
import {
  kettuEventFrom,
  sessionReportFrom,
  type ContentRef,
  type DiffContent,
  type ThreadEntry,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import { cutText } from '@shared/whole-text'

const PREVIEW_CHARS = 160
/** What is kept of one step's target, input and output, and of one file's changes. */
const TARGET_CHARS = 2_000
const INPUT_CHARS = 4_000
const OUTPUT_CHARS = 16_000
const PATCH_CHARS = 60_000
const PATCH_LINES = 600

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>

export interface Turn {
  id: string
  entries: ThreadEntry[]
}

/** Kettu's own records that have the shape of a message. */
const isRecord = (entry: UserEntry): boolean =>
  entry.approval === true ||
  kettuEventFrom(entry) !== undefined ||
  sessionReportFrom(entry) !== null

const startsTurn = (entry: ThreadEntry): boolean =>
  entry.kind === 'user' ? !entry.steered && !isRecord(entry) : entry.kind === 'session_message'

export function turnsOf(entries: readonly ThreadEntry[]): Turn[] {
  const turns: Turn[] = []
  for (const entry of entries) {
    if (startsTurn(entry) || turns.length === 0) turns.push({ id: entry.id, entries: [entry] })
    else turns.at(-1)!.entries.push(entry)
  }
  const plain = { tools: false, changes: false, clean: (text: string) => text }
  return turns.filter((turn) => partsOf(turn, plain).length > 0)
}

function preview(text: string): string {
  // Enough for the words after what is taken out, without reading a whole pasted file.
  const plain = text
    .slice(0, PREVIEW_CHARS * 8)
    .replace(/^\s*(?:```.*|#{1,6}\s+|>\s?|[-*+]\s+)/gm, '')
    .replace(/[*`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cutText(plain, PREVIEW_CHARS)
}

export function summaryOf({ id, entries }: Turn): SnapshotTurn {
  const [first] = entries
  const asked = first && startsTurn(first) ? messageOf(first) : null
  const reply = entries.findLast((entry) => entry.kind === 'agent' && entry.markdown.trim() !== '')
  return {
    id,
    question: asked
      ? preview(asked.markdown) || (asked.images[0]?.name ?? asked.files[0] ?? '')
      : '',
    answer: reply?.kind === 'agent' ? preview(reply.markdown) : '',
    at: first?.kind === 'user' ? (first.at ?? null) : null,
  }
}

/** A picture in the text itself, whose bytes would be megabytes of one line. */
const INLINE_PICTURE = /!\[([^\]\n]{0,200})\]\(\s*<?data:[^)]*\)/gi
const words = (markdown: string): string => markdown.replace(INLINE_PICTURE, '![$1](data:)')

function attached(refs: readonly ContentRef[]): { images: SnapshotImage[]; files: string[] } {
  const images: SnapshotImage[] = []
  const files: string[] = []
  for (const ref of refs) {
    if (ref.kind === 'image') {
      const { mimeType } = ref
      images.push(
        'blob' in ref
          ? { name: '', mimeType, hash: ref.blob }
          : { name: '', mimeType, data: ref.data },
      )
    } else if (ref.kind === 'attachment') {
      const { type, blob, name, mimeType } = ref.attachment
      if (type === 'image' && blob) {
        images.push({ name, mimeType: mimeType ?? 'image/png', hash: blob })
      } else files.push(name)
    } else if (ref.kind === 'audio' || ref.kind === 'video') {
      if (ref.name) files.push(ref.name)
    } else if (ref.kind === 'link' && ref.name) files.push(ref.name)
  }
  return { images, files }
}

function senderOf(entry: UserEntry): SnapshotSender {
  if (entry.kettu) return 'kettu'
  if (entry.channel) return entry.channel.channelKey === GUEST_CHANNEL ? 'guest' : 'you'
  return entry.from ? 'agent' : 'you'
}

type Message = Extract<SnapshotPart, { kind: 'message' }>

function messageOf(entry: ThreadEntry): Message | null {
  if (entry.kind !== 'user' && entry.kind !== 'session_message') return null
  if (entry.kind === 'user' && isRecord(entry)) return null
  const content: readonly UserContent[] = entry.content
  const markdown = words(
    content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .filter((text) => text.trim() !== '')
      .join('\n\n'),
  )
  const more = attached(content.flatMap((part) => (part.type === 'ref' ? [part.ref] : [])))
  if (markdown === '' && more.images.length + more.files.length === 0) return null
  return {
    kind: 'message',
    from: entry.kind === 'user' ? senderOf(entry) : 'agent',
    at: entry.kind === 'user' ? (entry.at ?? null) : null,
    markdown,
    ...more,
  }
}

const STEP_KINDS: Partial<Record<ToolEntry['toolKind'], SnapshotStepKind>> = {
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
  execute: 'run',
}

/** The text inside when the whole of it is one fenced block, as most tools send their output. */
function unfenced(text: string): string {
  const match = /^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(text)
  return match && !match[2]!.includes(`\n${match[1]!}`) ? match[2]! : text
}

/** The beginning and the end of a long text, which say more than its beginning alone. */
function ends(text: string, most: number): { text: string; cut: boolean } {
  if (text.length <= most) return { text, cut: false }
  const tail = Math.floor(most / 4)
  return { text: `${cutText(text, most - tail)}\n\n${text.slice(-tail)}`, cut: true }
}

const isJson = (text: string): boolean => /^\s*[{[]/.test(text)

/** Takes secrets and places out, always before a cut, which could leave half a secret nobody knows. */
export type Clean = (text: string) => string

function stepOf(entry: ToolEntry, clean: Clean): SnapshotPart {
  const place = entry.locations[0]?.path
  const step = STEP_KINDS[entry.toolKind] ?? 'other'
  const command =
    step === 'run' && entry.rawInput && !isJson(entry.rawInput) ? entry.rawInput : null
  const secret = entry.locations.some((location) => isSecretFile(location.path))
  const said = entry.content
    .flatMap((item) => (item.type === 'markdown' ? [unfenced(item.markdown)] : []))
    .join('\n\n')
    .trim()
  const output = secret ? { text: '', cut: said !== '' } : ends(clean(said), OUTPUT_CHARS)
  return {
    kind: 'step',
    step,
    target: cutText(
      clean(command ?? (step === 'other' ? entry.title : (place ?? entry.title))),
      TARGET_CHARS,
    ),
    state:
      entry.status === 'completed'
        ? 'done'
        : entry.status === 'failed'
          ? 'failed'
          : entry.status === 'cancelled'
            ? 'stopped'
            : 'running',
    input: command || step !== 'other' ? '' : cutText(clean(entry.rawInput ?? ''), INPUT_CHARS),
    output: output.text,
    cut: output.cut,
  }
}

const marked = (mark: string, text: string): string =>
  text
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => mark + line)
    .join('\n')

/** The changed lines with those around them, as a unified diff without its header. */
function patchOf(diff: DiffContent): { patch: string; added: number; removed: number } {
  const { oldText, newText } = diff
  if (!diff.hunks?.length) {
    const lines = (text: string): number => (text === '' ? 0 : marked('', text).split('\n').length)
    if (!oldText) return { patch: marked('+', newText), added: lines(newText), removed: 0 }
    if (newText === '') return { patch: marked('-', oldText), added: 0, removed: lines(oldText) }
  }
  const hunks = compactDiffItem(diff, { threshold: 0, maxRatio: Infinity })
  const patch = structuredDiffToPatch(hunks)
  const stats = diffHunkStats(hunks)
  if (!patch || !stats) {
    if (oldText === newText) return { patch: '', added: 0, removed: 0 }
    const [before, after] = [marked('-', oldText ?? ''), marked('+', newText)]
    return {
      patch: `${before}\n${after}`,
      added: after.split('\n').length,
      removed: before.split('\n').length,
    }
  }
  return {
    patch: patch.split('\n').slice(3).join('\n').trimEnd(),
    added: stats.additions,
    removed: stats.deletions,
  }
}

/** The files the turn's finished steps changed, in the order it first changed them. */
function changesOf(entries: readonly ThreadEntry[], clean: Clean): SnapshotPart[] {
  const files = new Map<string, { diffs: DiffContent[]; deleted: boolean }>()
  for (const entry of entries) {
    if (entry.kind !== 'tool' || entry.status !== 'completed' || entry.undone) continue
    const deleted = entry.toolKind === 'delete'
    for (const item of entry.content) {
      if (item.type !== 'diff') continue
      const file = files.get(item.path) ?? { diffs: [], deleted }
      file.diffs.push(item)
      file.deleted = deleted
      files.set(item.path, file)
    }
  }
  return [...files].flatMap(([path, { diffs, deleted }]): SnapshotPart[] => {
    const all = diffs.map(patchOf).filter(({ patch }) => patch !== '')
    if (all.length === 0) return []
    const secret = isSecretFile(path)
    const patch = secret ? '' : clean(all.map((one) => one.patch).join('\n@@\n'))
    const lines = patch.split('\n')
    const kept = cutText(lines.slice(0, PATCH_LINES).join('\n'), PATCH_CHARS)
    return [
      {
        kind: 'change',
        path,
        added: all.reduce((sum, { added }) => sum + added, 0),
        removed: all.reduce((sum, { removed }) => sum + removed, 0),
        deleted,
        patch: kept,
        left: secret ? 'secret' : kept.length < patch.length ? 'long' : null,
      },
    ]
  })
}

export function partsOf(
  { entries }: Turn,
  { tools, changes, clean }: { tools: boolean; changes: boolean; clean: Clean },
): SnapshotPart[] {
  const parts: SnapshotPart[] = []
  for (const entry of entries) {
    switch (entry.kind) {
      case 'user':
      case 'session_message': {
        const message = messageOf(entry)
        if (message) parts.push(message)
        break
      }
      case 'agent': {
        const more = attached(entry.attachments)
        if (entry.markdown.trim() !== '' || more.images.length + more.files.length > 0) {
          parts.push({ kind: 'reply', markdown: words(entry.markdown), ...more })
        }
        break
      }
      case 'decision':
        if (entry.fallbackMarkdown.trim() !== '') {
          const markdown = words(entry.fallbackMarkdown)
          parts.push({ kind: 'reply', markdown, images: [], files: [] })
        }
        break
      case 'tool': {
        const { permissionResult: result } = entry
        if (result && typeof result === 'object' && result.questions?.length) {
          const answers = result.questions.map(({ question, answer }) => ({
            question,
            answer: answer ?? null,
          }))
          parts.push({ kind: 'answers', answers })
        } else if (tools) parts.push(stepOf(entry, clean))
        break
      }
    }
  }
  if (changes) parts.push(...changesOf(entries, clean))
  return parts
}
