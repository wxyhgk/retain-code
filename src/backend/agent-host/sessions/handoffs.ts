// Sessions as they are handed to another computer, and those taken over from one: such a session
// is a copy of the conversation that no agent here has had yet. The next message gives it to the
// chosen agent, as when an agent takes a session over from another.

import { randomUUID } from 'node:crypto'
import type { SessionSummary } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import type { SessionRecord, WorktreeRecord } from '../storage'
import { storedSession, type PositionedEntry, type StoredBlob } from '../threads/model'
import { chosenConfig } from './config-values'
import type { SessionManagerDeps } from './deps'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { sanitizedTitle } from './title-values'

/** A session to hand over: what was said, and where it worked. */
export interface HandoffSource {
  title: string | null
  agentId: AgentId
  projectPath: string
  worktree: string | null
  /** Every folder it had, whose paths are told from the project on. */
  folders: string[]
  entries: readonly ThreadEntry[]
  blob(hash: string): Promise<StoredBlob | null>
}

/** A session to take over, checked. */
export interface TakenSession {
  title: string
  from: string
  /** The agent that had it there. */
  sourceAgent: AgentId
  agentId: AgentId
  /** The options chosen for it, by id; a model may name its provider too. */
  options: Record<string, string>
  /** Null for a session without a project. */
  projectPath: string | null
  addProject: boolean
  worktree: WorktreeRecord | null
  /** The entries for the folder it goes on in, and the bytes they name. */
  entries(folder: string): Promise<{ entries: ThreadEntry[]; blobs: StoredBlob[] }>
}

export class SessionHandoffs {
  constructor(
    private readonly deps: SessionManagerDeps,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'attach' | 'importsUnit' | 'pages' | 'prompts' | 'providers' | 'summaries'
    >,
  ) {}

  async source(sessionId: string): Promise<HandoffSource> {
    this.core.recordOf(sessionId)
    const { record, entries } = await this.parts.pages.historyEntries(sessionId)
    const { worktree } = record
    return {
      title: this.parts.summaries.summary(sessionId).title,
      agentId: record.agentId,
      projectPath: record.projectPath,
      worktree: worktree && !worktree.removed ? (worktree.cwd ?? worktree.path) : null,
      folders: [
        ...(worktree ? [worktree.path, ...(worktree.cwd ? [worktree.cwd] : [])] : []),
        record.projectPath,
        ...(record.projectOwner ? [record.projectOwner] : []),
      ],
      entries,
      blob: (hash) => this.parts.prompts.storedBlob(sessionId, hash).catch(() => null),
    }
  }

  async take(taken: TakenSession): Promise<SessionSummary> {
    const { agents, scratch, threads } = this.deps
    const { agentId } = taken
    if (!agents.has(agentId)) throw invalidParams(t('agent.unknown', { agent: agentId }))
    agents.assertEnabled(agentId)
    const own = taken.projectPath === null ? await scratch.create() : null
    try {
      const projectPath = taken.projectPath ?? own!
      const { entries, blobs } = await taken.entries(
        taken.worktree?.cwd ?? taken.worktree?.path ?? projectPath,
      )
      const takeover = `e:${entries.length + 2}`
      const now = this.core.now()
      const title = sanitizedTitle(taken.title)
      const { provider, explicitOfficial, options } = this.parts.providers.resolveInitialProvider(
        agentId,
        undefined,
        taken.options,
      )
      const record: SessionRecord = {
        id: randomUUID(),
        agentId,
        acpSessionId: '',
        projectPath,
        title,
        ...(title ? { titleSource: 'agent' as const } : {}),
        createdAt: now,
        updatedAt: now,
        lastViewedAt: now,
        parentId: null,
        origin: 'user',
        description: null,
        branch: taken.worktree?.branch ?? null,
        ...(taken.worktree ? { worktree: taken.worktree } : {}),
        ...(provider ? { provider } : explicitOfficial ? { explicitOfficial: true } : {}),
        earlier: [{ agentId: taken.sourceAgent, acpSessionId: '', endedAt: takeover }],
        carry: {
          entryId: takeover,
          fromTurn: 1,
          ...(Object.keys(options).length > 0 ? { values: options } : {}),
        },
        hasMessages: true,
        imported: true,
        importInfo: { tier: 'replica', sourceHarness: harnessOf(taken.sourceAgent) },
      }
      // The mode is not a choice of theirs: the agent starts at its default one.
      const known = this.deps.options?.get(agentId)?.config ?? []
      const config = chosenConfig(known, options).filter(({ category }) => category !== 'mode')
      const all: ThreadEntry[] = [
        ...entries,
        {
          kind: 'notice',
          id: `e:${entries.length + 1}`,
          severity: 'info',
          title: t('handoff.from', { name: taken.from }),
          description: t('handoff.fromDescription'),
          cause: 'imported_replica',
        },
        {
          kind: 'takeover',
          id: takeover,
          agentId,
          turns: 0,
          omitted: 0,
          carried: '',
          after: null,
        },
      ]
      return await this.parts.importsUnit.addImported(
        record,
        taken.addProject,
        own !== null,
        async () => {
          await threads?.write(record.id, {
            head: { agentId, acpSessionId: '' },
            entries: all.map((entry, at): PositionedEntry => ({ pos: at, entry })),
            // What was picked is shown at once, not from the first message on.
            session: storedSession({ ...this.parts.attach.closedView(record), config }, null),
            blobs,
            replace: true,
            checkpoint: true,
          })
        },
      )
    } catch (error) {
      if (own) await scratch.removeIfEmpty(own)
      throw error
    }
  }
}
