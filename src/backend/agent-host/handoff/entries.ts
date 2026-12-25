// The entries of a thread as a handoff file holds them: rebuilt field by field, by the same rules
// when they leave and when they come in. What asks, approves, schedules or starts something, and
// what names a place, a device, an account or another session of the owner's computer, is no part
// of the conversation and has no way in.

import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { HANDOFF_LIMITS } from '@shared/handoff'
import { hideSecrets, isSecretFile } from '@shared/share-secrets'
import {
  isThreadEntry,
  type Attachment,
  type ContentRef,
  type DiffHunk,
  type ThreadEntry,
  type ToolContent,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import { settled } from '../threads/model'
import { HandoffError } from './errors'
import { isSafePath } from './tree-paths'

type Json = Record<string, unknown>

/** What differs between the way out and the way in. */
interface Way {
  text(value: string): string
  /** A file's path in a tool call. */
  path(value: string): string
  link(uri: string, name: string): ContentRef
  /** Bytes kept beside the thread: `null` when they do not go or did not come along. */
  bytes(source: { blob?: string; data?: string; mimeType: string; text: boolean }): string | null
  at(value: number): number
}

const PICTURES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const TOOL_KINDS = new Set<string>([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
])
const TOOL_ENDS = new Set<string>(['completed', 'failed', 'cancelled'])
const STOP_REASONS = new Set<string>([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
])

function bad(what: string): never {
  throw new HandoffError('damaged', `entry: ${what}`)
}

function object(value: unknown, what: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad(what)
  return value as Json
}

function list(value: unknown, what: string, most = 10_000): unknown[] {
  if (!Array.isArray(value) || value.length > most) return bad(what)
  return value
}

function string(value: unknown, what: string): string {
  return typeof value === 'string' ? value : bad(what)
}

/** A whole number from 0. */
function count(value: unknown, what: string): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : bad(what)
}

function oneOf<T extends string>(value: unknown, all: ReadonlySet<string>, what: string): T {
  return typeof value === 'string' && all.has(value) ? (value as T) : bad(what)
}

const flag = (o: Json, key: string): Json => (o[key] === true ? { [key]: true } : {})

/**
 * The entry as it may go or come, without its id; null for a kind that stays behind. Throws for
 * one that is no entry.
 */
function rebuilt(o: Json, way: Way): Json | null {
  const text = (key: string): string => way.text(string(o[key], key))
  const optional = (key: string): Json => (o[key] === undefined ? {} : { [key]: text(key) })
  const at = typeof o.at === 'number' ? { at: way.at(o.at) } : {}
  switch (o.kind) {
    case 'user':
      return {
        kind: 'user',
        content: list(o.content, 'content').map((item) => userContent(item, way)),
        ...at,
        ...flag(o, 'steered'),
        ...flag(o, 'approval'),
        ...flag(o, 'kettu'),
      }
    case 'session_message':
      return {
        kind: 'session_message',
        senderId: null,
        content: list(o.content, 'content').map((item) => userContent(item, way)),
      }
    case 'agent':
      return {
        kind: 'agent',
        markdown: text('markdown'),
        attachments: list(o.attachments, 'attachments').map((ref) => contentRef(ref, way)),
        streaming: false,
        ...at,
      }
    case 'thought':
      return {
        kind: 'thought',
        markdown: text('markdown'),
        streaming: false,
        ...(typeof o.durationMs === 'number'
          ? { durationMs: Math.max(0, finite(o.durationMs)) }
          : {}),
      }
    case 'tool':
      return tool(o, way)
    case 'plan':
      return {
        kind: 'plan',
        items: list(o.items, 'items').map((value) => {
          const item = object(value, 'item')
          return {
            content: way.text(string(item.content, 'item')),
            priority: oneOf(item.priority, new Set(['high', 'medium', 'low']), 'priority'),
            status: oneOf(item.status, new Set(['pending', 'in_progress', 'completed']), 'status'),
          }
        }),
      }
    case 'notice':
      return {
        kind: 'notice',
        severity: oneOf(o.severity, new Set(['info', 'warning', 'error']), 'severity'),
        title: text('title'),
        ...optional('description'),
      }
    case 'compaction':
      return {
        kind: 'compaction',
        status: oneOf(o.status, TOOL_ENDS, 'status'),
        summary: text('summary'),
      }
    case 'turn_end':
      return {
        kind: 'turn_end',
        stopReason: oneOf(o.stopReason, STOP_REASONS, 'stopReason'),
        durationMs: Math.max(0, finite(o.durationMs)),
      }
    case 'git':
      return gitEntry(o, way)
    default:
      return null
  }
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : bad('number')
}

function gitEntry(o: Json, way: Way): Json | null {
  switch (o.event) {
    case 'commit':
      return {
        kind: 'git',
        event: 'commit',
        commits: list(o.commits, 'commits').map((value) => {
          const commit = object(value, 'commit')
          const oid = string(commit.oid, 'oid')
          if (!/^[0-9a-f]{4,64}$/.test(oid)) bad('oid')
          return { oid, subject: way.text(string(commit.subject, 'subject')) }
        }),
        more: count(o.more, 'more'),
      }
    case 'branch':
      return { kind: 'git', event: 'branch', branch: way.text(string(o.branch, 'branch')) }
    default:
      // A push and a pull request are of the owner's remote, which the file does not name.
      return null
  }
}

function userContent(value: unknown, way: Way): UserContent {
  const item = object(value, 'content')
  if (item.type === 'text') return { type: 'text', text: way.text(string(item.text, 'text')) }
  if (item.type === 'ref') return { type: 'ref', ref: contentRef(item.ref, way) }
  return bad('content')
}

function contentRef(value: unknown, way: Way): ContentRef {
  const ref = object(value, 'ref')
  const gone = (label: string): ContentRef => ({ kind: 'unsupported', label: way.text(label) })
  switch (ref.kind) {
    case 'image': {
      const mimeType = string(ref.mimeType, 'mimeType')
      const kept = PICTURES.has(mimeType)
        ? way.bytes({
            ...(typeof ref.blob === 'string' ? { blob: ref.blob } : {}),
            ...(typeof ref.data === 'string' ? { data: ref.data } : {}),
            mimeType,
            text: false,
          })
        : null
      return kept === null ? gone(mimeType.slice(0, 100)) : { kind: 'image', mimeType, blob: kept }
    }
    case 'link':
      return way.link(string(ref.uri, 'uri'), way.text(string(ref.name, 'name')))
    case 'attachment':
      return attachmentRef(object(ref.attachment, 'attachment'), way)
    case 'unsupported':
      return gone(string(ref.label, 'label'))
    case 'audio':
    case 'video':
      return gone(typeof ref.name === 'string' ? ref.name : String(ref.mimeType).slice(0, 100))
    case 'terminal':
    case 'page':
    case 'device':
    case 'plugin':
      return gone(string(ref.name, 'name'))
    default:
      return bad('ref')
  }
}

function attachmentRef(o: Json, way: Way): ContentRef {
  const type = oneOf<Attachment['type']>(
    o.type,
    new Set(['image', 'file', 'folder', 'text']),
    'type',
  )
  const name = way.text(string(o.name, 'name'))
  const mimeType = o.mimeType === null ? null : string(o.mimeType, 'mimeType').slice(0, 200)
  const wanted =
    typeof o.blob === 'string' &&
    !isSecretFile(name) &&
    (type === 'text' || (type === 'image' && PICTURES.has(mimeType ?? '')))
  const blob = wanted
    ? way.bytes({
        blob: o.blob as string,
        mimeType: mimeType ?? 'text/plain',
        text: type === 'text',
      })
    : null
  const thumb =
    typeof o.thumb === 'string' &&
    o.thumb.length < 200_000 &&
    /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(o.thumb)
      ? o.thumb
      : null
  return {
    kind: 'attachment',
    attachment: {
      id: string(o.id, 'id').slice(0, 200),
      type,
      name,
      uri: null,
      mimeType,
      size: o.size === null ? null : count(o.size, 'size'),
      sent:
        o.sent === null
          ? null
          : oneOf(o.sent, new Set(['image', 'embedded', 'linked', 'inline']), 'sent'),
      thumb: type === 'image' ? thumb : null,
      blob,
    },
  }
}

function toolContent(value: unknown, way: Way): ToolContent {
  const item = object(value, 'tool content')
  const text = (from: Json, key: string): string => way.text(string(from[key], key))
  if (item.type === 'markdown') return { type: 'markdown', markdown: text(item, 'markdown') }
  if (item.type === 'ref') return { type: 'ref', ref: contentRef(item.ref, way) }
  if (item.type !== 'diff') return bad('tool content')
  const numbers = (from: Json, keys: readonly string[]): Json =>
    Object.fromEntries(
      keys.filter((key) => from[key] !== undefined).map((key) => [key, count(from[key], key)]),
    )
  const diff: Json = {
    type: 'diff',
    path: way.path(string(item.path, 'path')),
    oldText: item.oldText === null ? null : text(item, 'oldText'),
    newText: text(item, 'newText'),
    ...numbers(item, ['oldStart', 'newStart', 'oldLineCount', 'newLineCount']),
    ...flag(item, 'atStart'),
    ...flag(item, 'atEnd'),
  }
  if (item.hunks !== undefined) {
    diff.hunks = list(item.hunks, 'hunks').map((value) => {
      const hunk = object(value, 'hunk')
      return {
        oldStart: count(hunk.oldStart, 'oldStart'),
        newStart: count(hunk.newStart, 'newStart'),
        oldText: text(hunk, 'oldText'),
        newText: text(hunk, 'newText'),
        ...flag(hunk, 'atStart'),
        ...flag(hunk, 'atEnd'),
      } as DiffHunk
    })
  }
  return diff as unknown as ToolContent
}

function tool(o: Json, way: Way): Json {
  const optional = (key: string): Json =>
    typeof o[key] === 'string' ? { [key]: way.text(o[key]) } : {}
  return {
    kind: 'tool',
    title: way.text(string(o.title, 'title')),
    toolKind: TOOL_KINDS.has(o.toolKind as string) ? o.toolKind : 'other',
    status: oneOf(o.status, TOOL_ENDS, 'status'),
    content: list(o.content, 'content').map((item) => toolContent(item, way)),
    locations: list(o.locations, 'locations').map((value) => {
      const at = object(value, 'location')
      return {
        path: way.path(string(at.path, 'path')),
        ...(typeof at.line === 'number' ? { line: count(at.line, 'line') } : {}),
      }
    }),
    permission: null,
    permissionResult: answer(o.permissionResult, way),
    ...optional('rawInput'),
    ...optional('description'),
    ...optional('label'),
    ...optional('question'),
  }
}

/** What a question got, to read; never as a rule that would hold from then on. */
function answer(value: unknown, way: Way): ToolEntry['permissionResult'] {
  if (value === null || value === undefined) return null
  if (value === 'cancelled' || value === 'withdrawn') return value
  const o = object(value, 'answer')
  const kind = string(o.kind, 'answer')
  return {
    optionId: 'handoff',
    kind: kind.startsWith('allow') ? 'allow_once' : 'reject_once',
    ...(typeof o.name === 'string' ? { name: way.text(o.name) } : {}),
    ...(typeof o.note === 'string' ? { note: way.text(o.note) } : {}),
    ...(o.questions === undefined
      ? {}
      : {
          questions: list(o.questions, 'questions').map((value) => {
            const question = object(value, 'question')
            return {
              question: way.text(string(question.question, 'question')),
              answered: question.answered === true,
              ...(typeof question.answer === 'string' ? { answer: way.text(question.answer) } : {}),
            }
          }),
        }),
  }
}

/** A path within the project; `~` stands for the owner's home folder, not for a file's name. */
function isProjectPath(value: string): boolean {
  return !/^~(?:\/|$)/.test(value) && isSafePath(value, true)
}

/** Bytes that go beside the thread, in the order the entries name them. */
export interface OutgoingBytes {
  blob?: string
  data?: string
  mimeType: string
  text: boolean
}

/** Takes entries out: secrets hidden, paths told from the project's folder on. */
export class OutgoingEntries {
  hidden = 0
  readonly bytes: OutgoingBytes[] = []
  private readonly byBlob = new Map<string, string>()
  private readonly roots: [RegExp, string][]

  constructor(
    private readonly options: {
      secrets: readonly string[]
      /** The folders the session worked in, each told as the project's own. */
      folders: readonly string[]
      home: string
    },
  ) {
    const pattern = (folder: string): string => {
      const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // Windows' separators come single, doubled in JSON, and as slashes in addresses.
      return escaped.replace(/\\\\|\//g, String.raw`(?:\\\\|\\|/)`)
    }
    const places = [...new Set(options.folders)]
      .filter((folder) => folder.length > 1)
      .sort((a, b) => b.length - a.length)
    const file = String.raw`(?:file://(?=/)|file:///(?=[A-Za-z]:))?`
    const after = String.raw`(?![\w.-])`
    this.roots = [
      ...places.flatMap((folder): [RegExp, string][] => [
        [new RegExp(String.raw`${file}${pattern(folder)}(?:\\\\|\\|/)(?=[\w.@~[(-])`, 'gi'), ''],
        [new RegExp(`${file}${pattern(folder)}${after}`, 'gi'), '.'],
      ]),
      ...(options.home.length > 1
        ? [[new RegExp(`${file}${pattern(options.home)}${after}`, 'gi'), '~'] as [RegExp, string]]
        : []),
    ]
  }

  text(value: string): string {
    const { text, hidden } = hideSecrets(value, this.options.secrets)
    this.hidden += hidden
    return this.placeless(text)
  }

  private placeless(value: string): string {
    let out = value
    for (const [root, by] of this.roots) out = out.replace(root, by)
    return out
  }

  /** The entry as the file holds it; null for one that stays behind. */
  entry(entry: ThreadEntry): Json | null {
    const way: Way = {
      text: (value) => this.text(value),
      path: (value) => this.placeless(value).replaceAll('\\', '/'),
      link: (uri, name) => this.link(uri, name),
      bytes: (source) => this.keep(source),
      at: (value) => value,
    }
    return rebuilt(settled(entry) as unknown as Json, way)
  }

  private link(uri: string, name: string): ContentRef {
    if (/^https?:\/\//i.test(uri)) return { kind: 'link', uri: this.text(uri), name }
    if (/^file:/i.test(uri)) {
      let file: string
      try {
        file = this.placeless(fileURLToPath(uri)).replaceAll('\\', '/')
      } catch {
        return { kind: 'unsupported', label: name }
      }
      if (isProjectPath(file)) return { kind: 'link', uri: `project:${file}`, name }
    }
    return { kind: 'unsupported', label: name }
  }

  private keep(source: OutgoingBytes): string | null {
    if (source.blob !== undefined) {
      const known = this.byBlob.get(source.blob)
      if (known) return known
    } else if (source.data === undefined) return null
    if (this.bytes.length >= HANDOFF_LIMITS.pictures) return null
    const name = `b${this.bytes.length}`
    this.bytes.push(source)
    if (source.blob !== undefined) this.byBlob.set(source.blob, name)
    return name
  }
}

/** Brings entries in, each given a new id in the order they come. */
export class IncomingEntries {
  private counter = 0
  private readonly way: Way

  constructor(options: {
    /** The folder the session goes on in, or null with no code and no project of it. */
    folder: string | null
    /** The hashes the bytes were kept under here, by their place in the file. */
    blobs: readonly (string | null)[]
    now: number
  }) {
    const { folder, blobs, now } = options
    const here = (value: string): string =>
      folder !== null && isProjectPath(value) ? path.join(folder, ...value.split('/')) : value
    this.way = {
      text: (value) => value,
      path: here,
      link: (uri, name) => {
        if (/^https?:\/\//i.test(uri) && URL.canParse(uri)) return { kind: 'link', uri, name }
        const file = /^project:([\s\S]+)$/.exec(uri)?.[1]
        return file !== undefined && isProjectPath(file) && folder !== null
          ? { kind: 'link', uri: pathToFileURL(here(file)).href, name }
          : { kind: 'unsupported', label: name }
      },
      bytes: ({ blob }) => {
        const at = /^b(\d{1,6})$/.exec(blob ?? '')?.[1]
        return at === undefined ? null : (blobs[Number(at)] ?? null)
      },
      at: (value) => Math.min(now, Math.max(0, finite(value))),
    }
  }

  nextId(): string {
    return `e:${++this.counter}`
  }

  /** Throws for anything that is no entry a file of ours would hold. */
  entry(value: unknown): ThreadEntry {
    const o = object(value, 'entry')
    const made = rebuilt(o, this.way)
    if (!made) return bad(`kind ${JSON.stringify(o.kind)?.slice(0, 40)}`)
    const entry = { ...made, id: this.nextId() }
    return isThreadEntry(entry) ? entry : bad('shape')
  }
}

/** The number of messages people sent, by which a conversation's turns are counted. */
export function turnsOf(entries: readonly { kind?: unknown }[]): number {
  return entries.filter((entry) => entry.kind === 'user').length
}
