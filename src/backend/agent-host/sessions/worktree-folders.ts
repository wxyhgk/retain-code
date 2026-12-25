// The worktrees sessions work in, as the storage page lists and removes them.

import type { SessionSummary } from '@shared/agent-host'
import type { WorktreeInspection } from '@shared/git'
import type { WorktreeFolderSession } from '@shared/worktree-cleanup'
import { pathKey } from '../../../common/node/paths'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { SessionCore } from './core'
import type { SessionManagerDeps } from './deps'
import type { SessionParts } from './parts'
import { WorktreeWentOnError } from './turn-error-types'
import { hasActiveWorktree, isExternalWorktreeRecord } from './worktree-records'

export interface SessionsWorktree {
  /** The session its removal goes through. */
  sessionId: string
  projectPath: string
  worktree: WorktreeRecord
  sessions: WorktreeFolderSession[]
  usedAt: number
  busy: boolean
  bot: boolean
  external: boolean
}

export class SessionWorktreeFolders {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'platform'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'botSessions' | 'worktreesUnit'>,
  ) {}

  list(): SessionsWorktree[] {
    // A live session is among the stored ones too, and its live record, which comes later, counts.
    const records = new Map<string, SessionRecord>()
    for (const record of this.core.allRecords()) records.set(record.id, record)
    const byFolder = new Map<string, SessionRecord[]>()
    for (const record of records.values()) {
      if (!hasActiveWorktree(record.worktree)) continue
      if (this.core.live.get(record.id)?.prepared) continue
      const key = pathKey(record.worktree!.path, this.deps.platform)
      const users = byFolder.get(key)
      if (users) users.push(record)
      else byFolder.set(key, [record])
    }
    return [...byFolder.values()].map((users) => this.folderOf(users))
  }

  /**
   * Removes it as the user was shown it, unless something runs in it by now: a list of several is
   * confirmed at once, so a session may have gone on since.
   */
  async remove(
    sessionId: string,
    branch: 'keep' | 'delete',
    expected: WorktreeInspection,
  ): Promise<SessionSummary> {
    const { worktree } = this.core.recordOf(sessionId)
    const path = worktree?.path ?? ''
    for (const user of this.parts.worktreesUnit.worktreeUsers(path)) {
      this.parts.botSessions.assertUserWritable(user.id)
    }
    try {
      return await this.parts.worktreesUnit.removeWorktree(
        sessionId,
        branch,
        expected,
        'cleanup',
        undefined,
        () => !this.isBusy(this.parts.worktreesUnit.worktreeUsers(path)),
      )
    } catch (error) {
      if (error instanceof WorktreeWentOnError) throw new HostError('busy', t('worktree.busy'))
      throw error
    }
  }

  /** Whether any session, archived ones included, has the folder as its worktree. */
  isUsed(path: string): boolean {
    return this.parts.worktreesUnit
      .worktreeUsers(path)
      .some((record) => hasActiveWorktree(record.worktree))
  }

  private folderOf(users: SessionRecord[]): SessionsWorktree {
    const recent = [...users].sort((a, b) => b.updatedAt - a.updatedAt)
    const listed = recent.filter((user) => user.origin !== 'subagent')
    const owner = listed[0] ?? recent[0]!
    return {
      sessionId: owner.id,
      projectPath: owner.projectPath,
      worktree: owner.worktree!,
      sessions: listed.map((user) => ({
        id: user.id,
        title: this.core.title(user.id) ?? null,
        archived: this.core.isArchived(user),
      })),
      usedAt: recent[0]!.updatedAt,
      busy: this.isBusy(users),
      bot: users.some((user) => this.parts.botSessions.isBotWorkReadOnly(user.id)),
      external: users.some(isExternalWorktreeRecord),
    }
  }

  private isBusy(users: readonly SessionRecord[]): boolean {
    return users.some((user) => {
      const live = this.core.live.get(user.id)
      return (
        live !== undefined &&
        !live.prepared &&
        this.parts.botSessions.activeSessionHoldReason(live) !== null
      )
    })
  }
}
