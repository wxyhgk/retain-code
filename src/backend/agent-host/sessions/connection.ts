// Opening a session with its agent: a stored session's attach by `session/resume` or
// `session/load`, the replay of its thread when nothing usable is stored, and a new agent session
// in place of one that is gone. It also records why a start failed.

import {
  currentProviderKey,
  isManagedProviderKey,
  managedProviderKey,
} from '@shared/managed-provider-key'
import { isFullAccessMode } from '@shared/agents'
import {
  harnessOf,
  threadFromSnapshot,
  type ConfigOption,
  type Patch,
  type SessionSnapshot,
  type ThreadEntry,
  type AgentId,
} from '@shared/thread'
import { pathKey } from '../../../common/node/paths'
import { isValueOf, mergeStartValues, resolveStartOption } from '../agent-config/agent-options'
import { agentError, type AgentRuntime } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { OPTION_IDS as CLAUDE_OPTION_IDS } from '../claude/config'
import { parseCodexResumeProviderError } from '../codex/connection'
import { lostValues } from '../agent-config/config-notice'
import {
  AgentRequestError,
  type AgentConnection,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { parseOmpModelRestoreError } from '../omp/session-restore'
import type { PreparedSessionProviderLaunch } from '../providers/manager'
import { modelOf, newTurnScope, SYNTHETIC_MODE_ID } from '../session-updates'
import type { SessionRecord, PendingCarry } from '../storage'
import {
  settled,
  splitLinks,
  type ImageMode,
  type StoredThread,
  type StoredWindow,
} from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Failure, Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isTakeoverCarry, RECOVERED_CARRY_ID, idNumber } from './fork-values'
import { resentOnResume } from './resume'
import { workDir } from './worktree-records'
import { isEmptyStoredThread, storedSide } from './stored-entries'
import { storedContext, storedMetrics } from './usage-values'
import { isIgnoredCodexTitle } from './title-values'
import {
  isCredentialExpiredError,
  isPiResumeStartExit,
  startedOver,
  RESUMES_AT_PROMPT,
  sessionGoneNotice,
  normalizeTransientAuthError,
} from './notices'
import { unlessStopped, ReplayStopped } from './replays'
import { outsideOptionValues, modeOptionId } from './config-values'
import { withKeptValues } from './kept-settings'
import {
  FULL_ACCESS_RANK,
  startedMode,
  unrankedModeAllowed,
  safeUnrankedModeFrom,
} from '../turns/started-mode'
import { piPermissionModesEnabled } from '@shared/settings'
import { modelHasNoLevels } from '@shared/effort'
import { modelHasNoSpeeds, isSpeedOption } from '@shared/speed-option'
import { botModeAllowedByCeiling } from '@shared/permission-modes'
import { sessionGone, type ResumeFailure, resumeFailure } from '../resume-failure'

export class SessionConnection {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentProviders'
      | 'agents'
      | 'botChatCeiling'
      | 'diagnostics'
      | 'events'
      | 'mcp'
      | 'options'
      | 'platform'
      | 'settings'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'botTargets'
      | 'checkpoints'
      | 'create'
      | 'effects'
      | 'failures'
      | 'folderQuestions'
      | 'importTimes'
      | 'kept'
      | 'modelFallback'
      | 'models'
      | 'projectGate'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'refresh'
      | 'release'
      | 'removal'
      | 'replays'
      | 'restoreConfig'
      | 'rewind'
      | 'runningTurns'
      | 'startOptions'
      | 'startTool'
      | 'subagents'
      | 'switching'
      | 'threadPages'
      | 'titlesUnit'
      | 'upstreamTitles'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  /**
   * Opens a session: a live one from memory, another from its stored thread without starting its
   * agent, which attaches once the session is used. One with no stored thread, as an imported
   * session, loads its history from the agent and stays live. Agent-side failures leave the
   * session live in `failed` or `auth_required`, so the snapshot shows them with Retry.
   */
  async open(
    sessionId: string,
    images: ImageMode = 'refs',
    digest = false,
  ): Promise<SessionSnapshot> {
    this.parts.importTimes.check(sessionId)
    const inFlightSync = this.parts.viewers.outsideSyncing.get(sessionId)
    if (inFlightSync) await inFlightSync.catch(() => null)
    let existing = this.core.live.get(sessionId)
    if (existing) {
      if (existing.opening) await existing.opening
      if (
        !inFlightSync &&
        this.parts.release.sharedOutside(existing.record) &&
        existing.thread.session.heldOutside !== true &&
        this.parts.release.holdReason(existing) === null
      ) {
        const synced = await this.parts.release.syncLiveOutside(sessionId).catch(unlessStopped)
        if (synced) existing = synced
        else if (!this.core.has(sessionId) || this.core.live.get(sessionId) !== existing)
          return this.parts.threadPages.snapshot(sessionId, undefined, images, digest)
      }
      if (!existing.connection && existing.thread.session.status === 'closed') {
        this.parts.models.syncDetachedCatalogModels(existing)
      }
      if (
        existing.record.origin === 'subagent' &&
        existing.record.acpSessionId !== '' &&
        existing.connection?.ensureSubagentLoaded &&
        harnessOf(existing.record.agentId) === 'pi'
      ) {
        const parentRecord = existing.record.parentId
          ? (this.core.live.get(existing.record.parentId)?.record ??
            this.core.records.get(existing.record.parentId))
          : undefined
        await existing.connection
          .ensureSubagentLoaded(
            existing.record.acpSessionId,
            parentRecord?.acpSessionId ?? '',
            false,
          )
          .catch(() => {})
      }
      if (
        !existing.connection &&
        existing.thread.session.projectConfigSkipped === undefined &&
        this.parts.projectGate.hasAnySkippedProjectConfig()
      ) {
        const skipped = await this.parts.projectGate.computeProjectConfigSkipped(
          existing.record,
          existing,
        )
        if (this.core.live.get(sessionId) === existing)
          this.parts.projectGate.setProjectConfigSkipped(existing, skipped)
      }
      return this.parts.threadPages.snapshot(sessionId, undefined, images, digest)
    }
    const record = this.core.recordOf(sessionId)
    const page = await this.parts.checkpoints.readPage(record, (store) =>
      store.page(sessionId, null, null, images, digest),
    )
    if (this.core.live.has(sessionId) || !this.core.has(sessionId))
      return this.open(sessionId, images, digest)
    if (page) {
      if (!isEmptyStoredThread(record, page.entries, page.from, page.older)) {
        // Through its revive when a program outside Kettu has it, or entries are to be taken back.
        const kept = !this.parts.runningTurns.takesBack(record)
        if (kept && (await this.parts.release.outsideState(record)) === 'current') {
          const hydrated = await this.parts.checkpoints.hydratePage(sessionId, page)
          await this.parts.botTargets.persistStaleBotTargetCards(record, hydrated?.entries)
          if (this.core.live.has(sessionId) || !this.core.has(sessionId)) {
            return this.open(sessionId, images, digest)
          }
          const snap = this.parts.threadPages.storedSnapshot(record, hydrated)
          if (this.parts.projectGate.hasAnySkippedProjectConfig()) {
            const skipped = await this.parts.projectGate.computeProjectConfigSkipped(record)
            if (skipped) snap.session = { ...snap.session, projectConfigSkipped: skipped }
          }
          return snap
        }
        const revived = await this.parts.release.revive(sessionId).catch(unlessStopped)
        if (revived && !revived.connection && this.parts.projectGate.hasAnySkippedProjectConfig()) {
          const skipped = await this.parts.projectGate.computeProjectConfigSkipped(record, revived)
          if (this.core.live.get(sessionId) === revived)
            this.parts.projectGate.setProjectConfigSkipped(revived, skipped)
        }
        return this.parts.threadPages.snapshot(sessionId, undefined, images, digest)
      }
    }
    // A removed agent cannot replay a session; show what is stored without entering a retryable
    // failed state. Similarly, a session whose worktree and branch were both removed stays closed
    // while viewing history and creates a new worktree only when the user actually sends a message.
    if (!this.deps.agents.has(record.agentId) || record.worktree?.removed === 'branch') {
      const hydrated = await this.parts.checkpoints.hydratePage(sessionId, page)
      await this.parts.botTargets.persistStaleBotTargetCards(record, hydrated?.entries)
      return this.parts.threadPages.storedSnapshot(record, hydrated)
    }
    if (record.origin === 'subagent' && record.parentId) {
      // Uncached historical subagents whose harness supports standalone lazy loading (agy, Pi)
      // replay in isolation without starting or polluting the parent session process.
      const subagentHarness = harnessOf(record.agentId)
      if (
        (subagentHarness === 'antigravity' || subagentHarness === 'pi') &&
        record.acpSessionId !== ''
      ) {
        const standalone = await this.parts.subagents.loadAgySubagentStandalone(
          record,
          images,
          digest,
          page,
        )
        if (standalone) return standalone
      }
      // A subagent's thread comes back with its parent's load, which replays the children.
      await this.open(record.parentId, 'refs', digest)
      return this.parts.threadPages.snapshot(sessionId, undefined, images, digest)
    }
    const live = this.parts.attach.makeLive(record, true, 'starting')
    if (page && page.session.config.length > 0) {
      live.thread.session.config = this.deps.agents.restoreConfig(
        record.agentId,
        page.session.config,
        record,
      )
    }
    await this.runOpening(live)
    return this.parts.threadPages.snapshot(sessionId, undefined, images, digest)
  }

  runOpening(live: Live): Promise<void> {
    if (live.opening) return live.opening
    const run = this.reconnect(live)
      .catch((error: unknown) => {
        // reconnect() normally moves the session to failed or auth_required; guard any unhandled throw.
        if (live.thread.session.status === 'starting' && this.core.live.get(live.id) === live) {
          this.failStart(live, error, { action: 'load' })
        }
      })
      .finally(() => {
        live.opening = null
        this.parts.release.refreshRelease(live)
      })
    live.opening = run
    return run
  }

  /**
   * A session imported from outside Kettu shows the prompt cache its last request there left, since
   * a replay never says when the latest request was.
   */
  private seedCache(live: Live): void {
    const usage = live.thread.session.usage
    const cache = live.record.cache
    if (!usage || usage.pending || !cache) return
    if (!usage.cache) {
      this.core.update(live, { usage: { ...usage, cache } })
      return
    }
    // 空闲释放后延迟读回的真实 cache TTL 会落盘到 record.cache，恢复会话时一并补齐。
    if (
      usage.cache.ttl === null &&
      cache.ttl !== null &&
      usage.cache.lastRequestAt === cache.lastRequestAt
    ) {
      this.core.update(live, { usage: { ...usage, cache: { ...usage.cache, ttl: cache.ttl } } })
    }
  }

  /**
   * A session's first attach after it ran outside Kettu takes the model, effort, fast mode and mode
   * of its last request there, so the prompt cache that request left still matches. Full access is
   * not taken, which the thread says.
   */
  private async takeOutside(live: Live, connection: AgentConnection): Promise<void> {
    const outside = live.record.outside
    if (!outside || harnessOf(live.record.agentId) !== 'claude-code') return
    delete live.record.outside
    this.core.saveIndex(live.id)
    const { values, fullAccess } = outsideOptionValues(live.thread.session.config, outside)
    const config = await this.parts.startOptions.applyStartOptions(live, connection, values, {
      restore: true,
      stop: () => live.closing || this.core.live.get(live.id) !== live || connection.isClosed,
      resend: resentOnResume(live.record.agentId, values),
    })
    if (live.saved && !live.closing && this.core.live.get(live.id) === live) this.core.persist(live)
    if (!fullAccess) return
    const mode = config.find((option) => option.id === CLAUDE_OPTION_IDS.mode)
    const name =
      mode?.choices?.find((choice) => choice.value === mode.value)?.name ??
      String(mode?.value ?? '')
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.fullAccessNotCarried.title'),
          description: t('notice.fullAccessNotCarried.description', { mode: name }),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** `session/load`, replaying the history, or `session/resume` for an agent without it. */
  private async reconnect(live: Live): Promise<void> {
    const own = live.thread.session.config
    const carry = live.record.carry
    const takeover = isTakeoverCarry(carry)
    const hasOutside = Boolean(
      live.record.outside && harnessOf(live.record.agentId) === 'claude-code',
    )
    this.core.update(live, { status: 'starting', error: null })
    this.core.touch(live.id)
    let runtime: AgentRuntime
    try {
      await this.deps.agentProviders?.ensureAddedAgentConfig?.(live.record.agentId)
      await this.deps.agentProviders?.ensureOpenCodeProviderCached?.(
        live.record.agentId,
        live.record.provider,
      )
      runtime = await this.deps.agents.ensureReady(live.record.agentId)
    } catch (error) {
      throw this.failStart(live, error, { action: 'load' })
    }
    const caps = runtime.init.capabilities
    const { connection } = runtime
    const { acpSessionId } = live.record
    let projectPath: string
    try {
      projectPath = await this.parts.worktrees.cwdOf(live)
    } catch (error) {
      throw this.failStart(live, error, { action: 'load' })
    }
    const useLoad = caps.loadSession
    if (!useLoad && !caps.resumeSession) {
      throw this.failStart(
        live,
        new HostError(
          'agent_unavailable',
          t('session.cannotLoad', { agent: this.deps.agents.name(live.record.agentId) }),
        ),
        { action: 'load' },
      )
    }
    if (acpSessionId !== '') {
      try {
        await this.parts.removal.refuseHeld(
          live.record.agentId,
          acpSessionId,
          live.record.configDir ?? null,
        )
      } catch (error) {
        throw this.failStart(live, error, { action: useLoad ? 'load' : 'resume' })
      }
    }
    const { resumeMode, resumeFullAccess } = this.attachResumeModeAndFullAccess(
      live,
      own,
      takeover,
      carry,
      undefined,
      hasOutside,
    )
    const isOmp = harnessOf(live.record.agentId) === 'omp'
    const ompFallbackModel = isOmp
      ? this.parts.modelFallback.preferredOmpFallbackModel(live, own)
      : undefined
    let attachBase: SessionOptions
    try {
      attachBase = await this.parts.attach.attachOptions(
        live.id,
        live.record,
        runtime,
        acpSessionId === '' ? { freshPrefix: true } : undefined,
      )
    } catch (error) {
      throw this.failStart(live, error, { action: useLoad ? 'load' : 'resume' })
    }
    const afterCleanIdleRelease = this.parts.release.takeCleanIdleRelease(live.id)
    const reconnectModeId = modeOptionId(live.record.agentId)
    const reconnectInitialMode =
      attachBase.enforcePermissions && harnessOf(live.record.agentId) === 'codex'
        ? await this.parts.startOptions.explicitInitialMode(
            live,
            typeof resumeMode === 'string' && reconnectModeId !== null
              ? { [reconnectModeId]: resumeMode }
              : {},
            projectPath,
          )
        : undefined
    const attach: SessionOptions = {
      ...attachBase,
      ...(resumeFullAccess ? { fullAccess: true } : {}),
      ...(reconnectInitialMode !== undefined ? { initialMode: reconnectInitialMode } : {}),
      ...(afterCleanIdleRelease ? { afterCleanIdleRelease: true } : {}),
      ...(isOmp
        ? {
            allowDetachedModelFallback: !live.record.folderMoved,
            ...(ompFallbackModel ? { fallbackModel: ompFallbackModel } : {}),
          }
        : {}),
      ...(live.record.folderMoved ? { folderMoved: true } : {}),
    }
    // Remember whether this Kettu-created session is still empty before prepareReplay resets it.
    const canRenewEmpty =
      !live.record.imported && live.thread.order.length === 0 && (live.setAside ?? []).length === 0
    // Preserve already-cached thread entries before prepareReplay resets the live thread so a
    // detached OMP fallback or a failed replay (e.g. Codex writer lock) keeps prior history visible.
    const priorEntries: ThreadEntry[] = useLoad
      ? live.thread.order
          .map((id) => live.thread.byId[id])
          .filter((entry): entry is ThreadEntry => entry !== undefined)
      : []
    // Read before the replay empties the thread, which a write in flight may still be storing.
    const kept = useLoad && acpSessionId !== '' ? await this.parts.prompts.keptOrigins(live.id) : []
    let config: ConfigOption[]
    let modelLevels: Record<string, ConfigOption | null> | undefined
    let modelSpeeds: Record<string, ConfigOption | null> | undefined
    let modelFallback: SessionSetup['modelFallback']
    let resumed = false
    let renewed = false
    if (acpSessionId === '') {
      try {
        const renewedSetup = await this.renew(live, connection, attach, runtime, projectPath)
        config = renewedSetup.config
        modelLevels = renewedSetup.modelLevels
        modelSpeeds = renewedSetup.modelSpeeds
        this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
        this.parts.attach.attach(live, connection)
        renewed = true
      } catch (renewError) {
        attach.providerLaunch?.bridgeLease?.release()
        throw this.failStart(live, renewError, { action: 'create' })
      }
    } else {
      this.parts.attach.attach(live, connection)
      const detachFailedLoad = (): void => {
        if (live.connection === connection) {
          connection.unregister(acpSessionId, live.target)
          live.connection = null
          live.connectionAgentId = null
          this.parts.release.syncIdleRelease()
        }
      }
      const runLoadOrResume = async (nextAttach: SessionOptions): Promise<SessionSetup> => {
        if (useLoad) {
          return this.parts.replays.load(live, connection, kept, caps.closeSession, (signal) =>
            connection.loadSession(acpSessionId, projectPath, { ...nextAttach, signal }),
          )
        }
        return connection.resumeSession(acpSessionId, projectPath, nextAttach)
      }
      try {
        const setup = await runLoadOrResume(attach)
        config = setup.config
        modelLevels = setup.modelLevels
        modelSpeeds = setup.modelSpeeds
        modelFallback = setup.modelFallback
        resumed = !takeover
        if (harnessOf(live.record.agentId) === 'codex' && resumed) {
          const resumedModel = modelOf(config)?.trim()
          if (resumedModel) live.codexLastCompletedModel = resumedModel
        }
        if (!modelFallback?.detached) {
          await this.parts.providers.pinCodexProviderFromSetup(live, setup)
          if (!this.parts.promptPrefixes.hasPromptPrefixFor(live.record, acpSessionId)) {
            this.parts.promptPrefixes.freezePromptPrefix(
              live.record,
              attach,
              acpSessionId,
              Boolean(runtime.connection.systemPromptAppend),
            )
            this.core.save(live)
          }
          this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
        }
      } catch (error) {
        attach.providerLaunch?.bridgeLease?.release()
        if (error instanceof ReplayStopped) {
          detachFailedLoad()
          throw this.failStart(live, error, { action: 'load' })
        }
        const moved = this.movedResume(live, error)
        const missingOmpModel = isOmp && !moved ? parseOmpModelRestoreError(error) : null
        if (missingOmpModel) {
          const probed = await this.parts.modelFallback.probeDetachedOmpFallbackConfig(
            live,
            connection,
            projectPath,
            runtime,
            missingOmpModel,
          )
          await this.parts.modelFallback.finishDetachedOmpModelFallback(
            live,
            connection,
            attach,
            probed.config,
            {
              missingModel: missingOmpModel,
              fallbackModel: probed.fallbackModel,
              detached: true,
            },
            undefined,
            undefined,
            priorEntries,
          )
          return
        }
        const codexProviderErr =
          harnessOf(live.record.agentId) === 'codex' ? parseCodexResumeProviderError(error) : null
        if (codexProviderErr) {
          const diskProvider =
            codexProviderErr.kind === 'missing'
              ? codexProviderErr.modelProvider
              : codexProviderErr.from
          const wantedProvider = live.record.provider
            ? managedProviderKey(live.record.provider.providerId)
            : live.record.explicitOfficial === true
              ? 'openai'
              : null
          if (
            wantedProvider === null ||
            currentProviderKey(wantedProvider) === currentProviderKey(diskProvider)
          ) {
            if (
              isManagedProviderKey(diskProvider) &&
              attach.providerLaunch?.codexThreadConfig?.modelProvider?.toLowerCase() !==
                diskProvider.toLowerCase()
            ) {
              const prepared = await this.parts.providers
                .prepareCodexProviderLaunchByKey(live.record, diskProvider, attach.projectTrusted)
                .catch(() => null)
              if (prepared) {
                const retryAttach: SessionOptions = {
                  ...attach,
                  providerLaunch: prepared.launch,
                  codexModelProvider: undefined,
                  officialProviderIsolation: undefined,
                }
                try {
                  const setup = await runLoadOrResume(retryAttach)
                  live.record.provider = {
                    providerId: prepared.providerId,
                    model: prepared.model,
                    protocol: prepared.protocol,
                  }
                  if (prepared.model) live.record.model = prepared.model
                  this.core.update(live, { provider: { ...live.record.provider } })
                  if (!this.parts.promptPrefixes.hasPromptPrefixFor(live.record, acpSessionId)) {
                    this.parts.promptPrefixes.freezePromptPrefix(
                      live.record,
                      retryAttach,
                      acpSessionId,
                      Boolean(runtime.connection.systemPromptAppend),
                    )
                  }
                  this.core.save(live)
                  this.parts.providers.adoptBridgeLease(live, prepared.launch)
                  config = setup.config
                  modelLevels = setup.modelLevels
                  modelSpeeds = setup.modelSpeeds
                  modelFallback = setup.modelFallback
                  resumed = !takeover
                } catch (retryError) {
                  prepared.launch.bridgeLease?.release()
                  detachFailedLoad()
                  throw this.failStart(live, retryError, {
                    action: useLoad ? 'load' : 'resume',
                  })
                }
              } else {
                detachFailedLoad()
                throw this.failStart(live, error, {
                  action: useLoad ? 'load' : 'resume',
                })
              }
            } else if (
              !isManagedProviderKey(diskProvider) &&
              codexProviderErr.kind === 'mismatch' &&
              attach.codexModelProvider !== diskProvider
            ) {
              const retryAttach: SessionOptions = {
                ...attach,
                providerLaunch: undefined,
                codexModelProvider: diskProvider,
                officialProviderIsolation: undefined,
              }
              try {
                const setup = await runLoadOrResume(retryAttach)
                if (!this.parts.promptPrefixes.hasPromptPrefixFor(live.record, acpSessionId)) {
                  this.parts.promptPrefixes.freezePromptPrefix(
                    live.record,
                    retryAttach,
                    acpSessionId,
                    Boolean(runtime.connection.systemPromptAppend),
                  )
                  this.core.save(live)
                }
                config = setup.config
                modelLevels = setup.modelLevels
                modelSpeeds = setup.modelSpeeds
                modelFallback = setup.modelFallback
                resumed = !takeover
              } catch (retryError) {
                detachFailedLoad()
                throw this.failStart(live, retryError, {
                  action: useLoad ? 'load' : 'resume',
                })
              }
            } else {
              detachFailedLoad()
              throw this.failStart(live, error, {
                action: useLoad ? 'load' : 'resume',
              })
            }
          } else if (moved) {
            detachFailedLoad()
            throw this.failStart(live, error, { action: useLoad ? 'load' : 'resume' })
          } else {
            // Persisted thread uses a different Codex model_provider than the session's target.
            // Replay uncached history under the original provider when possible, then detach and
            // carry context into a fresh thread on the next turn under the target provider.
            let replayedForHandoff = false
            if (useLoad) {
              let replayAttach: SessionOptions | null = null
              let replayPrepared: PreparedSessionProviderLaunch | null = null
              if (isManagedProviderKey(diskProvider)) {
                replayPrepared = await this.parts.providers
                  .prepareCodexProviderLaunchByKey(live.record, diskProvider, attach.projectTrusted)
                  .catch(() => null)
                if (replayPrepared) {
                  replayAttach = {
                    ...attach,
                    providerLaunch: replayPrepared.launch,
                    codexModelProvider: undefined,
                    officialProviderIsolation: undefined,
                  }
                }
              } else if (codexProviderErr.kind === 'mismatch') {
                replayAttach = {
                  ...attach,
                  providerLaunch: undefined,
                  codexModelProvider: diskProvider,
                  officialProviderIsolation: undefined,
                }
              }
              if (replayAttach) {
                try {
                  await runLoadOrResume(replayAttach)
                  replayedForHandoff = true
                } catch (replayError) {
                  if (replayError instanceof ReplayStopped) {
                    detachFailedLoad()
                    throw this.failStart(live, replayError, { action: 'load' })
                  }
                  replayedForHandoff = false
                } finally {
                  replayPrepared?.launch.bridgeLease?.release()
                }
              }
            }
            if (replayedForHandoff) {
              connection.unregister(acpSessionId, live.target)
              if (caps.closeSession && !connection.isClosed) {
                await connection.closeSession(acpSessionId).catch(() => {})
              }
              live.connection = null
              live.connectionAgentId = null
              live.failure = null
              live.record.acpSessionId = ''
              delete live.record.noForkRewind
              this.parts.promptPrefixes.clearPromptPrefix(live.record)
              if (
                live.partial ||
                live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
              ) {
                live.record.carry = live.record.carry
                  ? { ...live.record.carry, fromTurn: 1 }
                  : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
              }
              this.core.update(live, {
                acpSessionId: '',
                provider: live.record.provider ? { ...live.record.provider } : null,
                ...(live.thread.session.noForkRewind ? { noForkRewind: false } : {}),
                status: 'closed',
                error: null,
              })
              this.core.save(live)
              this.core.touch(live.id)
              this.parts.checkpoints.checkpoint(live)
              return
            }
            let freshAttach: SessionOptions | undefined
            try {
              connection.unregister(acpSessionId, live.target)
              if (canRenewEmpty) live.partial = false
              const freshBase = await this.freshAttachForRenew(live, runtime, attach)
              freshAttach =
                !freshBase.providerLaunch && wantedProvider === 'openai'
                  ? { ...freshBase, codexModelProvider: 'openai' }
                  : freshBase
              const renewedSetup = await this.renew(live, connection, freshAttach, runtime)
              const hasHistory =
                live.partial ||
                live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
              if (hasHistory) {
                live.record.carry = live.record.carry
                  ? { ...live.record.carry, fromTurn: 1 }
                  : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
                this.core.save(live)
              }
              config = renewedSetup.config
              modelLevels = renewedSetup.modelLevels
              modelSpeeds = renewedSetup.modelSpeeds
              this.parts.providers.adoptBridgeLease(live, freshAttach.providerLaunch)
              this.parts.attach.attach(live, connection)
              renewed = true
            } catch (renewError) {
              freshAttach?.providerLaunch?.bridgeLease?.release()
              detachFailedLoad()
              throw this.failStart(live, renewError, { action: 'create' })
            }
          }
        } else {
          const checked = this.parts.restoreConfig.otherConfig(live, error)
          const piResumeExited =
            harnessOf(live.record.agentId) === 'pi' && isPiResumeStartExit(error)
          if (
            canRenewEmpty &&
            (moved ? moved === 'missing' : this.isGone(live, error) || piResumeExited) &&
            checked === error
          ) {
            let freshAttach: SessionOptions | undefined
            try {
              connection.unregister(acpSessionId, live.target)
              live.partial = false
              freshAttach = await this.freshAttachForRenew(live, runtime, attach, {
                preservePromptPrefix: piResumeExited,
              })
              const renewedSetup = await this.renew(live, connection, freshAttach, runtime)
              config = renewedSetup.config
              modelLevels = renewedSetup.modelLevels
              modelSpeeds = renewedSetup.modelSpeeds
              this.parts.providers.adoptBridgeLease(live, freshAttach.providerLaunch)
              this.parts.attach.attach(live, connection)
              renewed = true
            } catch (renewError) {
              freshAttach?.providerLaunch?.bridgeLease?.release()
              detachFailedLoad()
              const surface =
                piResumeExited &&
                !(renewError instanceof AgentRequestError && renewError.kind === 'auth_required')
                  ? checked
                  : renewError
              throw this.failStart(live, surface, {
                action: piResumeExited ? (useLoad ? 'load' : 'resume') : 'create',
              })
            }
          } else {
            detachFailedLoad()
            throw this.failStart(live, checked, {
              action: useLoad ? 'load' : 'resume',
            })
          }
        }
      }
    }
    if (modelFallback?.detached) {
      await this.parts.modelFallback.finishDetachedOmpModelFallback(
        live,
        connection,
        attach,
        config,
        modelFallback,
        modelLevels,
        modelSpeeds,
        priorEntries,
      )
      return
    }
    const gone = (): boolean => live.closing || this.core.live.get(live.id) !== live
    if (gone()) return
    let wanted: ConfigOption[] = []
    if (!hasOutside) {
      const restored = await this.parts.restoreConfig.restoreAttachedConfig(
        live,
        connection,
        own,
        config,
        {
          takeover,
          carry,
          resumed,
          gone,
        },
      )
      if (gone()) return
      if (connection.isClosed) {
        throw this.failStart(live, new AgentRequestError('closed', 'The agent connection closed'), {
          action: useLoad ? 'load' : 'resume',
        })
      }
      config = restored.config
      wanted = restored.wanted
    }
    this.opened(live, config, modelLevels, modelSpeeds)
    if (useLoad && !renewed) {
      this.seedCache(live)
      await this.parts.release.noteOutsideTail(live.record)
      await this.takeOutside(live, connection)
      if (resumed && !afterCleanIdleRelease && connection.readLatestTurnReplies) {
        await this.reconcileInterruptedTurn(live, connection)
      }
      await this.parts.subagents.reconcileOrphanedSubagents(live, connection, { attachLive: false })
    } else if (!useLoad && !renewed) {
      await this.takeOutside(live, connection)
      if (resumed && !afterCleanIdleRelease && connection.readLatestTurnReplies) {
        await this.reconcileInterruptedTurn(live, connection)
      }
      if (live.thread.order.length === 0) {
        this.core.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.core.nextId(live),
              severity: 'info',
              title: t('notice.historyUnavailable.title'),
              description: t('notice.historyUnavailable.description', {
                agent: this.deps.agents.name(live.record.agentId),
              }),
              after: agentEntryBefore(live.thread),
            },
          },
        ])
      }
      await this.parts.subagents.reconcileOrphanedSubagents(live, connection, { attachLive: true })
    }
    if (gone()) return
    live.failure = null
    if (!live.record.provider) this.deps.agents.signedIn(live.record.agentId)
    this.core.update(live, { status: 'ready', error: null })
    if (modelFallback) {
      this.parts.modelFallback.emitModelFallbackNotice(live, modelFallback, config)
    }
    if (!hasOutside && !takeover && wanted.length > 0) {
      const modes = wanted.filter((option) => option.category === 'mode')
      if (lostValues(modes, config).length > 0)
        this.parts.restoreConfig.modeLost(live, lostValues(wanted, config))
    }
    this.core.touch(live.id)
    this.parts.checkpoints.checkpoint(live)
    if (live.agyPoisonedProcess && !live.turn) {
      await this.parts.failures.evictPoisonedAgySession(live, 'omitted model restore failed')
    }
  }

  /** Puts a stored thread, settled, into a session that just went live. */
  fill(live: Live, stored: StoredThread | StoredWindow): void {
    const order: string[] = []
    const byId: Record<string, ThreadEntry> = {}
    const left = 'left' in stored ? stored.left : []
    let { entries } = stored
    let aside = stored.setAside
    const rewound = live.record.rewound
    const cutAt = rewound ? entries.findIndex(({ entry }) => entry.id === rewound.entryId) : -1
    if (cutAt >= 0) {
      // The cut was not stored before the host stopped, so it is made again.
      aside = [...entries.slice(cutAt), ...aside].sort((a, b) => a.pos - b.pos)
      entries = entries.slice(0, cutAt)
      live.cutAt = aside[0]!.pos
      live.setAsideDirty = true
    }
    // Only a whole thread is numbered afresh; a window's links go when it is read whole.
    const split = left.length > 0 ? null : splitLinks(entries.map((item) => item.entry))
    if (split) {
      // New entries between stored ones: the thread is stored again whole, numbered afresh.
      entries = split.map((entry, pos) => ({ pos, entry }))
      aside = aside.map(({ entry }, i) => ({ pos: entries.length + i, entry }))
      live.rewrite = true
    }
    if (rewound) live.setAside = aside
    // Left by an edit whose next message went before they were dropped.
    else if (aside.length > 0) live.setAsideDirty = true
    for (const { pos, entry } of aside) {
      live.nextPos = Math.max(live.nextPos, pos + 1)
      live.counter = Math.max(live.counter, idNumber(entry.id))
    }
    const now = this.core.now()
    let settledBotTarget = false
    const waits = this.parts.folderQuestions.entryOf(live.id)
    // Its agent worked on without the app, and tells what became of each call.
    const goesOn = this.parts.kept.waits(live.record)
    for (const { pos, entry } of entries) {
      const shown = goesOn && entry.kind === 'tool' ? entry : settled(entry, now, waits)
      if (shown !== entry) {
        live.dirty.add(entry.id)
        if (entry.kind === 'bot_target_access') settledBotTarget = true
      }
      order.push(entry.id)
      byId[entry.id] = shown
      live.positions.set(entry.id, pos)
      live.nextPos = Math.max(live.nextPos, pos + 1)
      live.counter = Math.max(live.counter, idNumber(entry.id))
      if (shown.kind === 'decision' && shown.status === 'waiting' && !shown.blocking) {
        live.origins.set(`decision:${shown.id}`, shown.id)
        live.lateCards.add(shown.id)
        live.waitingSince.set(shown.id, shown.at)
      }
    }
    for (const [id, pos] of left) {
      live.positions.set(id, pos)
      live.nextPos = Math.max(live.nextPos, pos + 1)
      live.counter = Math.max(live.counter, idNumber(id))
    }
    live.windowFrom = left.length > 0 ? (stored as StoredWindow).from : 0
    if (left.length === 0) this.parts.checkpoints.noteReadWhole(live.id)
    const {
      config,
      commands,
      usage,
      context,
      sideChat,
      speed,
      lastRequest,
      turnCache,
      subagent,
      swarm,
    } = stored.session
    const isSubagent = live.record.origin === 'subagent'
    const staleSubagent = !isSubagent && subagent != null
    live.thread = {
      session: {
        ...live.thread.session,
        config: withKeptValues(
          this.parts.models.mergeDetachedCatalogModels(
            live.record,
            this.deps.agents.restoreConfig(live.record.agentId, config, live.record),
          ),
          live.record,
          this.deps.options?.get(live.record.agentId)?.config ?? [],
        ),
        commands,
        usage,
        subagent: isSubagent ? (subagent ?? live.thread.session.subagent) : null,
        ...(swarm ? { swarm } : {}),
        ...storedContext(context),
        ...storedSide(live.thread.session, sideChat),
        ...storedMetrics(speed, lastRequest, turnCache),
      },
      order,
      byId,
    }
    // Recover a readable fallback title for a Codex session whose stale `root` title was cleared.
    if (
      !isSubagent &&
      live.record.origin !== 'task' &&
      harnessOf(live.record.agentId) === 'codex' &&
      live.record.customTitle === undefined &&
      live.record.titleSource === undefined &&
      live.thread.session.title === null
    ) {
      const recovered = this.parts.effects.firstUserText(live)
      if (recovered && !isIgnoredCodexTitle(live.record.agentId, recovered)) {
        live.thread.session.title = recovered
        live.record.title = recovered
        if (live.saved) this.core.saveIndex(live.id)
      }
    }
    if (staleSubagent) live.sessionDirty = true
    live.planProgressDirty = true
    live.lastCompletedRequest = lastRequest
    // Flush settled bot_target_access cards or cleared stale subagent metadata immediately.
    if (settledBotTarget || staleSubagent) this.parts.checkpoints.checkpoint(live)
    else this.parts.checkpoints.scheduleCheckpoint(live)
  }

  /**
   * Attaches a session that came back from its stored thread to its agent, shared by every caller
   * until it settles. The session keeps its status; the caller sets the next one.
   */
  connect(
    live: Live,
    targetMode?: string,
    options?: {
      recoverMissingHistory?: boolean
      recoverGoneWorktree?: boolean
      worktreeHintText?: string
      fallbackModel?: string
    },
  ): Promise<AgentConnection> {
    if (live.record.origin === 'subagent') {
      live.attaching ??= (async () => {
        if (live.detaching) await live.detaching.catch(() => {})
        return this.parts.subagents.attachSwarmWorker(live)
      })().finally(() => {
        live.attaching = null
      })
      return live.attaching
    }
    if (live.connection && !live.connection.isClosed) {
      const runtimeConnection = this.deps.agents.runtime(live.record.agentId)?.connection
      const agentMatches =
        (live.connectionAgentId === undefined ||
          live.connectionAgentId === null ||
          live.connectionAgentId === live.record.agentId) &&
        (runtimeConnection === undefined || runtimeConnection === live.connection)
      if (agentMatches && live.record.acpSessionId !== '') {
        return Promise.resolve(live.connection)
      }
      if (live.record.acpSessionId !== '') {
        live.connection.unregister(live.record.acpSessionId, live.target)
      }
      live.connection = null
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      this.parts.release.syncIdleRelease()
    }
    if (live.connection?.isClosed) {
      live.connection = null
      live.connectionAgentId = null
      this.parts.providers.releaseLiveBridgeLease(live)
      this.parts.release.syncIdleRelease()
    }
    if (!live.attaching) {
      const attachAgentId = live.record.agentId
      const attachGeneration = live.handoffGeneration ?? 0
      const abort = new AbortController()
      live.attachAbort = abort
      const run = (async () => {
        if (live.detaching) await live.detaching.catch(() => {})
        await this.parts.refresh.waitForExit(live)
        abort.signal.throwIfAborted()
        const conn = await this.attachStored(live, targetMode, { ...options, signal: abort.signal })
        if (
          live.closing ||
          live.removing ||
          this.core.live.get(live.id) !== live ||
          live.record.agentId !== attachAgentId ||
          (live.handoffGeneration ?? 0) !== attachGeneration
        ) {
          throw new HostError('busy', t('session.openFirst'))
        }
        if (live.connection === conn) live.connectionAgentId = attachAgentId
        return conn
      })().finally(() => {
        if (live.attaching === run) live.attaching = null
        if (live.attachAbort === abort) live.attachAbort = null
        // A turn that ended while it attached, cancelled or held back, armed no release.
        this.parts.release.refreshRelease(live)
      })
      live.attaching = run
    }
    return live.attaching
  }

  /**
   * `session/resume`, or a `session/load` whose replay is set aside for an agent without it. Then
   * the session's own values go out again, since not every agent opens a session at the values it
   * had, and only then does the session take its connection, so nothing else reaches the agent
   * first: a prompt waits for them, and a cancel ends a turn that was never sent.
   */
  private async attachStored(
    live: Live,
    targetMode?: string,
    options?: {
      recoverMissingHistory?: boolean
      recoverGoneWorktree?: boolean
      worktreeHintText?: string
      fallbackModel?: string
      signal?: AbortSignal
    },
  ): Promise<AgentConnection> {
    const { record } = live
    const expectedAgentId = record.agentId
    const expectedGeneration = live.handoffGeneration ?? 0
    let own = live.thread.session.config
    await this.deps.agentProviders?.ensureAddedAgentConfig?.(record.agentId)
    await this.deps.agentProviders?.ensureOpenCodeProviderCached?.(record.agentId, record.provider)
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    const caps = runtime.init.capabilities
    const { connection } = runtime
    // 先校验并按需重建工作树（用户主动续聊已删分支工作树时会在此基于最新默认分支新建工作树并置空旧 acpSessionId）。
    const resolvedCwd = record.worktree
      ? await this.parts.worktrees.cwdOf(
          live,
          options?.recoverGoneWorktree
            ? { recoverGone: true, hintText: options.worktreeHintText }
            : undefined,
        )
      : undefined
    // A takeover's agent opens its own session at the values chosen for it, not the session's.
    const carry = record.carry
    const takeover = isTakeoverCarry(carry)
    // Pass fullAccess on open/resume when the session's target mode (including a takeover's
    // resolved mode) is Full access, avoiding an unnecessary restart after session/new.
    const { resumeMode, resumeFullAccess } = this.attachResumeModeAndFullAccess(
      live,
      own,
      takeover,
      carry,
      targetMode,
      false,
    )
    // A released session is marked closed on the connection; what the agent sends before the
    // session attaches waits for it instead of being dropped.
    if (record.acpSessionId !== '') connection.reopen(record.acpSessionId)
    await this.parts.removal.refuseHeld(
      record.agentId,
      record.acpSessionId,
      record.configDir ?? null,
    )
    let config: ConfigOption[]
    let modelLevels: Record<string, ConfigOption | null> | undefined
    let modelSpeeds: Record<string, ConfigOption | null> | undefined
    let modelFallback: SessionSetup['modelFallback']
    let version: string | undefined
    let resumed = false
    const afterCleanIdleRelease = this.parts.release.takeCleanIdleRelease(live.id)
    const resolveAttachInitialMode = async (
      baseAttach: SessionOptions,
    ): Promise<string | undefined> => {
      if (harnessOf(record.agentId) !== 'codex') return undefined
      if (baseAttach.enforcePermissions) {
        const modeId = modeOptionId(record.agentId)
        const modeValues =
          typeof resumeMode === 'string' && modeId !== null ? { [modeId]: resumeMode } : {}
        return this.parts.startOptions.explicitInitialMode(
          live,
          modeValues,
          resolvedCwd ?? (await this.parts.worktrees.cwdOf(live)),
        )
      }
      if (
        !takeover &&
        targetMode !== undefined &&
        !live.startedMode &&
        live.routineMode === null &&
        live.routineScope === null
      ) {
        return targetMode
      }
      return undefined
    }
    if (record.acpSessionId === '') {
      // An agent taking the session over that never had it, or a carried fork awaiting its first turn.
      let attach = await this.parts.attach.attachOptions(live.id, record, runtime, {
        freshPrefix: true,
      })
      if (resumeFullAccess) attach = { ...attach, fullAccess: true }
      const initialMode = await resolveAttachInitialMode(attach)
      if (initialMode !== undefined) attach = { ...attach, initialMode }
      const renewInitialModel =
        !takeover && !record.provider && harnessOf(record.agentId) === 'codex'
          ? modelOf(own)?.trim() ||
            (typeof record.config?.model === 'string' ? record.config.model.trim() : '') ||
            record.model?.trim() ||
            undefined
          : undefined
      if (renewInitialModel !== undefined) attach = { ...attach, initialModel: renewInitialModel }
      if (options?.signal) attach = { ...attach, signal: options.signal }
      try {
        const renewedSetup = await this.renew(live, connection, attach, runtime, resolvedCwd)
        this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
        config = renewedSetup.config
        modelLevels = renewedSetup.modelLevels
        modelSpeeds = renewedSetup.modelSpeeds
      } catch (error) {
        attach.providerLaunch?.bridgeLease?.release()
        throw error
      }
      const poisonedAgyRenew = this.parts.create.isDegradedAgyConfig(record.agentId, config, {
        provider: record.provider,
        connection,
        acpSessionId: record.acpSessionId,
      })
      if (!poisonedAgyRenew && record.provider === undefined) {
        const cachedForRenew = this.deps.options?.get(record.agentId)?.config ?? []
        const renewCacheConfig =
          attach.fullAccess || attach.initialMode !== undefined || attach.initialModel !== undefined
            ? this.parts.startOptions.defaultConfigForCache(
                record.agentId,
                config,
                cachedForRenew,
                {
                  explicitMode: attach.initialMode !== undefined,
                  explicitModel: attach.initialModel !== undefined,
                },
              )
            : config
        this.deps.options?.started(
          record.agentId,
          renewCacheConfig,
          pathKey(record.projectPath, this.deps.platform),
          modelLevels,
          modelSpeeds,
        )
        if (config.length > 0) {
          void this.deps.agents.noteOptionsObserved?.(record.agentId, record.projectPath)
        }
      }
    } else if (caps.resumeSession) {
      const isOmp = harnessOf(record.agentId) === 'omp'
      const ompFallbackModel = isOmp
        ? options?.fallbackModel?.trim() ||
          this.parts.modelFallback.preferredOmpFallbackModel(live, own)
        : undefined
      let attach = await this.parts.attach.attachOptions(live.id, record, runtime)
      if (resumeFullAccess) attach = { ...attach, fullAccess: true }
      const initialMode = await resolveAttachInitialMode(attach)
      if (initialMode !== undefined) attach = { ...attach, initialMode }
      if (afterCleanIdleRelease) attach = { ...attach, afterCleanIdleRelease: true }
      if (record.folderMoved) attach = { ...attach, folderMoved: true }
      if (isOmp) {
        attach = {
          ...attach,
          allowDetachedModelFallback:
            options?.recoverMissingHistory !== false && !record.folderMoved,
        }
      }
      if (ompFallbackModel) attach = { ...attach, fallbackModel: ompFallbackModel }
      if (options?.signal) attach = { ...attach, signal: options.signal }
      try {
        if (live.startOver) throw startedOver(record.acpSessionId)
        const setup = await connection.resumeSession(
          record.acpSessionId,
          resolvedCwd ?? (await this.parts.worktrees.cwdOf(live)),
          attach,
        )
        if (isOmp && setup.modelFallback?.detached) {
          attach.providerLaunch?.bridgeLease?.release()
          const recoveredOmp = await this.parts.modelFallback.recoverOmpAttachModelRestore({
            live,
            runtime,
            connection,
            attach,
            own,
            missingModel: setup.modelFallback.missingModel,
            resolvedCwd,
            recoverMissingHistory: options?.recoverMissingHistory,
          })
          this.parts.providers.adoptBridgeLease(live, recoveredOmp.providerLaunch)
          config = recoveredOmp.setup.config
          modelLevels = recoveredOmp.setup.modelLevels
          modelSpeeds = recoveredOmp.setup.modelSpeeds
          modelFallback = recoveredOmp.modelFallback
          own = recoveredOmp.own
        } else {
          this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
          await this.parts.providers.pinCodexProviderFromSetup(live, setup)
          config = setup.config
          modelLevels = setup.modelLevels
          modelSpeeds = setup.modelSpeeds
          modelFallback = setup.modelFallback
          version = setup.harnessVersion
          resumed = !takeover
          if (harnessOf(record.agentId) === 'codex' && resumed) {
            const resumedModel = modelOf(config)?.trim()
            if (resumedModel) live.codexLastCompletedModel = resumedModel
          }
          if (!this.parts.promptPrefixes.hasPromptPrefixFor(record, record.acpSessionId)) {
            this.parts.promptPrefixes.freezePromptPrefix(
              record,
              attach,
              record.acpSessionId,
              Boolean(runtime.connection.systemPromptAppend),
            )
            this.core.save(live)
          }
        }
      } catch (error) {
        attach.providerLaunch?.bridgeLease?.release()
        if (options?.signal?.aborted) throw error
        const moved = this.movedResume(live, error)
        const missingOmpModel = isOmp && !moved ? parseOmpModelRestoreError(error) : null
        if (carry && (!moved || moved === 'missing')) {
          // The session it had is gone, so it starts over with the whole conversation.
          carry.fromTurn = 1
          const freshAttach = await this.freshAttachForRenew(live, runtime, attach)
          try {
            const renewedSetup = await this.renew(
              live,
              connection,
              freshAttach,
              runtime,
              resolvedCwd,
            )
            this.parts.providers.adoptBridgeLease(live, freshAttach.providerLaunch)
            config = renewedSetup.config
            modelLevels = renewedSetup.modelLevels
            modelSpeeds = renewedSetup.modelSpeeds
            if (missingOmpModel) {
              own = own.filter(
                (option) => !(option.category === 'model' && option.value === missingOmpModel),
              )
              this.parts.modelFallback.replaceMissingOmpModelInRecord(
                record,
                missingOmpModel,
                modelOf(config),
              )
            }
          } catch (renewErr) {
            freshAttach.providerLaunch?.bridgeLease?.release()
            throw renewErr
          }
          if (
            takeover &&
            record.provider === undefined &&
            !this.parts.create.isDegradedAgyConfig(record.agentId, config, {
              provider: record.provider,
              connection,
              acpSessionId: record.acpSessionId,
            })
          ) {
            const cachedForTakeover = this.deps.options?.get(record.agentId)?.config ?? []
            const takeoverCacheConfig =
              freshAttach.fullAccess || freshAttach.initialMode !== undefined
                ? this.parts.startOptions.defaultConfigForCache(
                    record.agentId,
                    config,
                    cachedForTakeover,
                    {
                      explicitMode: freshAttach.initialMode !== undefined,
                    },
                  )
                : config
            this.deps.options?.started(
              record.agentId,
              takeoverCacheConfig,
              pathKey(record.projectPath, this.deps.platform),
              modelLevels,
              modelSpeeds,
            )
            if (config.length > 0) {
              void this.deps.agents.noteOptionsObserved?.(record.agentId, record.projectPath)
            }
          }
        } else if (missingOmpModel) {
          const recoveredOmp = await this.parts.modelFallback.recoverOmpAttachModelRestore({
            live,
            runtime,
            connection,
            attach,
            own,
            missingModel: missingOmpModel,
            resolvedCwd,
            error,
            recoverMissingHistory: options?.recoverMissingHistory,
          })
          this.parts.providers.adoptBridgeLease(live, recoveredOmp.providerLaunch)
          config = recoveredOmp.setup.config
          modelLevels = recoveredOmp.setup.modelLevels
          modelSpeeds = recoveredOmp.setup.modelSpeeds
          modelFallback = recoveredOmp.modelFallback
          own = recoveredOmp.own
        } else {
          const recovered = await this.parts.providers.recoverCodexAttachProviderError({
            live,
            runtime,
            connection,
            attach,
            error,
            resolvedCwd,
            useLoad: false,
          })
          if (recovered) {
            this.parts.providers.adoptBridgeLease(live, recovered.providerLaunch)
            config = recovered.setup.config
            modelLevels = recovered.setup.modelLevels
            modelSpeeds = recovered.setup.modelSpeeds
            modelFallback = recovered.setup.modelFallback
            version = recovered.setup.harnessVersion
            resumed = !recovered.renewed && !takeover
            if (
              !recovered.renewed &&
              !this.parts.promptPrefixes.hasPromptPrefixFor(record, record.acpSessionId)
            ) {
              this.parts.promptPrefixes.freezePromptPrefix(
                record,
                recovered.attach,
                record.acpSessionId,
                Boolean(runtime.connection.systemPromptAppend),
              )
              this.core.save(live)
            }
          } else if (moved ? moved === 'missing' : this.isGone(live, error)) {
            const renewedSetup = await this.renewGone(
              { live, connection, attach, runtime, resolvedCwd, error, moved },
              options?.recoverMissingHistory,
            )
            config = renewedSetup.config
            modelLevels = renewedSetup.modelLevels
            modelSpeeds = renewedSetup.modelSpeeds
          } else if (!moved && harnessOf(record.agentId) === 'pi' && isPiResumeStartExit(error)) {
            const unanswered = this.parts.failures.hasNeverAnswered(live)
            if (!unanswered && options?.recoverMissingHistory === false) throw error
            const freshAttach = await this.freshAttachForRenew(live, runtime, attach, {
              preservePromptPrefix: true,
            })
            try {
              const renewedSetup = await this.renew(
                live,
                connection,
                freshAttach,
                runtime,
                resolvedCwd,
              )
              this.parts.providers.adoptBridgeLease(live, freshAttach.providerLaunch)
              config = renewedSetup.config
              modelLevels = renewedSetup.modelLevels
              modelSpeeds = renewedSetup.modelSpeeds
            } catch (renewErr) {
              freshAttach.providerLaunch?.bridgeLease?.release()
              throw renewErr instanceof AgentRequestError && renewErr.kind === 'auth_required'
                ? renewErr
                : error
            }
            if (!unanswered) {
              // Resuming Pi on its previous session file or id exited before answering (for
              // example, a corrupted session file or a session-scoped extension restore failure).
              // Start a clean Pi session and carry Kettu's stored conversation into the next turn.
              record.carry = { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
              this.core.save(live)
              this.deps.diagnostics.log(
                'warn',
                `Session ${live.id} (${record.agentId}): Pi exited before replying on resume; renewed with carried context`,
              )
            }
          } else {
            throw error
          }
        }
      }
    } else if (caps.loadSession) {
      const isOmp = harnessOf(record.agentId) === 'omp'
      const ompFallbackModel = isOmp
        ? options?.fallbackModel?.trim() ||
          this.parts.modelFallback.preferredOmpFallbackModel(live, own)
        : undefined
      let attach = await this.parts.attach.attachOptions(live.id, record, runtime)
      if (resumeFullAccess) attach = { ...attach, fullAccess: true }
      const initialMode = await resolveAttachInitialMode(attach)
      if (initialMode !== undefined) attach = { ...attach, initialMode }
      if (afterCleanIdleRelease) attach = { ...attach, afterCleanIdleRelease: true }
      if (record.folderMoved) attach = { ...attach, folderMoved: true }
      if (isOmp) {
        attach = {
          ...attach,
          allowDetachedModelFallback:
            options?.recoverMissingHistory !== false && !record.folderMoved,
        }
      }
      if (ompFallbackModel) attach = { ...attach, fallbackModel: ompFallbackModel }
      if (options?.signal) attach = { ...attach, signal: options.signal }
      try {
        if (live.startOver) throw startedOver(record.acpSessionId)
        const loaded = await this.loadQuietly(live, connection, attach)
        if (isOmp && loaded.modelFallback?.detached) {
          attach.providerLaunch?.bridgeLease?.release()
          const recoveredOmp = await this.parts.modelFallback.recoverOmpAttachModelRestore({
            live,
            runtime,
            connection,
            attach,
            own,
            missingModel: loaded.modelFallback.missingModel,
            resolvedCwd,
            recoverMissingHistory: options?.recoverMissingHistory,
          })
          this.parts.providers.adoptBridgeLease(live, recoveredOmp.providerLaunch)
          config = recoveredOmp.setup.config
          modelLevels = recoveredOmp.setup.modelLevels
          modelSpeeds = recoveredOmp.setup.modelSpeeds
          modelFallback = recoveredOmp.modelFallback
          own = recoveredOmp.own
        } else {
          this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
          await this.parts.providers.pinCodexProviderFromSetup(live, loaded)
          config = loaded.config
          modelLevels = loaded.modelLevels
          modelSpeeds = loaded.modelSpeeds
          modelFallback = loaded.modelFallback
          resumed = !takeover
          if (harnessOf(record.agentId) === 'codex' && resumed) {
            const resumedModel = modelOf(config)?.trim()
            if (resumedModel) live.codexLastCompletedModel = resumedModel
          }
          if (!this.parts.promptPrefixes.hasPromptPrefixFor(record, record.acpSessionId)) {
            this.parts.promptPrefixes.freezePromptPrefix(
              record,
              attach,
              record.acpSessionId,
              Boolean(runtime.connection.systemPromptAppend),
            )
            this.core.save(live)
          }
        }
      } catch (error) {
        attach.providerLaunch?.bridgeLease?.release()
        const moved = this.movedResume(live, error)
        const missingOmpModel = isOmp && !moved ? parseOmpModelRestoreError(error) : null
        if (missingOmpModel) {
          const recoveredOmp = await this.parts.modelFallback.recoverOmpAttachModelRestore({
            live,
            runtime,
            connection,
            attach,
            own,
            missingModel: missingOmpModel,
            resolvedCwd,
            error,
            recoverMissingHistory: options?.recoverMissingHistory,
          })
          this.parts.providers.adoptBridgeLease(live, recoveredOmp.providerLaunch)
          config = recoveredOmp.setup.config
          modelLevels = recoveredOmp.setup.modelLevels
          modelSpeeds = recoveredOmp.setup.modelSpeeds
          modelFallback = recoveredOmp.modelFallback
          own = recoveredOmp.own
        } else {
          const recovered = await this.parts.providers.recoverCodexAttachProviderError({
            live,
            runtime,
            connection,
            attach,
            error,
            resolvedCwd,
            useLoad: true,
          })
          if (recovered) {
            this.parts.providers.adoptBridgeLease(live, recovered.providerLaunch)
            config = recovered.setup.config
            modelLevels = recovered.setup.modelLevels
            modelSpeeds = recovered.setup.modelSpeeds
            modelFallback = recovered.setup.modelFallback
            version = recovered.setup.harnessVersion
            resumed = !recovered.renewed && !takeover
            if (
              !recovered.renewed &&
              !this.parts.promptPrefixes.hasPromptPrefixFor(record, record.acpSessionId)
            ) {
              this.parts.promptPrefixes.freezePromptPrefix(
                record,
                recovered.attach,
                record.acpSessionId,
                Boolean(runtime.connection.systemPromptAppend),
              )
              this.core.save(live)
            }
          } else if (moved ? moved === 'missing' : this.isGone(live, error)) {
            const renewedSetup = await this.renewGone(
              { live, connection, attach, runtime, resolvedCwd, error, moved },
              options?.recoverMissingHistory,
            )
            config = renewedSetup.config
            modelLevels = renewedSetup.modelLevels
            modelSpeeds = renewedSetup.modelSpeeds
          } else {
            throw this.parts.restoreConfig.otherConfig(live, error)
          }
        }
      }
    } else {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotLoad', { agent: this.deps.agents.name(record.agentId) }),
      )
    }
    const gone = (): boolean =>
      live.closing ||
      live.removing ||
      this.core.live.get(live.id) !== live ||
      live.record.agentId !== expectedAgentId ||
      (live.handoffGeneration ?? 0) !== expectedGeneration
    const aborted = (): boolean => Boolean(options?.signal?.aborted)
    const restored = await this.parts.restoreConfig.restoreAttachedConfig(
      live,
      connection,
      own,
      config,
      {
        takeover,
        carry,
        resumed,
        targetMode,
        gone: () => gone() || aborted(),
      },
    )
    config = restored.config
    const wanted = restored.wanted
    if (gone() || aborted()) {
      const replacedByNextAttach =
        !gone() && aborted() && (live.attaching !== null || live.connection !== null)
      if (!replacedByNextAttach) {
        await this.closeUnseen(live, runtime)
      }
      if (aborted()) throw options!.signal!.reason ?? new Error('Aborted')
      throw new HostError('busy', t('session.openFirst'))
    }
    if (connection.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
    if (record.folderMoved && !RESUMES_AT_PROMPT.has(harnessOf(record.agentId))) {
      delete record.folderMoved
      this.core.save(live)
    }
    this.parts.attach.attach(live, connection)
    this.parts.release.attachedOn(live, version, resumed)
    this.parts.rewind.checkRewind(live, connection)
    this.opened(live, config, modelLevels, modelSpeeds)
    if (modelFallback && !modelFallback.detached) {
      this.parts.modelFallback.emitModelFallbackNotice(
        live,
        { ...modelFallback, fallbackModel: modelOf(config) ?? modelFallback.fallbackModel },
        config,
      )
    }
    await this.takeOutside(live, connection)
    if (resumed && !afterCleanIdleRelease && connection.readLatestTurnReplies) {
      await this.reconcileInterruptedTurn(live, connection)
    }
    await this.parts.subagents.reconcileOrphanedSubagents(live, connection, { attachLive: true })
    if (gone() || aborted()) {
      return connection
    }
    if (!record.provider) this.deps.agents.signedIn(record.agentId)
    // The mode decides what the agent may do unasked, so the session must not run in another
    // one unseen.
    const modes = wanted.filter((option) => option.category === 'mode')
    if (lostValues(modes, config).length > 0)
      this.parts.restoreConfig.modeLost(live, lostValues(wanted, config))
    return connection
  }

  /**
   * Reconciles a turn that ended with `agent_stopped` on resume when the agent persisted assistant
   * reply text that never reached Kettu before the process exited abruptly. Inserts missing reply
   * entries right before the `agent_stopped` notice (or completes a truncated partial entry) and
   * flushes durably to `threads.db` without disturbing the newly starting turn's output tracking.
   */
  private async reconcileInterruptedTurn(live: Live, connection: AgentConnection): Promise<void> {
    if (
      !connection.readLatestTurnReplies ||
      live.closing ||
      this.core.live.get(live.id) !== live ||
      !live.record.acpSessionId
    ) {
      return
    }
    const { order, byId } = live.thread
    let lastIdx = order.length - 1
    if (
      lastIdx >= 0 &&
      live.turn &&
      !live.turn.ended &&
      live.turn.entryId !== null &&
      order[lastIdx] === live.turn.entryId
    ) {
      lastIdx--
    }
    if (lastIdx < 0) return
    const trailing = byId[order[lastIdx]!]
    if (trailing?.kind !== 'notice' || trailing.cause !== 'agent_stopped') return

    let turnStartIdx = -1
    for (let i = lastIdx - 1; i >= 0; i--) {
      const candidate = byId[order[i]!]
      if (candidate?.kind === 'user' && !candidate.steered) {
        turnStartIdx = i
        break
      }
    }
    const turnStartPos =
      turnStartIdx >= 0 ? (live.positions.get(order[turnStartIdx]!) ?? 0) : live.windowFrom
    const openingUser = turnStartIdx >= 0 ? byId[order[turnStartIdx]!] : undefined
    const turnUserText =
      openingUser?.kind === 'user'
        ? openingUser.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('\n')
            .trim()
        : ''

    const replies = await connection
      .readLatestTurnReplies(live.record.acpSessionId)
      .catch(() => null)
    if (!replies || replies.length === 0) return
    if (live.closing || this.core.live.get(live.id) !== live) return

    const noticeId = trailing.id
    const currentNoticeIdx = live.thread.order.indexOf(noticeId)
    if (currentNoticeIdx < 0) return

    // Guard against matching an older turn if the interrupted prompt never reached the agent.
    for (const reply of replies) {
      if (!reply.messageKey) continue
      for (const candidateId of [`m:${reply.messageKey}`, `m:${reply.messageKey}#agent`]) {
        const pos = live.positions.get(candidateId)
        if (pos !== undefined && pos < turnStartPos) return
      }
    }
    const remotePrompt = replies[0]?.promptText?.trim() ?? ''
    if (
      remotePrompt !== '' &&
      turnUserText !== '' &&
      !remotePrompt.includes(turnUserText) &&
      !turnUserText.includes(remotePrompt)
    ) {
      return
    }

    const sliceStart = turnStartIdx >= 0 ? turnStartIdx + 1 : 0
    const existingAgents: Extract<ThreadEntry, { kind: 'agent' }>[] = []
    for (let i = sliceStart; i < currentNoticeIdx; i++) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (entry?.kind === 'agent') existingAgents.push(entry)
    }

    const matchedIds = new Set<string>()
    const claimedIds = new Set<string>()
    const updatePatches: Patch[] = []
    const missingEntries: Extract<ThreadEntry, { kind: 'agent' }>[] = []

    for (const reply of replies) {
      const trimmedReply = reply.markdown.trim()
      if (!trimmedReply) continue

      const keyIds = reply.messageKey
        ? [`m:${reply.messageKey}`, `m:${reply.messageKey}#agent`]
        : []
      let matched = existingAgents.find(
        (entry) =>
          !matchedIds.has(entry.id) &&
          (keyIds.includes(entry.id) || entry.markdown.trim() === trimmedReply),
      )
      if (!matched) {
        matched = existingAgents.find(
          (entry) =>
            !matchedIds.has(entry.id) &&
            entry.markdown.trim() !== '' &&
            reply.markdown.startsWith(entry.markdown),
        )
      }
      if (matched) {
        matchedIds.add(matched.id)
        const changes: Record<string, unknown> = {}
        if (reply.markdown.length > matched.markdown.length) {
          changes.markdown = reply.markdown
        }
        if (matched.streaming) changes.streaming = false
        if (Object.keys(changes).length > 0) {
          updatePatches.push({ op: 'entry.update', id: matched.id, changes })
        }
        continue
      }

      const preferredId = reply.messageKey ? `m:${reply.messageKey}` : null
      const entryId =
        preferredId &&
        !live.positions.has(preferredId) &&
        !(preferredId in live.thread.byId) &&
        !claimedIds.has(preferredId)
          ? preferredId
          : this.core.nextId(live)
      claimedIds.add(entryId)
      missingEntries.push({
        kind: 'agent',
        id: entryId,
        markdown: reply.markdown,
        attachments: [],
        streaming: false,
        at: reply.at ?? this.core.now(),
      })
    }

    if (updatePatches.length === 0 && missingEntries.length === 0) return

    const hadOutputBefore = live.turn?.hadOutput ?? false
    if (updatePatches.length > 0) {
      this.core.emit(live, updatePatches)
    }
    if (missingEntries.length > 0) {
      const cutPos = live.positions.get(noticeId)
      const tailEntries = live.thread.order
        .slice(currentNoticeIdx)
        .map((id) => live.thread.byId[id])
        .filter((entry): entry is ThreadEntry => entry !== undefined)
      this.core.emit(live, [
        { op: 'thread.truncate', id: noticeId },
        ...missingEntries.map((entry) => ({ op: 'entry.add' as const, entry })),
        ...tailEntries.map((entry) => ({ op: 'entry.add' as const, entry })),
      ])
      if (cutPos !== undefined) this.parts.checkpoints.rewriteFrom(live, cutPos)
    }
    if (live.turn && !hadOutputBefore) {
      live.turn.hadOutput = false
    }
    this.parts.checkpoints.checkpoint(live, { final: true })
    this.core.flushPatches(live)
  }

  /**
   * A session closed or deleted while it attached or started, before it took its connection: the
   * agent's session closes rather than stay open unseen, unless the session went live again
   * meanwhile and its own attach holds that session now.
   */
  async closeUnseen(live: Live, runtime: AgentRuntime): Promise<void> {
    const next = this.core.live.get(live.id)
    if (next && next !== live && (next.attaching || next.connection)) return
    // Its token was made for this attach, which may have outlived the session's going.
    if (next !== live) this.deps.mcp?.detached(live.id)
    const { connection } = runtime
    const { acpSessionId } = live.record
    connection.unregister(acpSessionId)
    if (runtime.init.capabilities.closeSession && !connection.isClosed) {
      await connection.closeSession(acpSessionId).catch(() => {})
    }
  }

  /**
   * Computes the ordered start-option map for a pending takeover: lowest-precedence fallbacks
   * (`carry.fallbackValues`), then target `rememberedOf`, then target `startModeOf`, then explicit
   * `carry.values`, and finally any explicit `targetMode` override.
   */
  mergedTakeoverValues(
    agentId: AgentId,
    config: readonly ConfigOption[],
    carry: PendingCarry,
    targetMode?: string,
  ): Record<string, string | boolean> {
    const entry = this.deps.options?.get(agentId)
    const knownOptions: ConfigOption[] = [
      ...config,
      ...(entry
        ? [...entry.config, ...Object.values(entry.levels), ...Object.values(entry.speeds ?? {})]
        : []),
    ]
    const targetOverride =
      targetMode !== undefined ? { [modeOptionId(agentId) ?? 'mode']: targetMode } : undefined
    return mergeStartValues(
      knownOptions,
      carry.fallbackValues,
      this.deps.options?.rememberedOf(agentId),
      this.parts.startOptions.startModeOf(agentId),
      carry.values,
      targetOverride,
    )
  }

  /**
   * Resolves the effective permission mode a takeover requests on attach, clamped fail-closed to
   * `carry.maxRank` when present.
   */
  takeoverTargetMode(
    agentId: AgentId,
    carry: PendingCarry,
    targetMode?: string,
  ): string | undefined {
    const knownConfig = this.deps.options?.get(agentId)?.config ?? []
    const modeIds = this.parts.startOptions.modeOptionIdsOf(agentId, knownConfig)
    const merged = this.mergedTakeoverValues(agentId, knownConfig, carry, targetMode)
    let mode: string | undefined
    for (const [key, value] of Object.entries(merged)) {
      if (typeof value !== 'string') continue
      if (key === 'mode' || key === SYNTHETIC_MODE_ID || modeIds.has(key)) {
        mode = value
      }
    }
    const maxRank = carry.maxRank
    if (maxRank === undefined) return mode
    const harness = harnessOf(agentId)
    const ranked = this.parts.startTool.isRankedTarget(harness)
    const allowFull =
      maxRank >= FULL_ACCESS_RANK && this.parts.startOptions.allowsAgentFullAccess(agentId)
    const modeOpt = knownConfig.find(
      (option) => option.category === 'mode' && option.type === 'select',
    )
    const current = mode ?? (typeof modeOpt?.value === 'string' ? modeOpt.value : undefined)
    if (current === undefined) return undefined
    if (ranked) {
      return startedMode(harness, current, maxRank, { allowFullAccess: allowFull })
    }
    if (maxRank < FULL_ACCESS_RANK && !unrankedModeAllowed(current, maxRank)) {
      return (
        safeUnrankedModeFrom(modeOpt?.choices?.map((choice) => choice.value) ?? []) ?? undefined
      )
    }
    return current
  }

  /**
   * Computes the permission mode and `fullAccess` launch flag for `attachStored` / `reconnect`,
   * supporting both regular resumes and takeovers while honoring scope and ceiling restrictions.
   */
  private attachResumeModeAndFullAccess(
    live: Live,
    own: readonly ConfigOption[],
    takeover: boolean,
    carry: PendingCarry | undefined,
    targetMode: string | undefined,
    hasOutside: boolean,
  ): { resumeMode: string | undefined; resumeFullAccess: boolean } {
    const { record } = live
    const resumeMode = hasOutside
      ? undefined
      : takeover
        ? this.takeoverTargetMode(record.agentId, carry!, targetMode)
        : targetMode !== undefined
          ? targetMode
          : this.parts.restoreConfig.savedModeOf(live, own)
    const piModeAllowed =
      harnessOf(record.agentId) !== 'pi' ||
      record.origin === 'routine' ||
      record.origin === 'task' ||
      record.origin === 'bot_work' ||
      piPermissionModesEnabled(this.deps.settings())
    const resumeFullAccess =
      !hasOutside &&
      !live.startedMode &&
      live.routineMode === null &&
      live.routineScope === null &&
      piModeAllowed &&
      this.parts.startOptions.allowsAgentFullAccess(record.agentId) &&
      typeof resumeMode === 'string' &&
      isFullAccessMode(resumeMode)
    return { resumeMode, resumeFullAccess }
  }

  /**
   * Builds the preview config emitted immediately on `handOver` before the incoming agent
   * attaches: reconciles per-model cached `levels`/`speeds` for the resolved target model, then
   * applies `takeoverValues` (merging fallback, remembered, startMode, explicit values, and cap).
   */
  previewTakeoverConfig(
    agentId: AgentId,
    baseConfig: readonly ConfigOption[],
    carry: PendingCarry,
  ): ConfigOption[] {
    if (baseConfig.length === 0) return []
    const merged = this.mergedTakeoverValues(agentId, baseConfig, carry)
    const modelOpt = baseConfig.find(
      (option) => option.category === 'model' && option.type === 'select',
    )
    let targetModel: string | null =
      modelOpt && typeof modelOpt.value === 'string' ? modelOpt.value : null
    if (modelOpt) {
      for (const [id, raw] of Object.entries(merged)) {
        const resolved = resolveStartOption([modelOpt], id, raw)
        if (
          resolved &&
          typeof resolved.value === 'string' &&
          isValueOf(resolved.option, resolved.value)
        ) {
          targetModel = resolved.value
        }
      }
    }
    const entry = this.deps.options?.get(agentId)
    let reconciled: ConfigOption[] = [...baseConfig]
    if (entry && targetModel !== null) {
      const noLevel = modelHasNoLevels(entry.noLevels, targetModel)
      const hasLevel = reconciled.some((option) => option.category === 'thought_level')
      const addedLevel = !hasLevel && !noLevel ? entry.levels[targetModel] : undefined
      const noSpeed = modelHasNoSpeeds(entry.noSpeeds, targetModel)
      const hasSpeed = reconciled.some(isSpeedOption)
      const addedSpeed = !hasSpeed && !noSpeed ? entry.speeds?.[targetModel] : undefined
      reconciled = reconciled.flatMap((option) => {
        if (option.category === 'thought_level') {
          if (noLevel) return []
          return [entry.levels[targetModel] ?? option]
        }
        if (isSpeedOption(option)) {
          if (noSpeed) return []
          return [entry.speeds?.[targetModel] ?? option]
        }
        return [option]
      })
      if (addedLevel) {
        const modelIndex = reconciled.findIndex((option) => option.category === 'model')
        const insertAt = modelIndex >= 0 ? modelIndex + 1 : reconciled.length
        reconciled.splice(insertAt, 0, addedLevel)
      }
      if (addedSpeed) {
        const levelIndex = reconciled.findIndex((option) => option.category === 'thought_level')
        const modelIndex = reconciled.findIndex((option) => option.category === 'model')
        const anchor = levelIndex >= 0 ? levelIndex : modelIndex
        const insertAt = anchor >= 0 ? anchor + 1 : reconciled.length
        reconciled.splice(insertAt, 0, addedSpeed)
      }
    }
    return this.parts.restoreConfig.takeoverValues(agentId, reconciled, carry)
  }

  /**
   * Extracts compatible `mode` and `thought_level` values from the previous session when
   * switching between accounts of the same harness, used only as lowest-precedence fallbacks when
   * the incoming account has no remembered value, startMode, or explicit choice for that slot.
   */
  sameHarnessTakeoverFallback(
    live: Live,
    from: AgentId,
    agentId: AgentId,
    prevConfig: readonly ConfigOption[],
    prevRecordConfig: Readonly<Record<string, string | boolean>> | undefined,
  ): Record<string, string | boolean> {
    if (from === agentId || harnessOf(from) !== harnessOf(agentId)) return {}
    const fallback: Record<string, string | boolean> = {}

    const prevThoughtOpt = prevConfig.find(
      (option) => option.category === 'thought_level' && typeof option.value === 'string',
    )
    if (prevThoughtOpt && typeof prevThoughtOpt.value === 'string') {
      fallback[prevThoughtOpt.id] = prevThoughtOpt.value
    } else if (prevRecordConfig) {
      const thoughtIds = new Set<string>(['thought_level', 'effort', 'reasoning_effort'])
      for (const option of this.parts.startOptions.knownOptionsOf(from)) {
        if (option.category === 'thought_level') thoughtIds.add(option.id)
      }
      for (const id of thoughtIds) {
        const raw = prevRecordConfig[id]
        if (typeof raw === 'string') {
          fallback[id] = raw
          break
        }
      }
    }

    const piModeAllowed =
      harnessOf(agentId) !== 'pi' ||
      live.record.origin === 'routine' ||
      live.record.origin === 'task' ||
      live.record.origin === 'bot_work' ||
      piPermissionModesEnabled(this.deps.settings())
    if (live.routineScope === null && live.routineMode === null && piModeAllowed) {
      const prevModeOpt = prevConfig.find(
        (option) => option.category === 'mode' && typeof option.value === 'string',
      )
      let prevModeId: string | undefined = prevModeOpt?.id
      let prevModeVal: string | undefined =
        typeof prevModeOpt?.value === 'string' ? prevModeOpt.value : undefined
      if (prevModeVal === undefined && prevRecordConfig) {
        for (const id of this.parts.startOptions.modeOptionIdsOf(from)) {
          const raw = prevRecordConfig[id]
          if (typeof raw === 'string') {
            prevModeId = id
            prevModeVal = raw
            break
          }
        }
      }
      if (prevModeVal !== undefined) {
        const allowFull =
          !isFullAccessMode(prevModeVal) || this.parts.startOptions.allowsAgentFullAccess(agentId)
        const allowChannel =
          live.record.origin !== 'bot_main' ||
          live.record.bot?.sourceKind !== 'channel' ||
          botModeAllowedByCeiling(
            agentId,
            prevModeVal,
            this.deps.botChatCeiling?.(live.record.bot.botId, live.id) ?? 'read',
          )
        if (allowFull && allowChannel) {
          fallback[prevModeId ?? modeOptionId(agentId) ?? 'mode'] = prevModeVal
        }
      }
    }

    return fallback
  }

  /** A loaded or resumed session's options, which New session also learns from. */
  opened(
    live: Live,
    config: ConfigOption[],
    modelLevels?: Record<string, ConfigOption | null>,
    modelSpeeds?: Record<string, ConfigOption | null>,
  ): void {
    const { agentId } = live.record
    live.refreshedModels.clear()
    this.core.update(live, {
      config,
      provider: live.record.provider ? { ...live.record.provider } : null,
    })
    if (live.saved) this.core.persist(live)
    if (live.record.provider === undefined) {
      this.deps.options?.opened(agentId, config, modelLevels, modelSpeeds)
    }
    void this.parts.titlesUnit.recheckTitleOrigin(live)
  }

  /** Attaches a closed session for something only its agent can do, such as a setting or a fork. */
  async attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean; fallbackModel?: string },
  ): Promise<AgentConnection> {
    const connection = await this.connect(live, targetMode, options)
    if (
      !live.closing &&
      !live.removing &&
      !this.parts.switching.hasActiveTransition(live) &&
      !this.parts.switching.isTeardownPending(live.id) &&
      live.thread.session.status === 'closed'
    ) {
      this.core.update(live, { status: 'ready' })
      this.core.touch(live.id)
    }
    return connection
  }

  isGone({ record }: Live, error: unknown): boolean {
    return sessionGone(record.agentId, record.acpSessionId, error)
  }

  /**
   * Opens a new session of the agent in place of one it no longer has. The next prompt takes the
   * conversation Kettu saved along, and the thread says so. The old session stays the record's
   * until the new one is open.
   */
  private async renewGone(
    failed: {
      live: Live
      connection: AgentConnection
      attach: SessionOptions
      runtime: AgentRuntime
      resolvedCwd: string | undefined
      error: unknown
      moved: ResumeFailure | null
    },
    recoverHistory = true,
  ): Promise<Awaited<ReturnType<SessionConnection['renew']>>> {
    const { live, connection, attach, runtime, resolvedCwd, error, moved } = failed
    const { record } = live
    const checked = live.startOver ? error : this.parts.restoreConfig.otherConfig(live, error)
    if (checked !== error) throw checked
    const unanswered = this.parts.failures.hasNeverAnswered(live)
    if (!unanswered && !recoverHistory) throw error
    const said = moved === null && resumeFailure(record.agentId, record.acpSessionId, error)
    const freshAttach = await this.freshAttachForRenew(live, runtime, attach, {
      preservePromptPrefix: moved !== null,
    })
    let setup: Awaited<ReturnType<SessionConnection['renew']>>
    try {
      setup = await this.renew(live, connection, freshAttach, runtime, resolvedCwd)
    } catch (renewErr) {
      freshAttach.providerLaunch?.bridgeLease?.release()
      throw renewErr
    }
    this.parts.providers.adoptBridgeLease(live, freshAttach.providerLaunch)
    if (unanswered && !record.carry) return setup
    record.carry = { ...(record.carry ?? { entryId: RECOVERED_CARRY_ID }), fromTurn: 1 }
    this.core.save(live)
    this.deps.diagnostics.log(
      'warn',
      `Session ${live.id} (${record.agentId}): history missing on resume; renewed with carried context`,
    )
    if (said === 'missing') {
      const notice = sessionGoneNotice(this.deps.agents.name(record.agentId))
      const after = agentEntryBefore(live.thread)
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: { kind: 'notice', id: this.core.nextId(live), ...notice, after },
        },
      ])
    }
    return setup
  }

  /** What a failed resume says of a session whose project got another folder; null for any other. */
  movedResume(live: Live, error: unknown): ResumeFailure | null {
    const { record } = live
    if (!record.folderMoved) return null
    if (live.startOver) return 'missing'
    return resumeFailure(record.agentId, record.acpSessionId, error)
  }

  /** Drops any frozen prefix before renewing an underlying session and builds fresh attach options. */
  async freshAttachForRenew(
    live: Live,
    runtime: AgentRuntime,
    previous: SessionOptions,
    options?: { preservePromptPrefix?: boolean },
  ): Promise<SessionOptions> {
    if (
      !options?.preservePromptPrefix &&
      this.parts.promptPrefixes.clearPromptPrefix(live.record) &&
      this.core.records.get(live.id) === live.record
    ) {
      this.core.saveIndex(live.id)
    }
    const fresh = await this.parts.attach.attachOptions(live.id, live.record, runtime, {
      freshPrefix: true,
    })
    return {
      ...fresh,
      ...(previous.fullAccess ? { fullAccess: true } : {}),
      ...(previous.initialMode !== undefined ? { initialMode: previous.initialMode } : {}),
      ...(previous.afterCleanIdleRelease ? { afterCleanIdleRelease: true } : {}),
      ...(previous.signal ? { signal: previous.signal } : {}),
    }
  }

  /** Notes that the agent's new session got Kettu's guide and memory in its system prompt. */
  noteSystemPrompt(
    record: SessionRecord,
    attach: SessionOptions,
    sessionId: string,
    runtime?: AgentRuntime | null,
  ): void {
    if (attach.systemPromptAppend) record.systemPromptSentTo = sessionId
    this.parts.promptPrefixes.freezePromptPrefix(
      record,
      attach,
      sessionId,
      Boolean(runtime?.connection.systemPromptAppend || attach.systemPromptAppend !== undefined),
    )
    const harness = harnessOf(record.agentId)
    if (
      harness === 'antigravity' &&
      record.origin !== 'subagent' &&
      attach.agySuggestRoute !== undefined
    ) {
      record.suggestRoute = attach.agySuggestRoute
    } else if (
      harness === 'codex' &&
      record.origin !== 'subagent' &&
      attach.codexSuggestRoute !== undefined
    ) {
      record.suggestRoute = attach.codexSuggestRoute
    }
  }

  /** Notes the configuration folder picked for the agent a session was just made in. */
  stampConfig(record: SessionRecord): void {
    const chosen = this.deps.agents.runningConfig(record.agentId)?.chosen ?? null
    if (chosen) record.configDir = chosen
    else delete record.configDir
  }

  async renew(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
    runtime?: AgentRuntime | null,
    cwd?: string,
  ): Promise<{
    config: ConfigOption[]
    modelLevels?: Record<string, ConfigOption | null>
    modelSpeeds?: Record<string, ConfigOption | null>
    modelProvider?: string
  }> {
    const setup = await connection.newSession(
      cwd ?? (await this.parts.worktrees.cwdOf(live)),
      attach,
    )
    if (attach.signal?.aborted) {
      if (runtime)
        await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId).catch(() => {})
      throw attach.signal.reason ?? new Error('Aborted')
    }
    if (
      this.parts.promptPrefixes.clearPromptPrefix(live.record) &&
      this.core.records.get(live.id) === live.record
    ) {
      this.core.saveIndex(live.id)
    }
    live.record.acpSessionId = setup.sessionId
    delete live.record.folderMoved
    live.startOver = false
    delete live.record.outsideTail
    delete live.record.codexStuckCompactionModel
    live.codexLastCompletedModel = null
    live.scope = newTurnScope()
    this.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
    this.stampConfig(live.record)
    await this.parts.providers.pinCodexProviderFromSetup(live, setup)
    // Every write stores the head, so the next one takes it; the entries stay as stored.
    live.sessionDirty = true
    this.core.update(live, {
      acpSessionId: setup.sessionId,
      provider: live.record.provider ? { ...live.record.provider } : null,
    })
    this.core.save(live)
    this.parts.upstreamTitles.syncInitialUpstreamTitle(live, { includeAgent: true })
    return {
      config: setup.config,
      ...(setup.modelProvider ? { modelProvider: setup.modelProvider } : {}),
      ...(setup.modelLevels ? { modelLevels: setup.modelLevels } : {}),
      ...(setup.modelSpeeds ? { modelSpeeds: setup.modelSpeeds } : {}),
    }
  }

  /** `session/load` with its replay going nowhere, since the thread is already here. */
  async loadQuietly(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
  ): Promise<SessionSetup> {
    const { record } = live
    const scratch = threadFromSnapshot({ session: live.thread.session, entries: [], seq: 0 })
    let counter = 0
    const quiet: SessionTarget = {
      context: () => ({
        thread: scratch,
        hasEntry: (id) => id in scratch.byId,
        replaying: true,
        cancelling: false,
        scope: newTurnScope(),
        now: this.core.now(),
        nextId: () => `q:${++counter}`,
        sessionIdFor: () => null,
      }),
      apply: () => {},
      requestPermission: () => Promise.resolve('cancelled'),
      send: () => {},
      startMode: () => null,
    }
    connection.register(record.acpSessionId, quiet)
    try {
      return await connection.loadSession(record.acpSessionId, workDir(record), attach)
    } finally {
      connection.unregister(record.acpSessionId, quiet)
      // Updates after the replay wait for the session, which attaches once its values are set.
      connection.reopen(record.acpSessionId)
    }
  }

  /**
   * The user started typing in the session: a Claude Code session whose agent was let go attaches
   * now, as a send would, so the message need not wait for the agent to start. Nothing is sent and
   * the session stays unused, so its agent is let go again when no message follows.
   */
  async attachEarly(sessionId: string): Promise<void> {
    if (!this.mayAttachUnasked(this.core.recordOf(sessionId))) return
    if (!this.attachable(this.core.live.get(sessionId))) return
    this.parts.prompts.assertRegistered(sessionId)
    const live = await this.parts.release.revive(sessionId)
    // A send or a setting got to it first and attaches it itself.
    if (!this.attachable(live)) return
    live.typed = true
    try {
      await this.attachClosed(live)
    } catch (error) {
      throw agentError(error)
    }
  }

  /** Whether a session's agent may be attached before anything is sent to it. */
  mayAttachUnasked(record: SessionRecord): boolean {
    if (this.core.stopped || record.origin === 'subagent' || this.core.isArchived(record))
      return false
    if (harnessOf(record.agentId) !== 'claude-code') return false
    // An edit waiting to be sent may carry on in another session of the agent's.
    if (record.rewound) return false
    // A worktree that is not there yet, or no longer, is the send's to make or refuse.
    return (
      !record.worktree || this.parts.worktrees.worktreeSummary(record.worktree).state === 'ready'
    )
  }

  /** Whether a session is let go, or live without its agent, and no attach of it runs. */
  attachable(live: Live | undefined): boolean {
    if (!live) return true
    if (
      live.prepared ||
      live.closing ||
      live.connection ||
      live.attaching ||
      live.opening ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(live.id)
    ) {
      return false
    }
    return live.thread.session.status === 'closed'
  }

  /** Whether `value` is a model that a read again added to what the session's process listed. */
  listedAfterAttach(live: Live, option: ConfigOption, value: string | boolean): boolean {
    if (option.category !== 'model' || typeof value !== 'string') return false
    // Letting the agent go ends a session that was never saved, and a turn's work with it.
    return (
      live.refreshedModels.has(value) && live.saved && this.parts.release.holdReason(live) === null
    )
  }

  /** Lets the session's agent go and attaches it again, which then lists what it offers now. */
  async attachAgain(live: Live, why = 'models listed again'): Promise<Live> {
    await this.parts.release.startRelease(live, why)
    const again = await this.parts.release.revive(live.id)
    await this.attachClosed(again)
    return again
  }

  /** Records why a start failed; auth goes to `auth_required`, the rest to `failed`. */
  failStart(live: Live, error: unknown, failure: Failure): HostError {
    if (error instanceof ReplayStopped) {
      this.core.update(live, { status: 'closed', error: null })
      this.core.touch(live.id)
      return error
    }
    live.agyAutoCompact.eligibleTurn = null
    this.deps.agents.noteNetworkError?.(live.record.agentId, error)
    const mapped = normalizeTransientAuthError(
      live.record.agentId,
      error,
      agentError(error),
      this.deps.agents.isProxyUnreachable?.(live.record.agentId) === true,
    )
    const codexProvider =
      harnessOf(live.record.agentId) === 'codex' &&
      (failure.codexProvider === true ||
        parseCodexResumeProviderError(error) !== null ||
        parseCodexResumeProviderError(mapped.message) !== null)
    live.failure = codexProvider ? { ...failure, codexProvider: true } : failure
    // Third-party model provider auth failures are session-scoped and never lock official sign-in.
    if (mapped.code === 'auth_required' && !live.record.provider) {
      this.deps.agents.authRequired(
        live.record.agentId,
        isCredentialExpiredError(error, mapped) ? { credentialExpired: true } : undefined,
      )
      this.core.update(live, { status: 'auth_required', error: null })
    } else {
      const canStartOver =
        failure.action !== 'create' &&
        (this.movedResume(live, error) ?? 'temporary') !== 'temporary'
      this.core.update(live, {
        status: 'failed',
        error: { message: mapped.message, ...(canStartOver ? { canStartOver: true } : {}) },
      })
      // A session still being created is in front of the user, and create rejects instead.
      if (live.saved)
        this.deps.events.attention(live.id, 'error', this.core.titleOf(live), mapped.message)
    }
    this.core.touch(live.id)
    return mapped
  }
}
