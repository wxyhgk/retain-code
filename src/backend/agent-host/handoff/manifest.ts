// What a handoff file says about itself, read field by field.

import { isAgentId } from '@shared/agents'
import { NOTE_CHARS, NOTE_QUOTE_CHARS } from '@shared/discussion'
import { HANDOFF_LIMITS, type HandoffLeftOut, type HandoffLeftReason } from '@shared/handoff'
import type { AgentId } from '@shared/thread'
import { codeManifest, type CodeManifest } from './code-types'
import { HandoffError } from './errors'
import { isSafePath } from './tree-paths'

/** What someone said beside the session, and what of it, by the entry's place or the file's path. */
export interface HandoffNote {
  by: string
  text: string
  at: number
  settled: boolean
  about:
    | { kind: 'reply'; entry: number; start: number; end: number; quote: string }
    | { kind: 'file'; path: string; lines: [number, number] | null; quote: string }
    | null
}

export interface HandoffManifest {
  title: string
  /** The project's folder name, for a new folder of its code; '' when it would not do as one. */
  project: string
  from: string
  agentId: AgentId
  madeAt: number
  turns: number
  entries: number
  /** The bytes the entries name `b0`, `b1` and so on, one after another in their section. */
  pictures: { bytes: number; mimeType: string }[]
  notes: HandoffNote[]
  code: CodeManifest | null
  leftOut: HandoffLeftOut[]
}

const LEFT_REASONS: readonly HandoffLeftReason[] = [
  'secret',
  'ignored',
  'name',
  'link',
  'repository',
  'size',
]
export const LEFT_OUT_SHOWN = 200

function bad(what: string): never {
  throw new HandoffError('damaged', `manifest: ${what}`)
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad(what)
  return value as Record<string, unknown>
}

/** A line of text to show: no control characters, which could rewrite what stands around it. */
function line(value: unknown, most: number, what: string): string {
  if (typeof value !== 'string' || value.length > most) return bad(what)
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim()
}

function words(value: unknown, most: number, what: string): string {
  return typeof value === 'string' && value.length <= most ? value : bad(what)
}

function count(value: unknown, most: number, what: string): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= most
    ? (value as number)
    : bad(what)
}

function list(value: unknown, most: number, what: string): unknown[] {
  return Array.isArray(value) && value.length <= most ? value : bad(what)
}

function note(value: unknown): HandoffNote {
  const o = object(value, 'note')
  const about = o.about === null ? null : object(o.about, 'note')
  const quote = about && words(about.quote, NOTE_QUOTE_CHARS, 'quote')
  return {
    by: line(o.by, HANDOFF_LIMITS.name, 'note'),
    text: words(o.text, NOTE_CHARS, 'note'),
    at: count(o.at, Number.MAX_SAFE_INTEGER, 'note'),
    settled: o.settled === true,
    about:
      about?.kind === 'reply'
        ? {
            kind: 'reply',
            entry: count(about.entry, HANDOFF_LIMITS.entries, 'note'),
            start: count(about.start, HANDOFF_LIMITS.entry, 'note'),
            end: count(about.end, HANDOFF_LIMITS.entry, 'note'),
            quote: quote!,
          }
        : about?.kind === 'file'
          ? {
              kind: 'file',
              path: words(about.path, 4096, 'note'),
              lines:
                about.lines === null
                  ? null
                  : ((list(about.lines, 2, 'note').length === 2
                      ? (about.lines as unknown[])
                      : bad('note')
                    ).map((item) => count(item, 1e9, 'note')) as [number, number]),
              quote: quote!,
            }
          : null,
  }
}

/** A name one new folder can have on every system. */
export function folderName(value: unknown): string {
  return typeof value === 'string' && !value.includes('/') && isSafePath(value, true) ? value : ''
}

export function parseManifest(text: string): HandoffManifest {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return bad('json')
  }
  const o = object(value, 'shape')
  if (!isAgentId(o.agentId)) return bad('agent')
  const pictures = list(o.pictures, HANDOFF_LIMITS.pictures, 'pictures').map((item) => {
    const picture = object(item, 'picture')
    return {
      bytes: count(picture.bytes, HANDOFF_LIMITS.picture, 'picture'),
      mimeType: line(picture.mimeType, 200, 'picture'),
    }
  })
  return {
    title: line(o.title, HANDOFF_LIMITS.title, 'title'),
    project: folderName(o.project),
    from: line(o.from, HANDOFF_LIMITS.name, 'from'),
    agentId: o.agentId,
    madeAt: count(o.madeAt, 8.64e15, 'madeAt'),
    turns: count(o.turns, HANDOFF_LIMITS.entries, 'turns'),
    entries: count(o.entries, HANDOFF_LIMITS.entries, 'entries'),
    pictures,
    notes: list(o.notes, HANDOFF_LIMITS.notes, 'notes').map(note),
    code: codeManifest(o.code),
    leftOut: list(o.leftOut, LEFT_OUT_SHOWN, 'leftOut').map((item) => {
      const left = object(item, 'leftOut')
      if (!LEFT_REASONS.includes(left.reason as HandoffLeftReason)) return bad('leftOut')
      return {
        path: line(left.path, 4096, 'leftOut'),
        reason: left.reason as HandoffLeftReason,
      }
    }),
  }
}
