// A session's turns: prompts, the queue, retries, undo, rewind and side questions.

import { type SideChatImageInput } from '@shared/agent-host'
import { MAX_TERMINAL_COMMAND, replyCommandProblem } from '@shared/terminal-agent'
import { SESSION_DRAFT_CHARS } from '@shared/session-drafts'
import type { TurnUndoFileDigest } from '@shared/turn-undo'
import type { Platform } from '@shared/platform'
import {
  IMAGE_BYTES,
  MODEL_IMAGE_TYPES,
  PROMPT_BYTES,
  SIDE_IMAGE_LIMIT,
  sentBytes,
} from '@shared/attachments'
import { QUEUED_COMMENTS_TEXT, isQueuedComments } from '@shared/thread'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { PROJECT_SCRIPT_ID_MAX, PROJECT_SCRIPT_ID_RE } from '@shared/project-scripts'
import { validateOptionalSessionProvider } from '../providers/agent-validate'
import {
  ACP_ID_CHARS,
  BASE64,
  HASH,
  ID_CHARS,
  agentId,
  configValues,
  fields,
  flag,
  nonNegInt,
  none,
  optionalLanguageTag,
  optionalString,
  optionalSwitchRole,
  promptContent,
  sessionId,
  shortcuts,
  string,
  thumbnail,
  type Validators,
} from './shared'

const TURN_UNDO_TOOL_LIMIT = 500
const TURN_UNDO_DIGEST_LIMIT = 1_000
const TURN_UNDO_PATH_CHARS = 4_096
const SHA256_HEX = /^[0-9a-f]{64}$/

// A side question and the passage it quotes, which a hidden session gets with carried context.
const SIDE_QUESTION_CHARS = 32_000
const SIDE_QUOTE_CHARS = 16_000
const SIDE_IMAGE_NAME_CHARS = 256
const SIDE_IMAGE_MAX_BASE64 = sentBytes(IMAGE_BYTES)

/** Validates optional image attachments on `sessions.sideAsk`. */
function sideImages(value: unknown): { images?: SideChatImageInput[]; bytes: number } {
  if (value === undefined) return { bytes: 0 }
  if (!Array.isArray(value)) throw invalidParams('images must be an array')
  if (value.length > SIDE_IMAGE_LIMIT) {
    throw invalidParams(`images can hold at most ${SIDE_IMAGE_LIMIT} items`)
  }
  if (value.length === 0) return { bytes: 0 }
  const out: SideChatImageInput[] = []
  let totalBytes = 0
  value.forEach((item: unknown, index) => {
    const at = `images[${index}]`
    const img = fields(item)
    const mimeType = string(img, 'mimeType', ID_CHARS).toLowerCase()
    if (!MODEL_IMAGE_TYPES.includes(mimeType)) {
      throw invalidParams(`${at}: unsupported image type ${mimeType}`)
    }
    const name = optionalString(img, 'name', SIDE_IMAGE_NAME_CHARS)
    const thumb = img.thumb === undefined ? undefined : thumbnail(img)
    const hasData = img.data !== undefined
    const hasBlob = img.blob !== undefined
    if (hasData === hasBlob) {
      throw invalidParams(`${at}: image must include either data or blob`)
    }
    if (hasData) {
      const data = img.data
      if (typeof data !== 'string' || data.length === 0 || !BASE64.test(data)) {
        throw invalidParams(`${at}: image data must be base64`)
      }
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
      const decodedBytes = Math.floor((data.length * 3) / 4) - padding
      if (data.length > SIDE_IMAGE_MAX_BASE64 || decodedBytes <= 0 || decodedBytes > IMAGE_BYTES) {
        throw invalidParams(`${at}: image is larger than ${IMAGE_BYTES} bytes`)
      }
      totalBytes += data.length
      out.push({
        mimeType,
        data,
        ...(name !== undefined ? { name } : {}),
        ...(thumb !== undefined ? { thumb } : {}),
      })
    } else {
      const blob = string(img, 'blob', 64)
      if (!HASH.test(blob)) {
        throw invalidParams(`${at}: blob must be a sha256 hex digest`)
      }
      out.push({
        blob,
        mimeType,
        ...(name !== undefined ? { name } : {}),
        ...(thumb !== undefined ? { thumb } : {}),
      })
    }
  })
  return { images: out, bytes: totalBytes }
}

export function sessionTurnsValidators(platform: Platform) {
  const { session } = shortcuts(platform)
  const queueItem = (params: unknown): { sessionId: string; itemId: string } => {
    const o = fields(params)
    return { sessionId: sessionId(o), itemId: string(o, 'itemId', ID_CHARS) }
  }
  return {
    'sessions.drafts': none,
    'sessions.setDraft': (params) => {
      const o = fields(params)
      // Empty clears the draft, which `string` refuses.
      const text = o.text === '' ? '' : string(o, 'text', SESSION_DRAFT_CHARS)
      return { sessionId: sessionId(o), text, ageMs: nonNegInt(o, 'ageMs') }
    },
    'sessions.prompt': (params) => {
      const o = fields(params)
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        content: promptContent(o.content),
        ...(language !== undefined ? { language } : {}),
      }
    },
    'sessions.attachEarly': session,
    'sessions.cancel': session,
    'sessions.retry': (params) => {
      const o = fields(params)
      if (o.switchAgent === undefined) return { sessionId: sessionId(o) }
      const sw = fields(o.switchAgent)
      if (sw.summarize !== undefined && typeof sw.summarize !== 'boolean') {
        throw invalidParams('switchAgent.summarize must be a boolean')
      }
      const options = sw.options === undefined ? undefined : configValues(sw.options)
      const provider = validateOptionalSessionProvider(sw.provider)
      const role = optionalSwitchRole(sw)
      const language = optionalLanguageTag(sw)
      return {
        sessionId: sessionId(o),
        switchAgent: {
          agentId: agentId(sw),
          ...(options !== undefined ? { options } : {}),
          ...(provider !== undefined ? { provider } : {}),
          ...(role !== undefined ? { role } : {}),
          ...(sw.summarize === true ? { summarize: true } : {}),
          ...(language !== undefined ? { language } : {}),
        },
      }
    },
    'sessions.cancelContinue': session,
    'sessions.resumeInterrupted': session,
    'sessions.dismissInterrupted': session,
    'sessions.rewind': (params) => {
      const o = fields(params)
      // An empty composer keeps nothing for Put back.
      const draft = Array.isArray(o.draft) && o.draft.length === 0 ? [] : promptContent(o.draft)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS), draft }
    },
    'sessions.putBack': session,
    'sessions.previewUndoTurn': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.toolIds) || o.toolIds.length === 0) {
        throw invalidParams('toolIds must be a non-empty list')
      }
      if (o.toolIds.length > TURN_UNDO_TOOL_LIMIT) {
        throw invalidParams(`toolIds must have at most ${TURN_UNDO_TOOL_LIMIT} items`)
      }
      const toolIds = o.toolIds.map((item, idx) => {
        if (typeof item !== 'string' || item === '' || item.length > ACP_ID_CHARS) {
          throw invalidParams(`toolIds[${idx}] must be a non-empty string`)
        }
        return item
      })
      return { sessionId: sessionId(o), toolIds }
    },
    'sessions.undoTurn': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.toolIds) || o.toolIds.length === 0) {
        throw invalidParams('toolIds must be a non-empty list')
      }
      if (o.toolIds.length > TURN_UNDO_TOOL_LIMIT) {
        throw invalidParams(`toolIds must have at most ${TURN_UNDO_TOOL_LIMIT} items`)
      }
      const toolIds = o.toolIds.map((item, idx) => {
        if (typeof item !== 'string' || item === '' || item.length > ACP_ID_CHARS) {
          throw invalidParams(`toolIds[${idx}] must be a non-empty string`)
        }
        return item
      })
      if (!Array.isArray(o.expectedDigests)) {
        throw invalidParams('expectedDigests must be a list')
      }
      if (o.expectedDigests.length > TURN_UNDO_DIGEST_LIMIT) {
        throw invalidParams(`expectedDigests must have at most ${TURN_UNDO_DIGEST_LIMIT} items`)
      }
      const expectedDigests: TurnUndoFileDigest[] = o.expectedDigests.map((raw, idx) => {
        const item = fields(raw)
        if (
          typeof item.path !== 'string' ||
          item.path === '' ||
          item.path.length > TURN_UNDO_PATH_CHARS ||
          item.path.includes('\0')
        ) {
          throw invalidParams(`expectedDigests[${idx}].path must be a valid path string`)
        }
        if (typeof item.exists !== 'boolean') {
          throw invalidParams(`expectedDigests[${idx}].exists must be a boolean`)
        }
        const sha256 = item.sha256
        if (sha256 !== null && (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256))) {
          throw invalidParams(`expectedDigests[${idx}].sha256 must be a sha256 hex digest or null`)
        }
        const size = item.size
        if (
          size !== null &&
          (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
        ) {
          throw invalidParams(`expectedDigests[${idx}].size must be a non-negative integer or null`)
        }
        return { path: item.path, exists: item.exists, sha256, size }
      })
      return { sessionId: sessionId(o), toolIds, expectedDigests }
    },
    'sessions.sideAsk': (params) => {
      const o = fields(params)
      const question = o.question
      if (typeof question !== 'string') throw invalidParams('question must be a string')
      if (question.length > SIDE_QUESTION_CHARS) {
        throw invalidParams(t('validate.tooLong', { key: 'question', max: SIDE_QUESTION_CHARS }))
      }
      const { images, bytes: imageBytes } = sideImages(o.images)
      if (question.trim() === '' && !images) throw invalidParams('question must not be blank')
      const quote = optionalString(o, 'quote', SIDE_QUOTE_CHARS)
      const model = optionalString(o, 'model', ID_CHARS)
      if (model !== undefined && model.trim() === '') {
        throw invalidParams('model must not be blank')
      }
      const effort = optionalString(o, 'effort', 200)
      if (effort !== undefined && effort.trim() === '') {
        throw invalidParams('effort must not be blank')
      }
      const fast = o.fast
      if (fast !== undefined && typeof fast !== 'boolean') {
        throw invalidParams('fast must be a boolean')
      }
      const mode = o.mode
      if (mode !== undefined && mode !== 'queue' && mode !== 'steer') {
        throw invalidParams('mode must be "queue" or "steer"')
      }
      const totalBytes =
        Buffer.byteLength(question, 'utf8') +
        (quote ? Buffer.byteLength(quote, 'utf8') : 0) +
        imageBytes
      if (totalBytes > PROMPT_BYTES) throw invalidParams(t('validate.promptTooLarge'))
      return {
        sessionId: sessionId(o),
        question,
        ...(quote === undefined ? {} : { quote }),
        ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(fast === undefined ? {} : { fast }),
        ...(mode === undefined ? {} : { mode }),
        ...(images === undefined ? {} : { images }),
      }
    },
    'sessions.sideUnqueue': queueItem,
    'sessions.sideSteer': queueItem,
    'sessions.sideStop': session,
    'sessions.sideClear': (params) => {
      const o = fields(params)
      if (o.undo !== undefined && typeof o.undo !== 'boolean') {
        throw invalidParams('undo must be a boolean')
      }
      return { sessionId: sessionId(o), ...(o.undo === true ? { undo: true } : {}) }
    },
    'sessions.sideAgents': session,
    'sessions.queue': (params) => {
      const o = fields(params)
      if (o.comments !== undefined && !isQueuedComments(o.comments)) {
        throw invalidParams(
          `comments must be a count from 1 and a text of 1 to ${QUEUED_COMMENTS_TEXT} characters`,
        )
      }
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        content: promptContent(o.content),
        ...(o.comments === undefined
          ? {}
          : { comments: { count: o.comments.count, text: o.comments.text } }),
        ...(language !== undefined ? { language } : {}),
      }
    },
    'sessions.runCommand': (params) => {
      const o = fields(params)
      const command = string(o, 'command', MAX_TERMINAL_COMMAND)
      const problem = replyCommandProblem(command)
      if (problem) throw invalidParams(`command cannot run: ${problem}`)
      return { sessionId: sessionId(o), command, notify: flag(o, 'notify') }
    },
    'sessions.runProjectScript': (params) => {
      const o = fields(params)
      const scriptId = string(o, 'scriptId', PROJECT_SCRIPT_ID_MAX)
      if (!PROJECT_SCRIPT_ID_RE.test(scriptId)) {
        throw invalidParams('scriptId must be a valid project script identifier')
      }
      return { sessionId: sessionId(o), scriptId }
    },
    'sessions.unqueue': (params) => {
      const o = fields(params)
      if (o.holdForUndo !== undefined && typeof o.holdForUndo !== 'boolean') {
        throw invalidParams('holdForUndo must be a boolean')
      }
      return {
        sessionId: sessionId(o),
        itemId: string(o, 'itemId', ID_CHARS),
        ...(o.holdForUndo === true ? { holdForUndo: true } : {}),
      }
    },
    'sessions.restoreUnqueued': queueItem,
    'sessions.discardUnqueued': queueItem,
    'sessions.steer': queueItem,
    'sessions.sendNow': queueItem,
    'sessions.resumeQueue': session,
  } satisfies Partial<Validators>
}
