// A new session that starts from another one's history: the agent's own fork where it can, else a
// session of its own that is given the conversation up to the chosen reply.

import type { SessionSummary } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import {
  harnessOf,
  threadEntries,
  type AgentId,
  type ConfigOption,
  type Patch,
  type ThreadEntry,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { mergePreservedConfig, restoreOrder } from '../acp/agy-access'
import { AGY_FORK_MIN_VERSION, isAgyForkInvalidPointError } from '../acp/agy-fork'
import { isValidAgyModelId } from '../acp/agy-model'
import { agentError, type AgentRuntime } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { lostValues, lostValuesNotice } from '../agent-config/config-notice'
import {
  AgentRequestError,
  type AgentConnection,
  type SessionOptions,
  ForkSubagentUnsupportedError,
} from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { mergeConfig } from '../session-updates'
import type { SessionRecord, WorktreeRecord } from '../storage'
import { settled, storedBlobs, type StoredBlob } from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import {
  carriedBoundaryIndex,
  FORK_CARRY_PREFIX,
  forkCarryNoticeId,
  forkSlice,
  isForkCarriedNotice,
  isolateCopiedEntries,
  replyBeforeTurn,
  idNumber,
  writerOf,
  forkTitle,
  forkBase,
} from './fork-values'
import { agentValues, resolveRestoredModelValues } from './config-values'
import { resentOnResume } from './resume'
import { workDir, cloneWorktreeRecord } from './worktree-records'
import { busyError, unknownSession } from './notices'
import { removedWhileStarting } from './start-cancelled'
import { refuseMovedChat } from './moved-bot-chats'

export class SessionFork {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'diagnostics' | 'mcp' | 'options'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'botSessions'
      | 'checkpoints'
      | 'compact'
      | 'connection'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'release'
      | 'rewind'
      | 'startOptions'
      | 'summaries'
      | 'switching'
      | 'upstreamTitles'
      | 'worktreesUnit'
    >,
  ) {}

  /**
   * `session/fork`: a new session that starts from this one's history, or from the reply that
   * `entryId` names up to the end of its turn. The agent keeps the history; the fork shows a copy
   * of this thread until it is replayed on a later open. While a turn runs, the fork ends at the
   * reply before it, or at the one named, and the turn goes on in this session.
   */
  /**
   * A fork of a session in a worktree gets a worktree of its own, cut from the source's branch,
   * unless `worktree` is `same`: two sessions changing one folder would overwrite each other.
   */
  async fork(
    sessionId: string,
    entryId?: string,
    worktree: 'new' | 'same' = 'new',
  ): Promise<SessionSummary> {
    if (this.core.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noFork'))
    }
    refuseMovedChat(this.core.recordOf(sessionId))
    const source = await this.parts.release.revive(sessionId)
    if (
      !this.parts.switching.isLiveCurrent(sessionId, source) ||
      this.parts.switching.hasActiveTransition(source) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(source.thread.session.status)
    }
    await this.parts.checkpoints.ensureWhole(source)
    if (
      !this.parts.switching.isLiveCurrent(sessionId, source) ||
      this.parts.switching.hasActiveTransition(source) ||
      this.parts.switching.isTeardownPending(sessionId)
    ) {
      throw busyError(source.thread.session.status)
    }
    let appliedRewind = false
    try {
      // Whole-session forks copy the agent's session, so a pending rewind must cut it first.
      // Forks from an explicit reply pass a fork point and leave any pending rewind on source intact.
      if (entryId === undefined && source.record.rewound) {
        appliedRewind = true
        await this.parts.rewind
          .applyRewind(source, { deferDrain: true })
          .catch((error: unknown) => {
            throw agentError(error)
          })
        if (
          !this.parts.switching.isLiveCurrent(sessionId, source) ||
          this.parts.switching.hasActiveTransition(source) ||
          this.parts.switching.isTeardownPending(sessionId)
        ) {
          throw busyError(source.thread.session.status)
        }
      }
      const expectedHistoryGen = source.historyGeneration
      const expectedHandoffGen = source.handoffGeneration
      const expectedBranchLeafId = source.record.branchLeafId
      const expectedAgentId = source.record.agentId
      let expectedAcpSessionId: string | null = null
      const assertSourceStable = (): void => {
        if (
          !this.parts.switching.isLiveCurrent(sessionId, source) ||
          this.parts.switching.hasActiveTransition(source) ||
          this.parts.switching.isTeardownPending(sessionId) ||
          source.historyGeneration !== expectedHistoryGen ||
          source.handoffGeneration !== expectedHandoffGen ||
          source.record.branchLeafId !== expectedBranchLeafId ||
          source.record.agentId !== expectedAgentId ||
          (expectedAcpSessionId !== null && source.record.acpSessionId !== expectedAcpSessionId)
        ) {
          throw busyError(source.thread.session.status)
        }
      }
      const status = source.thread.session.status
      const turnRuns = status === 'running' || status === 'awaiting_permission'
      if (
        status !== 'closed' &&
        !turnRuns &&
        (status !== 'ready' || (!source.connection && !source.record.rewound))
      ) {
        throw busyError(status)
      }
      const at = entryId ?? (turnRuns ? replyBeforeTurn(source.thread) : undefined)
      const boundary = carriedBoundaryIndex(source.thread, source.record)
      const atIndex = at === undefined ? -1 : source.thread.order.indexOf(at)
      // While source has an unapplied rewind, the agent still holds set-aside turns past the end of
      // source.thread, so an explicit reply fork must always carry a ForkPoint; likewise force a
      // slice for any reply before a pending/carried boundary so it never falls through to native
      // session/fork on a fresh underlying session.
      const forcePoint = Boolean(source.record.rewound) || (atIndex >= 0 && atIndex < boundary)
      const cut = at === undefined ? null : forkSlice(source.thread, at, forcePoint, boundary + 1)
      // Nothing before the running turn, or a reply of it, has no end to cut at yet.
      if (turnRuns && cut === null) throw busyError(status)
      // A reply of an agent that had the session before goes to that agent, as a takeover would.
      const writer =
        at === undefined
          ? source.record.agentId
          : writerOf(source.thread, at, this.parts.botSessions.firstAgentOf(source.record))
      const isAgy = harnessOf(source.record.agentId) === 'antigravity'
      const carryNoticeId = forkCarryNoticeId(source.record.carry)
      // Replies before a takeover, recovery, or carried-fork boundary are not native to the current
      // underlying session, so never pass their messageId to native session/fork.
      const beforeBoundary = cut !== null && atIndex >= 0 && atIndex < boundary
      if (cut && (writer !== source.record.agentId || (beforeBoundary && !isAgy))) {
        return await this.forkToEarlier(source, cut.entries, writer, worktree, assertSourceStable)
      }
      if (cut && beforeBoundary && isAgy) {
        const runtime = await this.deps.agents.ensureReady(source.record.agentId)
        assertSourceStable()
        if (!runtime.init.capabilities.forkSession) {
          throw this.cannotForkError(source.record.agentId, runtime.init.version)
        }
        const kept = carryNoticeId
          ? cut.entries.filter((entry) => entry.id !== carryNoticeId)
          : cut.entries
        return await this.forkAntigravityCarried(source, kept, worktree, assertSourceStable)
      }
      // 若源会话本身是尚未发送首条消息的 Antigravity 历史点降级分叉（尚无后端 acpSessionId），
      // 直接基于其保留历史再次构造降级分叉，避免对空会话 ID 发起无效的 attach/fork。
      if (isAgy && source.record.acpSessionId === '' && carryNoticeId !== null) {
        const runtime = await this.deps.agents.ensureReady(source.record.agentId)
        assertSourceStable()
        if (!runtime.init.capabilities.forkSession) {
          throw this.cannotForkError(source.record.agentId, runtime.init.version)
        }
        const kept = (cut?.entries ?? threadEntries(source.thread)).filter(
          (entry) => entry.id !== carryNoticeId,
        )
        return await this.forkAntigravityCarried(source, kept, worktree, assertSourceStable)
      }
      // Not every agent forks a session it does not have open, so a closed one attaches first.
      try {
        await this.parts.connection.attachClosed(source)
      } catch (error) {
        throw agentError(error)
      }
      assertSourceStable()
      const runtime = await this.deps.agents.ensureReady(source.record.agentId)
      assertSourceStable()
      if (!runtime.init.capabilities.forkSession) {
        throw this.cannotForkError(source.record.agentId, runtime.init.version)
      }
      if (cut && (!runtime.init.capabilities.forkAtMessage || cut.point === null)) {
        // Antigravity CLI 当前仅原生支持末尾整会话分叉（且流式回复常省略 messageId）；
        // 指定历史消息点或运行中上一回复分叉时优雅降级为携带截断上下文的新会话。
        if (isAgy) {
          const kept = carryNoticeId
            ? cut.entries.filter((entry) => entry.id !== carryNoticeId)
            : cut.entries
          return await this.forkAntigravityCarried(source, kept, worktree, assertSourceStable)
        }
        if (!runtime.init.capabilities.forkAtMessage) {
          // Without a reply to name, the session menu's fork cannot say where a running turn starts.
          if (entryId === undefined) throw busyError(status)
          throw new HostError(
            'agent_unavailable',
            t('session.cannotForkAt', { agent: this.deps.agents.name(source.record.agentId) }),
          )
        }
        throw new HostError('invalid_params', t('session.noForkPoint'))
      }
      // A closed session takes prompts while it attaches; a turn that started since then wins,
      // unless the fork ends at a reply, which that turn does not change.
      const after = source.thread.session.status
      if (after !== 'ready' && !(cut && (after === 'running' || after === 'awaiting_permission'))) {
        throw busyError(after)
      }
      expectedAcpSessionId = source.record.acpSessionId
      const sourceRecordSnapshot: SessionRecord = {
        ...source.record,
        ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
        ...(source.record.worktree
          ? { worktree: cloneWorktreeRecord(source.record.worktree) }
          : {}),
      }
      const sourceTitleSnapshot = source.record.customTitle ?? source.thread.session.title
      const sourceConfigSnapshot = source.thread.session.config
      const sourceUsageSnapshot = source.thread.session.usage
      // Subagent cards point at the source's sub-sessions, which the fork does not have.
      const entries = (cut?.entries ?? threadEntries(source.thread))
        .filter((entry) => entry.kind !== 'subagent')
        .map((entry) => settled(entry))
      // Read now, so the reads go before a delete of the source that would take the bytes with it.
      const reading = Promise.all(
        [...storedBlobs(entries)].map((hash) =>
          this.parts.prompts.storedBlob(source.id, hash).catch(() => null),
        ),
      )
      const forkId = randomUUID()
      const own = await this.parts.worktreesUnit.forkWorktree(sourceRecordSnapshot, worktree)
      let forkAttach: SessionOptions | undefined
      try {
        assertSourceStable()
        const forkCwd = own ? (own.cwd ?? own.path) : workDir(sourceRecordSnapshot)
        forkAttach = await this.forkAttachOptions(forkId, source, runtime, {
          own,
          sourceRecord: sourceRecordSnapshot,
        })
        assertSourceStable()
        const emptyForkSource =
          entries.length === 0 &&
          !sourceRecordSnapshot.imported &&
          (source.setAside ?? []).length === 0
        let setup
        let renewedEmpty = false
        try {
          if (source.proactiveCompact) {
            await this.parts.compact.abortProactiveCompact(source)
            assertSourceStable()
          }
          try {
            setup = await runtime.connection.forkSession(
              sourceRecordSnapshot.acpSessionId,
              forkCwd,
              forkAttach,
              cut?.point ?? undefined,
            )
          } catch (error) {
            if (emptyForkSource && error instanceof AgentRequestError && unknownSession(error)) {
              // 未发送过消息的空会话尚未在适配器落盘，独立进程 `session/fork` 找不到它；
              // 因无历史内容可丢失，直接通过 `session/new` 创建干净的新会话并沿用源配置。
              setup = await runtime.connection.newSession(forkCwd, forkAttach)
              renewedEmpty = true
            } else {
              throw error
            }
          }
        } catch (error) {
          forkAttach.providerLaunch?.bridgeLease?.release()
          this.deps.mcp?.detached(forkId)
          if (own)
            void this.parts.worktreesUnit.discardWorktree(sourceRecordSnapshot.projectPath, own)
          if (
            isAgy &&
            error instanceof ForkSubagentUnsupportedError &&
            this.parts.switching.isLiveCurrent(sessionId, source) &&
            source.record.acpSessionId === sourceRecordSnapshot.acpSessionId
          ) {
            this.parts.rewind.markNoForkRewind(source)
          }
          if (isAgy && cut?.point && isAgyForkInvalidPointError(error)) {
            // agy 1.5.28+ rejects unknown or out-of-range messageIds with JSON-RPC -32602;
            // fall back to carried-context fork so historical messages remain forkable.
            this.deps.diagnostics.log(
              'warn',
              `agy rejected fork point ${cut.point.messageId} (${error instanceof Error ? error.message : String(error)}); falling back to carried fork`,
            )
            assertSourceStable()
            const kept = carryNoticeId
              ? cut.entries.filter((entry) => entry.id !== carryNoticeId)
              : cut.entries
            return await this.forkAntigravityCarried(source, kept, worktree, assertSourceStable)
          }
          throw agentError(error)
        }
        const blobs = (await reading).filter((blob) => blob !== null)
        try {
          assertSourceStable()
        } catch (error) {
          forkAttach.providerLaunch?.bridgeLease?.release()
          this.deps.mcp?.detached(forkId)
          if (own)
            void this.parts.worktreesUnit.discardWorktree(sourceRecordSnapshot.projectPath, own)
          if (runtime.init.capabilities.closeSession && !runtime.connection.isClosed) {
            void runtime.connection.closeSession(setup.sessionId).catch(() => {})
          }
          throw error
        }
        const now = this.core.now()
        const title =
          sourceTitleSnapshot === null
            ? null
            : forkTitle(
                forkBase(sourceTitleSnapshot),
                this.core.titlesIn(sourceRecordSnapshot.projectPath),
              )
        const record: SessionRecord = {
          ...sourceRecordSnapshot,
          ...(sourceRecordSnapshot.folders ? { folders: [...sourceRecordSnapshot.folders] } : {}),
          origin: 'user',
          parentId: null,
          id: forkId,
          acpSessionId: setup.sessionId,
          title,
          createdAt: now,
          updatedAt: now,
          lastViewedAt: now,
          branch: null,
          ...(own ? { worktree: own } : {}),
        }
        this.parts.botSessions.keepStart(record, sessionId)
        if (own) delete record.folders
        // A queued prompt, the attachments it holds, and the source's pin or archive stay with it.
        delete record.bot
        delete record.botDelivery
        delete record.botResumedAt
        delete record.startedBy
        delete record.remoteStartedBy
        delete record.turnOrigin
        delete record.turnLevel
        delete record.turnRole
        delete record.botTurnRestore
        delete record.queue
        delete record.rewound
        delete record.noForkRewind
        delete record.carried
        delete record.pinnedAt
        delete record.pinScope
        delete record.archivedAt
        delete record.leftSubSessions
        delete record.routine
        delete record.task
        delete record.stepAllowedPaths
        delete record.stepPathBase
        delete record.interrupted
        delete record.sessionAlwaysAllow
        delete record.botOutsideOnly
        delete record.botDroppedCalls
        delete record.waitingDecisions
        delete record.memorySentAt
        delete record.promptPrefixRef
        delete record.promptPrefixSnapshot
        if (cut) delete record.branchLeafId
        if (record.earlier) {
          const keptIds = cut ? new Set(entries.map((entry) => entry.id)) : null
          const earlier = record.earlier
            .filter((item) => keptIds === null || keptIds.has(item.endedAt))
            .map((item) => ({ ...item, acpSessionId: '' }))
          if (earlier.length > 0) record.earlier = earlier
          else delete record.earlier
        }
        if (record.origin === 'task') record.origin = 'user'
        // A title of its own, so one the agent reports from the copied history does not replace it.
        if (title === null) delete record.customTitle
        else record.customTitle = title
        if (renewedEmpty) {
          this.parts.connection.noteSystemPrompt(record, forkAttach, setup.sessionId, runtime)
        } else {
          this.parts.promptPrefixes.freezePromptPrefix(
            record,
            forkAttach,
            setup.sessionId,
            Boolean(runtime.connection.systemPromptAppend),
          )
        }
        this.parts.connection.stampConfig(record)
        const live = this.parts.attach.makeLive(record, false, 'starting')
        this.parts.providers.adoptBridgeLease(live, forkAttach.providerLaunch)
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
        // Until its values are set, the fork shows and stores the source's, so one closed or stopped
        // meanwhile gets them from its next attach. It takes its connection only then, as an attach
        // does, so what the agent sends meanwhile waits rather than change them.
        this.core.update(live, {
          acpSessionId: setup.sessionId,
          config: sourceConfigSnapshot,
          // Nothing records the context or the totals at an earlier reply.
          usage: cut ? null : sourceUsageSnapshot,
        })
        this.core.save(live)
        this.core.touch(live.id)
        if (own) this.parts.worktreesUnit.prepareWorktree(record.projectPath, own)
        // Not every agent carries the source's settings over to a fork, such as its model.
        const carried = sourceConfigSnapshot
        const { connection } = runtime
        const gone = (): boolean => live.closing || this.core.live.get(live.id) !== live
        const config = await this.restoreForkedConfig(live, connection, carried, setup.config, gone)
        if (gone()) {
          await this.parts.connection.closeUnseen(live, runtime)
          // A closed fork stays listed.
          if (!live.removing && this.core.has(live.id)) return this.parts.summaries.summary(live.id)
          throw removedWhileStarting()
        }
        if (connection.isClosed) {
          // The agent went while the values were set, which leaves the fork stored and closed. Its
          // values were not refused, only not set, so there is nothing to say.
          this.core.update(live, { status: 'closed' })
        } else {
          this.parts.attach.attach(live, connection)
          this.core.update(live, { config })
          const notice = lostValuesNotice(lostValues(carried, config))
          if (notice) {
            this.core.emit(live, [
              {
                op: 'entry.add',
                entry: {
                  kind: 'notice',
                  id: this.core.nextId(live),
                  ...notice,
                  after: agentEntryBefore(live.thread),
                },
              },
            ])
          }
          this.core.update(live, { status: 'ready' })
        }
        this.core.persist(live)
        this.core.touch(live.id)
        if (!connection.isClosed && title !== null) {
          this.parts.upstreamTitles.syncUpstreamTitle(live.id, title, { dedupe: true })
        }
        return this.parts.summaries.summary(live.id)
      } catch (error) {
        if (!this.core.records.has(forkId)) {
          forkAttach?.providerLaunch?.bridgeLease?.release()
          this.deps.mcp?.detached(forkId)
          if (own)
            void this.parts.worktreesUnit.discardWorktree(sourceRecordSnapshot.projectPath, own)
        }
        throw error
      }
    } finally {
      if (appliedRewind && this.parts.switching.isLiveCurrent(sessionId, source)) {
        this.parts.switching.resumeDeferredDispatch(source)
      }
    }
  }

  /** Builds attach options for a forked session, preserving full-access mode and targeting `own` when given. */
  async forkAttachOptions(
    sessionId: string,
    source: Live,
    runtime: AgentRuntime,
    options?: {
      own?: WorktreeRecord | null
      sourceRecord?: SessionRecord
    },
  ): Promise<SessionOptions> {
    const baseRecord = options?.sourceRecord ?? source.record
    const own = options?.own ?? null
    const forkRecord: SessionRecord = {
      ...baseRecord,
      ...(baseRecord.folders ? { folders: [...baseRecord.folders] } : {}),
      id: sessionId,
      origin: 'user',
      parentId: null,
      ...(own ? { worktree: own } : {}),
    }
    if (own) delete forkRecord.folders
    delete forkRecord.bot
    delete forkRecord.botDelivery
    delete forkRecord.botResumedAt
    delete forkRecord.startedBy
    delete forkRecord.remoteStartedBy
    delete forkRecord.turnOrigin
    delete forkRecord.turnLevel
    delete forkRecord.turnRole
    delete forkRecord.botTurnRestore
    delete forkRecord.routine
    delete forkRecord.task
    delete forkRecord.stepAllowedPaths
    delete forkRecord.stepPathBase
    // Drop inherited frozen prompt prefix when moving to a new worktree or leaving a non-user/Bot
    // origin so workspace blocks and guides rebuild for the forked session.
    if (own || baseRecord.origin !== 'user' || baseRecord.bot !== undefined) {
      delete forkRecord.promptPrefixRef
      delete forkRecord.promptPrefixSnapshot
    }
    const attach = await this.parts.attach.attachOptions(sessionId, forkRecord, runtime)
    const carriedMode = source.thread.session.config.find(
      (option) => option.category === 'mode',
    )?.value
    return typeof carriedMode === 'string' && isFullAccessMode(carriedMode)
      ? { ...attach, fullAccess: true }
      : attach
  }

  /**
   * 将源会话的配置恢复到新分支会话：对于 Antigravity，若上游 `session/fork` 省略了非模式配置项
   * （如模型、思考力度），按依赖顺序尝试恢复并保留已知配置项，避免分支后底栏配置丢失。
   */
  async restoreForkedConfig(
    live: Live,
    connection: AgentConnection,
    carried: readonly ConfigOption[],
    initialConfig: ConfigOption[],
    gone: () => boolean,
  ): Promise<ConfigOption[]> {
    const { record } = live
    const carriedValues = agentValues(carried)
    let baseConfig = mergeConfig(carried, initialConfig)
    const isAgy = harnessOf(record.agentId) === 'antigravity'
    const attemptedOmitted = new Set<string>()
    if (isAgy) {
      const missingNonMode = restoreOrder(
        carried.filter(
          (option) =>
            option.category !== 'mode' &&
            !baseConfig.some((candidate) => candidate.id === option.id),
        ),
      )
      if (missingNonMode.length > 0 && typeof connection.setConfigOption === 'function') {
        for (const option of missingNonMode) {
          if (gone() || connection.isClosed) break
          if (baseConfig.some((candidate) => candidate.id === option.id)) continue
          if (option.category === 'model' && !isValidAgyModelId(option.value)) continue
          attemptedOmitted.add(option.id)
          try {
            const updated = await connection.setConfigOption(
              record.acpSessionId,
              option.id,
              option.value,
            )
            baseConfig = mergePreservedConfig(baseConfig, updated)
          } catch (error) {
            this.deps.diagnostics.log(
              'warn',
              `Session ${live.id} (${record.agentId}): could not restore omitted ${option.id} after fork: ${agentError(error).message}`,
            )
          }
        }
      }
    }
    for (const id of attemptedOmitted) {
      if (!baseConfig.some((candidate) => candidate.id === id)) delete carriedValues[id]
    }
    resolveRestoredModelValues(carried, baseConfig, carriedValues)
    let config = await this.parts.startOptions.applyStartOptions(live, connection, carriedValues, {
      restore: true,
      from: baseConfig,
      stop: () => gone() || connection.isClosed,
      resend: resentOnResume(record.agentId, carriedValues),
    })
    if (isAgy) {
      const preservedBase = carried.filter(
        (option) =>
          option.category !== 'mode' || config.some((candidate) => candidate.id === option.id),
      )
      if (preservedBase.some((option) => !config.some((candidate) => candidate.id === option.id))) {
        config = mergePreservedConfig(preservedBase, config)
      }
    }
    return config
  }

  /** 构造不支持原生分叉的错误提示；针对旧版 Antigravity CLI 明确提示所需最低版本。 */
  private cannotForkError(agentId: AgentId, version: string | null): HostError {
    const agent = this.deps.agents.name(agentId)
    if (harnessOf(agentId) === 'antigravity') {
      const message = version
        ? t('session.cannotForkAgyVersion', {
            agent,
            version,
            minVersion: AGY_FORK_MIN_VERSION,
          })
        : t('session.cannotForkAgyUpgrade', {
            agent,
            minVersion: AGY_FORK_MIN_VERSION,
          })
      return new HostError('agent_unavailable', message)
    }
    return new HostError('agent_unavailable', t('session.cannotFork', { agent }))
  }

  /**
   * Antigravity 历史消息点分叉的优雅降级实现：
   * 保留截至指定回复的完整对话条目、附件 blob、工作树选项与模型/模式配置，
   * 并在线程末尾标注上下文延续提示，待用户发送下一条消息时开启新会话并注入截断历史。
   */
  private async forkAntigravityCarried(
    source: Live,
    entries: ThreadEntry[],
    worktree: 'new' | 'same',
    assertSourceStable?: () => void,
  ): Promise<SessionSummary> {
    const kept = entries.filter((entry) => entry.kind !== 'subagent')
    while (kept.length > 0 && isForkCarriedNotice(kept[kept.length - 1])) kept.pop()
    const reading = Promise.all(
      [...storedBlobs(kept)].map((hash) =>
        this.parts.prompts.storedBlob(source.id, hash).catch(() => null),
      ),
    )
    const forkId = randomUUID()
    const own = await this.parts.worktreesUnit.forkWorktree(source.record, worktree)
    let blobs: StoredBlob[]
    try {
      blobs = (await reading).filter((blob) => blob !== null)
      assertSourceStable?.()
    } catch (error) {
      if (own) void this.parts.worktreesUnit.discardWorktree(source.record.projectPath, own)
      throw error
    }
    const now = this.core.now()
    const sourceTitle = source.record.customTitle ?? source.thread.session.title
    const title =
      sourceTitle === null
        ? null
        : forkTitle(forkBase(sourceTitle), this.core.titlesIn(source.record.projectPath))
    const ids = new Set(kept.map((entry) => entry.id))
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      parentId: null,
      id: forkId,
      acpSessionId: '',
      title,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: null,
      ...(own ? { worktree: own } : {}),
    }
    this.parts.botSessions.keepStart(record, source.id)
    if (own) delete record.folders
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
      'promptPrefixRef',
      'promptPrefixSnapshot',
      'memorySentTo',
      'systemPromptSentTo',
      'memorySentAt',
      'suggestRoute',
    ] as const) {
      delete record[key]
    }
    if (title === null) delete record.customTitle
    else record.customTitle = title
    const earlier = (source.record.earlier ?? [])
      .filter((item) => ids.has(item.endedAt))
      .map((item) => ({ ...item, acpSessionId: '' }))
    if (earlier.length > 0) record.earlier = earlier
    else delete record.earlier
    this.parts.connection.stampConfig(record)
    const live = this.parts.attach.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    for (const entry of kept) live.counter = Math.max(live.counter, idNumber(entry.id))
    const isolated = isolateCopiedEntries(kept, () => this.core.nextId(live))
    this.core.emit(
      live,
      isolated.map((entry): Patch => ({ op: 'entry.add', entry })),
    )
    const noticeId = this.core.nextId(live)
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: noticeId,
          severity: 'info',
          title: t('notice.forkCarried.title'),
          description: t('notice.forkCarried.description'),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    record.carry = { entryId: `${FORK_CARRY_PREFIX}${noticeId}`, fromTurn: 1 }
    this.core.update(live, {
      acpSessionId: '',
      config: source.thread.session.config,
      usage: null,
      status: 'closed',
    })
    this.core.save(live)
    this.core.persist(live)
    this.core.touch(live.id)
    if (own) this.parts.worktreesUnit.prepareWorktree(record.projectPath, own)
    return this.parts.summaries.summary(live.id)
  }

  /**
   * A fork that an earlier agent of the source takes on: no fork of its own session, which ended
   * before the reply's turn did, but a session of its own given the conversation up to the reply.
   */
  private async forkToEarlier(
    source: Live,
    entries: ThreadEntry[],
    agentId: AgentId,
    worktree: 'new' | 'same',
    assertSourceStable?: () => void,
  ): Promise<SessionSummary> {
    this.deps.agents.assertEnabled(agentId)
    const sourceRecordSnapshot: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      ...(source.record.worktree ? { worktree: cloneWorktreeRecord(source.record.worktree) } : {}),
    }
    const sourceTitleSnapshot = source.record.customTitle ?? source.thread.session.title
    const kept = entries.filter((entry) => entry.kind !== 'subagent')
    const reading = Promise.all(
      [...storedBlobs(kept)].map((hash) =>
        this.parts.prompts.storedBlob(source.id, hash).catch(() => null),
      ),
    )
    const forkId = randomUUID()
    const own = await this.parts.worktreesUnit.forkWorktree(sourceRecordSnapshot, worktree)
    try {
      const blobs = (await reading).filter((blob) => blob !== null)
      assertSourceStable?.()
      const now = this.core.now()
      const title =
        sourceTitleSnapshot === null
          ? null
          : forkTitle(
              forkBase(sourceTitleSnapshot),
              this.core.titlesIn(sourceRecordSnapshot.projectPath),
            )
      const ids = new Set(kept.map((entry) => entry.id))
      const record: SessionRecord = {
        ...sourceRecordSnapshot,
        ...(sourceRecordSnapshot.folders ? { folders: [...sourceRecordSnapshot.folders] } : {}),
        origin: 'user',
        parentId: null,
        id: forkId,
        agentId,
        acpSessionId: '',
        title,
        createdAt: now,
        updatedAt: now,
        lastViewedAt: now,
        branch: null,
        ...(own ? { worktree: own } : {}),
      }
      this.parts.botSessions.keepStart(record, source.id)
      if (own) delete record.folders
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
        'branchLeafId',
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
      if (title === null) delete record.customTitle
      else record.customTitle = title
      // The takeovers it keeps, none of whose sessions it resumes: they belong to the source.
      const earlier = (sourceRecordSnapshot.earlier ?? [])
        .filter((item) => ids.has(item.endedAt))
        .map((item) => ({ ...item, acpSessionId: '' }))
      if (earlier.length > 0) record.earlier = earlier
      else delete record.earlier
      const live = this.parts.attach.makeLive(record, false, 'starting')
      live.unread = false
      live.used = true
      live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
      for (const entry of kept) live.counter = Math.max(live.counter, idNumber(entry.id))
      const isolated = isolateCopiedEntries(kept, () => this.core.nextId(live))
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
    } catch (error) {
      if (own && !this.core.records.has(forkId)) {
        void this.parts.worktreesUnit.discardWorktree(sourceRecordSnapshot.projectPath, own)
      }
      throw error
    }
  }
}
