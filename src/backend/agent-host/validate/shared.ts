// What the validators of every topic share: field readers, limits and small request shapes.

import { type HostMethod, type HostParams } from '@shared/agent-host'
import { isBotGrantLevel, type BotGrantLevel } from '@shared/bots'
import { LISTING_ID } from '@shared/market-publish'
import type { Platform } from '@shared/platform'
import { ATTACHMENT_LIMIT, PROMPT_BYTES, THUMB_CHARS } from '@shared/attachments'
import {
  isAgentId,
  type AgentId,
  type ContentRef,
  type FormValues,
  type QuestionAnswer,
  type UserContent,
} from '@shared/thread'
import { FORM_FIELDS, FORM_KEY_CHARS } from '../turns/elicitation'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { isAbsolutePath } from '../../../common/node/paths'
import { PLUGIN_ID } from '@shared/plugins'
import { PLUGIN_REF_ID, PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import { MAX_WORKTREE_REPOSITORIES } from '../storage'

export const ID_CHARS = 256
export const ACP_ID_CHARS = 1_024

// Windows extended-length paths go up to 32,767 characters.
export const PATH_CHARS = 32_767
export const TEXT_CHARS = 4_096

// A terminal tab's name as a message carries it: its process title or the name the user gave.
const TERMINAL_NAME_CHARS = 256

export const URL_CHARS = 2_048
const PROMPT_ITEMS = 1_000

// Sessions one archive or delete may take at once, as a selection in the sidebar can.
export const STAKED_SESSIONS = 10_000

export type Fields = Record<string, unknown>

export function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function fields(params: unknown): Fields {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw invalidParams('params must be an object')
  }
  return params as Fields
}

export function none(params: unknown): void {
  if (params === undefined || params === null) return
  if (Object.keys(fields(params)).length > 0) throw invalidParams('This method takes no params')
}

export function string(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length === 0) throw invalidParams(t('validate.empty', { key }))
  if (value.length > max) throw invalidParams(t('validate.tooLong', { key, max }))
  return value
}

export function optionalString(o: Fields, key: string, max: number): string | undefined {
  return o[key] === undefined ? undefined : string(o, key, max)
}

const LANGUAGE_TAG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

export function languageTag(o: Fields): string {
  const value = string(o, 'language', 35)
  if (!LANGUAGE_TAG.test(value)) throw invalidParams('language must be a language tag')
  return value
}

export function optionalLanguageTag(o: Fields): string | undefined {
  return o.language === undefined ? undefined : languageTag(o)
}

export function agentId(o: Fields, key = 'agentId'): AgentId {
  const value = string(o, key, ID_CHARS)
  if (!isAgentId(value)) throw invalidParams(t('agent.unknown', { agent: value }))
  return value
}

export function nonNegInt(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a non-negative integer`)
  }
  return value
}

const CONFIG_VALUES = 64

/** Config values by option id, as `sessions.setConfigOption` takes them one at a time. */
export function configValues(value: unknown): Record<string, string | boolean> {
  const o = fields(value)
  const entries = Object.entries(o)
  if (entries.length > CONFIG_VALUES)
    throw invalidParams(`options holds more than ${CONFIG_VALUES}`)
  const values: Record<string, string | boolean> = {}
  for (const [id, v] of entries) {
    if (id.length === 0 || id.length > ID_CHARS) throw invalidParams('An option id is too long')
    if (
      typeof v === 'boolean' ||
      (typeof v === 'string' && v.length > 0 && v.length <= TEXT_CHARS)
    ) {
      values[id] = v
    } else {
      throw invalidParams(`options.${id} must be 1 to ${TEXT_CHARS} characters or a boolean`)
    }
  }
  return values
}

// An ask holds a few questions; Codex's schema sets no bound, so this is generous.
const ASK_QUESTIONS = 20
const ASK_CHOICES = 100
const ANSWER_CHARS = 10_000

/** The answers to an ask's questions; their fit to the questions is checked where those are known. */
function questionAnswers(value: unknown): QuestionAnswer[] {
  if (!Array.isArray(value) || value.length > ASK_QUESTIONS) {
    throw invalidParams(`answers must be an array of at most ${ASK_QUESTIONS} answers`)
  }
  return value.map((item: unknown, index) => {
    const at = `answers[${index}]`
    const o = fields(item)
    const { choices, text } = o
    if (!Array.isArray(choices) || choices.length > ASK_CHOICES) {
      throw invalidParams(`${at}.choices must be an array of at most ${ASK_CHOICES} choices`)
    }
    if (text !== undefined && (typeof text !== 'string' || text.length > ANSWER_CHARS)) {
      throw invalidParams(`${at}.text must be a string of at most ${ANSWER_CHARS} characters`)
    }
    return {
      question: position(o, 'question'),
      choices: choices.map((choice: unknown) => position({ choice }, 'choice')),
      ...(text === undefined ? {} : { text }),
    }
  })
}

const NOTE_CHARS = 4_000
const FORM_TEXT_CHARS = 10_000
const FORM_LIST_ITEMS = 100
const FORM_LIST_ITEM_CHARS = 1_000

/** A note sent with an option, such as what to change in a plan; empty means none. */
function noteText(value: unknown): string {
  if (typeof value !== 'string' || value.length > NOTE_CHARS) {
    throw invalidParams(`note must be a string of at most ${NOTE_CHARS} characters`)
  }
  return value
}

/** A form's values by field key; their fit to the form is checked where the form is known. */
function formValues(value: unknown): FormValues {
  if (!isRecord(value)) throw invalidParams('values must be an object')
  const entries = Object.entries(value)
  if (entries.length > FORM_FIELDS) {
    throw invalidParams(`values holds more than ${FORM_FIELDS} fields`)
  }
  return Object.fromEntries(
    entries.map(([key, v]): [string, FormValues[string]] => {
      if (key.length === 0 || key.length > FORM_KEY_CHARS) {
        throw invalidParams(`A field key must be 1 to ${FORM_KEY_CHARS} characters`)
      }
      const at = `values.${key}`
      if (typeof v === 'string') {
        if (v.length > FORM_TEXT_CHARS) {
          throw invalidParams(`${at} is longer than ${FORM_TEXT_CHARS} characters`)
        }
        return [key, v]
      }
      if (typeof v === 'boolean') return [key, v]
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) throw invalidParams(`${at} must be a finite number`)
        return [key, v]
      }
      if (
        Array.isArray(v) &&
        v.length <= FORM_LIST_ITEMS &&
        v.every((item) => typeof item === 'string' && item.length <= FORM_LIST_ITEM_CHARS)
      ) {
        return [key, [...(v as string[])]]
      }
      throw invalidParams(
        `${at} must be text, a number, true or false, or a list of at most ${FORM_LIST_ITEMS} texts of at most ${FORM_LIST_ITEM_CHARS} characters`,
      )
    }),
  )
}

export function absolutePath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (!isAbsolutePath(value, platform)) throw invalidParams(`${key} must be an absolute path`)
  return value
}

export function relativePath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (isAbsolutePath(value, platform) || value.startsWith('/') || value.startsWith('\\')) {
    throw invalidParams(`${key} must be a relative path`)
  }
  return value
}

/** A commit id, full or abbreviated. */
export function objectId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!/^[0-9a-f]{4,64}$/i.test(value)) throw invalidParams(`${key} must be a commit id`)
  return value
}

/** A ref to cut a worktree from: never an option, a pathspec or anything with control chars. */
export function baseRef(o: Fields, key: string): string {
  const value = string(o, key, 250)
  // eslint-disable-next-line no-control-regex
  if (value.startsWith('-') || /[\s\x00-\x1f\x7f~^:?*[\\]/.test(value)) {
    throw invalidParams(`${key} is not a branch or commit`)
  }
  return value
}

export function repositoryPaths(
  o: Fields,
  key: string,
  platform: Platform,
  allowEmpty: boolean,
): string[] {
  const value = o[key]
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.length > MAX_WORKTREE_REPOSITORIES
  ) {
    throw invalidParams(
      `${key} must be a list of ${allowEmpty ? 0 : 1} to ${MAX_WORKTREE_REPOSITORIES} repository paths`,
    )
  }
  const paths = value.map((item: unknown, index) => {
    const at = `${key}[${index}]`
    return absolutePath({ [at]: item }, at, platform)
  })
  return [...new Set(paths)]
}

export function count(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a whole number from 0`)
  }
  return value
}

export function position(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a position, a whole number from 0`)
  }
  return value
}

export function time(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a time in ms, a whole number from 0`)
  }
  return value
}

export function grantLevel(value: unknown): BotGrantLevel {
  if (!isBotGrantLevel(value)) throw invalidParams('level must be read, write, commands or full')
  return value
}

export function sessionId(o: Fields): string {
  return string(o, 'sessionId', ID_CHARS)
}

export function permissionResponseParams(params: unknown): HostParams<'permissions.respond'> {
  const o = fields(params)
  const base = { sessionId: sessionId(o), requestId: string(o, 'requestId', ID_CHARS) }
  const given = [o.optionId, o.answers, o.values].filter((value) => value !== undefined)
  if (given.length !== 1) throw invalidParams('Give one of optionId, answers and values')
  if (o.note !== undefined && o.optionId === undefined) {
    throw invalidParams('note goes only with optionId')
  }
  if (o.optionId !== undefined) {
    return {
      ...base,
      optionId: string(o, 'optionId', ID_CHARS),
      ...(o.note === undefined ? {} : { note: noteText(o.note) }),
    }
  }
  return o.answers !== undefined
    ? { ...base, answers: questionAnswers(o.answers) }
    : { ...base, values: formValues(o.values) }
}

export function optionalFlag(o: Fields, key: string): boolean | undefined {
  const value = o[key]
  if (value !== undefined && typeof value !== 'boolean')
    throw invalidParams(`${key} must be a boolean`)
  return value
}

export function flag(o: Fields, key: string): boolean {
  const value = optionalFlag(o, key)
  if (value === undefined) throw invalidParams(`${key} must be a boolean`)
  return value
}

const IMAGE_MIME = /^image\/[a-z0-9][a-z0-9.+-]*$/i
export const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

function contentRef(value: unknown, at: string): { ref: ContentRef; bytes: number } {
  const o = fields(value)
  switch (o.kind) {
    case 'image': {
      const mimeType = string(o, 'mimeType', ID_CHARS)
      if (!IMAGE_MIME.test(mimeType)) throw invalidParams(`${at}: ${mimeType} is not an image type`)
      const data = o.data
      if (typeof data !== 'string' || data.length === 0 || !BASE64.test(data)) {
        throw invalidParams(`${at}: image data must be base64`)
      }
      return { ref: { kind: 'image', mimeType, data }, bytes: data.length }
    }
    case 'link': {
      const uri = string(o, 'uri', PATH_CHARS)
      const name = string(o, 'name', TEXT_CHARS)
      return { ref: { kind: 'link', uri, name }, bytes: uri.length + name.length }
    }
    case 'terminal': {
      const terminalId = string(o, 'terminalId', ID_CHARS)
      const name = string(o, 'name', TERMINAL_NAME_CHARS)
      return { ref: { kind: 'terminal', terminalId, name }, bytes: terminalId.length + name.length }
    }
    case 'page': {
      const tabId = string(o, 'tabId', ID_CHARS)
      const name = string(o, 'name', TEXT_CHARS)
      return { ref: { kind: 'page', tabId, name }, bytes: tabId.length + name.length }
    }
    case 'device': {
      const deviceId = string(o, 'deviceId', ID_CHARS)
      const name = string(o, 'name', TERMINAL_NAME_CHARS)
      return { ref: { kind: 'device', deviceId, name }, bytes: deviceId.length + name.length }
    }
    case 'plugin': {
      const pluginId = string(o, 'pluginId', ID_CHARS)
      const source = string(o, 'source', ID_CHARS)
      if (!PLUGIN_ID.test(pluginId) || !PLUGIN_REF_ID.test(source)) {
        throw invalidParams(`${at}: pluginId and source must name a mention source`)
      }
      const item = string(o, 'item', PLUGIN_REF_LIMITS.itemId)
      const word = string(o, 'word', PLUGIN_REF_LIMITS.itemWord)
      if (/\s/.test(word)) throw invalidParams(`${at}: word must not hold white space`)
      const name = string(o, 'name', PLUGIN_REF_LIMITS.itemTitle)
      return {
        ref: { kind: 'plugin', pluginId, source, item, word, name },
        bytes: item.length + word.length + name.length,
      }
    }
    case 'attachment': {
      // Only the id counts: the host takes everything else from its own record.
      const id = string(fields(o.attachment), 'id', ID_CHARS)
      return { ref: { kind: 'attachment', attachment: attachmentStub(id) }, bytes: 0 }
    }
    default:
      throw invalidParams(
        `${at}: a prompt can carry images, links, terminals, tabs, devices, plugin items and attachments only`,
      )
  }
}

/** An attachment ref holding only its id, until the host fills it in from its record. */
export function attachmentStub(
  id: string,
): Extract<ContentRef, { kind: 'attachment' }>['attachment'] {
  return {
    id,
    type: 'image',
    name: '',
    uri: null,
    mimeType: null,
    size: null,
    sent: null,
    thumb: null,
    blob: null,
  }
}

export const HASH = /^[0-9a-f]{64}$/
const THUMB = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/

/** A thumbnail the renderer made: an image data URL, or null. */
export function thumbnail(o: Fields): string | null {
  if (o.thumb === null) return null
  const thumb = string(o, 'thumb', THUMB_CHARS)
  if (!THUMB.test(thumb)) throw invalidParams('thumb must be an image data URL')
  return thumb
}

/** Bytes a renderer hands over, not empty and not too large. */
/** Bytes up to `max`; empty only when `empty`, as an uploaded file may be. */
export function memoryDecision(o: Fields): 'remember' | 'skip' {
  if (o.decision !== 'remember' && o.decision !== 'skip') {
    throw invalidParams('decision must be remember or skip')
  }
  return o.decision
}

export function bytes(o: Fields, key: string, max: number, empty = false): ArrayBuffer {
  const value = o[key]
  if (!(value instanceof ArrayBuffer)) throw invalidParams(`${key} must be an ArrayBuffer`)
  if (value.byteLength === 0 && !empty) throw invalidParams(`${key} must not be empty`)
  if (value.byteLength > max) throw invalidParams(`${key} is larger than ${max} bytes`)
  return value
}

/** Prompt content: texts, images and links, at most 10 MB in all, and not empty. */
export function promptContent(value: unknown): UserContent[] {
  if (!Array.isArray(value)) throw invalidParams('content must be an array')
  if (value.length > PROMPT_ITEMS)
    throw invalidParams(t('validate.promptItems', { max: PROMPT_ITEMS }))
  const out: UserContent[] = []
  let bytes = 0
  let attachments = 0
  let mentions = 0
  let substance = false
  value.forEach((item: unknown, index) => {
    const at = `content[${index}]`
    const o = fields(item)
    if (o.type === 'text') {
      if (typeof o.text !== 'string') throw invalidParams(`${at}.text must be a string`)
      bytes += Buffer.byteLength(o.text, 'utf8')
      if (o.text.trim() !== '') substance = true
      out.push({ type: 'text', text: o.text })
    } else if (o.type === 'ref') {
      const { ref, bytes: size } = contentRef(o.ref, at)
      bytes += size
      if (ref.kind === 'attachment' && ++attachments > ATTACHMENT_LIMIT) {
        throw invalidParams(t('validate.promptAttachments', { max: ATTACHMENT_LIMIT }))
      }
      if (ref.kind === 'plugin' && ++mentions > PLUGIN_REF_LIMITS.perMessage) {
        throw invalidParams(t('validate.promptMentions', { max: PLUGIN_REF_LIMITS.perMessage }))
      }
      substance = true
      out.push({ type: 'ref', ref })
    } else {
      throw invalidParams(`${at}.type must be text or ref`)
    }
    if (bytes > PROMPT_BYTES) throw invalidParams(t('validate.promptTooLarge'))
  })
  if (!substance) throw invalidParams(t('validate.promptEmpty'))
  return out
}

export type Validators = { [M in HostMethod]: (params: unknown) => HostParams<M> }

/** A library server's id of any source; the host looks it up among those it keeps. */
export function libraryServerId(o: Fields): string {
  return string(o, 'serverId', ID_CHARS)
}

/** A listing of the Kettu Marketplace, by its opaque id. */
export function listingId(o: Fields): string {
  const id = string(o, 'id', ID_CHARS)
  if (!LISTING_ID.test(id)) throw invalidParams('id is not a listing of the Kettu Marketplace')
  return id
}

export function optionalSwitchRole(o: Record<string, unknown>): string | null | undefined {
  if (o.role === undefined) return undefined
  if (o.role === null) return null
  return string(o, 'role', ID_CHARS)
}

// Request shapes many topics take, bound to the host platform.
export function shortcuts(platform: Platform) {
  const project = (params: unknown): { projectPath: string } => ({
    projectPath: absolutePath(fields(params), 'projectPath', platform),
  })
  const session = (params: unknown): { sessionId: string } => ({
    sessionId: sessionId(fields(params)),
  })
  const agent = (params: unknown): { agentId: AgentId } => ({ agentId: agentId(fields(params)) })
  return { project, session, agent }
}
