// The requests that are RetainCode's own: the control tree, agents' timers, drafts shared between
// windows, file editors and their versions.

import { AGENT_TIMER_ID } from '@shared/agent-timers'
import {
  CONTROL_GRANT_MINUTES,
  CONTROL_PATH_CHARS,
  CONTROL_ROOTS,
  controlSegments,
  type ControlGrantMinutes,
  type ControlJson,
  type ControlRoot,
} from '@shared/control-tree'
import { NOTE_CHARS, NOTE_QUOTE_CHARS, type NoteAnchor } from '@shared/discussion'
import { FILE_EDITOR_ID, FILE_EDITOR_LIMITS } from '@shared/file-editors'
import type { Platform } from '@shared/platform'
import { browserSettings } from '@shared/remote/host-admin'
import { SESSION_DRAFT_CHARS } from '@shared/session-drafts'
import { MAX_SNAPSHOT_TURNS } from '@shared/snapshot'
import { CONTROL_VALUE_CHARS } from '../../control-tree/registry'
import { invalidParams } from '../../errors'
import { t } from '../../i18n'
import {
  ID_CHARS,
  PATH_CHARS,
  TEXT_CHARS,
  absolutePath,
  count,
  fields,
  flag,
  none,
  nonNegInt,
  optionalFlag,
  optionalString,
  relativePath,
  relativePaths,
  sessionId,
  string,
} from '../fields'
import { installedPlugin } from '../marketplace'
import { handoffValidators } from './handoff'
import type { Validators, ValidatorsOf } from './types'

export type OwnMethod =
  | 'files.readBytes'
  | 'files.replace'
  | 'files.versions'
  | 'files.versionText'
  | 'plugins.editorPage'
  | 'sessions.drafts'
  | 'sessions.elsewhere'
  | 'sessions.setDraft'
  | 'settings.pageAnswer'

function noteAnchor(o: Record<string, unknown>, platform: Platform): NoteAnchor {
  const quote = string(o, 'quote', NOTE_QUOTE_CHARS)
  if (o.kind === 'reply') {
    const entryId = string(o, 'entryId', ID_CHARS)
    return { kind: o.kind, entryId, start: nonNegInt(o, 'start'), end: nonNegInt(o, 'end'), quote }
  }
  if (o.kind !== 'file') throw invalidParams('anchor.kind must be file or reply')
  if (o.lines !== null && !(Array.isArray(o.lines) && o.lines.length === 2)) {
    throw invalidParams('anchor.lines must be the first and the last line, or null')
  }
  const [first, last] = (o.lines ?? []) as unknown[]
  const lines = { first, last }
  return {
    kind: o.kind,
    projectPath: absolutePath(o, 'projectPath', platform),
    path: relativePath(o, 'path', platform),
    lines: o.lines === null ? null : [nonNegInt(lines, 'first'), nonNegInt(lines, 'last')],
    quote,
  }
}

export function ownValidators(
  platform: Platform,
): Pick<Validators, OwnMethod> &
  ValidatorsOf<'controlTree' | 'discussion' | 'guests' | 'handoff' | 'snapshots' | 'timers'> {
  return {
    'settings.pageAnswer': (params) => {
      const o = fields(params)
      const error = optionalString(o, 'error', PATH_CHARS)
      return {
        callId: string(o, 'callId', ID_CHARS),
        settings: o.settings === null ? null : browserSettings(o.settings),
        ...(error !== undefined ? { error } : {}),
      }
    },
    'controlTree.state': () => undefined,
    'controlTree.setRoot': (params) => {
      const o = fields(params)
      if (!CONTROL_ROOTS.includes(o.root as ControlRoot)) throw invalidParams('Unknown root')
      if (typeof o.enabled !== 'boolean') throw invalidParams('enabled must be a boolean')
      return { root: o.root as ControlRoot, enabled: o.enabled }
    },
    'controlTree.grant': (params) => {
      const o = fields(params)
      const holder = fields(o.for)
      const session = optionalString(holder, 'session', ID_CHARS)
      const computer = optionalString(holder, 'computer', ID_CHARS)
      if ((session === undefined) === (computer === undefined)) {
        throw invalidParams('for must name one session or one computer')
      }
      if (!controlSegments(o.prefix)?.length) throw invalidParams('prefix must be a path below /')
      if (!CONTROL_GRANT_MINUTES.includes(o.minutes as ControlGrantMinutes)) {
        throw invalidParams('minutes must be 15, 60 or 240')
      }
      return {
        prefix: o.prefix as string,
        for: session !== undefined ? { session } : { computer: computer! },
        minutes: o.minutes as ControlGrantMinutes,
      }
    },
    'controlTree.endGrant': (params) => {
      const id = optionalString(fields(params), 'id', ID_CHARS)
      return id === undefined ? {} : { id }
    },
    'controlTree.audit': (params) => {
      const o = fields(params)
      for (const key of ['before', 'limit'] as const) {
        if (o[key] !== undefined && !(Number.isSafeInteger(o[key]) && (o[key] as number) > 0)) {
          throw invalidParams(`${key} must be a whole number above 0`)
        }
      }
      return {
        ...(o.before !== undefined ? { before: o.before as number } : {}),
        ...(o.limit !== undefined ? { limit: o.limit as number } : {}),
      }
    },
    'controlTree.remote': (params) => {
      const o = fields(params)
      const path = string(o, 'path', CONTROL_PATH_CHARS)
      const value = (key: 'value' | 'input'): ControlJson => {
        if (o[key] === undefined) throw invalidParams(`${key} is missing`)
        if (JSON.stringify(o[key]).length > CONTROL_VALUE_CHARS) {
          throw invalidParams(t('validate.tooLong', { key, max: CONTROL_VALUE_CHARS }))
        }
        return o[key] as ControlJson
      }
      switch (o.kind) {
        case 'list':
        case 'read':
          return { kind: o.kind, path }
        case 'write':
          return { kind: 'write', path, value: value('value') }
        case 'run':
          return { kind: 'run', path, input: value('input') }
        default:
          throw invalidParams('kind must be list, read, write or run')
      }
    },
    'files.readBytes': (params) => {
      const o = fields(params)
      const offset = count(o, 'offset')
      const length = count(o, 'length')
      if (length > FILE_EDITOR_LIMITS.chunk || offset + length > FILE_EDITOR_LIMITS.bytes) {
        throw invalidParams('length is past what an editor may read')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        offset,
        length,
      }
    },
    'files.replace': (params) => {
      const o = fields(params)
      // An empty replacement removes the text.
      if (typeof o.replacement !== 'string' || o.replacement.length > TEXT_CHARS) {
        throw invalidParams(`replacement must be a string of at most ${TEXT_CHARS} characters`)
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        query: string(o, 'query', TEXT_CHARS),
        replacement: o.replacement,
        ...(optionalFlag(o, 'matchCase') && { matchCase: true }),
      }
    },
    'files.versions': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
      }
    },
    'files.versionText': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        at: count(o, 'at'),
      }
    },
    'plugins.editorPage': (params) => {
      const { pluginId } = installedPlugin(params)
      const editorId = string(fields(params), 'editorId', 64)
      if (!FILE_EDITOR_ID.test(editorId)) throw invalidParams('editorId is not an id')
      return { pluginId, editorId }
    },
    'sessions.drafts': none,
    'sessions.setDraft': (params) => {
      const o = fields(params)
      // Empty clears the draft, which `string` refuses.
      const text = o.text === '' ? '' : string(o, 'text', SESSION_DRAFT_CHARS)
      return { sessionId: sessionId(o), text, ageMs: nonNegInt(o, 'ageMs') }
    },
    'sessions.elsewhere': none,
    'discussion.list': (params) => ({ sessionId: sessionId(fields(params)) }),
    'discussion.post': (params) => {
      const o = fields(params)
      const text = string(o, 'text', NOTE_CHARS)
      if (text.trim() === '') throw invalidParams('text must say something')
      return {
        sessionId: sessionId(o),
        id: string(o, 'id', ID_CHARS),
        text,
        anchor: o.anchor === null ? null : noteAnchor(fields(o.anchor), platform),
      }
    },
    'discussion.settle': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), id: string(o, 'id', ID_CHARS), settled: flag(o, 'settled') }
    },
    'discussion.remove': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), id: string(o, 'id', ID_CHARS) }
    },
    'snapshots.turns': (params) => ({ sessionId: sessionId(fields(params)) }),
    'snapshots.read': (params) => {
      const o = fields(params)
      const { turns } = o
      if (!Array.isArray(turns) || turns.length > MAX_SNAPSHOT_TURNS) {
        throw invalidParams(`turns must be a list of at most ${MAX_SNAPSHOT_TURNS} ids`)
      }
      return {
        sessionId: sessionId(o),
        turns: turns.map((id: unknown) => string({ id }, 'id', ID_CHARS)),
        from: nonNegInt(o, 'from'),
        tools: flag(o, 'tools'),
        changes: flag(o, 'changes'),
      }
    },
    ...handoffValidators(platform),
    'guests.held': none,
    'guests.release': (params) => {
      const o = fields(params)
      if (typeof o.send !== 'boolean') throw invalidParams('send must be a boolean')
      return { id: string(o, 'id', 2 * ID_CHARS), send: o.send }
    },
    'timers.list': (params) => ({ sessionId: sessionId(fields(params)) }),
    'timers.cancel': (params) => {
      const o = fields(params)
      const { id } = o
      if (typeof id !== 'string' || !AGENT_TIMER_ID.test(id)) {
        throw invalidParams("id must be a timer's id")
      }
      return { sessionId: sessionId(o), id }
    },
  }
}
