// What the validators of every topic share: field readers, limits and small request shapes.

import type { McpImportChoice } from '@shared/mcp-discovery'
import { FILE_EDITOR_ID } from '@shared/file-editors'
import {
  MAX_PINNED_MODELS,
  type AgentInstallMethod,
  type HostMethod,
  type HostParams,
  type SideChatImageInput,
} from '@shared/agent-host'
import { COMMENT_CHARS, THREAD_ID, type CommentAnchor } from '@shared/artifact-comments'
import { artifactPathProblem, isHtmlPath } from '@shared/artifact-files'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import { SNIPPET_CHARS } from '@shared/artifact-runtime/page-messages'
import { ARTIFACT_ID, longer } from '@shared/artifacts'
import {
  BOT_DESCRIPTION_CHARS,
  BOT_MAX_AUTHORIZED_HOSTS,
  BOT_MAX_GRANTS,
  BOT_MAX_TARGETS,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  BOT_MAX_PRIVATE_EXCEPTIONS,
  BOT_WEBHOOK_AUTH_HEADER_CHARS,
  BOT_WEBHOOK_ID_RE,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  BOT_WEBHOOK_URL_CHARS,
  isBotAuthorizedHost,
  isBotGrant,
  isBotGrantLevel,
  isBotWebhookAuthMode,
  normalizeBotAvatar,
  isBotHandle,
  isBotSyncMode,
  isBotTargetMode,
  isBotTargetRef,
  isBotUnassignedTargetPolicy,
  parseBotChannelProject,
  normalizeBotCreatedBy,
  normalizeBotLimits,
  type BotChanges,
  type BotChatStart,
  type BotDraft,
  type BotGrant,
  type BotGrantLevel,
  type BotMoveBundle,
  type BotMoveFile,
  type BotWebhookInput,
} from '@shared/bots'
import { type BrowserOriginAnswer, type BrowserOriginDecision } from '@shared/browser'
import { parseBotChannelKey } from '@shared/plugin-bot-channels'
import {
  isMemoryEntryId,
  isMemoryScope,
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryBackendId,
  type MemoryDraft,
  type MemoryLayer,
  type MemoryLayerOverrides,
  type MemoryProvidersConfig,
  type MemoryScope,
} from '@shared/memory'
import { isValidMemoryBackendId, MEMORY_LAYERS, PLUGIN_MEMORY_LIMITS } from '@shared/plugin-memory'
import { catalogSkillId, type SkillSource } from '@shared/marketplace'
import { APP_ID } from '@shared/mini-apps'
import { isTerminalTarget, type McpTerminalTarget } from '@shared/mcp-terminal'
import { isWorkflowPermissionMode, type WorkflowPermissionMode } from '@shared/permission-modes'
import {
  HANDLE,
  LISTING_ABOUT_CHARS,
  LISTING_DESCRIPTION_CHARS,
  LISTING_ID,
  LISTING_NAME_CHARS,
  VERSION,
  type ListingChange,
  type ListingVisibility,
} from '@shared/market-publish'
import {
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  isProjectNewSessionWorkspace,
  isRepositoryName,
  isValidStashOid,
  isValidStashRef,
  isValidTagName,
  MAX_PUSH_TAGS,
  type CheckRun,
  type ProjectWorktreeSettings,
  type PullRequest,
  type PullRequestAuthor,
  type PullRequestState,
  type WorktreeInspection,
  type WorktreeRepositoryInspection,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import {
  AUTO_MODEL_ID_CHARS,
  MAX_AUTO_MODEL_POOL,
  MAX_STEP_INPUT_ATTACHMENTS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  MAX_WORKFLOW_STEPS,
  PICK_REASON_CHARS,
  WORKFLOW_FILE_BYTES,
  WORKFLOW_ID_CHARS,
  TASK_NOTE_CHARS,
  TASK_TEXT_CHARS,
  TASK_TITLE_CHARS,
  isPace,
  isStepInputAttachment,
  isStepPick,
  normalizeAutoModelPool,
  type AutoModelCandidate,
  type StepInputAttachment,
  type StepPick,
  type TaskStepModelPolicy,
  type TaskWorktreeChoice,
} from '@shared/workflow'
import type { ClockRequest, ClockZone } from '@shared/usage'
import {
  isPermissionScope,
  isSchedule,
  isTimeLimit,
  isKeptRunSessions,
  DEFAULT_KEPT_RUN_SESSIONS,
  ROUTINE_ID,
  ROUTINE_NAME_CHARS,
  ROUTINE_OPTION_CHARS,
  ROUTINE_OPTION_LIMIT,
  ROUTINE_PATH_CHARS,
  ROUTINE_READ_ROOTS_LIMIT,
  PROMPT_CHARS,
  type RoutineChanges,
  type RoutineDraft,
  type RoutineOption,
} from '@shared/routines'
import {
  ATTACHMENT_LIMIT,
  IMAGE_BYTES,
  MODEL_IMAGE_TYPES,
  PROMPT_BYTES,
  SIDE_IMAGE_LIMIT,
  THUMB_CHARS,
  sentBytes,
} from '@shared/attachments'
import { branchFormatProblem } from '@shared/branch-name'
import {
  isAgentId,
  type AgentId,
  type ContentRef,
  type FormValues,
  type QuestionAnswer,
  type UserContent,
} from '@shared/thread'
import { FORM_FIELDS, FORM_KEY_CHARS } from '../elicitation'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { TASK_ID } from '../workflow/model'
import { isAbsolutePath } from '../../node/paths'
import {
  PLUGIN_ID,
  PLUGIN_ITEM_NAME,
  PLUGIN_SETTING_KEY,
  PLUGIN_TOKEN,
  type PluginSource,
} from '@shared/plugins'
import {
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
} from '../roles/format'
import {
  PLUGIN_CHANNEL_ID,
  PLUGIN_NOTICE_KINDS,
  isPluginNoticeKind,
  type PluginNoticeKind,
} from '@shared/plugin-channels'
import {
  PLUGIN_ACTION_ID,
  PLUGIN_VIEW_ID,
  PLUGIN_VIEW_LIMITS,
  type PluginFormValues,
  type PluginViewParams,
} from '@shared/plugin-views'
import { PLUGIN_REF_ID, PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import {
  parseFormValues,
  parseParams as parseViewParams,
  ViewDataError,
} from '../plugin-runtime/view-data'
import { MAX_WORKTREE_COPY_PATHS, MAX_WORKTREE_REPOSITORIES } from '../storage'
import { checkIncludeEntry } from '../worktrees/copy'
import { branchFromTemplate, checkWorktreeBranch } from '../worktrees/names'

export const ID_CHARS = 256

export const ACP_ID_CHARS = 1_024

export const TURN_UNDO_TOOL_LIMIT = 500

export const TURN_UNDO_DIGEST_LIMIT = 1_000

export const TURN_UNDO_PATH_CHARS = 4_096

export const SHA256_HEX = /^[0-9a-f]{64}$/

// Windows extended-length paths go up to 32,767 characters.
export const PATH_CHARS = 32_767

export const TEXT_CHARS = 4_096

// A remote Bot work session's delivery note: the role file and a few lines around it.
export const BOT_CONTEXT_CHARS = 24_000

// A terminal tab's name as a message carries it: its process title or the name the user gave.
export const TERMINAL_NAME_CHARS = 256

// A side question and the passage it quotes, which a hidden session gets with carried context.
export const SIDE_QUESTION_CHARS = 32_000

export const SIDE_QUOTE_CHARS = 16_000

export const SIDE_IMAGE_NAME_CHARS = 256

export const SIDE_IMAGE_MAX_BASE64 = sentBytes(IMAGE_BYTES)

export const URL_CHARS = 2_048

export const PROMPT_ITEMS = 1_000

// Sessions with a draft, which the one-time removal keeps.
export const KEPT_SESSIONS = 10_000

// Sessions one archive or delete may take at once, as a selection in the sidebar can.
export const STAKED_SESSIONS = 10_000

// The panes a split view shows at most, which a window reports as in front.
export const SHOWN_SESSIONS = 9

// The Marketplace's search, which the registry matches against server names.
export const MARKET_QUERY_MIN = 3

export const MARKET_QUERY_MAX = 100

// What a search of the conversations takes: a few words.
export const SEARCH_QUERY_CHARS = 200

// What a bundle's install form sends for its arguments: values by user_config key.
export const BUNDLE_VALUES = 64

export const BUNDLE_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/

export const BUNDLE_VALUE_CHARS = 16_384

// Attachments the drafts name, checked once at launch.
export const HELD_ATTACHMENTS = 100_000

export const INSTALL_METHODS: ReadonlySet<unknown> = new Set<AgentInstallMethod['id']>([
  'archive',
  'brew',
  'script',
  'winget',
  'npm',
])

export type Fields = Record<string, unknown>

// A request's byte ranges; a request holds a few dozen lines at most.
export const RAW_HANDLE_CHARS = 16_384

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

export function botChannelKeyField(o: Fields): string {
  const channelKey = string(o, 'channelKey', 160)
  if (!parseBotChannelKey(channelKey)) {
    throw invalidParams('channelKey must be a plugin Bot channel key')
  }
  return channelKey
}

/** Optional usage drill-down filter: allows '' (unknown model / no project), rejects NUL. */
export function optionalUsageFilterValue(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(t('validate.tooLong', { key, max }))
  if (value.includes('\0')) throw invalidParams(`${key} must not contain a NUL character`)
  return value
}

export const LANGUAGE_TAG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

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

export const PR_STATES = new Set<PullRequestState>(['open', 'draft', 'merged', 'closed'])

export const PR_CHECK_STATES = new Set(['none', 'pending', 'passing', 'failing'])

export const PR_CHECK_OUTCOMES = new Set(['passed', 'failed', 'pending'])

export const PR_REVIEWS = new Set(['approved', 'changes_requested', 'review_required'])

export const PR_MERGEABLES = new Set(['clean', 'conflicting', 'blocked', 'unknown'])

export function nonNegInt(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a non-negative integer`)
  }
  return value
}

export function nullableNumber(o: Fields, key: string): number | null {
  const value = o[key]
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidParams(`${key} must be a number or null`)
  }
  return value
}

export function autoFixCheckRun(value: unknown, index: number): CheckRun {
  const o = fields(value)
  const name = string(o, 'name', 256)
  const outcome = o.outcome
  if (typeof outcome !== 'string' || !PR_CHECK_OUTCOMES.has(outcome)) {
    throw invalidParams(`pr.checks.runs[${index}].outcome is invalid`)
  }
  let url: string | null = null
  if (o.url !== null && o.url !== undefined) {
    const rawUrl = string(o, 'url', URL_CHARS)
    url = rawUrl
  }
  return {
    name,
    outcome: outcome as CheckRun['outcome'],
    url,
    startedAt: nullableNumber(o, 'startedAt'),
    completedAt: nullableNumber(o, 'completedAt'),
  }
}

export function autoFixAuthor(value: unknown): PullRequestAuthor | null {
  if (value === null || value === undefined) return null
  const o = fields(value)
  const login = string(o, 'login', 128)
  const name = o.name === null || o.name === undefined ? null : string(o, 'name', 256)
  const bot = o.bot
  if (typeof bot !== 'boolean') throw invalidParams('pr.author.bot must be boolean')
  return { login, name, bot }
}

export function autoFixBranch(o: Fields, key: 'head' | 'base'): string {
  const value = string(o, key, 256)
  if (value.trim() !== value) throw invalidParams(`pr.${key} must not have leading/trailing space`)
  const problem = branchFormatProblem(value)
  if (problem !== null) {
    throw invalidParams(`pr.${key} is not a valid branch name (${problem})`)
  }
  return value
}

export function autoFixPullRequest(value: unknown): PullRequest {
  const o = fields(value)
  const url = string(o, 'url', URL_CHARS)
  const ref = githubReferenceOf(url)
  if (!GITHUB_PULL_REQUEST_URL.test(url) || ref?.kind !== 'pull') {
    throw invalidParams('pr.url is not a GitHub pull request')
  }
  const owner = string(o, 'owner', 128)
  if (!GITHUB_LOGIN.test(owner)) throw invalidParams('pr.owner is not a GitHub login')
  const repo = string(o, 'repo', 128)
  if (!isRepositoryName(repo)) throw invalidParams('pr.repo is not a GitHub repository name')
  const num = o.number
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) {
    throw invalidParams('pr.number must be a positive integer')
  }
  if (
    ref.owner.toLowerCase() !== owner.toLowerCase() ||
    ref.repo.toLowerCase() !== repo.toLowerCase() ||
    ref.number !== num
  ) {
    throw invalidParams('pr metadata does not match pr.url')
  }
  const state = o.state
  if (typeof state !== 'string' || !PR_STATES.has(state as PullRequestState)) {
    throw invalidParams('pr.state is invalid')
  }
  const title = typeof o.title === 'string' ? o.title.slice(0, 500) : ''
  const head = autoFixBranch(o, 'head')
  const base = autoFixBranch(o, 'base')
  const headOid = o.headOid === undefined || o.headOid === null ? null : string(o, 'headOid', 64)
  if (o.crossRepository !== undefined && typeof o.crossRepository !== 'boolean') {
    throw invalidParams('pr.crossRepository must be boolean')
  }
  const crossRepository = o.crossRepository === undefined ? undefined : o.crossRepository

  const checksObj = fields(o.checks)
  if (typeof checksObj.state !== 'string' || !PR_CHECK_STATES.has(checksObj.state)) {
    throw invalidParams('pr.checks.state is invalid')
  }
  if (!Array.isArray(checksObj.runs) || checksObj.runs.length > 200) {
    throw invalidParams('pr.checks.runs must be an array of at most 200 check runs')
  }
  const review = o.review === null || o.review === undefined ? null : o.review
  if (review !== null && (typeof review !== 'string' || !PR_REVIEWS.has(review))) {
    throw invalidParams('pr.review is invalid')
  }
  if (typeof o.mergeable !== 'string' || !PR_MERGEABLES.has(o.mergeable)) {
    throw invalidParams('pr.mergeable is invalid')
  }

  return {
    url,
    owner,
    repo,
    number: num,
    title,
    state: state as PullRequestState,
    head,
    base,
    headOid,
    ...(crossRepository !== undefined ? { crossRepository } : {}),
    checks: {
      state: checksObj.state as PullRequest['checks']['state'],
      passed: nonNegInt(checksObj, 'passed'),
      failed: nonNegInt(checksObj, 'failed'),
      pending: nonNegInt(checksObj, 'pending'),
      runs: checksObj.runs.map((run, i) => autoFixCheckRun(run, i)),
    },
    review: review as PullRequest['review'],
    mergeable: o.mergeable as PullRequest['mergeable'],
    updatedAt: nonNegInt(o, 'updatedAt'),
    author: autoFixAuthor(o.author),
    createdAt: nonNegInt(o, 'createdAt'),
    mergedAt: nullableNumber(o, 'mergedAt'),
    closedAt: nullableNumber(o, 'closedAt'),
    additions: nonNegInt(o, 'additions'),
    deletions: nonNegInt(o, 'deletions'),
    changedFiles: nonNegInt(o, 'changedFiles'),
  }
}

export function terminalTarget(o: Fields): McpTerminalTarget {
  const value = string(o, 'target', ID_CHARS)
  if (!isTerminalTarget(value)) throw invalidParams('target is not an agent or an app')
  return value
}

export const CONFIG_VALUES = 64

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
export const ASK_QUESTIONS = 20

export const ASK_CHOICES = 100

export const ANSWER_CHARS = 10_000

/** The answers to an ask's questions; their fit to the questions is checked where those are known. */
export function questionAnswers(value: unknown): QuestionAnswer[] {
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

export const NOTE_CHARS = 4_000

export const FORM_TEXT_CHARS = 10_000

export const FORM_LIST_ITEMS = 100

export const FORM_LIST_ITEM_CHARS = 1_000

/** A note sent with an option, such as what to change in a plan; empty means none. */
export function noteText(value: unknown): string {
  if (typeof value !== 'string' || value.length > NOTE_CHARS) {
    throw invalidParams(`note must be a string of at most ${NOTE_CHARS} characters`)
  }
  return value
}

/** A form's values by field key; their fit to the form is checked where the form is known. */
export function formValues(value: unknown): FormValues {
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

export function hostFsPath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS).trim()
  if (value.length === 0) throw invalidParams(`${key} must be a non-empty path`)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return value
  if (!isAbsolutePath(value, platform))
    throw invalidParams(`${key} must be an absolute path or ~/...`)
  return value
}

export function hostFsPaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => hostFsPath(value as unknown as Fields, String(index), platform))
}

export function relativePath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (isAbsolutePath(value, platform) || value.startsWith('/') || value.startsWith('\\')) {
    throw invalidParams(`${key} must be a relative path`)
  }
  return value
}

// The rows a file operation takes at once, as many as a selection in the tree may hold.
export const FILE_OPERATION_PATHS = 10_000

export function relativePaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => relativePath(value as unknown as Fields, String(index), platform))
}

/** A folder of the project, relative to it; '' is the project's own. */
export function relativeFolder(o: Fields, key: string, platform: Platform): string {
  return o[key] === '' ? '' : relativePath(o, key, platform)
}

/** 校验 Bot 专属工作域的相对路径：禁止 NUL、绝对路径以及任何 `..` 穿越段。 */
export function botWorkspacePath(o: Fields, key: string, platform: Platform): string {
  const value = relativePath(o, key, platform)
  if (value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must stay inside Bot workspace`)
  }
  return value
}

/** 可选的 Bot 专属工作域相对路径（省略或空字符串表示工作域根目录）。 */
export function optionalBotWorkspacePath(
  o: Fields,
  key: string,
  platform: Platform,
): string | undefined {
  if (o[key] === undefined || o[key] === '') return undefined
  return botWorkspacePath(o, key, platform)
}

/** A commit id, full or abbreviated. */
export function objectId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!/^[0-9a-f]{4,64}$/i.test(value)) throw invalidParams(`${key} must be a commit id`)
  return value
}

/** A path as git prints it: relative to the repository root, with forward slashes. */
export function gitPath(o: Fields, key: string): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must be a path inside the repository`)
  }
  return value
}

// The pull requests and issues one window shows, at most as many as a request should carry.
export const WATCHED_REFERENCES = 100

// An agent's pinned models, each a value its model option takes, in their order.
export function modelValues(o: Fields, key: string): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length > MAX_PINNED_MODELS) {
    throw invalidParams(`${key} must be an array of at most ${MAX_PINNED_MODELS} models`)
  }
  const models = value.map((model: unknown, index) => {
    const at = `${key}[${index}]`
    return string({ [at]: model }, at, TEXT_CHARS)
  })
  if (new Set(models).size !== models.length) throw invalidParams(`${key} names a model twice`)
  return models
}

// The files of one commit or discard, at most as many as a request should carry.
export const GIT_PATHS = 1_000

export function gitPaths(o: Fields, key: string): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > GIT_PATHS) {
    throw invalidParams(`${key} must be an array of 1 to ${GIT_PATHS} paths`)
  }
  const paths = value.map((path: unknown, index) => {
    const at = `${key}[${index}]`
    return gitPath({ [at]: path }, at)
  })
  if (new Set(paths).size !== paths.length) throw invalidParams(`${key} names a path twice`)
  return paths
}

// A remote or branch name that cannot read as an option or carry a refspec's punctuation.
export function refName(o: Fields, key: string): string {
  const value = string(o, key, ID_CHARS)
  if (value === '' || value.startsWith('-') || /[\s~^:?*[\\\0]/.test(value)) {
    throw invalidParams(`${key} is not a branch or remote name`)
  }
  return value
}

export function stashRef(o: Fields, key: string): string {
  const value = string(o, key, 32)
  if (!isValidStashRef(value)) {
    throw invalidParams(`${key} must be a valid stash ref such as stash@{0}`)
  }
  return value
}

export function optionalStashOid(o: Fields, key: string): string | undefined {
  if (o[key] === undefined) return undefined
  const value = string(o, key, 64)
  if (!isValidStashOid(value)) {
    throw invalidParams(`${key} must be a full commit id`)
  }
  return value.toLowerCase()
}

export function optionalTagNames(o: Fields, key: string): string[] | undefined {
  if (o[key] === undefined) return undefined
  if (!Array.isArray(o[key])) throw invalidParams(`${key} must be an array`)
  if (o[key].length > MAX_PUSH_TAGS)
    throw invalidParams(`${key} has more than ${MAX_PUSH_TAGS} items`)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of o[key]) {
    if (typeof item !== 'string' || !isValidTagName(item)) {
      throw invalidParams(`${key} contains an invalid tag name`)
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export const MAX_SETUP_COMMAND = 8192

export const MAX_TEMPLATE = 200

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

/** `sessions.create`'s new worktree: where it is cut from, branch name, and selected repositories. */
export function worktreeRequest(
  value: unknown,
  platform: Platform,
): { base: string; branch?: string; repositories?: string[] } {
  const o = fields(value)
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    base: baseRef(o, 'base'),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

/** Task workspace choice: `false` runs in the project folder; an object creates a new worktree. */
export function taskWorktreeRequest(value: unknown, platform: Platform): TaskWorktreeChoice {
  if (value === false) return false
  const o = fields(value)
  const base = o.base === undefined ? undefined : baseRef(o, 'base')
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    ...(base === undefined ? {} : { base }),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

export const WORKFLOW_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

export const WORKFLOW_HASH = /^[0-9a-f]{64}$/

export function workflowId(o: Fields): string {
  const value = string(o, 'workflowId', WORKFLOW_ID_CHARS)
  if (!WORKFLOW_ID.test(value)) throw invalidParams('workflowId is not a workflow id')
  return value
}

export function taskId(o: Fields): string {
  const value = string(o, 'taskId', 20)
  if (!TASK_ID.test(value)) throw invalidParams('taskId is not a task id')
  return value
}

export function stepId(o: Fields): string {
  return string(o, 'stepId', 64)
}

export function optionalNote(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(`${key} is longer than ${max} characters`)
  return value
}

export function stepPickOf(value: unknown): StepPick | null {
  if (value === null) return null
  if (!isStepPick(value))
    throw invalidParams('pick must name an agent, a model or null and an effort or null')
  const host = typeof value.host === 'string' ? value.host.trim() || null : value.host
  const project = typeof value.project === 'string' ? value.project.trim() || null : value.project
  return {
    agentId: value.agentId,
    model: value.model,
    effort: value.effort,
    ...(value.fast !== undefined ? { fast: value.fast } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(value.permissionMode !== undefined ? { permissionMode: value.permissionMode } : {}),
  }
}

export function stepPicks(value: unknown): Record<string, StepPick> {
  const o = fields(value)
  const entries = Object.entries(o)
  if (entries.length > MAX_WORKFLOW_STEPS)
    throw invalidParams(`pins holds more than ${MAX_WORKFLOW_STEPS}`)
  const out: Record<string, StepPick> = {}
  for (const [key, pick] of entries) {
    if (key.length > 64) throw invalidParams('A pin names a step id that is too long')
    const checked = stepPickOf(pick)
    if (checked) out[key] = checked
  }
  return out
}

export function optionalWorkflowPermissionMode(
  o: Fields,
): WorkflowPermissionMode | 'inherit' | undefined {
  const value = o.permissionMode
  if (value === undefined) return undefined
  if (value === 'inherit' || isWorkflowPermissionMode(value)) return value
  throw invalidParams('permissionMode must be inherit, ask, accept-edits, auto or full-access')
}

export function autoModelPoolOf(value: unknown, fieldName: string): AutoModelCandidate[] | null {
  if (value === null) return null
  if (!Array.isArray(value)) {
    throw invalidParams(`${fieldName} must be an array of { agentId, model } or null`)
  }
  if (value.length > MAX_AUTO_MODEL_POOL) {
    throw invalidParams(`${fieldName} holds more than ${MAX_AUTO_MODEL_POOL} candidates`)
  }
  const raw: AutoModelCandidate[] = value.map((item) => {
    const entry = fields(item)
    const id = agentId(entry)
    const model = string(entry, 'model', AUTO_MODEL_ID_CHARS).trim()
    if (!model) throw invalidParams(`${fieldName} model must not be empty`)
    return { agentId: id, model }
  })
  return normalizeAutoModelPool(raw) ?? []
}

export function optionalTaskStepModelPolicy(o: Fields): TaskStepModelPolicy | undefined {
  const value = o.stepModel
  if (value === undefined) return undefined
  const policy = fields(value)
  if (policy.mode === 'follow') {
    if (policy.pick === undefined || policy.pick === null) return { mode: 'follow' }
    const pick = stepPickOf(policy.pick)
    if (!pick) throw invalidParams('stepModel.pick must name an agent, model and effort')
    if (pick.model !== null && pick.model.trim() === '') {
      throw invalidParams('stepModel.pick.model must not be empty')
    }
    return {
      mode: 'follow',
      pick: {
        ...pick,
        model: pick.model !== null ? pick.model.trim() : null,
        effort: pick.effort !== null ? pick.effort.trim() || null : null,
      },
    }
  }
  if (policy.mode === 'auto') {
    const pool =
      policy.pool === undefined ? undefined : autoModelPoolOf(policy.pool, 'stepModel.pool')
    return pool === undefined ? { mode: 'auto' } : { mode: 'auto', pool }
  }
  if (policy.mode === 'locked') {
    const pick = stepPickOf(policy.pick)
    if (!pick) throw invalidParams('stepModel.pick must name an agent, model and effort')
    if (pick.model !== null && pick.model.trim() === '') {
      throw invalidParams('stepModel.pick.model must not be empty')
    }
    return {
      mode: 'locked',
      pick: {
        ...pick,
        model: pick.model !== null ? pick.model.trim() : null,
        effort: pick.effort !== null ? pick.effort.trim() || null : null,
      },
    }
  }
  throw invalidParams(
    'stepModel must be { mode: "follow", pick? }, { mode: "auto", pool? } or { mode: "locked", pick }',
  )
}

export function optionalStepInputAttachments(o: Fields): StepInputAttachment[] | undefined {
  const value = o.attachments
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalidParams('attachments must be a list')
  if (value.length > MAX_STEP_INPUT_ATTACHMENTS) {
    throw invalidParams(`at most ${MAX_STEP_INPUT_ATTACHMENTS} attachments`)
  }
  return value.map((item) => {
    if (!isStepInputAttachment(item)) {
      throw invalidParams('each attachment must have kind ("image" or "file") and non-empty name')
    }
    return {
      kind: item.kind,
      name: item.name.trim(),
      ...(item.path !== undefined ? { path: item.path } : {}),
      ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
      ...(item.dataUrl !== undefined ? { dataUrl: item.dataUrl } : {}),
    }
  })
}

export function optionalCircuitCap(o: Fields, key: string, max: number): number | null | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidParams(`${key} must be an integer between 1 and ${max}, or null`)
  }
  return value
}

export function optionalPositiveCap(o: Fields, key: string, max: number): number | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidParams(`${key} must be an integer between 1 and ${max}`)
  }
  return value
}

export function taskStart(value: unknown, platform: Platform): HostParams<'tasks.start'> {
  const o = fields(value)
  if (o.pace !== undefined && !isPace(o.pace)) {
    throw invalidParams('pace must be quick, balanced or thorough')
  }
  const pace = o.pace
  const title = optionalString(o, 'title', TASK_TITLE_CHARS)
  const paceReason = optionalNote(o, 'paceReason', PICK_REASON_CHARS)
  const from = o.from === undefined ? undefined : { sessionId: sessionId(fields(o.from)) }
  const permissionMode = optionalWorkflowPermissionMode(o)
  const stepModel = optionalTaskStepModelPolicy(o)
  const language = optionalLanguageTag(o)
  const autoAgent = optionalFlag(o, 'autoAgent')
  const ignorePlanLimits = optionalFlag(o, 'ignorePlanLimits')
  const maxRounds = optionalCircuitCap(o, 'maxRounds', MAX_WORKFLOW_ROUNDS)
  const maxDurationMinutes = optionalCircuitCap(
    o,
    'maxDurationMinutes',
    MAX_WORKFLOW_DURATION_MINUTES,
  )
  return {
    projectPath: absolutePath(o, 'projectPath', platform),
    workflowId: workflowId(o),
    text: string(o, 'text', TASK_TEXT_CHARS),
    ...(title === undefined ? {} : { title }),
    ...(pace === undefined ? {} : { pace }),
    ...(paceReason === undefined ? {} : { paceReason }),
    agentId: agentId(o),
    ...(autoAgent === undefined ? {} : { autoAgent }),
    options: configValues(o.options ?? {}),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(stepModel === undefined ? {} : { stepModel }),
    ...(ignorePlanLimits === undefined ? {} : { ignorePlanLimits }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxDurationMinutes === undefined ? {} : { maxDurationMinutes }),
    ...(o.pins === undefined ? {} : { pins: stepPicks(o.pins) }),
    ...(o.stepOverrides === undefined ? {} : { stepOverrides: stepPicks(o.stepOverrides) }),
    ...(o.worktree === undefined ? {} : { worktree: taskWorktreeRequest(o.worktree, platform) }),
    ...(from ? { from } : {}),
    ...(language === undefined ? {} : { language }),
  }
}

export const SUGGESTION_ID = /^wfs-[a-z2-7]{12}$/

export const SUGGESTION_ANSWERS: ReadonlySet<unknown> = new Set([
  'start',
  'decline',
  'another',
  'reconsider',
  'save',
  'not_save',
  'revoke',
])

export function suggestionId(o: Fields): string {
  const id = string(o, 'id', 16)
  if (!SUGGESTION_ID.test(id)) throw invalidParams('id must name a workflow card')
  return id
}

export function answerSuggestion(
  value: unknown,
  platform: Platform,
): HostParams<'workflows.answerSuggestion'> {
  const o = fields(value)
  if (!SUGGESTION_ANSWERS.has(o.answer)) {
    throw invalidParams(
      'answer must be start, decline, another, reconsider, save, not_save or revoke',
    )
  }
  const reason = optionalNote(o, 'reason', PICK_REASON_CHARS)
  const permissionMode = optionalWorkflowPermissionMode(o)
  const stepModel = optionalTaskStepModelPolicy(o)
  const maxRounds = optionalCircuitCap(o, 'maxRounds', MAX_WORKFLOW_ROUNDS)
  const maxDurationMinutes = optionalCircuitCap(
    o,
    'maxDurationMinutes',
    MAX_WORKFLOW_DURATION_MINUTES,
  )
  const language = optionalLanguageTag(o)
  return {
    id: suggestionId(o),
    answer: o.answer as HostParams<'workflows.answerSuggestion'>['answer'],
    ...(reason === undefined ? {} : { reason }),
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
    ...(o.options === undefined ? {} : { options: configValues(o.options) }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(stepModel === undefined ? {} : { stepModel }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxDurationMinutes === undefined ? {} : { maxDurationMinutes }),
    ...(o.worktree === undefined ? {} : { worktree: taskWorktreeRequest(o.worktree, platform) }),
    ...(language === undefined ? {} : { language }),
  }
}

export function workflowAddSource(value: unknown): HostParams<'workflows.add'> {
  const o = fields(value)
  if (o.kind === 'url') return { kind: 'url', url: string(o, 'url', URL_CHARS) }
  if (o.kind === 'file') {
    return {
      kind: 'file',
      name: string(o, 'name', 255),
      text: string(o, 'text', WORKFLOW_FILE_BYTES),
    }
  }
  throw invalidParams('kind must be url or file')
}

export function workflowSave(value: unknown): HostParams<'workflows.save'> {
  const o = fields(value)
  const approve = optionalFlag(o, 'approve')
  return {
    ...(o.workflowId === undefined ? {} : { workflowId: workflowId(o) }),
    text: string(o, 'text', WORKFLOW_FILE_BYTES),
    ...(approve === undefined ? {} : { approve }),
  }
}

export function workflowPlan(value: unknown, platform: Platform): HostParams<'workflows.plan'> {
  const o = fields(value)
  const prompt = string(o, 'prompt', TASK_TEXT_CHARS).trim()
  if (!prompt) throw invalidParams('prompt must not be empty')
  const currentYaml = optionalString(o, 'currentYaml', WORKFLOW_FILE_BYTES)
  const language = optionalLanguageTag(o)
  let history: HostParams<'workflows.plan'>['history']
  if (o.history !== undefined) {
    if (!Array.isArray(o.history)) throw invalidParams('history must be a list')
    if (o.history.length > 16) throw invalidParams('history has too many items')
    history = o.history.map((item) => {
      const h = fields(item)
      if (h.role !== 'user' && h.role !== 'assistant') {
        throw invalidParams('history role must be user or assistant')
      }
      return { role: h.role, text: string(h, 'text', TASK_NOTE_CHARS) }
    })
  }
  let prefs: HostParams<'workflows.plan'>['prefs']
  if (o.prefs !== undefined) {
    const p = fields(o.prefs)
    const addReview = optionalFlag(p, 'addReview')
    const allowParallel = optionalFlag(p, 'allowParallel')
    prefs = {
      ...(addReview === undefined ? {} : { addReview }),
      ...(allowParallel === undefined ? {} : { allowParallel }),
    }
  }
  return {
    prompt,
    ...(currentYaml === undefined ? {} : { currentYaml }),
    ...(history === undefined ? {} : { history }),
    ...(prefs === undefined ? {} : { prefs }),
    ...(language === undefined ? {} : { language }),
    ...(o.projectPath === undefined
      ? {}
      : { projectPath: absolutePath(o, 'projectPath', platform) }),
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
  }
}

export function workflowSettingsChange(value: unknown): HostParams<'workflows.setSettings'> {
  const o = fields(value)
  const suggest = optionalFlag(o, 'suggest')
  let autoPick: Partial<Record<AgentId, boolean | null>> | undefined
  if (o.autoPick !== undefined) {
    const entries = Object.entries(fields(o.autoPick))
    if (entries.length > 64) throw invalidParams('autoPick names too many agents')
    autoPick = {}
    for (const [id, allowed] of entries) {
      if (!isAgentId(id)) throw invalidParams(t('agent.unknown', { agent: id }))
      if (allowed !== null && typeof allowed !== 'boolean') {
        throw invalidParams('autoPick values must be true, false or null')
      }
      autoPick[id] = allowed
    }
  }
  const autoModelPool =
    o.autoModelPool === undefined ? undefined : autoModelPoolOf(o.autoModelPool, 'autoModelPool')
  return {
    ...(suggest === undefined ? {} : { suggest }),
    ...(autoPick ? { autoPick } : {}),
    ...(autoModelPool === undefined ? {} : { autoModelPool }),
  }
}

export function count(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a whole number from 0`)
  }
  return value
}

/** The state the user was shown before removing a worktree. */
export function inspection(value: unknown, platform: Platform): WorktreeInspection {
  const o = fields(value)
  const head = o.head === null ? null : objectId(o, 'head')
  let repositories: WorktreeRepositoryInspection[] | undefined
  if (o.repositories !== undefined) {
    if (!Array.isArray(o.repositories) || o.repositories.length > MAX_WORKTREE_REPOSITORIES) {
      throw invalidParams(
        `expected.repositories must be a list of at most ${MAX_WORKTREE_REPOSITORIES} items`,
      )
    }
    repositories = o.repositories.map((item: unknown): WorktreeRepositoryInspection => {
      const r = fields(item)
      return {
        repo: absolutePath(r, 'repo', platform),
        path: absolutePath(r, 'path', platform),
        exists: flag(r, 'exists'),
        branchExists: flag(r, 'branchExists'),
        head: r.head === null ? null : objectId(r, 'head'),
        uncommitted: count(r, 'uncommitted'),
        unpushed: count(r, 'unpushed'),
        merged: flag(r, 'merged'),
      }
    })
  }
  return {
    exists: flag(o, 'exists'),
    branchExists: flag(o, 'branchExists'),
    head,
    uncommitted: count(o, 'uncommitted'),
    unpushed: count(o, 'unpushed'),
    merged: flag(o, 'merged'),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

/** A project's worktree settings, each checked as the host will use it. */
export function worktreeSettings(value: unknown, platform: Platform): ProjectWorktreeSettings {
  const o = fields(value)
  const template = o.branchTemplate
  if (typeof template !== 'string' || template.length > MAX_TEMPLATE) {
    throw invalidParams(t('validate.branchTemplate', { max: MAX_TEMPLATE }), { field: 'branch' })
  }
  // A template must give a usable name with and without an issue.
  for (const issue of ['', '1']) {
    checkWorktreeBranch(branchFromTemplate(template, { slug: 'slug', type: 'feat', issue }))
  }
  if (!Array.isArray(o.copy) || o.copy.length > MAX_WORKTREE_COPY_PATHS) {
    throw invalidParams(t('validate.copyCount', { max: MAX_WORKTREE_COPY_PATHS }), {
      field: 'copy',
    })
  }
  const copy = o.copy.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 1024) {
      throw invalidParams(t('validate.copyPaths'), { field: 'copy' })
    }
    const checked = checkIncludeEntry(entry, platform)
    if ('reason' in checked) {
      throw invalidParams(
        t('validate.copyEntry', { entry, reason: t(`worktree.includeProblem.${checked.problem}`) }),
        { field: 'copy' },
      )
    }
    return checked.path
  })
  const setup = o.setup
  if (
    setup !== null &&
    (typeof setup !== 'string' ||
      setup.trim() === '' ||
      setup.length > MAX_SETUP_COMMAND ||
      setup.includes('\0'))
  ) {
    throw invalidParams(t('validate.setupCommand', { max: MAX_SETUP_COMMAND }), { field: 'setup' })
  }
  let repositories: ProjectWorktreeSettings['repositories']
  if (o.repositories !== undefined) {
    if (o.repositories === 'all') {
      repositories = 'all'
    } else {
      repositories = repositoryPaths(o, 'repositories', platform, true)
    }
  }
  let defaultWorkspace: ProjectWorktreeSettings['defaultWorkspace']
  if (o.defaultWorkspace !== undefined) {
    if (!isProjectNewSessionWorkspace(o.defaultWorkspace)) {
      throw invalidParams(t('validate.defaultWorkspace'), { field: 'defaultWorkspace' })
    }
    defaultWorkspace = o.defaultWorkspace
  }
  return {
    branchTemplate: template,
    copy: [...new Set(copy)],
    setup,
    waitForSetup: flag(o, 'waitForSetup'),
    ...(repositories === undefined ? {} : { repositories }),
    ...(defaultWorkspace === undefined ? {} : { defaultWorkspace }),
  }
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

// Fifty years of days, past any history an agent keeps.
export const USAGE_DAYS = 18_263

export function dayStarts(o: Fields): number[] {
  const value = o.dayStarts
  if (!Array.isArray(value) || value.length > USAGE_DAYS + 1) {
    throw invalidParams(`dayStarts must be an array of at most ${USAGE_DAYS + 1} times`)
  }
  const days = value.map((day: unknown, index) => {
    if (typeof day !== 'number' || !Number.isSafeInteger(day) || day < 0) {
      throw invalidParams(`dayStarts[${index}] must be a time in ms`)
    }
    return day
  })
  if (days.some((day, index) => index > 0 && day <= days[index - 1]!)) {
    throw invalidParams('dayStarts must ascend')
  }
  return days
}

export function range(o: Fields): { from: number; to: number } {
  const from = time(o, 'from')
  const to = time(o, 'to')
  if (to < from) throw invalidParams('to must not be before from')
  return { from, to }
}

// Two changes of the clocks a year over fifty years, with room to spare.
export const CLOCK_ZONES = 256

// UTC offsets run from -12:00 to +14:00, in quarter hours.
export const QUARTER_MS = 900_000

export const OFFSET_MIN = -720

export const OFFSET_MAX = 840

export function clock(value: unknown): ClockRequest {
  const o = fields(value)
  const { from, to } = range(o)
  if (!Array.isArray(o.zones) || o.zones.length === 0 || o.zones.length > CLOCK_ZONES) {
    throw invalidParams(`clock.zones must be a list of 1 to ${CLOCK_ZONES} zones`)
  }
  const zones = o.zones.map((zone: unknown, index): ClockZone => {
    const z = fields(zone)
    const start = time(z, 'from')
    if (start % QUARTER_MS !== 0) {
      throw invalidParams(`clock.zones[${index}].from must begin a quarter hour`)
    }
    const offset = z.offset
    if (
      typeof offset !== 'number' ||
      !Number.isInteger(offset) ||
      offset % 15 !== 0 ||
      offset < OFFSET_MIN ||
      offset > OFFSET_MAX
    ) {
      throw invalidParams(
        `clock.zones[${index}].offset must be quarter hours from ${OFFSET_MIN} to ${OFFSET_MAX} minutes`,
      )
    }
    return { from: start, offset }
  })
  if (zones.some((zone, index) => index > 0 && zone.from <= zones[index - 1]!.from)) {
    throw invalidParams('clock.zones must ascend')
  }
  if (zones[0]!.from > from) throw invalidParams('clock.zones must start at or before clock.from')
  return { from, to, zones }
}

export function routineId(o: Fields, key = 'routineId'): string {
  const value = string(o, key, ID_CHARS)
  if (!ROUTINE_ID.test(value)) throw invalidParams(`${key} is not a routine id`)
  return value
}

/** A routine's option values, by id. */
export function routineOptions(value: unknown): RoutineOption[] {
  if (!Array.isArray(value) || value.length > ROUTINE_OPTION_LIMIT) {
    throw invalidParams(`options must be a list of at most ${ROUTINE_OPTION_LIMIT}`)
  }
  return value.map((item: unknown, index) => {
    if (!isRecord(item)) throw invalidParams(`options[${index}] must be an object`)
    const option = fields(item)
    const id = string(option, 'id', ROUTINE_OPTION_CHARS)
    const v = option.value
    if (!(typeof v === 'boolean' || (typeof v === 'string' && v.length <= ROUTINE_OPTION_CHARS))) {
      throw invalidParams(
        `options[${index}].value must be a boolean or at most ${ROUTINE_OPTION_CHARS} characters`,
      )
    }
    return { id, value: v }
  })
}

export function routineTrigger(value: unknown): {
  kind: 'schedule'
  schedule: import('@shared/routines').Schedule
} {
  if (!isRecord(value) || value.kind !== 'schedule' || !isSchedule(value.schedule)) {
    throw invalidParams('trigger must be a schedule')
  }
  const s = value.schedule
  let schedule: import('@shared/routines').Schedule
  switch (s.kind) {
    case 'once':
      schedule = { kind: 'once', at: s.at, ...(s.timeZone ? { timeZone: s.timeZone } : {}) }
      break
    case 'every':
      schedule = { kind: 'every', minutes: s.minutes, from: s.from }
      break
    case 'weekly':
      schedule = {
        kind: 'weekly',
        days: [...s.days],
        time: s.time,
        ...(s.timeZone ? { timeZone: s.timeZone } : {}),
      }
      break
    case 'cron':
      schedule = {
        kind: 'cron',
        expression: s.expression,
        ...(s.timeZone ? { timeZone: s.timeZone } : {}),
      }
      break
  }
  return { kind: 'schedule', schedule }
}

export function routineScope(value: unknown): import('@shared/routines').PermissionScope {
  if (!isPermissionScope(value)) throw invalidParams('scope must be a permission scope')
  return value
}

export function routineTimeLimit(value: unknown): import('@shared/routines').TimeLimitMinutes {
  if (!isTimeLimit(value)) throw invalidParams('timeLimitMinutes is not a time limit')
  return value
}

export function routineKeptRunSessions(value: unknown): import('@shared/routines').KeptRunSessions {
  if (!isKeptRunSessions(value)) throw invalidParams('keptRunSessions is not one of the choices')
  return value
}

export function routineProjectPath(o: Fields, platform: Platform): string | null {
  return o.projectPath === null ? null : absolutePath(o, 'projectPath', platform)
}

/** 校验定时任务的额外可读文件夹列表（必须为合法的本机绝对路径数组，且不超过上限）。 */
export function routineReadRoots(value: unknown, platform: Platform): string[] {
  if (!Array.isArray(value)) throw invalidParams('readRoots must be a list of folder paths')
  if (value.length > ROUTINE_READ_ROOTS_LIMIT) {
    throw invalidParams(`readRoots may have at most ${ROUTINE_READ_ROOTS_LIMIT} folders`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > ROUTINE_PATH_CHARS) {
      throw invalidParams(`readRoots[${index}] must be a non-empty folder path`)
    }
    if (item.includes('\0')) throw invalidParams(`readRoots[${index}] contains a NUL character`)
    if (!isAbsolutePath(item, platform)) {
      throw invalidParams(`readRoots[${index}] must be an absolute path`)
    }
    return item
  })
}

export function routineDraft(value: unknown, platform: Platform): RoutineDraft {
  const o = fields(value)
  const name = o.name === undefined ? '' : o.name
  if (typeof name !== 'string' || name.length > ROUTINE_NAME_CHARS) {
    throw invalidParams(t('validate.routineName', { max: ROUTINE_NAME_CHARS }))
  }
  if (typeof o.prompt !== 'string' || o.prompt.trim() === '' || o.prompt.length > PROMPT_CHARS) {
    throw invalidParams(t('validate.routinePrompt', { max: PROMPT_CHARS }))
  }
  let permissionMode: WorkflowPermissionMode | null | undefined
  if (o.permissionMode !== undefined) {
    if (o.permissionMode === null) {
      permissionMode = null
    } else if (isWorkflowPermissionMode(o.permissionMode)) {
      permissionMode = o.permissionMode
    } else {
      throw invalidParams('permissionMode must be ask, accept-edits, auto, full-access or null')
    }
  }
  const allowSubsessions = optionalFlag(o, 'allowSubsessions')
  const quiet = optionalFlag(o, 'quiet')
  const readRoots = o.readRoots === undefined ? undefined : routineReadRoots(o.readRoots, platform)
  return {
    name,
    prompt: o.prompt,
    agentId: agentId(o),
    projectPath: routineProjectPath(o, platform),
    ...(readRoots === undefined ? {} : { readRoots }),
    ...(o.botId === undefined
      ? {}
      : {
          botId: o.botId === null || o.botId === '' ? null : string(o, 'botId', ID_CHARS),
        }),
    options: routineOptions(o.options),
    trigger: routineTrigger(o.trigger),
    scope: routineScope(o.scope),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(allowSubsessions === undefined ? {} : { allowSubsessions }),
    ...(quiet === undefined ? {} : { quiet }),
    timeLimitMinutes: routineTimeLimit(o.timeLimitMinutes),
    // Clients older than the setting send none.
    keptRunSessions:
      o.keptRunSessions === undefined
        ? DEFAULT_KEPT_RUN_SESSIONS
        : routineKeptRunSessions(o.keptRunSessions),
  }
}

/** The fields of a draft an update may change, each only when named. */
export function routineChanges(value: unknown, platform: Platform): RoutineChanges {
  const o = fields(value)
  const known = new Set([
    'name',
    'prompt',
    'agentId',
    'projectPath',
    'readRoots',
    'botId',
    'options',
    'trigger',
    'scope',
    'permissionMode',
    'allowSubsessions',
    'quiet',
    'timeLimitMinutes',
    'keptRunSessions',
    'enabled',
  ])
  for (const key of Object.keys(o)) {
    if (!known.has(key)) throw invalidParams(`Unknown change "${key}"`)
  }
  const changes: RoutineChanges = {}
  if (o.name !== undefined) {
    if (typeof o.name !== 'string' || o.name.length > ROUTINE_NAME_CHARS) {
      throw invalidParams(t('validate.routineName', { max: ROUTINE_NAME_CHARS }))
    }
    changes.name = o.name
  }
  if (o.prompt !== undefined) {
    if (typeof o.prompt !== 'string' || o.prompt.trim() === '' || o.prompt.length > PROMPT_CHARS) {
      throw invalidParams(t('validate.routinePrompt', { max: PROMPT_CHARS }))
    }
    changes.prompt = o.prompt
  }
  if (o.agentId !== undefined) changes.agentId = agentId(o)
  if (o.projectPath !== undefined) changes.projectPath = routineProjectPath(o, platform)
  if (o.readRoots !== undefined) changes.readRoots = routineReadRoots(o.readRoots, platform)
  if (o.botId !== undefined) {
    changes.botId = o.botId === null || o.botId === '' ? null : string(o, 'botId', ID_CHARS)
  }
  if (o.options !== undefined) changes.options = routineOptions(o.options)
  if (o.trigger !== undefined) changes.trigger = routineTrigger(o.trigger)
  if (o.scope !== undefined) changes.scope = routineScope(o.scope)
  if (o.permissionMode !== undefined) {
    if (o.permissionMode === null) {
      changes.permissionMode = null
    } else if (isWorkflowPermissionMode(o.permissionMode)) {
      changes.permissionMode = o.permissionMode
    } else {
      throw invalidParams('permissionMode must be ask, accept-edits, auto, full-access or null')
    }
  }
  if (o.allowSubsessions !== undefined) {
    changes.allowSubsessions = flag(o, 'allowSubsessions')
  }
  if (o.quiet !== undefined) changes.quiet = flag(o, 'quiet')
  if (o.timeLimitMinutes !== undefined)
    changes.timeLimitMinutes = routineTimeLimit(o.timeLimitMinutes)
  if (o.keptRunSessions !== undefined)
    changes.keptRunSessions = routineKeptRunSessions(o.keptRunSessions)
  if (o.enabled !== undefined) changes.enabled = flag(o, 'enabled')
  return changes
}

/** Validates an optional string field with a maximum length. */
export function boundedText(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string' || value.length > max) {
    throw invalidParams(`${key} must be a string of at most ${max} characters`)
  }
  return value
}

export function webhookId(o: Fields): string {
  const value = string(o, 'webhookId', 64)
  if (!BOT_WEBHOOK_ID_RE.test(value)) throw invalidParams('webhookId must name a webhook entry')
  return value
}

/** Highest grant level an external entry (webhook or channel) may reach. */
export function externalMaxLevel(value: unknown): Exclude<BotGrantLevel, 'full'> {
  if (value !== 'read' && value !== 'write' && value !== 'commands') {
    throw invalidParams('maxLevel must be read, write or commands')
  }
  return value
}

/** A webhook entry's fields; `partial` lets each be left out, as a change does. */
export function botWebhookInput(raw: unknown, partial: boolean): Partial<BotWebhookInput> {
  const o = fields(raw)
  const out: Partial<BotWebhookInput> = {}
  if (!partial || o.name !== undefined) out.name = string(o, 'name', BOT_WEBHOOK_NAME_CHARS)
  if (!partial || o.instruction !== undefined) {
    out.instruction = string(o, 'instruction', BOT_WEBHOOK_INSTRUCTION_CHARS)
  }
  if (o.maxLevel !== undefined) out.maxLevel = externalMaxLevel(o.maxLevel)
  if (o.callbackUrl !== undefined) {
    out.callbackUrl =
      o.callbackUrl === null ? null : boundedText(o, 'callbackUrl', BOT_WEBHOOK_URL_CHARS)
  }
  if (o.enabled !== undefined) out.enabled = flag(o, 'enabled')
  if (o.authMode !== undefined) {
    if (!isBotWebhookAuthMode(o.authMode)) {
      throw invalidParams('authMode must be signature, token or none')
    }
    out.authMode = o.authMode
  }
  if (o.authHeader !== undefined) {
    out.authHeader =
      o.authHeader === null ? null : boundedText(o, 'authHeader', BOT_WEBHOOK_AUTH_HEADER_CHARS)
  }
  if (o.project !== undefined) {
    if (o.project === null) {
      out.project = null
    } else {
      const project = parseBotChannelProject(o.project)
      if (!project) throw invalidParams('project must name a project with its path')
      out.project = project
    }
  }
  return out
}

/** Validates a Bot's whole list of grants. */
export function botGrants(value: unknown): BotGrant[] {
  if (!Array.isArray(value) || value.length > BOT_MAX_GRANTS || !value.every(isBotGrant)) {
    throw invalidParams(`grants must be a list of at most ${BOT_MAX_GRANTS} valid grants`)
  }
  return value
}

export function botChatStart(value: unknown): BotChatStart {
  const o = fields(value)
  for (const key of Object.keys(o)) {
    if (key !== 'agentId' && key !== 'model' && key !== 'effort' && key !== 'mode') {
      throw invalidParams(`Unknown chat start option "${key}"`)
    }
  }
  return {
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
    ...(o.model === undefined ? {} : { model: o.model === null ? null : string(o, 'model', 200) }),
    ...(o.effort === undefined
      ? {}
      : { effort: o.effort === null ? null : string(o, 'effort', 200) }),
    ...(o.mode === undefined ? {} : { mode: o.mode === null ? null : string(o, 'mode', 200) }),
  }
}

export function grantLevel(value: unknown): BotGrantLevel {
  if (!isBotGrantLevel(value)) throw invalidParams('level must be read, write, commands or full')
  return value
}

/** Validates input parameters for creating a Bot. */
export function botDraft(value: unknown): BotDraft {
  const o = fields(value)
  const name = string(o, 'name', BOT_NAME_CHARS)
  const handle = string(o, 'handle', 32).toLowerCase()
  if (!isBotHandle(handle)) {
    throw invalidParams('handle must start with a letter or digit and use a-z, 0-9, -, _')
  }
  const description =
    o.description === undefined ? undefined : boundedText(o, 'description', BOT_DESCRIPTION_CHARS)
  const avatar = o.avatar === undefined ? undefined : normalizeBotAvatar(o.avatar)
  if (avatar === null) throw invalidParams('avatar is invalid')
  if (
    o.authorizedHosts !== undefined &&
    (!Array.isArray(o.authorizedHosts) ||
      o.authorizedHosts.length > BOT_MAX_AUTHORIZED_HOSTS ||
      !o.authorizedHosts.every(isBotAuthorizedHost))
  ) {
    throw invalidParams('authorizedHosts must be a list of valid computer/project permissions')
  }
  if (
    o.unassignedTargetPolicy !== undefined &&
    !isBotUnassignedTargetPolicy(o.unassignedTargetPolicy)
  ) {
    throw invalidParams('unassignedTargetPolicy must be ask or deny')
  }
  if (o.targetMode !== undefined && !isBotTargetMode(o.targetMode)) {
    throw invalidParams('targetMode must be local, selected, or all')
  }
  if (
    o.targets !== undefined &&
    (!Array.isArray(o.targets) ||
      o.targets.length > BOT_MAX_TARGETS ||
      !o.targets.every(isBotTargetRef))
  ) {
    throw invalidParams('targets must be a list of valid computer/project references')
  }
  if (o.scope !== undefined && !isPermissionScope(o.scope)) {
    throw invalidParams('scope is invalid')
  }
  let ownerPermissionMode: WorkflowPermissionMode | null | undefined
  if (o.ownerPermissionMode !== undefined) {
    if (o.ownerPermissionMode === null) {
      ownerPermissionMode = null
    } else if (isWorkflowPermissionMode(o.ownerPermissionMode)) {
      ownerPermissionMode = o.ownerPermissionMode
    } else {
      throw invalidParams(
        'ownerPermissionMode must be ask, accept-edits, auto, full-access or null',
      )
    }
  }
  const limits =
    o.limits === undefined
      ? undefined
      : normalizeBotLimits(fields(o.limits) as Partial<BotDraft['limits']>)
  const roleMarkdown =
    o.roleMarkdown === undefined ? undefined : boundedText(o, 'roleMarkdown', BOT_ROLE_CHARS)
  const createdBy = o.createdBy === undefined ? undefined : normalizeBotCreatedBy(o.createdBy)
  if (o.createdBy !== undefined && !createdBy) {
    throw invalidParams('createdBy is invalid')
  }
  return {
    name,
    handle,
    ...(description === undefined ? {} : { description }),
    ...(avatar ? { avatar } : {}),
    agentId: agentId(o),
    ...(o.model === undefined ? {} : { model: o.model === null ? null : string(o, 'model', 200) }),
    ...(o.effort === undefined
      ? {}
      : { effort: o.effort === null ? null : string(o, 'effort', 200) }),
    ...(o.chatLevel === undefined ? {} : { chatLevel: grantLevel(o.chatLevel) }),
    ...(o.showWorkInProjects === undefined
      ? {}
      : { showWorkInProjects: flag(o, 'showWorkInProjects') }),
    ...(o.syncMode === undefined
      ? {}
      : isBotSyncMode(o.syncMode)
        ? { syncMode: o.syncMode }
        : (() => {
            throw invalidParams('syncMode must be single_host or replica')
          })()),
    ...(o.grants === undefined ? {} : { grants: botGrants(o.grants) }),
    ...(o.authorizedHosts === undefined ? {} : { authorizedHosts: o.authorizedHosts }),
    ...(o.unassignedTargetPolicy === undefined
      ? {}
      : { unassignedTargetPolicy: o.unassignedTargetPolicy }),
    ...(o.targetMode === undefined ? {} : { targetMode: o.targetMode }),
    ...(o.targets === undefined ? {} : { targets: o.targets }),
    ...(o.scope === undefined ? {} : { scope: o.scope }),
    ...(ownerPermissionMode === undefined ? {} : { ownerPermissionMode }),
    ...(limits === undefined ? {} : { limits }),
    ...(roleMarkdown === undefined ? {} : { roleMarkdown }),
    ...(createdBy ? { createdBy } : {}),
  }
}

/** Validates partial update parameters for editing a Bot. */
export function botChanges(value: unknown): BotChanges {
  const o = fields(value)
  const known = new Set([
    'name',
    'handle',
    'description',
    'avatar',
    'agentId',
    'model',
    'effort',
    'grants',
    'authorizedHosts',
    'unassignedTargetPolicy',
    'targetMode',
    'targets',
    'scope',
    'ownerPermissionMode',
    'limits',
    'paused',
    'roleMarkdown',
    'expectedRoleHash',
    'chatLevel',
    'notify',
    'collab',
    'showWorkInProjects',
    'syncMode',
  ])
  for (const key of Object.keys(o)) {
    if (!known.has(key)) throw invalidParams(`Unknown Bot change "${key}"`)
  }
  const changes: BotChanges = {}
  if (o.name !== undefined) changes.name = string(o, 'name', BOT_NAME_CHARS)
  if (o.handle !== undefined) {
    const handle = string(o, 'handle', 32).toLowerCase()
    if (!isBotHandle(handle)) {
      throw invalidParams('handle must start with a letter or digit and use a-z, 0-9, -, _')
    }
    changes.handle = handle
  }
  if (o.description !== undefined) {
    changes.description = boundedText(o, 'description', BOT_DESCRIPTION_CHARS)
  }
  if (o.avatar !== undefined) {
    const avatar = normalizeBotAvatar(o.avatar)
    if (!avatar) throw invalidParams('avatar is invalid')
    changes.avatar = avatar
  }
  if (o.agentId !== undefined) changes.agentId = agentId(o)
  if (o.chatLevel !== undefined) {
    changes.chatLevel = o.chatLevel === null ? null : grantLevel(o.chatLevel)
  }
  if (o.model !== undefined) {
    changes.model = o.model === null ? null : string(o, 'model', 200)
  }
  if (o.effort !== undefined) {
    changes.effort = o.effort === null ? null : string(o, 'effort', 200)
  }
  if (o.grants !== undefined) changes.grants = botGrants(o.grants)
  if (o.authorizedHosts !== undefined) {
    if (
      !Array.isArray(o.authorizedHosts) ||
      o.authorizedHosts.length > BOT_MAX_AUTHORIZED_HOSTS ||
      !o.authorizedHosts.every(isBotAuthorizedHost)
    ) {
      throw invalidParams('authorizedHosts must be a list of valid computer/project permissions')
    }
    changes.authorizedHosts = o.authorizedHosts
  }
  if (o.unassignedTargetPolicy !== undefined) {
    if (!isBotUnassignedTargetPolicy(o.unassignedTargetPolicy)) {
      throw invalidParams('unassignedTargetPolicy must be ask or deny')
    }
    changes.unassignedTargetPolicy = o.unassignedTargetPolicy
  }
  if (o.targetMode !== undefined) {
    if (!isBotTargetMode(o.targetMode)) {
      throw invalidParams('targetMode must be local, selected, or all')
    }
    changes.targetMode = o.targetMode
  }
  if (o.targets !== undefined) {
    if (
      !Array.isArray(o.targets) ||
      o.targets.length > BOT_MAX_TARGETS ||
      !o.targets.every(isBotTargetRef)
    ) {
      throw invalidParams('targets must be a list of valid computer/project references')
    }
    changes.targets = o.targets
  }
  if (o.scope !== undefined) {
    if (!isPermissionScope(o.scope)) throw invalidParams('scope is invalid')
    changes.scope = o.scope
  }
  if (o.ownerPermissionMode !== undefined) {
    if (o.ownerPermissionMode === null) {
      changes.ownerPermissionMode = null
    } else if (isWorkflowPermissionMode(o.ownerPermissionMode)) {
      changes.ownerPermissionMode = o.ownerPermissionMode
    } else {
      throw invalidParams(
        'ownerPermissionMode must be ask, accept-edits, auto, full-access or null',
      )
    }
  }
  if (o.limits !== undefined) {
    changes.limits = fields(o.limits) as BotChanges['limits']
  }
  if (o.paused !== undefined) changes.paused = flag(o, 'paused')
  if (o.roleMarkdown !== undefined) {
    changes.roleMarkdown = boundedText(o, 'roleMarkdown', BOT_ROLE_CHARS)
  }
  if (o.expectedRoleHash !== undefined) {
    const hash = string(o, 'expectedRoleHash', 128)
    if (!/^[a-f0-9]{64}$/i.test(hash)) {
      throw invalidParams('expectedRoleHash must be a 64-character hex SHA-256 hash')
    }
    changes.expectedRoleHash = hash.toLowerCase()
  }
  if (o.notify !== undefined) {
    const notify = fields(o.notify)
    const moments = ['waiting', 'done', 'failed'] as const
    for (const key of Object.keys(notify)) {
      if (!(moments as readonly string[]).includes(key)) {
        throw invalidParams(`Unknown notification "${key}"`)
      }
    }
    changes.notify = {}
    for (const key of moments) {
      if (notify[key] !== undefined) changes.notify[key] = flag(notify, key)
    }
  }
  if (o.collab !== undefined) {
    const collab = fields(o.collab)
    for (const key of Object.keys(collab)) {
      if (key !== 'acceptHandoffs' && key !== 'private' && key !== 'exceptions') {
        throw invalidParams(`Unknown collaboration setting "${key}"`)
      }
    }
    changes.collab = {}
    if (collab.acceptHandoffs !== undefined) {
      changes.collab.acceptHandoffs = flag(collab, 'acceptHandoffs')
    }
    if (collab.private !== undefined) changes.collab.private = flag(collab, 'private')
    if (collab.exceptions !== undefined) {
      const list = collab.exceptions
      if (!Array.isArray(list) || list.length > BOT_MAX_PRIVATE_EXCEPTIONS) {
        throw invalidParams('exceptions must be a list of Bot ids.')
      }
      changes.collab.exceptions = list.map((id) => {
        if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
          throw invalidParams('exceptions must be a list of Bot ids.')
        }
        return id
      })
    }
  }
  if (o.showWorkInProjects !== undefined) {
    changes.showWorkInProjects = flag(o, 'showWorkInProjects')
  }
  if (o.syncMode !== undefined) {
    if (!isBotSyncMode(o.syncMode)) {
      throw invalidParams('syncMode must be single_host or replica')
    }
    changes.syncMode = o.syncMode
  }
  return changes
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

/** A moved Bot's shape; the Bot manager reads its definition and requests as it reads its own. */
export function botMoveBundle(params: unknown): BotMoveBundle {
  const o = fields(params)
  const files = (key: string): BotMoveFile[] => {
    const list = o[key]
    if (!Array.isArray(list) || list.length > 100_000) throw invalidParams(`${key} must be a list`)
    return list.map((item) => {
      const f = fields(item)
      return { path: string(f, 'path', 1024), data: string(f, 'data', 32 * 1024 * 1024) }
    })
  }
  const bot = o.bot
  if (typeof bot !== 'object' || bot === null || Array.isArray(bot)) {
    throw invalidParams('bot must be an object')
  }
  if (!Array.isArray(o.requests) || o.requests.length > 10_000) {
    throw invalidParams('requests must be a list')
  }
  let avatar: BotMoveBundle['avatar'] = null
  if (o.avatar !== null && o.avatar !== undefined) {
    const a = fields(o.avatar)
    avatar = { fileName: string(a, 'fileName', 64), data: string(a, 'data', 200_000) }
  }
  return {
    toHostId: string(o, 'toHostId', ID_CHARS),
    bot: bot as BotMoveBundle['bot'],
    roleMarkdown: typeof o.roleMarkdown === 'string' ? o.roleMarkdown : '',
    avatar,
    memory: files('memory'),
    workspace: files('workspace'),
    requests: o.requests as BotMoveBundle['requests'],
  }
}

export function miniAppId(o: Fields): string {
  const id = string(o, 'id', ID_CHARS)
  if (!APP_ID.test(id)) throw invalidParams('id is not the id of an app')
  return id
}

/** Headers or protocols of a page's request: text alone, within what a server would take. */
export function textRecord(o: Fields, key: string): Record<string, string> {
  const entries = Object.entries(fields(o[key]))
  if (entries.length > 100 || entries.some(([, value]) => typeof value !== 'string')) {
    throw invalidParams(`${key} must be at most 100 names with text`)
  }
  return Object.fromEntries(entries) as Record<string, string>
}

export function optionalBase64(o: Fields, key: string, bytes: number): string | undefined {
  const value = optionalString(o, key, Math.ceil(bytes / 3) * 4)
  if (value !== undefined && !BASE64.test(value)) throw invalidParams(`${key} must be base64`)
  return value
}

export function flag(o: Fields, key: string): boolean {
  const value = optionalFlag(o, key)
  if (value === undefined) throw invalidParams(`${key} must be a boolean`)
  return value
}

/** A browser call's or a site question's id, which the side that made it gave. */
export function callId(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a whole number from 1`)
  }
  return value
}

export const ORIGIN_ANSWERS: ReadonlySet<unknown> = new Set<BrowserOriginAnswer>([
  'session',
  'project',
  'deny',
  'timeout',
])

export const ORIGIN_DECISIONS: ReadonlySet<unknown> = new Set<BrowserOriginDecision>([
  'session',
  'project',
  'deny',
])

/** An http(s) origin as a browser names it: scheme, host and port alone. */
export function isOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
  } catch {
    return false
  }
}

export function artifactId(o: Fields): string {
  const value = string(o, 'id', ID_CHARS)
  if (!ARTIFACT_ID.test(value)) throw invalidParams('id is not an artifact id')
  return value
}

export function version(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a version, a whole number from 1`)
  }
  return value
}

export const ELEMENT_TAG = /^[a-z][a-z0-9-]{0,31}$/

export const PAGE_NAME_CHARS = 200

export const MAX_OFFSET = 64 * 1024 * 1024

export const SENT_THREADS = 1_000

export function htmlPath(o: Fields, key: string): string {
  const value = o[key]
  if (typeof value !== 'string' || artifactPathProblem(value) !== null || !isHtmlPath(value)) {
    throw invalidParams(`${key} must be the path of one of the artifact's HTML files`)
  }
  return value
}

export function offset(o: Fields, key: string): number {
  const value = o[key]
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_OFFSET) {
    throw invalidParams(`${key} must be an offset in the file`)
  }
  return value as number
}

export function threadId(o: Fields): string {
  const value = string(o, 'threadId', ID_CHARS)
  if (!THREAD_ID.test(value)) throw invalidParams('threadId is not a thread id')
  return value
}

export function commentIndex(o: Fields): number {
  const value = o.commentN
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams('commentN must be a non-negative integer')
  }
  return value
}

export function commentBody(o: Fields): string {
  const value = o.body
  if (typeof value !== 'string' || value.trim() === '' || longer(value, COMMENT_CHARS)) {
    throw invalidParams(t('validate.commentBody', { max: COMMENT_CHARS }))
  }
  return value
}

/** An anchor's file: one of the artifact's HTML files, or a document's Markdown. */
export function anchorPath(o: Fields): string {
  return o.path === DOCUMENT_ENTRY ? DOCUMENT_ENTRY : htmlPath(o, 'path')
}

/** A new thread's anchor: what the page reported, checked and capped; never already missing. */
export function commentAnchor(value: unknown): CommentAnchor {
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

export const IMAGE_MIME = /^image\/[a-z0-9][a-z0-9.+-]*$/i

export const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

export function contentRef(value: unknown, at: string): { ref: ContentRef; bytes: number } {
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

export const THUMB = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/

/** Validates optional image attachments on `sessions.sideAsk`. */
export function sideImages(value: unknown): { images?: SideChatImageInput[]; bytes: number } {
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

/** Params that hold at most a `refresh` flag, which skips a cache. */
export function marketRead(params: unknown): { refresh?: boolean; cached?: boolean } {
  const o = params === undefined || params === null ? {} : fields(params)
  const refresh = optionalFlag(o, 'refresh')
  const cached = optionalFlag(o, 'cached')
  return {
    ...(refresh === undefined ? {} : { refresh }),
    ...(cached === undefined ? {} : { cached }),
  }
}

// What a report to the Kettu Marketplace says at most, as the service takes it.
export const REPORT_CHARS = 2_000

/** A server Kettu keeps: a registry name, `manual:` and a UUID, or `kettu:` and a listing id. */
export function mcpChoices(params: unknown): { choices: McpImportChoice[] } {
  const { choices } = fields(params)
  if (!Array.isArray(choices) || choices.length === 0 || choices.length > 100) {
    throw invalidParams('Choose between 1 and 100 MCP servers.')
  }
  return {
    choices: choices.map((value: unknown) => {
      const row = fields(value)
      const id = string(row, 'id', ID_CHARS)
      const name = string(row, 'name', 48)
      const sourceId = row.sourceId === undefined ? undefined : string(row, 'sourceId', 64)
      const another = optionalFlag(row, 'another')
      const { agents } = row
      if (agents !== 'all' && (!Array.isArray(agents) || agents.length > 250)) {
        throw invalidParams('Pick all agents or a list of agents.')
      }
      return {
        id,
        name,
        sourceId,
        another,
        agents:
          agents === 'all' ? agents : agents.map((agent: unknown) => agentId({ agentId: agent })),
      }
    }),
  }
}

/** A library server's id of any source; the host looks it up among those it keeps. */
export function libraryServerId(o: Fields): string {
  return string(o, 'serverId', ID_CHARS)
}

/** Which of a server's calls to read: metadata only, so nothing here reaches a server. */
export function mcpCallQuery(params: unknown): import('@shared/mcp-insight').McpCallQuery {
  const o = fields(params)
  const query: import('@shared/mcp-insight').McpCallQuery = { serverId: libraryServerId(o) }
  const failed = optionalFlag(o, 'failed')
  if (failed !== undefined) query.failed = failed
  if (o.since !== undefined) query.since = time(o, 'since')
  if (o.before !== undefined) query.before = time(o, 'before')
  const text = optionalString(o, 'query', 200)
  if (text !== undefined) query.query = text
  if (o.limit !== undefined) {
    const limit = o.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw invalidParams('limit must be a whole number from 1 to 500')
    }
    query.limit = limit
  }
  return query
}

export function marketServerId(o: Fields): string {
  const id = string(o, 'serverId', ID_CHARS)
  if (
    !/^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/.test(id) &&
    !/^manual:[0-9a-f-]{36}$/.test(id) &&
    !(id.startsWith('kettu:') && LISTING_ID.test(id.slice('kettu:'.length)))
  ) {
    throw invalidParams('serverId is not a server Kettu keeps')
  }
  return id
}

// A token as RFC 9110 defines a field name.
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export const PROBE_HEADERS = 64

export const HEADER_VALUE_CHARS = 4_096

/** A URL being added by hand, as the settings would keep it. */
export function serverUrl(o: Fields): string {
  const url = string(o, 'url', URL_CHARS)
  const parsed = URL.parse(url)
  if (
    !parsed ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname ||
    /\s/.test(url)
  ) {
    throw invalidParams('url must be an http or https URL')
  }
  return url
}

/** The headers typed for a server, each named once and on one line, as a request may send them. */
export function probeHeaders(raw: unknown): { name: string; value: string }[] {
  if (!Array.isArray(raw) || raw.length > PROBE_HEADERS) {
    throw invalidParams(`headers must list at most ${PROBE_HEADERS} headers`)
  }
  const seen = new Set<string>()
  return raw.map((entry) => {
    const o = fields(entry)
    const name = string(o, 'name', 128)
    if (!HEADER_NAME.test(name)) throw invalidParams('A header name is not a token')
    if (seen.has(name.toLowerCase())) throw invalidParams(`The header ${name} is named twice`)
    seen.add(name.toLowerCase())
    const { value } = o
    if (typeof value !== 'string' || value.length > HEADER_VALUE_CHARS || /[\0\r\n]/.test(value)) {
      throw invalidParams(`The header ${name} must have a value of one line`)
    }
    return { name, value }
  })
}

/** A listing of the Kettu Marketplace, by its opaque id. */
export function listingId(o: Fields): string {
  const id = string(o, 'id', ID_CHARS)
  if (!LISTING_ID.test(id)) throw invalidParams('id is not a listing of the Kettu Marketplace')
  return id
}

/** Where a skill to add comes from: the catalog, a github.com URL or a folder on the host. */
export function skillSource(value: unknown, platform: Platform): SkillSource {
  const o = fields(value)
  if (o.kind === 'catalog') {
    const id = string(o, 'id', ID_CHARS)
    if (!catalogSkillId(id)) throw invalidParams('id is not a skill of the catalog')
    return { kind: 'catalog', id }
  }
  if (o.kind === 'github') {
    const url = string(o, 'url', URL_CHARS).trim()
    if (!url.startsWith('https://github.com/') || /\s/.test(url)) {
      throw invalidParams('url must be a https://github.com/ address')
    }
    return { kind: 'github', url }
  }
  if (o.kind === 'local') return { kind: 'local', path: absolutePath(o, 'path', platform) }
  if (o.kind === 'kettu') return { kind: 'kettu', id: listingId(o) }
  throw invalidParams('source.kind must be catalog, github, local or kettu')
}

/** Where a plugin comes from: a folder on the host, a github.com URL or a listing. */
export function pluginSource(value: unknown, platform: Platform): PluginSource {
  const o = fields(value)
  if (o.kind === 'local') return { kind: 'local', path: absolutePath(o, 'path', platform) }
  if (o.kind === 'github') {
    const url = string(o, 'url', URL_CHARS).trim()
    if (!url.startsWith('https://github.com/') || /\s/.test(url)) {
      throw invalidParams('url must be a https://github.com/ address')
    }
    return { kind: 'github', url }
  }
  if (o.kind === 'kettu') return { kind: 'kettu', id: listingId(o) }
  throw invalidParams('source.kind must be local, github or kettu')
}

export function installedPlugin(params: unknown): { pluginId: string } {
  const id = string(fields(params), 'pluginId', ID_CHARS)
  if (!PLUGIN_ID.test(id)) throw invalidParams('pluginId is not a plugin')
  return { pluginId: id }
}

/** The plugin and view a request names, and the parameters the view is opened with. */
export function pluginView(params: unknown): { pluginId: string; viewId: string } {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const viewId = string(o, 'viewId', 64)
  if (!PLUGIN_VIEW_ID.test(viewId)) throw invalidParams('viewId is not a view')
  return { pluginId, viewId }
}

export function pluginEditor(params: unknown): HostParams<'plugins.editorPage'> {
  const { pluginId } = installedPlugin(params)
  const editorId = string(fields(params), 'editorId', 64)
  if (!FILE_EDITOR_ID.test(editorId)) throw invalidParams('editorId is not an id')
  return { pluginId, editorId }
}

export function pluginActionRun(params: unknown): HostParams<'plugins.actionRun'> {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const actionId = string(o, 'actionId', 64)
  if (!PLUGIN_ACTION_ID.test(actionId)) throw invalidParams('actionId is not an id')
  return { pluginId, actionId }
}

export function viewParams(params: unknown): PluginViewParams {
  try {
    return parseViewParams(fields(params).params, 'params')
  } catch (error) {
    if (error instanceof ViewDataError) throw invalidParams(error.message)
    throw error
  }
}

export function refId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_REF_ID.test(value)) throw invalidParams(`${key} is not an id`)
  return value
}

export function pluginViewAction(params: unknown): HostParams<'plugins.viewAction'> {
  const o = fields(params)
  const action = string(o, 'action', 64)
  if (!PLUGIN_ACTION_ID.test(action)) throw invalidParams('action is not an id')
  const row = optionalString(o, 'row', PLUGIN_VIEW_LIMITS.rowId)
  let values: PluginFormValues | undefined
  if (o.values !== undefined) {
    try {
      values = parseFormValues(o.values, 'values')
    } catch (error) {
      if (error instanceof ViewDataError) throw invalidParams(error.message)
      throw error
    }
  }
  return {
    ...pluginView(params),
    params: viewParams(params),
    action,
    ...(row === undefined ? {} : { row }),
    ...(values === undefined ? {} : { values }),
  }
}

export function pluginSettingKey(o: Fields): string {
  const key = string(o, 'key', 64)
  if (!PLUGIN_SETTING_KEY.test(key)) throw invalidParams('key is not a setting key')
  return key
}

export function pluginChannelKinds(params: unknown): HostParams<'plugins.setChannelKinds'> {
  const o = fields(params)
  const channel = string(o, 'channel', 64)
  if (!PLUGIN_CHANNEL_ID.test(channel)) throw invalidParams('channel is not a channel id')
  const { kinds } = o
  if (!Array.isArray(kinds) || kinds.length > PLUGIN_NOTICE_KINDS.length) {
    throw invalidParams('kinds must be a list of notice kinds')
  }
  for (const kind of kinds as unknown[]) {
    if (!isPluginNoticeKind(kind)) {
      throw invalidParams(`kinds takes only ${PLUGIN_NOTICE_KINDS.join(', ')}`)
    }
  }
  return { ...installedPlugin(params), channel, kinds: kinds as PluginNoticeKind[] }
}

/** The agents a plugin's tools go to: "all", or a list of agent ids. */
export function pluginToolAgents(params: unknown): HostParams<'plugins.setToolAgents'> {
  const { agents } = fields(params)
  if (agents === 'all') return { ...installedPlugin(params), agents }
  if (!Array.isArray(agents) || agents.length > 64 || !agents.every(isAgentId)) {
    throw invalidParams('agents must be "all" or a list of agents')
  }
  return { ...installedPlugin(params), agents: [...new Set(agents)] }
}

export function pluginToken(params: unknown): { token: string } {
  const token = string(fields(params), 'token', ID_CHARS)
  if (!PLUGIN_TOKEN.test(token)) throw invalidParams('token must name an inspected plugin')
  return { token }
}

export function listingVersion(o: Fields): string {
  const version = string(o, 'version', 64)
  if (!VERSION.test(version)) throw invalidParams('version is not a version such as 1.2.0')
  return version
}

export function publisherHandle(o: Fields, key: string): string | undefined {
  const handle = optionalString(o, key, 32)
  if (handle !== undefined && !HANDLE.test(handle)) {
    throw invalidParams(`${key} must be lowercase letters, digits and hyphens`)
  }
  return handle
}

/** One line of a listing, such as its name: not empty, without a line break. */
export function listingLine(o: Fields, key: string, max: number): string | undefined {
  const value = optionalString(o, key, max)
  if (value !== undefined && (value.trim() === '' || /[\r\n]/.test(value))) {
    throw invalidParams(`${key} must be one line of text`)
  }
  return value
}

export const LISTING_VISIBILITIES: readonly unknown[] = ['public', 'private', 'unlisted']

export function listingChange(value: unknown): ListingChange {
  const o = fields(value)
  const name = listingLine(o, 'name', LISTING_NAME_CHARS)
  const description = listingLine(o, 'description', LISTING_DESCRIPTION_CHARS)
  if (
    o.about !== undefined &&
    (typeof o.about !== 'string' || o.about.length > LISTING_ABOUT_CHARS)
  ) {
    throw invalidParams(`about must be a string of at most ${LISTING_ABOUT_CHARS} characters`)
  }
  if (o.visibility !== undefined && !LISTING_VISIBILITIES.includes(o.visibility)) {
    throw invalidParams('visibility must be public, private or unlisted')
  }
  const change: ListingChange = {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(o.about !== undefined ? { about: o.about as string } : {}),
    ...(o.visibility !== undefined ? { visibility: o.visibility as ListingVisibility } : {}),
  }
  if (Object.keys(change).length === 0) throw invalidParams('change names nothing to change')
  return change
}

// What one import names: each agent's memory of each project, and the entries ticked for global.
export const MEMORY_IMPORT_SOURCES = 1_000

export const MEMORY_IMPORT_KEYS = 10_000

export function memoryScope(value: unknown, platform: Platform): MemoryScope {
  if (!isMemoryScope(value)) {
    throw invalidParams(
      'scope must be { layer: global }, { layer: project, project }, or { layer: bot, botId }',
    )
  }
  if (value.layer === 'global') return { layer: 'global' }
  if (value.layer === 'bot') return { layer: 'bot', botId: value.botId }
  return { layer: 'project', project: absolutePath(value, 'project', platform) }
}

export function memoryId(o: Fields, key = 'id'): string {
  const value = o[key]
  if (!isMemoryEntryId(value)) {
    throw invalidParams(`${key} is not a memory id`)
  }
  return value
}

export function memoryBackendId(o: Fields, key = 'backendId'): MemoryBackendId {
  const value = o[key]
  if (!isValidMemoryBackendId(value)) {
    throw invalidParams(`${key} must be "builtin" or a valid plugin memory backend id`)
  }
  return value
}

export function memoryListParams(
  params: unknown,
  platform: Platform,
): { scope: MemoryScope; query?: string; offset?: number; limit?: number } {
  const o = fields(params)
  const out: { scope: MemoryScope; query?: string; offset?: number; limit?: number } = {
    scope: memoryScope(o.scope, platform),
  }
  if (o.query !== undefined) {
    if (typeof o.query !== 'string' || longer(o.query, PLUGIN_MEMORY_LIMITS.maxQueryChars)) {
      throw invalidParams(`query must be at most ${PLUGIN_MEMORY_LIMITS.maxQueryChars} characters`)
    }
    out.query = o.query
  }
  if (o.offset !== undefined) {
    if (typeof o.offset !== 'number' || !Number.isSafeInteger(o.offset) || o.offset < 0) {
      throw invalidParams('offset must be a non-negative integer')
    }
    out.offset = o.offset
  }
  if (o.limit !== undefined) {
    if (
      typeof o.limit !== 'number' ||
      !Number.isSafeInteger(o.limit) ||
      o.limit < 1 ||
      o.limit > PLUGIN_MEMORY_LIMITS.maxListLimit
    ) {
      throw invalidParams(
        `limit must be an integer between 1 and ${PLUGIN_MEMORY_LIMITS.maxListLimit}`,
      )
    }
    out.limit = o.limit
  }
  return out
}

export function memoryProviders(params: unknown): MemoryProvidersConfig {
  const o = fields(params)
  const defaultBackend = memoryBackendId(o, 'defaultBackend')
  if (o.layerOverrides === undefined) return { defaultBackend }
  const rawOverrides = fields(o.layerOverrides)
  const layerOverrides: MemoryLayerOverrides = {}
  for (const [key, value] of Object.entries(rawOverrides)) {
    if (!(MEMORY_LAYERS as readonly string[]).includes(key)) {
      throw invalidParams(`Unknown memory layer ${key}`)
    }
    const layer = key as MemoryLayer
    if (value === null || value === undefined) {
      layerOverrides[layer] = null
      continue
    }
    if (!isValidMemoryBackendId(value)) {
      throw invalidParams(`layerOverrides.${layer} must be a valid backend id or null`)
    }
    layerOverrides[layer] = value
  }
  return { defaultBackend, layerOverrides }
}

export function memoryText(o: Fields, key: string, max: number, blank: boolean): string {
  const value = o[key]
  if (typeof value !== 'string' || longer(value, max) || (!blank && value.trim() === '')) {
    throw invalidParams(`${key} must be ${blank ? 0 : 1} to ${max} characters`)
  }
  return value
}

export function memoryDraft(value: unknown): MemoryDraft {
  const o = fields(value)
  return {
    title: memoryText(o, 'title', MEMORY_TITLE_CHARS, false),
    description: memoryText(o, 'description', MEMORY_DESCRIPTION_CHARS, true),
    body: memoryText(o, 'body', MEMORY_BODY_CHARS, true),
  }
}

export function optionalSwitchRole(o: Record<string, unknown>): string | null | undefined {
  if (o.role === undefined) return undefined
  if (o.role === null) return null
  return string(o, 'role', ID_CHARS)
}

export function roleSlug(o: Record<string, unknown>, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_ITEM_NAME.test(value) || value.includes('..')) {
    throw invalidParams(t('roles.invalidSlug'))
  }
  return value
}

export function roleNeedList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 20) {
    throw invalidParams(`${field} must be a list of at most 20 names`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
      throw invalidParams(`${field} must contain non-empty names of at most 200 characters`)
    }
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

export function roleSave(params: unknown): HostParams<'roles.save'> {
  const o = fields(params)
  const slug = roleSlug(o, 'slug')
  const previousSlug = o.previousSlug === undefined ? undefined : roleSlug(o, 'previousSlug')
  if (typeof o.title !== 'string') throw invalidParams('title must be a string')
  if (o.title.length > ROLE_TITLE_CHARS * 2) {
    throw invalidParams(t('validate.tooLong', { key: 'title', max: ROLE_TITLE_CHARS }))
  }
  let description: string | undefined
  if (o.description !== undefined) {
    if (typeof o.description !== 'string') throw invalidParams('description must be a string')
    if (o.description.length > ROLE_DESCRIPTION_CHARS * 2) {
      throw invalidParams(
        t('validate.tooLong', { key: 'description', max: ROLE_DESCRIPTION_CHARS }),
      )
    }
    description = o.description
  }
  let suggests: HostParams<'roles.save'>['suggests']
  if (o.suggests !== undefined) {
    const raw = fields(o.suggests)
    const next: NonNullable<HostParams<'roles.save'>['suggests']> = {}
    for (const key of ['agent', 'model', 'effort'] as const) {
      const value = raw[key]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string') throw invalidParams(`suggests.${key} must be a string`)
      if (value.length > ROLE_SUGGESTION_CHARS) {
        throw invalidParams(
          t('validate.tooLong', { key: `suggests.${key}`, max: ROLE_SUGGESTION_CHARS }),
        )
      }
      if (value.trim() !== '') next[key] = value
    }
    suggests = next
  }
  let needs: HostParams<'roles.save'>['needs']
  if (o.needs !== undefined) {
    const raw = fields(o.needs)
    needs = {
      skills: roleNeedList(raw.skills, 'needs.skills'),
      mcp: roleNeedList(raw.mcp, 'needs.mcp'),
    }
  }
  if (typeof o.body !== 'string') throw invalidParams('body must be a string')
  if (o.body.trim() === '') throw invalidParams(t('roles.noInstructions'))
  if (Buffer.byteLength(o.body, 'utf8') > ROLE_FILE_BYTES) {
    throw invalidParams(t('roles.tooLarge', { bytes: ROLE_FILE_BYTES }))
  }
  return {
    slug,
    ...(previousSlug !== undefined ? { previousSlug } : {}),
    title: o.title,
    ...(description !== undefined ? { description } : {}),
    ...(suggests !== undefined ? { suggests } : {}),
    ...(needs !== undefined ? { needs } : {}),
    body: o.body,
  }
}

// Request shapes many topics take, bound to the host platform.
export function shortcuts(platform: Platform) {
  const project = (params: unknown): { projectPath: string } => ({
    projectPath: absolutePath(fields(params), 'projectPath', platform),
  })
  const watching = (params: unknown): { projectPath: string; watcher?: string } => {
    const o = fields(params)
    const watcher = optionalString(o, 'watcher', ID_CHARS)
    return {
      projectPath: absolutePath(o, 'projectPath', platform),
      ...(watcher === undefined ? {} : { watcher }),
    }
  }
  const folder = (params: unknown): { path: string } => ({
    path: absolutePath(fields(params), 'path', platform),
  })
  const session = (params: unknown): { sessionId: string } => ({
    sessionId: sessionId(fields(params)),
  })
  const agent = (params: unknown): { agentId: AgentId } => ({ agentId: agentId(fields(params)) })
  const agentWithForce = (params: unknown): { agentId: AgentId; force?: boolean } => {
    const o = fields(params)
    const force = optionalFlag(o, 'force')
    return { agentId: agentId(o), ...(force !== undefined ? { force } : {}) }
  }
  const artifact = (params: unknown): { id: string } => ({ id: artifactId(fields(params)) })
  const app = (params: unknown): { id: string } => ({ id: miniAppId(fields(params)) })
  const queueItem = (params: unknown): { sessionId: string; itemId: string } => {
    const o = fields(params)
    return { sessionId: sessionId(o), itemId: string(o, 'itemId', ID_CHARS) }
  }
  const mediaFile = (o: Fields): { projectPath: string; path: string } => {
    const written = string(o, 'path', PATH_CHARS)
    if (written.includes('\0')) throw invalidParams('path contains a NUL character')
    return { projectPath: absolutePath(o, 'projectPath', platform), path: written }
  }
  return {
    project,
    watching,
    folder,
    session,
    agent,
    agentWithForce,
    artifact,
    app,
    queueItem,
    mediaFile,
  }
}
