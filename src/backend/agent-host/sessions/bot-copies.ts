// A work session of a Bot copied into an ordinary session of the user's: by the agent's own fork
// where it has one, else with the conversation carried over as text. The original stays the Bot's.

import type { SessionSummary } from '@shared/agent-host'
import type { BotGrantLevel, BotSessionRef } from '@shared/bots'
import { threadEntries, type FromSession, type Patch, type ThreadEntry } from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { agentError, type AgentRuntime } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import type { SessionOptions } from '../connection'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import { settled, storedBlobs } from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isolateCopiedEntries, idNumber } from './fork-values'
import { workDir } from './worktree-records'
import { removedWhileStarting } from './start-cancelled'

export class BotCopies {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'botWorkFrom' | 'diagnostics' | 'mcp' | 'options'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'botSessions'
      | 'checkpoints'
      | 'compact'
      | 'connection'
      | 'fork'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'release'
      | 'stop'
      | 'summaries'
      | 'worktreesUnit'
    >,
  ) {}

  /** Builds `FromSession` metadata for prompts initiated by a Bot inside its work session. */
  botWorkFromSession(bot: BotSessionRef, level: BotGrantLevel = 'commands'): FromSession {
    // Only query local BotManager when the Bot lives on this host; a remote Bot may share a raw
    // botId with a synced local Bot and must never inherit local Bot metadata.
    const resolved = bot.homeHostId == null ? this.deps.botWorkFrom?.(bot, level) : null
    if (resolved) return resolved
    const label = bot.botName || bot.botHandle || bot.botId
    return {
      sessionId: '',
      title: label,
      ...(typeof bot.homeHostId === 'string' && bot.homeHostId.length > 0
        ? { hostId: bot.homeHostId }
        : {}),
      bot: {
        id: bot.botId,
        name: label,
        level,
      },
    }
  }

  /**
   * Stops a Bot work session if it is active, keeps it owned by the Bot, and creates a separate
   * user-owned session in the same project carrying its full conversation.
   */
  async copyBotWorkSession(sessionId: string): Promise<SessionSummary> {
    const sourceRecord = this.core.recordOf(sessionId)
    if (sourceRecord.origin !== 'bot_work') {
      throw invalidParams(t('session.botWork.notBotWork'))
    }
    await this.parts.stop.stopFromTool(sessionId, true)
    const source = await this.parts.release.revive(sessionId)
    await this.parts.checkpoints.ensureWhole(source)
    const sourceTitle = source.record.customTitle ?? source.thread.session.title
    const entries = threadEntries(source.thread)
      .filter((entry) => entry.kind !== 'subagent')
      .map((entry) => settled(entry))

    // Try native agent fork first when the source has a live ACP session id and the agent supports it.
    if (source.record.acpSessionId) {
      const runtime = await this.deps.agents.ensureReady(source.record.agentId).catch(() => null)
      if (runtime?.init.capabilities.forkSession) {
        try {
          await this.parts.connection.attachClosed(source)
          if (source.thread.session.status === 'ready') {
            return await this.copyBotWorkNative(source, runtime, entries, sourceTitle)
          }
        } catch (error) {
          this.deps.diagnostics.log(
            'warn',
            `Native fork failed while copying Bot work session ${sessionId}, falling back to carried copy: ${agentError(error).message}`,
          )
        }
      }
    }

    return this.copyBotWorkCarried(source, entries, sourceTitle)
  }

  private async copyBotWorkNative(
    source: Live,
    runtime: AgentRuntime,
    entries: ThreadEntry[],
    sourceTitle: string | null,
  ): Promise<SessionSummary> {
    const reading = Promise.all(
      [...storedBlobs(entries)].map((hash) =>
        this.parts.prompts.storedBlob(source.id, hash).catch(() => null),
      ),
    )
    const copyId = randomUUID()
    const own = await this.parts.worktreesUnit.forkWorktree(source.record, 'new')
    let forkAttach: SessionOptions | undefined
    let setup
    try {
      await this.parts.compact.abortProactiveCompact(source)
      const forkCwd = own ? (own.cwd ?? own.path) : workDir(source.record)
      forkAttach = await this.parts.fork.forkAttachOptions(copyId, source, runtime, { own })
      setup = await runtime.connection.forkSession(source.record.acpSessionId, forkCwd, forkAttach)
    } catch (error) {
      forkAttach?.providerLaunch?.bridgeLease?.release()
      this.deps.mcp?.detached(copyId)
      if (own) void this.parts.worktreesUnit.discardWorktree(source.record.projectPath, own)
      throw error
    }
    const blobs = (await reading).filter((blob) => blob !== null)
    const now = this.core.now()
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      parentId: null,
      id: copyId,
      acpSessionId: setup.sessionId,
      title: sourceTitle,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: own?.branch ?? null,
      ...(own ? { worktree: own } : {}),
    }
    this.parts.botSessions.keepStart(record, source.id)
    if (own) delete record.folders
    else delete record.worktree
    for (const key of [
      'bot',
      'botDelivery',
      'botResumedAt',
      'startedBy',
      'remoteStartedBy',
      'turnOrigin',
      'turnLevel',
      'turnRole',
      'botTurnRestore',
      'continued',
      'queue',
      'rewound',
      'noRewind',
      'noForkRewind',
      'carried',
      'pinnedAt',
      'pinScope',
      'archivedAt',
      'unarchivedAt',
      'draftedOn',
      'leftSubSessions',
      'routine',
      'task',
      'stepAllowedPaths',
      'stepPathBase',
      'interrupted',
      'sessionAlwaysAllow',
      'botOutsideOnly',
      'botDroppedCalls',
      'waitingDecisions',
      'memorySentAt',
      'promptPrefixRef',
      'promptPrefixSnapshot',
    ] as const) {
      delete record[key]
    }
    if (record.earlier) {
      record.earlier = record.earlier.map((item) => ({ ...item, acpSessionId: '' }))
    }
    if (sourceTitle === null) delete record.customTitle
    else record.customTitle = sourceTitle
    if (forkAttach) {
      this.parts.promptPrefixes.freezePromptPrefix(
        record,
        forkAttach,
        setup.sessionId,
        Boolean(runtime.connection.systemPromptAppend),
      )
    }
    this.parts.connection.stampConfig(record)
    const live = this.parts.attach.makeLive(record, false, 'starting')
    this.parts.providers.adoptBridgeLease(live, forkAttach?.providerLaunch)
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    const forkRefs = setup.refs ? new Map(Object.entries(setup.refs)) : null
    const forkedEntries =
      forkRefs && forkRefs.size > 0
        ? entries.map((entry) => {
            if (entry.kind !== 'user' || !entry.agentRef) return entry
            const ref = forkRefs.get(entry.agentRef)
            return ref ? { ...entry, agentRef: ref } : entry
          })
        : entries
    for (const entry of forkedEntries) live.counter = Math.max(live.counter, idNumber(entry.id))
    this.core.emit(
      live,
      forkedEntries.map((entry) => ({ op: 'entry.add', entry })),
    )
    this.core.update(live, {
      acpSessionId: setup.sessionId,
      config: source.thread.session.config,
      usage: source.thread.session.usage,
    })
    this.core.save(live)
    this.core.touch(live.id)
    if (own) this.parts.worktreesUnit.prepareWorktree(record.projectPath, own)
    const carried = source.thread.session.config
    const { connection } = runtime
    const gone = (): boolean => live.closing || this.core.live.get(live.id) !== live
    const config = await this.parts.fork.restoreForkedConfig(
      live,
      connection,
      carried,
      setup.config,
      gone,
    )
    if (gone()) {
      await this.parts.connection.closeUnseen(live, runtime)
      if (!live.removing && this.core.has(live.id)) return this.parts.summaries.summary(live.id)
      throw removedWhileStarting()
    }
    if (connection.isClosed) {
      this.core.update(live, { status: 'closed' })
    } else {
      this.parts.attach.attach(live, connection)
      this.core.update(live, { config, status: 'ready' })
    }
    this.core.persist(live)
    this.core.touch(live.id)
    return this.parts.summaries.summary(live.id)
  }

  private async copyBotWorkCarried(
    source: Live,
    entries: ThreadEntry[],
    sourceTitle: string | null,
  ): Promise<SessionSummary> {
    const agentId = source.record.agentId
    this.deps.agents.assertEnabled(agentId)
    const blobs = (
      await Promise.all(
        [...storedBlobs(entries)].map((hash) =>
          this.parts.prompts.storedBlob(source.id, hash).catch(() => null),
        ),
      )
    ).filter((blob) => blob !== null)
    const own = await this.parts.worktreesUnit
      .forkWorktree(source.record, 'new')
      .catch(() => undefined)
    const now = this.core.now()
    const ids = new Set(entries.map((entry) => entry.id))
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      parentId: null,
      id: randomUUID(),
      agentId,
      acpSessionId: '',
      title: sourceTitle,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: own?.branch ?? null,
      ...(own ? { worktree: own } : {}),
    }
    this.parts.botSessions.keepStart(record, source.id)
    if (own) delete record.folders
    else delete record.worktree
    for (const key of [
      'bot',
      'botDelivery',
      'botResumedAt',
      'startedBy',
      'remoteStartedBy',
      'turnOrigin',
      'turnLevel',
      'turnRole',
      'botTurnRestore',
      'continued',
      'queue',
      'rewound',
      'noRewind',
      'noForkRewind',
      'carried',
      'pinnedAt',
      'pinScope',
      'archivedAt',
      'unarchivedAt',
      'draftedOn',
      'leftSubSessions',
      'routine',
      'task',
      'stepAllowedPaths',
      'stepPathBase',
      'configDir',
      'cache',
      'model',
      'config',
      'suggestRoute',
      'interrupted',
      'sessionAlwaysAllow',
      'botOutsideOnly',
      'botDroppedCalls',
      'waitingDecisions',
      'memorySentAt',
      'memorySentTo',
      'systemPromptSentTo',
      'promptPrefixRef',
      'promptPrefixSnapshot',
    ] as const) {
      delete record[key]
    }
    if (sourceTitle === null) delete record.customTitle
    else record.customTitle = sourceTitle
    const earlier = (source.record.earlier ?? [])
      .filter((item) => ids.has(item.endedAt))
      .map((item) => ({ ...item, acpSessionId: '' }))
    if (earlier.length > 0) record.earlier = earlier
    else delete record.earlier
    const live = this.parts.attach.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    for (const entry of entries) live.counter = Math.max(live.counter, idNumber(entry.id))
    const isolated = isolateCopiedEntries(entries, () => this.core.nextId(live))
    const entryId = this.core.nextId(live)
    record.carry = { entryId, fromTurn: 1 }
    this.core.emit(
      live,
      isolated.map((entry): Patch => ({ op: 'entry.add', entry })),
    )
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'takeover',
          id: entryId,
          agentId,
          turns: 0,
          omitted: 0,
          carried: '',
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.core.update(live, {
      agentId,
      acpSessionId: '',
      config: this.deps.options?.get(agentId)?.config ?? [],
      usage: null,
      status: 'closed',
    })
    this.core.save(live)
    this.core.persist(live)
    this.core.touch(live.id)
    if (own) this.parts.worktreesUnit.prepareWorktree(record.projectPath, own)
    return this.parts.summaries.summary(live.id)
  }
}
