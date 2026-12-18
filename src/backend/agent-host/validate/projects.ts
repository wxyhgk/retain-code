// Projects, their folders and settings, path completion, worktrees and stars.

import {
  isPinnedSessionSortMode,
  isSessionSortMode,
  MAX_PINNED_PROJECT_ORDER,
  MAX_SESSION_ORDER,
  PINNED_NO_PROJECT_KEY,
  type PinnedSessionSortMode,
} from '@shared/agent-host'
import {
  FOLDER_NAME_MAX_CHARS,
  folderNameErrorMessage,
  validateFolderName,
} from '@shared/folder-name'
import {
  isProjectNewSessionWorkspace,
  type ProjectWorktreeSettings,
  type WorktreeInspection,
  type WorktreeRepositoryInspection,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import {
  isValidProjectGroupId,
  MAX_PROJECT_GROUP_NAME,
  MAX_PROJECT_GROUPS,
  validateProjectGroupName,
} from '@shared/project-groups'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { isCompletablePath } from '../files/path-completion'
import { isAbsolutePath } from '../../../common/node/paths'
import { validateProjectIcon, type ProjectIcon } from '@shared/project-icon'
import { validateProjectScripts, type ProjectScript } from '@shared/project-scripts'
import { MAX_IGNORED_REPOSITORIES, normalizeRepositoryPath } from '../projects/project-repositories'
import { MAX_PROJECT_FOLDERS, PROJECT_NAME_MAX } from '../projects/projects'
import { MAX_WORKTREE_COPY_PATHS, MAX_WORKTREE_REPOSITORIES } from '../storage'
import { checkIncludeEntry } from '../worktrees/copy'
import { branchFromTemplate, checkWorktreeBranch } from '../worktrees/names'
import {
  ID_CHARS,
  PATH_CHARS,
  absolutePath,
  baseRef,
  count,
  fields,
  flag,
  none,
  objectId,
  optionalString,
  repositoryPaths,
  sessionId,
  shortcuts,
  string,
  type Validators,
} from './shared'

const MAX_SETUP_COMMAND = 8192
const MAX_TEMPLATE = 200

/** The state the user was shown before removing a worktree. */
function inspection(value: unknown, platform: Platform): WorktreeInspection {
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
function worktreeSettings(value: unknown, platform: Platform): ProjectWorktreeSettings {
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

export function projectsValidators(platform: Platform) {
  const { session } = shortcuts(platform)
  const folder = (params: unknown): { path: string } => ({
    path: absolutePath(fields(params), 'path', platform),
  })
  return {
    'projects.list': none,
    'projects.add': folder,
    'projects.update': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      let name: string | null | undefined
      if (o.name !== undefined) {
        if (o.name === null) {
          name = null
        } else if (typeof o.name === 'string') {
          if (o.name.includes('\0')) throw invalidParams('name contains a NUL character')
          if (o.name.trim().length > PROJECT_NAME_MAX) {
            throw invalidParams(t('project.nameTooLong', { max: PROJECT_NAME_MAX }))
          }
          name = o.name
        } else {
          throw invalidParams('name must be a string or null')
        }
      }
      let folders: string[] | undefined
      if (o.folders !== undefined) {
        if (!Array.isArray(o.folders)) throw invalidParams('folders must be a list')
        if (o.folders.length === 0) throw invalidParams(t('project.atLeastOneFolder'))
        if (o.folders.length > MAX_PROJECT_FOLDERS) {
          throw invalidParams(`folders holds more than ${MAX_PROJECT_FOLDERS}`)
        }
        folders = o.folders.map((item, index) => {
          if (typeof item !== 'string' || item.length === 0) {
            throw invalidParams(`folders[${index}] must be a non-empty string`)
          }
          if (item.length > PATH_CHARS) {
            throw invalidParams(
              t('validate.tooLong', { key: `folders[${index}]`, max: PATH_CHARS }),
            )
          }
          if (item.includes('\0')) throw invalidParams(`folders[${index}] contains a NUL character`)
          if (!isAbsolutePath(item, platform)) {
            throw invalidParams(`folders[${index}] must be an absolute path`)
          }
          return item
        })
      }
      let icon: ProjectIcon | null | undefined
      if (o.icon !== undefined) {
        if (o.icon === null) {
          icon = null
        } else {
          const checked = validateProjectIcon(o.icon)
          if (!checked.ok) throw invalidParams(checked.reason)
          icon = checked.icon
        }
      }
      let ignoreRepositories: string[] | undefined
      if (o.ignoreRepositories !== undefined) {
        if (!Array.isArray(o.ignoreRepositories)) {
          throw invalidParams('ignoreRepositories must be a list')
        }
        if (o.ignoreRepositories.length > MAX_IGNORED_REPOSITORIES) {
          throw invalidParams(`ignoreRepositories holds more than ${MAX_IGNORED_REPOSITORIES}`)
        }
        ignoreRepositories = o.ignoreRepositories.map((item, index) => {
          if (typeof item !== 'string' || item.length === 0) {
            throw invalidParams(`ignoreRepositories[${index}] must be a non-empty string`)
          }
          if (item.length > PATH_CHARS) {
            throw invalidParams(
              t('validate.tooLong', { key: `ignoreRepositories[${index}]`, max: PATH_CHARS }),
            )
          }
          const normalized = normalizeRepositoryPath(item)
          if (normalized === null) {
            throw invalidParams(
              `ignoreRepositories[${index}] must be a relative path inside the project`,
            )
          }
          return normalized
        })
      }
      let scripts: ProjectScript[] | undefined
      if (o.scripts !== undefined) {
        const checked = validateProjectScripts(o.scripts)
        if (!checked.ok) throw invalidParams(checked.reason)
        scripts = checked.scripts
      }
      let groupId: string | null | undefined
      if (o.groupId !== undefined) {
        if (o.groupId === null) {
          groupId = null
        } else if (isValidProjectGroupId(o.groupId)) {
          groupId = o.groupId
        } else {
          throw invalidParams('groupId must be a valid project group id or null')
        }
      }
      return {
        path,
        ...(name !== undefined ? { name } : {}),
        ...(folders !== undefined ? { folders } : {}),
        ...(icon !== undefined ? { icon } : {}),
        ...(ignoreRepositories !== undefined ? { ignoreRepositories } : {}),
        ...(scripts !== undefined ? { scripts } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
      }
    },
    'projects.rescan': folder,
    'projects.detectIcons': folder,
    'projects.deepScan': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const scanId = optionalString(o, 'scanId', ID_CHARS)
      return {
        path,
        ...(scanId !== undefined ? { scanId } : {}),
      }
    },
    'projects.cancelDeepScan': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const scanId = optionalString(o, 'scanId', ID_CHARS)
      return {
        path,
        ...(scanId !== undefined ? { scanId } : {}),
      }
    },
    'projects.addRepository': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        repositoryPath: absolutePath(o, 'repositoryPath', platform),
      }
    },
    'projects.remove': folder,
    'projects.archive': folder,
    'projects.unarchive': folder,
    'projects.touch': folder,
    'projects.pin': (params) => {
      const o = fields(params)
      return {
        path: o.path === null ? null : absolutePath(o, 'path', platform),
        pinned: flag(o, 'pinned'),
      }
    },
    'projects.move': (params) => {
      const o = fields(params)
      let groupId: string | null | undefined
      if (o.groupId !== undefined) {
        if (o.groupId === null) {
          groupId = null
        } else if (isValidProjectGroupId(o.groupId)) {
          groupId = o.groupId
        } else {
          throw invalidParams('groupId must be a valid project group id or null')
        }
      }
      return {
        path: absolutePath(o, 'path', platform),
        before: o.before === null ? null : absolutePath(o, 'before', platform),
        ...(groupId !== undefined ? { groupId } : {}),
      }
    },
    'projects.groups': none,
    'projects.createGroup': (params) => {
      const o = fields(params)
      const checked = validateProjectGroupName(o.name)
      if (!checked.ok) {
        if (checked.reason === 'too_long') {
          throw invalidParams(t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME }))
        }
        throw invalidParams(t('project.groupNameEmpty'))
      }
      return { name: checked.name }
    },
    'projects.renameGroup': (params) => {
      const o = fields(params)
      if (!isValidProjectGroupId(o.id)) {
        throw invalidParams('id must be a valid project group id')
      }
      const checked = validateProjectGroupName(o.name)
      if (!checked.ok) {
        if (checked.reason === 'too_long') {
          throw invalidParams(t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME }))
        }
        throw invalidParams(t('project.groupNameEmpty'))
      }
      return { id: o.id, name: checked.name }
    },
    'projects.deleteGroup': (params) => {
      const o = fields(params)
      if (!isValidProjectGroupId(o.id)) {
        throw invalidParams('id must be a valid project group id')
      }
      return { id: o.id }
    },
    'projects.reorderGroups': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.ids) || o.ids.length > MAX_PROJECT_GROUPS) {
        throw invalidParams(`ids must be an array of at most ${MAX_PROJECT_GROUPS} group ids`)
      }
      const seen = new Set<string>()
      const ids: string[] = []
      for (const entry of o.ids) {
        if (!isValidProjectGroupId(entry)) {
          throw invalidParams('each ids entry must be a valid project group id')
        }
        if (!seen.has(entry)) {
          seen.add(entry)
          ids.push(entry)
        }
      }
      return { ids }
    },
    'projects.setPinnedOrder': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.order) || o.order.length > MAX_PINNED_PROJECT_ORDER) {
        throw invalidParams(`order must be an array of at most ${MAX_PINNED_PROJECT_ORDER} entries`)
      }
      const seen = new Set<string>()
      const order: string[] = []
      for (const entry of o.order) {
        if (
          typeof entry !== 'string' ||
          entry.length === 0 ||
          entry.length > PATH_CHARS ||
          entry.includes('\0')
        ) {
          throw invalidParams('each order entry must be a valid pinned project key')
        }
        const valid =
          entry === PINNED_NO_PROJECT_KEY ||
          /^no-project:[0-9a-f]{32}$/.test(entry) ||
          /^kettu-host:[0-9a-f]{32}:[\s\S]+$/.test(entry) ||
          isAbsolutePath(entry, platform)
        if (!valid) {
          throw invalidParams('each order entry must be an absolute path or pinned folder key')
        }
        if (!seen.has(entry)) {
          seen.add(entry)
          order.push(entry)
        }
      }
      return { order }
    },
    'projects.setSessionSort': (params) => {
      const o = fields(params)
      const pinned = o.pinned === undefined ? undefined : flag(o, 'pinned')
      const rawSort = o.sort
      let sort: PinnedSessionSortMode
      let path: string | null | undefined
      if (pinned === true) {
        if (o.path !== undefined) throw invalidParams('path must be omitted when pinned is true')
        if (!isPinnedSessionSortMode(rawSort)) {
          throw invalidParams('sort must be one of pin, activity, created, name, custom')
        }
        sort = rawSort
      } else {
        if (!isSessionSortMode(rawSort)) {
          throw invalidParams('sort must be one of activity, created, name, custom')
        }
        sort = rawSort
        path = o.path === null ? null : absolutePath(o, 'path', platform)
      }
      let order: string[] | undefined
      if (o.order !== undefined) {
        if (!Array.isArray(o.order) || o.order.length > MAX_SESSION_ORDER) {
          throw invalidParams(`order must be an array of at most ${MAX_SESSION_ORDER} ids`)
        }
        const seen = new Set<string>()
        order = []
        for (const entry of o.order) {
          if (typeof entry !== 'string' || entry.length === 0 || entry.length > 200) {
            throw invalidParams('each order entry must be a non-empty string up to 200 chars')
          }
          if (!seen.has(entry)) {
            seen.add(entry)
            order.push(entry)
          }
        }
      }
      return {
        ...(path !== undefined ? { path } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        sort,
        ...(order !== undefined ? { order } : {}),
      }
    },
    'projects.noProject': none,
    'projects.worktreeSettings': folder,
    'projects.setWorktreeSettings': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        settings: worktreeSettings(o.settings, platform),
      }
    },
    'projects.mcp': folder,
    'paths.complete': (params) => {
      const value = string(fields(params), 'path', PATH_CHARS)
      if (value.includes('\0')) throw invalidParams('path contains a NUL character')
      if (!isCompletablePath(value, platform)) {
        throw invalidParams('path must be an absolute path or start with ~')
      }
      return { path: value }
    },
    'paths.drives': none,
    'paths.mkdir': (params) => {
      const o = fields(params)
      const parent = string(o, 'parent', PATH_CHARS)
      if (parent.includes('\0')) throw invalidParams('parent contains a NUL character')
      if (!isCompletablePath(parent, platform)) {
        throw invalidParams('parent must be an absolute path or start with ~')
      }
      const name = string(o, 'name', FOLDER_NAME_MAX_CHARS)
      const problem = validateFolderName(name, platform)
      if (problem !== null) throw invalidParams(folderNameErrorMessage(problem))
      return { parent, name }
    },
    'worktrees.inspect': session,
    'worktrees.remove': (params) => {
      const o = fields(params)
      if (o.branch !== 'keep' && o.branch !== 'delete') {
        throw invalidParams('branch must be "keep" or "delete"')
      }
      return {
        sessionId: sessionId(o),
        branch: o.branch,
        expected: inspection(o.expected, platform),
      }
    },
    'worktrees.retrySetup': session,
    'worktrees.skipSetup': session,
    'worktrees.setupLog': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        ...(o.from === undefined ? {} : { from: count(o, 'from') }),
      }
    },
    'worktrees.addRepository': (params) => {
      const o = fields(params)
      const base = o.base === undefined ? undefined : baseRef(o, 'base')
      return {
        sessionId: sessionId(o),
        repositoryPath: absolutePath(o, 'repositoryPath', platform),
        ...(base === undefined ? {} : { base }),
      }
    },
    'star.state': none,
    'star.add': none,
    'star.dismiss': none,
    'star.opened': none,
    'projectConfig.consents': none,
    'projectConfig.allow': (params) => ({
      folder: absolutePath(fields(params), 'folder', platform),
    }),
    'projectConfig.reset': (params) => ({
      folder: absolutePath(fields(params), 'folder', platform),
    }),
  } satisfies Partial<Validators>
}
