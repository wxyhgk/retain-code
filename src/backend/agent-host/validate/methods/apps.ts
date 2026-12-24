// Mini apps and their pages.

import { APP_PAGE_LIMITS } from '@shared/app-pages'
import { APP_ID, APP_LABEL_CHARS, APP_NAME_CHARS, APP_PERMISSIONS } from '@shared/mini-apps'
import type { Platform } from '@shared/platform'
import { invalidParams } from '../../errors'
import {
  ID_CHARS,
  absolutePath,
  fields,
  flag,
  optionalString,
  string,
  type Fields,
} from '../fields'
import type { ValidatorsOf } from './types'

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

function miniAppId(o: Fields): string {
  const id = string(o, 'id', ID_CHARS)
  if (!APP_ID.test(id)) throw invalidParams('id is not the id of an app')
  return id
}

/** Headers or protocols of a page's request: text alone, within what a server would take. */
function textRecord(o: Fields, key: string): Record<string, string> {
  const entries = Object.entries(fields(o[key]))
  if (entries.length > 100 || entries.some(([, value]) => typeof value !== 'string')) {
    throw invalidParams(`${key} must be at most 100 names with text`)
  }
  return Object.fromEntries(entries) as Record<string, string>
}

function optionalBase64(o: Fields, key: string, bytes: number): string | undefined {
  const value = optionalString(o, key, Math.ceil(bytes / 3) * 4)
  if (value !== undefined && !BASE64.test(value)) throw invalidParams(`${key} must be base64`)
  return value
}

export function appsValidators(platform: Platform): ValidatorsOf<'apps'> {
  const app = (params: unknown): { id: string } => ({ id: miniAppId(fields(params)) })
  return {
    'apps.list': () => ({}),
    'apps.create': (params) => {
      const o = fields(params)
      const template = o.template
      if (template !== 'page' && template !== 'react') {
        throw invalidParams('template must be page or react')
      }
      return {
        name: string(o, 'name', APP_NAME_CHARS),
        template,
        ...(o.id === undefined ? {} : { id: miniAppId(o) }),
      }
    },
    'apps.remove': app,
    'apps.allow': (params) => {
      const o = fields(params)
      const permission = APP_PERMISSIONS.find((known) => known === o.permission)
      if (!permission)
        throw invalidParams(`permission must be one of ${APP_PERMISSIONS.join(', ')}`)
      return { id: miniAppId(o), permission, allowed: flag(o, 'allowed') }
    },
    'apps.start': app,
    'apps.stop': app,
    'apps.install': app,
    'apps.logs': app,
    'apps.loaded': app,
    'apps.checkpoints': app,
    'apps.checkpoint': (params) => {
      const o = fields(params)
      return { id: miniAppId(o), label: string(o, 'label', APP_LABEL_CHARS) }
    },
    'apps.restore': (params) => {
      const o = fields(params)
      return { id: miniAppId(o), checkpoint: string(o, 'checkpoint', ID_CHARS) }
    },
    'apps.addFolder': (params) => {
      const o = fields(params)
      return { id: miniAppId(o), path: absolutePath(o, 'path', platform) }
    },
    'apps.removeFolder': (params) => {
      const o = fields(params)
      return { id: miniAppId(o), folder: string(o, 'folder', ID_CHARS) }
    },
    // The message is the page's, which the runtime itself checks.
    'apps.runtime': (params) => {
      const o = fields(params)
      const stream = optionalString(o, 'stream', ID_CHARS)
      return { id: miniAppId(o), message: o.message, ...(stream === undefined ? {} : { stream }) }
    },
    'apps.open': (params) => {
      const o = fields(params)
      return { id: miniAppId(o), built: flag(o, 'built') }
    },
    'apps.fetch': (params) => {
      const o = fields(params)
      const method = string(o, 'method', 16)
      if (!/^[A-Z]+$/.test(method) || method === 'CONNECT' || method === 'TRACE') {
        throw invalidParams('method is not one a page may use')
      }
      const body = optionalBase64(o, 'body', APP_PAGE_LIMITS.body)
      return {
        id: miniAppId(o),
        url: string(o, 'url', APP_PAGE_LIMITS.url),
        method,
        headers: textRecord(o, 'headers'),
        ...(body === undefined ? {} : { body }),
        built: flag(o, 'built'),
      }
    },
    'apps.connect': (params) => {
      const o = fields(params)
      const { protocols } = o
      if (
        !Array.isArray(protocols) ||
        protocols.length > 10 ||
        !protocols.every(
          (p) => typeof p === 'string' && /^[!#-'*+.0-9A-Z^_`a-z|~-]{1,200}$/.test(p),
        )
      ) {
        throw invalidParams('protocols must be a list of protocol names')
      }
      return {
        id: miniAppId(o),
        url: string(o, 'url', APP_PAGE_LIMITS.url),
        protocols: protocols as string[],
      }
    },
    'apps.follow': (params) => {
      const o = fields(params)
      return { id: miniAppId(o), built: flag(o, 'built') }
    },
    'apps.next': (params) => ({ stream: string(fields(params), 'stream', ID_CHARS) }),
    'apps.send': (params) => {
      const o = fields(params)
      const base64 = optionalBase64(o, 'base64', APP_PAGE_LIMITS.message)
      const { text } = o
      if (base64 === undefined && typeof text !== 'string') throw invalidParams('text is missing')
      if (typeof text === 'string' && text.length > APP_PAGE_LIMITS.message) {
        throw invalidParams('text is too long')
      }
      return {
        stream: string(o, 'stream', ID_CHARS),
        ...(base64 === undefined ? { text: text as string } : { base64 }),
      }
    },
    'apps.close': (params) => ({ stream: string(fields(params), 'stream', ID_CHARS) }),
  }
}
