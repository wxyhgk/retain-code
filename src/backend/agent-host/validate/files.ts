// Files, the host file system, media, attachments and file access prompts.

import { FILE_EDITOR_LIMITS } from '@shared/file-editors'
import { FILE_READ_LIMIT, fileReadLimit } from '@shared/files'
import type { Platform } from '@shared/platform'
import { ATTACHMENT_BYTES } from '@shared/attachments'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { isAbsolutePath } from '../../../common/node/paths'
import {
  ID_CHARS,
  PATH_CHARS,
  TEXT_CHARS,
  absolutePath,
  bytes,
  count,
  fields,
  none,
  optionalFlag,
  optionalString,
  relativePath,
  sessionId,
  shortcuts,
  string,
  thumbnail,
  type Fields,
  type Validators,
} from './shared'

// Attachments the drafts name, checked once at launch.
const HELD_ATTACHMENTS = 100_000

function hostFsPath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS).trim()
  if (value.length === 0) throw invalidParams(`${key} must be a non-empty path`)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return value
  if (!isAbsolutePath(value, platform))
    throw invalidParams(`${key} must be an absolute path or ~/...`)
  return value
}

function hostFsPaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => hostFsPath(value as unknown as Fields, String(index), platform))
}

// The rows a file operation takes at once, as many as a selection in the tree may hold.
const FILE_OPERATION_PATHS = 10_000

function relativePaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => relativePath(value as unknown as Fields, String(index), platform))
}

/** A folder of the project, relative to it; '' is the project's own. */
function relativeFolder(o: Fields, key: string, platform: Platform): string {
  return o[key] === '' ? '' : relativePath(o, key, platform)
}

export function filesValidators(platform: Platform) {
  const { project, session } = shortcuts(platform)
  const mediaFile = (o: Fields): { projectPath: string; path: string } => {
    const written = string(o, 'path', PATH_CHARS)
    if (written.includes('\0')) throw invalidParams('path contains a NUL character')
    return { projectPath: absolutePath(o, 'projectPath', platform), path: written }
  }
  return {
    'media.open': (params) => {
      const o = fields(params)
      return { ...mediaFile(o), sessionId: sessionId(o) }
    },
    'media.authorize': (params) => {
      const o = fields(params)
      return { ...mediaFile(o), ...(o.sessionId === undefined ? {} : { sessionId: sessionId(o) }) }
    },
    'attachments.add': (params) => {
      const o = fields(params)
      const source = fields(o.source)
      return {
        source:
          source.grantId !== undefined
            ? { grantId: string(source, 'grantId', ID_CHARS) }
            : source.projectPath !== undefined
              ? {
                  projectPath: absolutePath(source, 'projectPath', platform),
                  path: relativePath(source, 'path', platform),
                }
              : source.folderPath !== undefined
                ? { folderPath: absolutePath(source, 'folderPath', platform) }
                : source.filePath !== undefined
                  ? { filePath: absolutePath(source, 'filePath', platform) }
                  : {
                      bytes: bytes(source, 'bytes', ATTACHMENT_BYTES),
                      mimeType: string(source, 'mimeType', ID_CHARS),
                      name: string(source, 'name', TEXT_CHARS),
                    },
        thumb: thumbnail(o),
      }
    },
    'attachments.read': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'attachments.update': (params) => {
      const o = fields(params)
      let scaled = null
      if (o.scaled !== null) {
        const image = fields(o.scaled)
        scaled = {
          bytes: bytes(image, 'bytes', ATTACHMENT_BYTES),
          mimeType: string(image, 'mimeType', ID_CHARS),
        }
      }
      return { id: string(o, 'id', ID_CHARS), thumb: thumbnail(o), scaled }
    },
    'attachments.remove': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'attachments.held': (params) => {
      const ids = fields(params).ids
      if (!Array.isArray(ids) || ids.length > HELD_ATTACHMENTS) {
        throw invalidParams(`ids must be an array of at most ${HELD_ATTACHMENTS} attachment ids`)
      }
      return {
        ids: ids.map((id: unknown, index) => {
          if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
            throw invalidParams(`ids[${index}] must be an attachment id`)
          }
          return id
        }),
      }
    },
    'files.list': project,
    'files.watch': project,
    'files.unwatch': project,
    'files.listFolder': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
      }
    },
    'files.stat': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
      }
    },
    'files.read': (params) => {
      const o = fields(params)
      const asText = optionalFlag(o, 'asText')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(asText === undefined ? {} : { asText }),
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
    'files.search': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        query: string(o, 'query', TEXT_CHARS),
        ...(optionalFlag(o, 'matchCase') && { matchCase: true }),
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
    'files.agentFolder': session,
    'files.readAgentFile': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), path: absolutePath(o, 'path', platform) }
    },
    'files.write': (params) => {
      const o = fields(params)
      // An empty file is text too, so `string` does not fit; the host checks the size in bytes.
      if (typeof o.text !== 'string') throw invalidParams('text must be a string')
      const path = relativePath(o, 'path', platform)
      const writeLimit = fileReadLimit(path)
      if (o.text.length > writeLimit) {
        throw invalidParams(
          writeLimit === FILE_READ_LIMIT
            ? t('validate.textTooLarge')
            : t('files.textTooLarge', { bytes: writeLimit }),
        )
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path,
        text: o.text,
        version: o.version === null ? null : string(o, 'version', ID_CHARS),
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
    'files.create': (params) => {
      const o = fields(params)
      if (o.kind !== 'file' && o.kind !== 'folder')
        throw invalidParams('kind must be file or folder')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        kind: o.kind,
      }
    },
    'files.rename': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        from: relativePath(o, 'from', platform),
        to: relativePath(o, 'to', platform),
      }
    },
    'files.copy': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        folder: relativeFolder(o, 'folder', platform),
      }
    },
    'files.upload': (params) => {
      const o = fields(params)
      const source = fields(o.source)
      const replace = optionalFlag(o, 'replace')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        source:
          source.grantId !== undefined
            ? { grantId: string(source, 'grantId', ID_CHARS) }
            : { bytes: bytes(source, 'bytes', ATTACHMENT_BYTES, true) },
        ...(replace === undefined ? {} : { replace }),
      }
    },
    'files.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        ...(permanently === undefined ? {} : { permanently }),
      }
    },
    'files.preview': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), path: relativePath(o, 'path', platform) }
    },
    'fs.roots': none,
    'fs.listDir': (params) => {
      const o = fields(params)
      const includeHidden = optionalFlag(o, 'includeHidden')
      let limit: number | undefined
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > 5_000
        ) {
          throw invalidParams('limit must be an integer between 1 and 5000')
        }
        limit = o.limit
      }
      return {
        path: hostFsPath(o, 'path', platform),
        ...(includeHidden === undefined ? {} : { includeHidden }),
        ...(limit === undefined ? {} : { limit }),
      }
    },
    'fs.stat': (params) => {
      const o = fields(params)
      return { path: hostFsPath(o, 'path', platform) }
    },
    'fs.read': (params) => {
      const o = fields(params)
      const asText = optionalFlag(o, 'asText')
      return {
        path: hostFsPath(o, 'path', platform),
        ...(asText === undefined ? {} : { asText }),
      }
    },
    'fs.write': (params) => {
      const o = fields(params)
      if (typeof o.text !== 'string') throw invalidParams('text must be a string')
      const target = hostFsPath(o, 'path', platform)
      const writeLimit = fileReadLimit(target)
      if (o.text.length > writeLimit) {
        throw invalidParams(
          writeLimit === FILE_READ_LIMIT
            ? t('validate.textTooLarge')
            : t('files.textTooLarge', { bytes: writeLimit }),
        )
      }
      return {
        path: target,
        text: o.text,
        version: o.version === null ? null : string(o, 'version', ID_CHARS),
      }
    },
    'fs.mkdir': (params) => {
      const o = fields(params)
      return { path: hostFsPath(o, 'path', platform) }
    },
    'fs.rename': (params) => {
      const o = fields(params)
      return {
        from: hostFsPath(o, 'from', platform),
        to: hostFsPath(o, 'to', platform),
      }
    },
    'fs.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return {
        paths: hostFsPaths(o, 'paths', platform),
        ...(permanently === undefined ? {} : { permanently }),
      }
    },
    'fileAccess.decline': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.pickFile': (params) => {
      const o = fields(params)
      const pathValue = optionalString(o, 'path', 4_096)
      const runningSend = o.runningSend
      if (runningSend !== undefined && runningSend !== 'queue' && runningSend !== 'steer') {
        throw invalidParams('runningSend must be "queue" or "steer"')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(pathValue ? { path: pathValue } : {}),
        ...(runningSend ? { runningSend } : {}),
      }
    },
    'fileAccess.probe': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const sid = o.sessionId === undefined ? undefined : sessionId(o)
      const eid = optionalString(o, 'entryId', ID_CHARS)
      return {
        ...(sid !== undefined ? { sessionId: sid } : {}),
        ...(eid !== undefined ? { entryId: eid } : {}),
      }
    },
    'fileAccess.reopen': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.dismissFallback': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.completeFallback': (params) => {
      const o = fields(params)
      const runningSend = o.runningSend
      if (runningSend !== undefined && runningSend !== 'queue' && runningSend !== 'steer') {
        throw invalidParams('runningSend must be "queue" or "steer"')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(runningSend ? { runningSend } : {}),
      }
    },
  } satisfies Partial<Validators>
}
