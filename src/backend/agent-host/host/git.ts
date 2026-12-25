// Git for the projects: the git service, the ports that keep a project's status live, and the
// GitHub star card.

import os from 'node:os'
import type { HostEvent } from '@shared/agent-host'
import { folderName, pathKey, samePath } from '../../../common/node/paths'
import { HostError } from '../errors'
import type { GitServiceApi } from '../git/api'
import { GitRetains } from '../git/retains'
import { WorktreeCleanup } from '../worktrees/cleanup'
import { GitHubStar, gitHubStarFile } from '../github-star'
import { t } from '../i18n'
import { isInRepository } from '../projects/project-repositories'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import type { ProjectRecord } from '../storage'

export class HostGit {
  private _star!: GitHubStar
  private _git!: GitServiceApi | null
  gitUnsubscribe: (() => void)[] = []
  /** Ports keeping a project's git status live, by path key. */
  private readonly _gitRetains = new GitRetains()

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'activity' | 'files' | 'lightTasks' | 'machine' | 'plugins' | 'workflows'
    >,
  ) {}

  get star(): GitHubStar {
    return this._star
  }

  get git(): GitServiceApi | null {
    return this._git
  }

  get gitRetains(): GitRetains {
    return this._gitRetains
  }

  /** Builds `star`. */
  buildStar(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._star = new GitHubStar({
      file: gitHubStarFile(options.userDataPath, log),
      git: () => this._git,
      changed: (state) => this.core.broadcast({ type: 'star.changed', state }),
      log,
    })
  }

  /** Builds `git`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._git =
      typeof options.git === 'function'
        ? options.git({
            env: this.core.env.agentEnv() as NodeJS.ProcessEnv,
            log: (level, message) => log(level, `git: ${message}`),
          })
        : (options.git ?? null)
    if (this._git) this.wireGit(this._git)
  }

  private wireGit(git: GitServiceApi): void {
    git.setBackgroundFetch(this.core.settings.git.backgroundFetch)
    this.gitUnsubscribe = [
      git.onChanged((status) => {
        this.sendToRetainers(status.projectPath, { type: 'git.changed', status })
        this.parts.plugins.pluginDomains.gitChanged(status)
      }),
      git.onPullRequest((projectPath, pr) => {
        this.sendToRetainers(projectPath, { type: 'git.pr', projectPath, pr })
        if (pr) this.parts.workflows.autofix.enqueueEvaluate(pr)
      }),
      git.onTools((tools) => {
        this.core.broadcast({ type: 'git.tools', tools })
        this.star.recheck()
      }),
      git.onBranchPullRequests((projectPath) =>
        this.core.sessions.pullRequestsChanged(projectPath),
      ),
      git.onReferenceChanged((url, found) => {
        this.core.hub.send(git.referenceWatchers(url), { type: 'git.reference', url, found })
        if (found.kind === 'pull') {
          this.core.sessions.pullRequestLoaded(found.pullRequest.url)
          this.parts.workflows.autofix.enqueueEvaluate(found.pullRequest)
        }
      }),
      git.onAutoFixPullRequest((pr) => {
        this.parts.workflows.autofix.enqueueEvaluate(pr)
      }),
      git.onSessionEvents((sessionId, events) => this.core.sessions.gitEvents(sessionId, events)),
    ]
  }

  private sendToRetainers(projectPath: string, event: HostEvent): void {
    this.core.hub.send(this._gitRetains.ports(pathKey(projectPath, this.options.platform)), event)
  }

  requireGit(): GitServiceApi {
    if (!this._git) throw new HostError('git_error', t('git.notReady'))
    return this._git
  }

  /** Runs git with the resolved environment, so git and gh are found as the agents find them. */
  async gitCall<T>(run: (git: GitServiceApi) => Promise<T>): Promise<T> {
    const git = this.requireGit()
    await this.core.env.ready()
    try {
      return await run(git)
    } catch (error) {
      if (error instanceof HostError) throw error
      throw new HostError('git_error', (error as Error)?.message ?? String(error))
    }
  }

  /** Runs a git request that reads or writes a registered project or a scratch folder. */
  async gitProjectCall<T>(
    projectPath: string,
    run: (git: GitServiceApi, canonical: string) => Promise<T>,
  ): Promise<T> {
    const canonical = await this.gitProject(projectPath)
    return this.gitCall((g) => run(g, canonical))
  }

  async dropProject(record: ProjectRecord): Promise<void> {
    const owned = (record.folders ?? []).filter(
      (folder) => this.core.projects.find(folder) === record,
    )
    await this.parts.workflows.autofix.removeProject(record.path, owned)
    this.core.projects.remove(record)
    this.options.send({ type: 'host:media-revoke', sessionId: null })
  }

  /** A registered project, a scratch folder or a session's worktree, canonical; git runs nowhere else. */
  async gitProject(projectPath: string): Promise<string> {
    this.requireGit()
    const canonical = await this.core.projects.resolveDirectory(projectPath)
    await this.parts.files.assertOpenFolder(canonical)
    return canonical
  }

  private cleanup(): WorktreeCleanup {
    const { core, options, parts } = this
    return new WorktreeCleanup({
      platform: options.platform,
      homeDir: options.homeDir ?? os.homedir(),
      exec: core.execRunner.exec,
      root: () => core.settings.git.worktreeRoot,
      projectFolders: () => core.projects.paths(),
      repositories: async () => {
        const projects = await core.projects.listScanned()
        return projects.flatMap(({ repositories = [] }) =>
          repositories.filter((entry) => entry.git && !entry.missing).map((entry) => entry.path),
        )
      },
      sessions: core.sessions.worktreeFolders,
      tasks: {
        worktrees: () => parts.workflows.tasks.worktrees(),
        inspectWorktree: (taskId, lane) => parts.workflows.tasks.inspectWorktree(taskId, lane),
        removeWorktree: (taskId, lane, expected) =>
          parts.workflows.tasks.removeWorktree(taskId, lane, expected),
      },
      worktrees: () => parts.machine.worktrees,
    })
  }

  handlers(): HandlersOf<`worktrees.${string}` | `git.${string}` | `star.${string}`> {
    const { sessions, projects } = this.core
    const cleanup = this.cleanup()
    return {
      'worktrees.list': () => this.gitCall(() => cleanup.list()),
      'worktrees.check': ({ path }) => this.gitCall(() => cleanup.check(path)),
      'worktrees.size': ({ path }) => this.gitCall(() => cleanup.size(path)),
      'worktrees.clean': ({ path, branch, expected }) =>
        this.gitCall(() => cleanup.remove(path, branch, expected)),
      'worktrees.inspect': ({ sessionId }) =>
        this.gitCall(() => sessions.inspectWorktree(sessionId)),
      'worktrees.remove': ({ sessionId, branch, expected }) => {
        this.core.sessions.assertUserWritable(sessionId)
        this.core.sessions.assertNotExternalWorktree(sessionId)
        return this.gitCall(() => this.core.sessions.removeWorktree(sessionId, branch, expected))
      },
      'worktrees.retrySetup': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.retryWorktreeSetup(sessionId)
      },
      'worktrees.skipSetup': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.skipWorktreeSetup(sessionId)
      },
      'worktrees.setupLog': ({ sessionId, from }) => sessions.worktreeSetupLog(sessionId, from),
      'worktrees.addRepository': ({ sessionId, repositoryPath, base }) => {
        this.core.sessions.assertUserWritable(sessionId)
        this.core.sessions.assertNotExternalWorktree(sessionId)
        return this.gitCall(async () => {
          const worktree = await this.core.sessions.addWorktreeRepository(
            sessionId,
            repositoryPath,
            base,
          )
          this.parts.activity.sendFolders()
          return worktree
        })
      },
      'git.status': async ({ projectPath, watcher }, { portId }) => {
        const git = this.requireGit()
        const canonical = await this.gitProject(projectPath)
        await this.core.env.ready()
        if (!this.core.hub.has(portId)) return this.gitCall((g) => g.status(canonical))
        const key = pathKey(canonical, this.options.platform)
        if (this._gitRetains.add(key, canonical, portId, watcher ?? '')) {
          git.retain(canonical, portId)
        }
        return this.gitCall((g) => g.status(canonical))
      },
      'git.repositories': ({ projectPath }) =>
        this.gitProjectCall(projectPath, async (g, canonical) => {
          await this.core.env.ready()
          const taskFolder = sessions.worktreeByFolder(canonical)
          if (taskFolder?.worktree.repositories) {
            const owner =
              projects.find(taskFolder.record.projectOwner ?? taskFolder.record.projectPath) ?? null
            const projectRepos = owner ? await projects.repositoriesOf(owner) : []
            return g.repositories(
              taskFolder.worktree.repositories.map((entry) => {
                const matched = projectRepos.find((r) =>
                  samePath(r.path, entry.repo, this.options.platform),
                )
                return {
                  root: entry.path,
                  name: matched?.name ?? folderName(entry.repo, this.options.platform),
                  source: matched?.source ?? 'discovered',
                }
              }),
            )
          }
          const record = projects.find(canonical) ?? (await projects.matchRepository(canonical))
          if (record) {
            const repositories = await projects.repositoriesOf(record)
            return g.repositories(
              repositories
                .filter((repository) => repository.git && repository.missing !== true)
                .map(({ path, name, source }) => ({ root: path, name, source })),
            )
          }
          if (!(await isInRepository(canonical, this.options.platform))) return []
          return g.repositories([
            {
              root: canonical,
              name: folderName(canonical, this.options.platform),
              source: 'root',
            },
          ])
        }),
      'git.unwatch': async ({ projectPath, watcher }, { portId }) => {
        const git = this.requireGit()
        // The folder may be gone by now; the retained entry still knows its canonical path.
        const canonical = await projects.resolveDirectory(projectPath).catch(() => projectPath)
        const key = pathKey(canonical, this.options.platform)
        const path = this._gitRetains.remove(key, portId, watcher ?? '')
        if (path !== null) git.release(path, portId)
      },
      'git.fetch': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.fetch(p)),
      'git.pull': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.pull(p)),
      'git.push': ({ projectPath, remote, branch, tags }) =>
        this.gitProjectCall(projectPath, (g, p) => g.push(p, { remote, branch, tags })),
      'git.pushTags': ({ projectPath, remote, branch }) =>
        this.gitProjectCall(projectPath, (g, p) => g.pushTags(p, remote, branch)),
      'git.publish': ({ projectPath, name, visibility }) =>
        this.gitProjectCall(projectPath, (g, p) => g.publish(p, name, visibility)),
      'git.createPullRequest': ({ projectPath, title, body, base, draft }) =>
        this.gitProjectCall(projectPath, (g, p) =>
          g.createPullRequest(p, { title, body, base, draft }),
        ),
      'git.commit': ({ projectPath, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.commit(p, oid)),
      'git.changes': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.changes(p)),
      'git.commitMessage': ({ projectPath, paths }) =>
        this.parts.lightTasks.commitMessage(projectPath, paths),
      'git.pullRequestDraft': ({ projectPath, base }) =>
        this.parts.lightTasks.pullRequestDraft(projectPath, base),
      'git.incoming': ({ projectPath, from }) =>
        this.gitProjectCall(projectPath, (g, p) => g.incoming(p, from)),
      'git.fileDiff': ({ projectPath, path, oldPath, ref }) =>
        this.gitProjectCall(projectPath, (g, p) =>
          g.fileDiff(p, path, oldPath, ref, (file) => this.parts.files.encodingChoice(p, file)),
        ),
      'git.branches': ({ projectPath }) =>
        this.gitProjectCall(projectPath, (g, p) => g.branches(p)),
      'git.graph': ({ projectPath, limit, skip }) =>
        this.gitProjectCall(projectPath, (g, p) => g.graph(p, { limit, skip })),
      'git.switchBranch': ({ projectPath, branch, create }) =>
        this.gitProjectCall(projectPath, (g, p) => g.switchBranch(p, branch, create)),
      'git.publishBranch': ({ projectPath, remote, tags }) =>
        this.gitProjectCall(projectPath, (g, p) => g.publishBranch(p, remote, tags)),
      'git.commitChanges': ({ projectPath, message, paths }) =>
        this.gitProjectCall(projectPath, (g, p) => g.commitChanges(p, message, paths)),
      'git.discardChanges': ({ projectPath, paths, entries }) =>
        this.gitProjectCall(projectPath, (g, p) => g.discardChanges(p, entries ?? paths ?? [])),
      'git.stashes': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.stashes(p)),
      'git.stashPush': ({ projectPath, message, includeUntracked }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashPush(p, { message, includeUntracked })),
      'git.stashApply': ({ projectPath, ref, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashApply(p, ref, oid)),
      'git.stashPop': ({ projectPath, ref, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashPop(p, ref, oid)),
      'git.stashDrop': ({ projectPath, ref, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashDrop(p, ref, oid)),
      'git.pullRequest': ({ url, fresh }) => this.gitCall((g) => g.pullRequest(url, fresh)),
      'git.issue': ({ url, fresh }) => this.gitCall((g) => g.issue(url, fresh)),
      'git.stack': ({ url, fresh }) => this.gitCall((g) => g.stack(url, fresh)),
      'git.searchReferences': ({ owner, repo, query }) =>
        this.gitCall((g) => g.searchReferences(owner, repo, query)),
      // Its first sweep probes gh, so it waits for the environment as every other git call does.
      'git.watchReferences': ({ urls, boardUrls, refresh }, { portId }) =>
        this.gitCall(async (g) => {
          if (this.core.hub.has(portId)) {
            g.watchReferences(portId, urls, boardUrls, refresh ? { refresh: true } : undefined)
          }
        }),
      'git.avatarUrl': ({ login }) => this.gitCall((g) => g.avatarUrl(login)),
      'git.currentPullRequest': ({ projectPath }) =>
        this.gitProjectCall(projectPath, (g, p) => g.currentPullRequest(p)),
      'git.tools': () => this.gitCall((g) => g.tools()),
      'star.state': async () => {
        await this.core.env.ready()
        return this._star.state()
      },
      'star.add': async () => {
        await this.core.env.ready()
        return this._star.star()
      },
      'star.dismiss': () => this._star.dismiss(),
      'star.opened': () => this._star.opened(),
      'git.mergeOptions': ({ projectPath, url }) =>
        this.gitProjectCall(projectPath, (g, p) => g.mergeOptions(p, url)),
      'git.mergePullRequest': ({ projectPath, ...request }, { portId }) => {
        if (!this.core.hub.isUserPort(portId)) {
          throw new HostError('forbidden', t('git.merge.notUser'))
        }
        return this.gitProjectCall(projectPath, (g, p) => g.mergePullRequest(p, request))
      },
    }
  }

  /** Stops listening to the git service. */
  unsubscribe(): void {
    for (const unsubscribe of this.gitUnsubscribe) unsubscribe()
  }
}
