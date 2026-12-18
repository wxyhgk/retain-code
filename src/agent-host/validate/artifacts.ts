// Artifacts: files, pages, comments, sheets, canvases and exports.

import { COMMENT_CHARS, THREAD_ID, type CommentAnchor } from '@shared/artifact-comments'
import { artifactPathProblem, isHtmlPath } from '@shared/artifact-files'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import {
  checkedStyle,
  EDIT_TEXT_CHARS,
  SNIPPET_CHARS,
} from '@shared/artifact-runtime/page-messages'
import { ARTIFACT_ID, ARTIFACT_TITLE_CHARS, longer } from '@shared/artifacts'
import { EXPORT_FORMATS, type ArtifactExportFormat } from '@shared/artifact-types'
import { CanvasError, parseCanvasOps, type CanvasOp } from '@shared/canvas-doc'
import { PARAMS_MAX, type ParamValue } from '@shared/artifact-params'
import { parseArtifactPosition } from '@shared/artifact-positions'
import { projectFileProblem } from '@shared/artifact-project-file'
import { officeFileProblem } from '@shared/artifact-office-file'
import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { SHEET_LIMITS, type SheetResults } from '@shared/artifact-sheet'
import {
  ID_CHARS,
  absolutePath,
  fields,
  flag,
  none,
  optionalFlag,
  optionalString,
  relativePath,
  sessionId,
  string,
  type Fields,
  type Validators,
} from './shared'

function artifactId(o: Fields): string {
  const value = string(o, 'id', ID_CHARS)
  if (!ARTIFACT_ID.test(value)) throw invalidParams('id is not an artifact id')
  return value
}

function version(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a version, a whole number from 1`)
  }
  return value
}

const ELEMENT_TAG = /^[a-z][a-z0-9-]{0,31}$/
const PAGE_NAME_CHARS = 200
const MAX_OFFSET = 64 * 1024 * 1024
const SENT_THREADS = 1_000

function htmlPath(o: Fields, key: string): string {
  const value = o[key]
  if (typeof value !== 'string' || artifactPathProblem(value) !== null || !isHtmlPath(value)) {
    throw invalidParams(`${key} must be the path of one of the artifact's HTML files`)
  }
  return value
}

function offset(o: Fields, key: string): number {
  const value = o[key]
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_OFFSET) {
    throw invalidParams(`${key} must be an offset in the file`)
  }
  return value as number
}

function threadId(o: Fields): string {
  const value = string(o, 'threadId', ID_CHARS)
  if (!THREAD_ID.test(value)) throw invalidParams('threadId is not a thread id')
  return value
}

function commentIndex(o: Fields): number {
  const value = o.commentN
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams('commentN must be a non-negative integer')
  }
  return value
}

function commentBody(o: Fields): string {
  const value = o.body
  if (typeof value !== 'string' || value.trim() === '' || longer(value, COMMENT_CHARS)) {
    throw invalidParams(t('validate.commentBody', { max: COMMENT_CHARS }))
  }
  return value
}

/** An anchor's file: one of the artifact's HTML files, or a document's Markdown. */
function anchorPath(o: Fields): string {
  return o.path === DOCUMENT_ENTRY ? DOCUMENT_ENTRY : htmlPath(o, 'path')
}

/** A new thread's anchor: what the page reported, checked and capped; never already missing. */
function commentAnchor(value: unknown): CommentAnchor {
  const o = fields(value)
  let page: CommentAnchor['page'] = null
  if (o.page !== null) {
    const p = fields(o.page)
    const number = p.number
    if (!Number.isSafeInteger(number) || (number as number) < 1 || (number as number) > 9_999) {
      throw invalidParams('anchor.page.number must be a page number')
    }
    if (p.name !== null && (typeof p.name !== 'string' || longer(p.name, PAGE_NAME_CHARS))) {
      throw invalidParams(`anchor.page.name must be text of at most ${PAGE_NAME_CHARS} characters`)
    }
    page = { number: number as number, name: p.name as string | null }
  }
  const tag = o.tag
  if (tag !== null && (typeof tag !== 'string' || !ELEMENT_TAG.test(tag))) {
    throw invalidParams('anchor.tag must be an element name')
  }
  if (typeof o.text !== 'string' || longer(o.text, SNIPPET_CHARS)) {
    throw invalidParams(`anchor.text must be text of at most ${SNIPPET_CHARS} characters`)
  }
  return {
    version: version(o, 'version'),
    path: anchorPath(o),
    page,
    offset: o.offset === null ? null : offset(o, 'offset'),
    tag: tag as string | null,
    text: o.text,
    missing: false,
  }
}

export function artifactsValidators(platform: Platform) {
  const artifact = (params: unknown): { id: string } => ({ id: artifactId(fields(params)) })
  return {
    'artifacts.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const deleted = optionalFlag(o, 'deleted')
      return deleted === undefined ? {} : { deleted }
    },
    'artifacts.hidden': none,
    'artifacts.read': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        ...(o.version === undefined ? {} : { version: version(o, 'version') }),
      }
    },
    'artifacts.file': (params) => {
      const o = fields(params)
      const path = o.path
      if (typeof path !== 'string' || artifactPathProblem(path) !== null) {
        throw invalidParams("path must be a path of one of the artifact's files")
      }
      return { id: artifactId(o), version: version(o, 'version'), path }
    },
    'artifacts.content': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        ...(o.version === undefined ? {} : { version: version(o, 'version') }),
      }
    },
    'artifacts.versions': artifact,
    'artifacts.changes': (params) => {
      const o = fields(params)
      const from = version(o, 'from')
      const to = version(o, 'to')
      if (from === to) throw invalidParams('from and to must be two different versions')
      return { id: artifactId(o), from, to }
    },
    'artifacts.rename': (params) => {
      const o = fields(params)
      const title = o.title
      if (typeof title !== 'string' || title.trim() === '' || longer(title, ARTIFACT_TITLE_CHARS)) {
        throw invalidParams(t('validate.artifactTitle', { max: ARTIFACT_TITLE_CHARS }))
      }
      return { id: artifactId(o), title }
    },
    'artifacts.saveToProject': (params) => {
      const o = fields(params)
      const path = o.path
      const problem = typeof path === 'string' ? projectFileProblem(path) : 'must be a string'
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        path: path as string,
        sync: flag(o, 'sync'),
        replace: flag(o, 'replace'),
      }
    },
    'artifacts.stopSync': artifact,
    'artifacts.openOfficeFile': (params) => {
      const o = fields(params)
      const path = relativePath(o, 'path', platform)
      const problem = officeFileProblem(path)
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path,
        sync: flag(o, 'sync'),
      }
    },
    'artifacts.officeSummary': (params) => {
      const o = fields(params)
      const path = relativePath(o, 'path', platform)
      const problem = officeFileProblem(path)
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return { projectPath: absolutePath(o, 'projectPath', platform), path }
    },
    'artifacts.saveBack': (params) => {
      const o = fields(params)
      const sync = optionalFlag(o, 'sync')
      const ask = optionalFlag(o, 'ask')
      const replace = optionalFlag(o, 'replace')
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        ...(sync === undefined ? {} : { sync }),
        ...(ask === undefined ? {} : { ask }),
        ...(replace === undefined ? {} : { replace }),
      }
    },
    'artifacts.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return { id: artifactId(o), ...(permanently === undefined ? {} : { permanently }) }
    },
    'artifacts.undelete': artifact,
    'artifacts.restoreVersion': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        baseVersion: version(o, 'baseVersion'),
      }
    },
    'artifacts.watch': artifact,
    'artifacts.unwatch': artifact,
    'artifacts.comments': artifact,
    'artifacts.comment': (params) => {
      const o = fields(params)
      return { id: artifactId(o), anchor: commentAnchor(o.anchor), body: commentBody(o) }
    },
    'artifacts.reply': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), body: commentBody(o) }
    },
    'artifacts.resolve': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), resolved: flag(o, 'resolved') }
    },
    'artifacts.deleteComment': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o) }
    },
    'artifacts.deleteCommentMessage': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), commentN: commentIndex(o) }
    },
    'artifacts.repin': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), anchor: commentAnchor(o.anchor) }
    },
    'artifacts.markSent': (params) => {
      const o = fields(params)
      const ids = o.threadIds
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > SENT_THREADS) {
        throw invalidParams(`threadIds must list 1 to ${SENT_THREADS} threads`)
      }
      return {
        id: artifactId(o),
        threadIds: ids.map((value: unknown) => threadId({ threadId: value })),
        sessionId: sessionId(o),
      }
    },
    'artifacts.editElement': (params) => {
      const o = fields(params)
      const style = o.style === null ? null : checkedStyle(o.style)
      if (o.style !== null && !style) {
        throw invalidParams('style may set only the editable properties, to values they take')
      }
      const text = o.text
      if (text !== null && (typeof text !== 'string' || text.length > EDIT_TEXT_CHARS)) {
        throw invalidParams(`text must be text of at most ${EDIT_TEXT_CHARS} characters, or null`)
      }
      if (style === null && text === null) throw invalidParams('Give a style, a text or both')
      return {
        id: artifactId(o),
        baseVersion: version(o, 'baseVersion'),
        path: htmlPath(o, 'path'),
        offset: offset(o, 'offset'),
        style,
        text: text as string | null,
      }
    },
    'artifacts.view': (params) => {
      const o = fields(params)
      const page = o.page
      if (page !== null && (typeof page !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(page))) {
        throw invalidParams('page must be a canvas page id or null')
      }
      return { id: artifactId(o), page: page as string | null }
    },
    'artifacts.seen': (params) => {
      const o = fields(params)
      return { id: artifactId(o), version: version(o, 'version') }
    },
    'artifacts.position': (params) => ({ id: artifactId(fields(params)) }),
    'artifacts.keepPosition': (params) => {
      const o = fields(params)
      const position = parseArtifactPosition(o.position)
      if (!position) {
        throw invalidParams('position must be a place in the artifact, with a canvas page camera')
      }
      return { id: artifactId(o), position }
    },
    'artifacts.setParams': (params) => {
      const o = fields(params)
      const values = o.values
      if (typeof values !== 'object' || values === null || Array.isArray(values)) {
        throw invalidParams('values must be an object of parameter names and values')
      }
      const entries = Object.entries(values as Record<string, unknown>)
      if (entries.length === 0 || entries.length > PARAMS_MAX) {
        throw invalidParams(`values must set 1 to ${PARAMS_MAX} parameters`)
      }
      for (const [name, value] of entries) {
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(name))
          throw invalidParams(`${name} is not a parameter name`)
        if (
          typeof value !== 'boolean' &&
          !(typeof value === 'number' && Number.isFinite(value)) &&
          !(typeof value === 'string' && value.length <= 200)
        ) {
          throw invalidParams(`${name} must be a string, a number or true or false`)
        }
      }
      return {
        id: artifactId(o),
        baseVersion: version(o, 'baseVersion'),
        path: htmlPath(o, 'path'),
        values: values as Record<string, ParamValue>,
      }
    },
    'artifacts.canvas': artifact,
    'artifacts.canvasConvert': artifact,
    'artifacts.canvasOps': (params) => {
      const o = fields(params)
      let ops: CanvasOp[]
      try {
        ops = parseCanvasOps(o.ops)
      } catch (error) {
        if (error instanceof CanvasError) throw invalidParams(error.message)
        throw error
      }
      if (ops.length === 0) throw invalidParams('Give at least one canvas operation')
      const clientSeq = o.clientSeq
      if (typeof clientSeq !== 'number' || !Number.isSafeInteger(clientSeq) || clientSeq < 0) {
        throw invalidParams('clientSeq must be a whole number from 0')
      }
      return { id: artifactId(o), ops, client: string(o, 'client', ID_CHARS), clientSeq }
    },
    // The message is the page's, which the runtime itself checks.
    'artifacts.runtime': (params) => {
      const o = fields(params)
      const artifactId = string(o, 'artifactId', ID_CHARS)
      if (!ARTIFACT_ID.test(artifactId)) throw invalidParams('artifactId is not an artifact id')
      const stream = optionalString(o, 'stream', ID_CHARS)
      return { artifactId, message: o.message, ...(stream === undefined ? {} : { stream }) }
    },
    'artifacts.consent': (params) => {
      const o = fields(params)
      return { requestId: string(o, 'requestId', ID_CHARS), allow: flag(o, 'allow') }
    },
    'artifacts.consents': none,
    'artifacts.revokeConsent': artifact,
    'artifacts.export': (params) => {
      const o = fields(params)
      const format = o.format
      // The type decides which of them a version takes; the host refuses the others.
      const formats = new Set<unknown>(Object.values(EXPORT_FORMATS).flat())
      if (!formats.has(format)) {
        throw invalidParams(`format must be one of ${[...formats].join(', ')}`)
      }
      const sheet = o.sheet
      if (
        sheet !== undefined &&
        (!Number.isSafeInteger(sheet) ||
          (sheet as number) < 0 ||
          (sheet as number) >= SHEET_LIMITS.sheets)
      ) {
        throw invalidParams(`sheet must be a sheet's index from 0 to ${SHEET_LIMITS.sheets - 1}`)
      }
      const results = o.results
      if (
        results !== undefined &&
        (!Array.isArray(results) ||
          results.length > SHEET_LIMITS.sheets ||
          !results.every((r) => typeof r === 'object' && r !== null && !Array.isArray(r)))
      ) {
        throw invalidParams("results must be a list of each sheet's results by cell")
      }
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        format: format as ArtifactExportFormat,
        ...(sheet !== undefined && { sheet: sheet as number }),
        // Each result is checked against the version's own formula cells when it is written.
        ...(results !== undefined && { results: results as SheetResults }),
      }
    },
  } satisfies Partial<Validators>
}
