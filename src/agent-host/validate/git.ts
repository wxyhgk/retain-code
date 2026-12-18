// Git: status, commits, branches, stashes, tags, pull requests and the autofix loop.

import {
  GIT_GRAPH_MAX_LIMIT,
  GIT_GRAPH_MAX_SKIP,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  isRepositoryName,
  MAX_STASH_MESSAGE_LENGTH,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import {
  URL_CHARS,
  WATCHED_REFERENCES,
  absolutePath,
  autoFixPullRequest,
  fields,
  flag,
  gitPath,
  gitPaths,
  none,
  objectId,
  optionalFlag,
  optionalStashOid,
  optionalTagNames,
  refName,
  shortcuts,
  stashRef,
  string,
  type Validators,
} from './shared'

export function gitValidators(platform: Platform) {
  const { project, watching } = shortcuts(platform)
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
