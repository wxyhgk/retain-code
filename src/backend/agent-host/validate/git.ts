// Git: status, commits, branches, stashes, tags, pull requests and the autofix loop.

import {
  GIT_GRAPH_MAX_LIMIT,
  GIT_GRAPH_MAX_SKIP,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  isRepositoryName,
  isValidStashOid,
  isValidStashRef,
  isValidTagName,
  MAX_PUSH_TAGS,
  MAX_STASH_MESSAGE_LENGTH,
  type CheckRun,
  type PullRequest,
  type PullRequestAuthor,
  type PullRequestState,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import { branchFormatProblem } from '@shared/branch-name'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import {
  ID_CHARS,
  PATH_CHARS,
  URL_CHARS,
  absolutePath,
  fields,
  flag,
  nonNegInt,
  none,
  objectId,
  optionalFlag,
  optionalString,
  shortcuts,
  string,
  type Fields,
  type Validators,
} from './shared'

const PR_STATES = new Set<PullRequestState>(['open', 'draft', 'merged', 'closed'])
const PR_CHECK_STATES = new Set(['none', 'pending', 'passing', 'failing'])
const PR_CHECK_OUTCOMES = new Set(['passed', 'failed', 'pending'])
const PR_REVIEWS = new Set(['approved', 'changes_requested', 'review_required'])
const PR_MERGEABLES = new Set(['clean', 'conflicting', 'blocked', 'unknown'])

function nullableNumber(o: Fields, key: string): number | null {
  const value = o[key]
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidParams(`${key} must be a number or null`)
  }
  return value
}

function autoFixCheckRun(value: unknown, index: number): CheckRun {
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

function autoFixAuthor(value: unknown): PullRequestAuthor | null {
  if (value === null || value === undefined) return null
  const o = fields(value)
  const login = string(o, 'login', 128)
  const name = o.name === null || o.name === undefined ? null : string(o, 'name', 256)
  const bot = o.bot
  if (typeof bot !== 'boolean') throw invalidParams('pr.author.bot must be boolean')
  return { login, name, bot }
}

function autoFixBranch(o: Fields, key: 'head' | 'base'): string {
  const value = string(o, key, 256)
  if (value.trim() !== value) throw invalidParams(`pr.${key} must not have leading/trailing space`)
  const problem = branchFormatProblem(value)
  if (problem !== null) {
    throw invalidParams(`pr.${key} is not a valid branch name (${problem})`)
  }
  return value
}

function autoFixPullRequest(value: unknown): PullRequest {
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

/** A path as git prints it: relative to the repository root, with forward slashes. */
function gitPath(o: Fields, key: string): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must be a path inside the repository`)
  }
  return value
}

// The pull requests and issues one window shows, at most as many as a request should carry.
const WATCHED_REFERENCES = 100

// The files of one commit or discard, at most as many as a request should carry.
const GIT_PATHS = 1_000

function gitPaths(o: Fields, key: string): string[] {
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
function refName(o: Fields, key: string): string {
  const value = string(o, key, ID_CHARS)
  if (value === '' || value.startsWith('-') || /[\s~^:?*[\\\0]/.test(value)) {
    throw invalidParams(`${key} is not a branch or remote name`)
  }
  return value
}

function stashRef(o: Fields, key: string): string {
  const value = string(o, key, 32)
  if (!isValidStashRef(value)) {
    throw invalidParams(`${key} must be a valid stash ref such as stash@{0}`)
  }
  return value
}

function optionalStashOid(o: Fields, key: string): string | undefined {
  if (o[key] === undefined) return undefined
  const value = string(o, key, 64)
  if (!isValidStashOid(value)) {
    throw invalidParams(`${key} must be a full commit id`)
  }
  return value.toLowerCase()
}

function optionalTagNames(o: Fields, key: string): string[] | undefined {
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

export function gitValidators(platform: Platform) {
  const { project } = shortcuts(platform)
  const watching = (params: unknown): { projectPath: string; watcher?: string } => {
    const o = fields(params)
    const watcher = optionalString(o, 'watcher', ID_CHARS)
    return {
      projectPath: absolutePath(o, 'projectPath', platform),
      ...(watcher === undefined ? {} : { watcher }),
    }
  }
  return {
    'git.status': watching,
    'git.repositories': project,
    'git.unwatch': watching,
    'git.fetch': project,
    'git.pull': project,
    'git.push': (params) => {
      const o = fields(params)
      const tags = optionalTagNames(o, 'tags')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        branch: refName(o, 'branch'),
        ...(tags === undefined ? {} : { tags }),
      }
    },
    'git.pushTags': (params) => {
      const o = fields(params)
      const branch = o.branch === undefined ? undefined : refName(o, 'branch')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        ...(branch === undefined ? {} : { branch }),
      }
    },
    'git.publish': (params) => {
      const o = fields(params)
      const name = string(o, 'name', 100)
      if (!isRepositoryName(name)) {
        throw invalidParams('name is not a repository name')
      }
      if (o.visibility !== 'private' && o.visibility !== 'public') {
        throw invalidParams('visibility must be private or public')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        name,
        visibility: o.visibility,
      }
    },
    'git.createPullRequest': (params) => {
      const o = fields(params)
      const title = string(o, 'title', 256)
      if (title.trim() === '') throw invalidParams('title must not be blank')
      const body = o.body === '' ? '' : string(o, 'body', 65_536)
      const base = refName(o, 'base')
      if (typeof o.draft !== 'boolean') throw invalidParams('draft must be a boolean')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        title,
        body,
        base,
        draft: o.draft,
      }
    },
    'git.commit': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), oid: objectId(o, 'oid') }
    },
    'git.changes': project,
    'git.commitMessage': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), paths: gitPaths(o, 'paths') }
    },
    'git.pullRequestDraft': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), base: refName(o, 'base') }
    },
    'git.incoming': (params) => {
      const o = fields(params)
      if (o.from !== 'upstream' && o.from !== 'base')
        throw invalidParams('from must be upstream or base')
      return { projectPath: absolutePath(o, 'projectPath', platform), from: o.from }
    },
    'git.fileDiff': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: gitPath(o, 'path'),
        oldPath: o.oldPath === null || o.oldPath === undefined ? null : gitPath(o, 'oldPath'),
        ref: o.ref === null || o.ref === undefined ? null : objectId(o, 'ref'),
      }
    },
    'git.branches': project,
    'git.graph': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      let limit: number | undefined
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > GIT_GRAPH_MAX_LIMIT
        ) {
          throw invalidParams(`limit must be an integer between 1 and ${GIT_GRAPH_MAX_LIMIT}`)
        }
        limit = o.limit
      }
      let skip: number | undefined
      if (o.skip !== undefined) {
        if (
          typeof o.skip !== 'number' ||
          !Number.isSafeInteger(o.skip) ||
          o.skip < 0 ||
          o.skip > GIT_GRAPH_MAX_SKIP
        ) {
          throw invalidParams(`skip must be an integer between 0 and ${GIT_GRAPH_MAX_SKIP}`)
        }
        skip = o.skip
      }
      return {
        projectPath,
        ...(limit === undefined ? {} : { limit }),
        ...(skip === undefined ? {} : { skip }),
      }
    },
    'git.switchBranch': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        branch: refName(o, 'branch'),
        create: flag(o, 'create'),
      }
    },
    'git.publishBranch': (params) => {
      const o = fields(params)
      const tags = optionalTagNames(o, 'tags')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        ...(tags === undefined ? {} : { tags }),
      }
    },
    'git.commitChanges': (params) => {
      const o = fields(params)
      const message = string(o, 'message', 65_536)
      if (message.trim() === '') throw invalidParams('message must not be blank')
      if (message.includes('\0')) throw invalidParams('message contains a NUL character')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        message,
        paths: gitPaths(o, 'paths'),
      }
    },
    'git.discardChanges': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), paths: gitPaths(o, 'paths') }
    },
    'git.stashes': project,
    'git.stashPush': (params) => {
      const o = fields(params)
      let message: string | undefined
      if (o.message !== undefined) {
        const raw = o.message === '' ? '' : string(o, 'message', MAX_STASH_MESSAGE_LENGTH)
        if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) {
          throw invalidParams('message must not contain NUL or newline characters')
        }
        const trimmed = raw.trim()
        if (trimmed !== '') message = trimmed
      }
      const includeUntracked = optionalFlag(o, 'includeUntracked')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(message === undefined ? {} : { message }),
        ...(includeUntracked === undefined ? {} : { includeUntracked }),
      }
    },
    'git.stashApply': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.stashPop': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.stashDrop': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.pullRequest': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (!GITHUB_PULL_REQUEST_URL.test(url))
        throw invalidParams('url is not a GitHub pull request')
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.issue': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (githubReferenceOf(url)?.kind !== 'issue') throw invalidParams('url is not a GitHub issue')
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.stack': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (githubReferenceOf(url)?.kind !== 'stack') {
        throw invalidParams('url is not a GitHub pull request stack')
      }
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.searchReferences': (params) => {
      const o = fields(params)
      const owner = string(o, 'owner', 128)
      if (!GITHUB_LOGIN.test(owner)) throw invalidParams('owner is not a GitHub login')
      const repo = string(o, 'repo', 128)
      if (!isRepositoryName(repo)) throw invalidParams('repo is not a GitHub repository name')
      const query = o.query
      if (typeof query !== 'string') throw invalidParams('query must be a string')
      if (query.length > 120) throw invalidParams(t('validate.tooLong', { key: 'query', max: 120 }))
      if (query.includes('\0')) throw invalidParams('query contains a NUL character')
      return { owner, repo, query }
    },
    'git.watchReferences': (params) => {
      const o = fields(params)
      const parseUrlList = (raw: unknown, fieldName: string): string[] => {
        if (!Array.isArray(raw) || raw.length > WATCHED_REFERENCES) {
          throw invalidParams(
            `${fieldName} must be an array of at most ${WATCHED_REFERENCES} addresses`,
          )
        }
        return raw.map((url: unknown, index) => {
          const at = `${fieldName}[${index}]`
          const checked = string({ [at]: url }, at, URL_CHARS)
          if (!githubReferenceOf(checked)) throw invalidParams(`${at} is not a GitHub reference`)
          return checked
        })
      }
      const urls = parseUrlList(o.urls, 'urls')
      if (o.refresh !== undefined && typeof o.refresh !== 'boolean') {
        throw invalidParams('refresh must be a boolean')
      }
      return {
        urls,
        ...(o.boardUrls === undefined ? {} : { boardUrls: parseUrlList(o.boardUrls, 'boardUrls') }),
        ...(o.refresh === undefined ? {} : { refresh: o.refresh }),
      }
    },
    'git.avatarUrl': (params) => {
      const login = string(fields(params), 'login', 128)
      if (!GITHUB_LOGIN.test(login)) throw invalidParams('login is not a GitHub login')
      return { login }
    },
    'git.currentPullRequest': project,
    'git.tools': none,
    'autofix.toggle': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      const pr = autoFixPullRequest(o.pr)
      if (o.enabled !== undefined && typeof o.enabled !== 'boolean') {
        throw invalidParams('enabled must be boolean')
      }
      return {
        projectPath,
        pr,
        ...(o.enabled === undefined ? {} : { enabled: o.enabled }),
      }
    },
    'autofix.retry': (params) => {
      const o = fields(params)
      const prUrl = string(o, 'prUrl', URL_CHARS)
      const ref = githubReferenceOf(prUrl)
      if (!GITHUB_PULL_REQUEST_URL.test(prUrl) || ref?.kind !== 'pull') {
        throw invalidParams('prUrl is not a GitHub pull request')
      }
      return { prUrl }
    },
    'autofix.snapshot': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      return o.projectPath === undefined
        ? {}
        : { projectPath: absolutePath(o, 'projectPath', platform) }
    },
  } satisfies Partial<Validators>
}
