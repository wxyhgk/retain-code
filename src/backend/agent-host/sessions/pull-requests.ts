// Commits and pull requests that git work in a session leads to: shown in its thread, kept on its
// record, and told to plugins when one is opened or its state or checks change.

import { GITHUB_PULL_REQUEST_URL } from '@shared/git'
import { gitPatch } from '../artifacts/entries'
import type { GitEventDraft } from '../git/api'
import { MAX_SESSION_PULL_REQUESTS } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { dismissedReferenceKeys, githubReferenceKey } from './pull-request-values'
import type { Live } from './live'

export class SessionPullRequests {
  /** Each session's pull requests as plugins were last told of them, by url: state and checks. */
  readonly pullRequestsTold = new Map<string, Map<string, string>>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'git' | 'plugins'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'summaries'>,
  ) {}

  /** Drops what is kept for a session that was deleted. */
  forget(sessionId: string): void {
    this.pullRequestsTold.delete(sessionId)
  }

  gitEvents(sessionId: string, drafts: readonly GitEventDraft[]): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    this.core.emit(
      live,
      drafts.map((draft) => gitPatch(live.thread, draft, () => this.core.nextId(live, 'g'))),
    )
    const opened = drafts.flatMap((draft) =>
      draft.event === 'pull_request' && GITHUB_PULL_REQUEST_URL.test(draft.url) ? [draft.url] : [],
    )
    const dismissed = dismissedReferenceKeys(live.record)
    const known = live.record.pullRequests ?? []
    const added = opened.filter((url) => {
      if (known.includes(url)) return false
      const key = githubReferenceKey(url)
      return !key || !dismissed.has(key)
    })
    if (added.length > 0) {
      live.record.pullRequests = [...known, ...added].slice(-MAX_SESSION_PULL_REQUESTS)
      this.core.persist(live)
      this.core.touch(live.id)
      this.tellPullRequests(live.id, added)
    }
  }

  /**
   * Tells the plugins of a pull request of the session that was opened in it, or whose state or
   * checks changed since they were last told. One read for the first time is only noted: it is
   * not a change.
   */
  private tellPullRequests(sessionId: string, opened: readonly string[] = []): void {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (
      !record ||
      record.origin !== 'user' ||
      !this.deps.plugins?.wants('session.pullRequestChanged')
    ) {
      return
    }
    const told = this.pullRequestsTold.get(sessionId) ?? new Map<string, string>()
    this.pullRequestsTold.set(sessionId, told)
    const summary = this.parts.summaries.summary(sessionId)
    const git = this.deps.git()
    for (const pr of summary.prs ?? []) {
      const now = `${pr.state ?? ''} ${pr.failing}`
      const before = told.get(pr.url)
      told.set(pr.url, now)
      if (before === now || (before === undefined && !opened.includes(pr.url))) continue
      const [state = '', failing = 'false'] = before?.split(' ') ?? []
      const cached = git?.cachedPullRequest?.(pr.url)
      const failedRuns = cached?.checks.runs
        .filter((run) => run.outcome === 'failed')
        .map((run) => run.name)
      this.deps.plugins.emit('session.pullRequestChanged', summary, {
        pullRequest: {
          url: pr.url,
          owner: pr.owner,
          repo: pr.repo,
          number: pr.number,
          state: pr.state,
          failing: pr.failing,
          ...(cached?.headOid ? { headSha: cached.headOid } : {}),
          ...(failedRuns && failedRuns.length > 0 ? { failedRuns } : {}),
        },
        previous:
          before === undefined
            ? null
            : { state: state === '' ? null : state, failing: failing === 'true' },
      })
    }
  }

  /** Pull requests changed for a project's branches: its rows may show a new badge. */
  pullRequestsChanged(projectPath: string): void {
    for (const summary of this.parts.summaries.list(projectPath)) {
      this.core.touch(summary.id)
      this.tellPullRequests(summary.id)
    }
  }

  /** A pull request was read for the first time or changed: the rows that show it refresh. */
  pullRequestLoaded(url: string): void {
    const git = this.deps.git()
    for (const id of new Set([...this.core.records.keys(), ...this.core.live.keys()])) {
      const record = this.core.live.get(id)?.record ?? this.core.records.get(id)
      if (!record) continue
      const ofBranch =
        record.branch && git
          ? git.branchPullRequests(record.projectPath).get(record.branch)?.url === url
          : false
      if (ofBranch || record.pullRequests?.includes(url)) {
        this.core.touch(id)
        this.tellPullRequests(id)
      }
    }
  }

  // For main.

  /**
   * Whether a loop, cron job or timer will wake the session again. After the user stopped its last
   * turn, a job that ran once may be the one that woke that turn, and the agent reports its jobs
   * only at a turn's own end, so only the ones that repeat or that it still lists count then.
   */
  wakesLater(live: Live): boolean {
    const { status, background } = live.thread.session
    if (status === 'closed' || status === 'failed') return false
    const jobs =
      live.record.lastTurn?.reason === 'cancelled' ? live.scheduledRecurring : live.scheduled
    if (jobs > 0) return true
    return (background ?? []).some(
      (task) =>
        task.status === 'running' &&
        (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron'),
    )
  }
}
