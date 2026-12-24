// Prepared sessions: the session New session's first message will use, opened ahead of it so the
// menu shows what the agent reports for it, until a first message adopts it or it is dropped. Also
// the messages no session took, kept until a window takes them back.

import type { ReturnedMessage, SessionSummary, StartNotice } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import type { BotSessionRef } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import {
  harnessOf,
  type AgentId,
  type ConfigOption,
  type FromDevice,
  type FromSession,
  type SessionProviderView,
  type UserContent,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { pathKey, samePath } from '../../../common/node/paths'
import { agyModelOptionOf } from '../acp/agy-model'
import { isValueOf, resolveStartOption, type ReplacedValue } from '../agent-config/agent-options'
import { agentError, type AgentRuntime } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { peerSpeedOptionId } from '../codex/config'
import { isInactiveWhenMissing, lostValues, lostValuesNotice } from '../agent-config/config-notice'
import type { SessionOptions } from '../connection'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { watchSettings } from '../lifecycle/prepared'
import type { ReturnedFile, SessionRecord, WorktreeRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Prepared, PreparedSlot, PrepareParams } from './live'
import { cloneWorktreeRecord, workDir } from './records'
import { attachmentIds } from './thread-entries'
import {
  isCredentialExpiredError,
  normalizeAgyTransientAuthError,
  removedWhileStarting,
} from './turn-errors'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { isAgyModelOptionId } from '../acp/agy-model'
import { wantedStartOptions } from '../agent-config/agent-options'
import { mergeStartValues } from '../agent-config/agent-options'

/** 预建会话缓存键：智能体、目录、父会话以及生效的服务商、模型与官方隔离标志。 */
function preparedKey(params: PrepareParams): string {
  return JSON.stringify([
    params.agentId,
    params.projectPath,
    params.parentId ?? null,
    params.provider?.providerId ?? null,
    params.provider?.model?.trim() || null,
    params.explicitOfficial === true,
  ])
}

/** What a user reads for a value: its name in the session's list, else in the cached one. */
function nameOf(
  option: ConfigOption,
  value: string | boolean,
  cached: readonly ConfigOption[],
): string | boolean {
  if (typeof value === 'boolean') return value
  const choice =
    option.choices?.find((c) => c.value === value) ??
    cached.find((o) => o.id === option.id)?.choices?.find((c) => c.value === value)
  return choice?.name ?? value
}

function replacedNotice(
  replaced: ReplacedValue,
  config: readonly ConfigOption[],
  cached: readonly ConfigOption[],
): StartNotice {
  const { option, wanted } = replaced
  const now = config.find((o) => o.id === option.id) ?? option
  return {
    reason: 'replaced',
    optionId: option.id,
    category: option.category,
    option: option.name,
    type: option.type,
    wanted: nameOf(option, wanted, cached),
    actual: nameOf(now, now.value, cached),
  }
}

/** The values a prepared session was meant to start with and does not hold, and why. */
function unmetValues(
  wanted: Record<string, string | boolean>,
  own: readonly ConfigOption[],
  config: readonly ConfigOption[],
  cached: readonly ConfigOption[],
): StartNotice[] {
  const out: StartNotice[] = []
  for (const [id, value] of Object.entries(wanted)) {
    const resolved = resolveStartOption(config, id, value, { carryThoughtLevel: false })
    if (resolved) {
      if (resolved.option.value === resolved.value) continue
      out.push({
        reason: isValueOf(resolved.option, resolved.value) ? 'refused' : 'not_offered',
        optionId: resolved.option.id,
        category: resolved.option.category,
        option: resolved.option.name,
        type: resolved.option.type,
        wanted: nameOf(resolved.option, resolved.value, cached),
        actual: nameOf(resolved.option, resolved.option.value, cached),
      })
      continue
    }
    const known = own.find((o) => o.id === id) ?? cached.find((o) => o.id === id)
    if (!known) continue
    // Per-model capability options (`thought_level` and `model_config`) are legitimately omitted
    // by models that do not support them (e.g. Antigravity Orchestrator or Codex models without
    // speed tiers); skip them here just as `adoptPrepared` and `create` do.
    if (known.category === 'thought_level' || known.category === 'model_config') continue
    if (isInactiveWhenMissing(known, value)) continue
    out.push({
      reason: 'not_offered',
      optionId: id,
      category: known.category,
      option: known.name,
      type: known.type,
      wanted: nameOf(known, value, cached),
      actual: null,
    })
  }
  return out
}

/** A message no session took; with a `portId` it is that port's while it is open. */
type KeptMessage = ReturnedFile['messages'][number] & { portId?: string }

export class PreparedSessions {
  /**
   * Messages no session took, oldest first, until a window takes them back; one with a `portId`
   * is that port's while it is open, which no file keeps.
   */
  private returned: KeptMessage[] = []
  /** Each window's prepared sessions, by port. */
  private readonly preparedSlots = new Map<string, PreparedSlot>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentProviders'
      | 'agents'
      | 'diagnostics'
      | 'events'
      | 'options'
      | 'platform'
      | 'prepared'
      | 'projects'
      | 'returned'
      | 'scratch'
      | 'settingsTargets'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'config'
      | 'connection'
      | 'create'
      | 'projects'
      | 'promptPrefixes'
      | 'prompts'
      | 'providers'
      | 'release'
      | 'removal'
      | 'startOptions'
      | 'startTool'
      | 'summaries'
      | 'titles'
      | 'turns'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  /**
   * Removes and returns the messages kept for a session, or for every one when `sessionId` is
   * undefined, oldest first, but those held for another port; a taken one is gone.
   */
  takeReturned(sessionId?: string | null, portId?: string): ReturnedMessage[] {
    const taken = (message: (typeof this.returned)[number]) =>
      (sessionId === undefined || message.sessionId === sessionId) &&
      (message.portId === undefined || message.portId === portId)
    const messages = this.returned.filter(taken)
    if (messages.length === 0) return []
    this.returned = this.returned.filter((message) => !taken(message))
    this.saveReturned()
    return messages.map(({ sessionId, content }) => ({ sessionId, content }))
  }

  /** Takes over the messages an earlier run kept. */
  restoreReturned(messages: ReturnedFile['messages']): void {
    this.returned = messages
  }

  /** Keeps a message no session took until a window takes it back. */
  keepReturned(message: KeptMessage): void {
    this.returned.push(message)
    this.saveReturned()
  }

  /** What was given back to a port that closed goes to whichever window or device asks next. */
  freeReturned(portId: string): void {
    const orphaned = new Set<string | null>()
    for (const message of this.returned) {
      if (message.portId !== portId) continue
      delete message.portId
      orphaned.add(message.sessionId)
    }
    for (const sessionId of orphaned) this.deps.events.returned(sessionId)
  }

  private saveReturned(): void {
    const messages = this.returned.map(({ sessionId, content, at }) => ({ sessionId, content, at }))
    this.deps.returned.save({ version: 1, messages })
  }

  /**
   * Drops unclaimed returned messages for `sessionId` when a failed turn is retried and tells
   * connected clients to clear any untouched returned draft matching the retried prompt.
   */
  clearReturnedForRetry(sessionId: string, content?: readonly UserContent[]): void {
    let fallback: readonly UserContent[] | undefined
    const before = this.returned.length
    if (before > 0) {
      const kept: typeof this.returned = []
      for (const message of this.returned) {
        if (message.sessionId === sessionId) fallback ??= message.content
        else kept.push(message)
      }
      if (kept.length !== before) {
        this.returned = kept
        this.saveReturned()
      }
    }
    const resolved = content ?? fallback
    const text = resolved
      ? resolved.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n\n')
      : undefined
    const ids = resolved ? attachmentIds(resolved) : undefined
    this.deps.events.returnedCleared?.(sessionId, {
      ...(text !== undefined ? { text } : {}),
      ...(ids !== undefined ? { attachmentIds: ids } : {}),
    })
  }

  /**
   * The window's prepared session for the agent and folder: the one it holds when it asks again
   * for the same, unless `replace`, else a new one, which replaces the window's last once it
   * answers. Resolves once `session/new` has answered and the start values are set.
   */
  async prepare(
    params: PrepareParams & { options?: Record<string, string | boolean>; replace?: boolean },
    portId: string,
  ): Promise<SessionSummary> {
    if (!this.deps.agents.has(params.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    }
    this.deps.agents.assertEnabled(params.agentId)
    if (params.parentId !== undefined) {
      this.parts.startTool.assertValidParentForChild(params.parentId, { allowNonUserOrigin: false })
    }
    const resolved = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    const key = preparedKey({
      agentId: params.agentId,
      projectPath: params.projectPath,
      ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
      provider: resolved.provider,
      explicitOfficial: resolved.explicitOfficial,
    })
    const slot = this.slotOf(portId)
    slot.refused = null
    const configFolder =
      params.projectPath === null
        ? undefined
        : await this.deps.projects.resolveDirectory(params.projectPath).catch(() => undefined)
    const externalConfigChanged =
      (await this.deps.agents.syncExternalConfig?.(params.agentId, configFolder)) === true
    if (externalConfigChanged) {
      slot.stale = true
    }
    const held = slot.next ?? (slot.stale ? null : slot.current)
    if (!params.replace && held?.prepared?.key === key) {
      await held.prepared.opening
      if (
        params.options &&
        Object.keys(resolved.options).length > 0 &&
        held.prepared &&
        held.connection
      ) {
        const options = resolved.options
        await this.parts.config.serializeConfig(held.id, async () => {
          if (!held.prepared || !held.connection || held.closing) return
          const skipRemember = held.record.provider
            ? this.parts.providers.modelOptionIdsOf(held.record.agentId, held.thread.session.config)
            : undefined
          await this.parts.startOptions.applyStartOptions(
            held,
            held.connection,
            options,
            skipRemember ? { skipRemember } : undefined,
          )
          const cleared = new Set<string>()
          for (const key of Object.keys(options)) {
            cleared.add(key)
            const peer = peerSpeedOptionId(key)
            if (peer !== null) cleared.add(peer)
          }
          held.prepared.notices = held.prepared.notices.filter((n) => !cleared.has(n.optionId))
          this.core.touch(held.id)
        })
      }
      return this.parts.summaries.summary(held.id)
    }
    const live = await this.openPrepared(params, portId, key, externalConfigChanged)
    if (slot.next && slot.next !== live) void this.dropPrepared(slot.next)
    slot.next = live
    try {
      await live.prepared!.opening
    } catch (error) {
      if (slot.next === live) slot.next = null
      this.noteRefused(portId, params, error)
      throw error
    }
    if (live.prepared?.adopting) {
      await live.prepared.adopting
    }
    if (slot.next === live && live.prepared) {
      const previous = slot.current
      slot.current = live
      slot.next = null
      slot.stale = false
      if (previous && previous !== live) void this.dropPrepared(previous)
    }
    return this.parts.summaries.summary(live.id)
  }

  /**
   * Keeps a prepare the agent refused for want of a sign-in it asks no one for, as while Kettu
   * looks for a sign-in agy already holds, to open again once the agent signs in. New session
   * itself prepares again after a sign-in the agent asked the user for.
   */
  private noteRefused(portId: string, params: PrepareParams, error: unknown): void {
    if (!(error instanceof HostError) || error.code !== 'auth_required') return
    if (this.deps.agents.status(params.agentId).signIn === 'required') return
    // The window asked for another meanwhile.
    if (this.preparedSlots.get(portId)?.next) return
    this.slotOf(portId).refused = {
      agentId: params.agentId,
      projectPath: params.projectPath,
      ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
    }
  }

  /** Prepares again what `agentId` refused for want of the sign-in it has now. */
  retryRefused(agentId: AgentId): void {
    for (const [portId, slot] of [...this.preparedSlots]) {
      const refused = slot.refused
      if (refused?.agentId !== agentId) continue
      slot.refused = null
      this.prepare(refused, portId).catch(() => {})
    }
  }

  /** Drops the prepared sessions of a port that closed. */
  dropSlot(portId: string): void {
    const slot = this.preparedSlots.get(portId)
    for (const live of [slot?.current, slot?.next]) if (live) void this.dropPrepared(live)
    this.preparedSlots.delete(portId)
  }

  /** Removes a prepared session that was not adopted; one already adopted or gone is left. */
  async discard(sessionId: string): Promise<void> {
    const live = this.core.live.get(sessionId)
    if (live?.prepared && !live.prepared.adopting) await this.dropPrepared(live)
  }

  private slotOf(portId: string): PreparedSlot {
    let slot = this.preparedSlots.get(portId)
    if (!slot) {
      slot = { current: null, next: null, stale: false, refused: null }
      this.preparedSlots.set(portId, slot)
    }
    return slot
  }

  private async openPrepared(
    params: PrepareParams & { options?: Record<string, string | boolean> },
    portId: string,
    key: string,
    externalConfigChanged = false,
  ): Promise<Live> {
    const { projects, scratch } = this.deps
    let projectPath: string
    let worktree: WorktreeRecord | undefined
    if (params.parentId !== undefined) {
      const parent = this.parts.startTool.assertValidParentForChild(params.parentId, {
        allowNonUserOrigin: false,
      })
      projectPath = parent.projectPath
      if (
        params.projectPath !== null &&
        !samePath(params.projectPath, projectPath, this.deps.platform)
      ) {
        throw invalidParams(t('session.subSessionProject'))
      }
      if (parent.worktree) worktree = cloneWorktreeRecord(parent.worktree)
    } else {
      projectPath =
        params.projectPath === null
          ? await scratch.create()
          : await projects.resolveDirectory(params.projectPath)
    }
    const isScratch =
      params.projectPath === null ||
      (params.parentId !== undefined &&
        this.parts.worktrees.isScratchRecord(this.core.recordOf(params.parentId))) ||
      scratch.contains(projectPath)
    const now = this.core.now()
    const projectOwner =
      params.parentId !== undefined
        ? (this.core.recordOf(params.parentId).projectOwner ??
          this.parts.projects.projectOwnerOf(projectPath))
        : this.parts.projects.projectOwnerOf(projectPath)
    const folders = worktree
      ? undefined
      : params.parentId !== undefined
        ? (this.core.recordOf(params.parentId).folders ??
          (await this.parts.projects.sessionFoldersOf(projectPath, projectOwner)))
        : await this.parts.projects.sessionFoldersOf(projectPath, projectOwner)
    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(isScratch ? { scratch: true as const } : {}),
      ...(projectOwner ? { projectOwner } : {}),
      ...(folders && folders.length > 1 ? { folders: [...folders] } : {}),
      ...(worktree ? { worktree } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: params.parentId ?? null,
      origin: 'user',
      description: null,
      branch: null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const options = resolvedProvider.options
    const live = this.parts.attach.makeLive(record, false, 'starting')
    live.unread = false
    const prepared: Prepared = {
      portId,
      key,
      params: {
        agentId: params.agentId,
        projectPath: params.projectPath,
        ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
        ...(params.provider !== undefined ? { provider: params.provider } : {}),
        explicitOfficial: resolvedProvider.explicitOfficial,
      },
      openedAt: now,
      notices: [],
      opening: Promise.resolve(),
      scratch: params.projectPath === null && params.parentId === undefined,
      fullAccess: false,
      ...(externalConfigChanged ? { externalConfigChanged: true } : {}),
      adopting: null,
      unwatch: null,
    }
    live.prepared = prepared
    prepared.opening = this.deps.agents
      .whileOpening(record.agentId, this.runPrepare(live, options))
      .catch(async (error: unknown) => {
        if (live.prepared === prepared) await this.dropPrepared(live)
        throw error
      })
    // A failure reaches the caller that waits; a replacement nobody waits for only logs it.
    prepared.opening.catch((error: unknown) => {
      if (error instanceof HostError && error.code === 'not_found') return
      this.deps.diagnostics.log(
        'warn',
        `Could not prepare a ${record.agentId} session: ${agentError(error).message}`,
      )
    })
    return live
  }

  /** `session/new` in the session's folder, then the remembered values and the window's picks. */
  private async runPrepare(live: Live, picks: Record<string, string | boolean>): Promise<void> {
    const { agentId } = live.record
    const gone = (): boolean => live.closing || this.core.live.get(live.id) !== live
    await this.deps.agentProviders?.ensureAddedAgentConfig?.(agentId)
    await this.deps.agentProviders?.ensureOpenCodeProviderCached?.(agentId, live.record.provider)
    if (gone()) throw removedWhileStarting()
    let runtime = await this.deps.agents.ensureReady(agentId)
    void this.removeLeftovers(runtime)
    if (gone()) throw removedWhileStarting()
    const mapPrepareError = (error: unknown): HostError => {
      if (gone()) return removedWhileStarting()
      const mapped = normalizeAgyTransientAuthError(agentId, error, agentError(error))
      // Third-party model provider auth failures are session-scoped and never lock official sign-in.
      if (mapped.code === 'auth_required' && !live.record.provider) {
        this.deps.agents.authRequired(
          agentId,
          isCredentialExpiredError(error, mapped) ? { credentialExpired: true } : undefined,
        )
      }
      return mapped
    }
    let cwd: string
    try {
      cwd = await this.parts.worktrees.cwdOf(live)
    } catch (error) {
      throw mapPrepareError(error)
    }
    if (gone()) throw removedWhileStarting()
    const openPrepareOnce = async (currentRuntime: AgentRuntime) => {
      let nextAttach = await this.parts.attach.attachOptions(live.id, live.record, currentRuntime)
      const initialWanted = await this.parts.startOptions.effectivePrepareOptions(live, picks)
      const startsFullAccess = this.parts.startOptions.startsInFullAccess(live, initialWanted)
      if (live.prepared) live.prepared.fullAccess = startsFullAccess
      if (startsFullAccess) {
        nextAttach = { ...nextAttach, fullAccess: true }
      }
      try {
        if (gone()) throw removedWhileStarting()
        const nextSetup = await currentRuntime.connection.newSession(cwd, nextAttach)
        return { setup: nextSetup, attach: nextAttach }
      } catch (error) {
        nextAttach.providerLaunch?.bridgeLease?.release()
        throw error
      }
    }
    let setup
    let attach: SessionOptions
    try {
      const opened = await openPrepareOnce(runtime)
      setup = opened.setup
      attach = opened.attach
    } catch (error) {
      throw mapPrepareError(error)
    }
    this.deps.prepared?.add({
      agentId,
      acpSessionId: setup.sessionId,
      cwd,
    })
    if (gone()) {
      attach.providerLaunch?.bridgeLease?.release()
      await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
      this.deps.prepared?.remove(agentId, setup.sessionId)
      throw removedWhileStarting()
    }
    const cachedBeforePrepare = this.deps.options?.get(agentId)?.config ?? []
    const rememberedBeforePrepare = this.deps.options?.rememberedOf(agentId) ?? {}
    const expectsAgyModel =
      !live.record.provider &&
      harnessOf(agentId) === 'antigravity' &&
      (agyModelOptionOf(cachedBeforePrepare) !== undefined ||
        Object.keys(picks).some((id) => isAgyModelOptionId(id, cachedBeforePrepare)) ||
        Object.keys(rememberedBeforePrepare).some((id) =>
          isAgyModelOptionId(id, cachedBeforePrepare),
        ))
    const isPoisonedAgySetup = (
      currentRuntime: AgentRuntime,
      currentSetup: { sessionId: string; config: ConfigOption[] },
    ): boolean =>
      this.parts.create.isDegradedAgyConfig(agentId, currentSetup.config, {
        provider: live.record.provider,
        connection: currentRuntime.connection,
        acpSessionId: currentSetup.sessionId,
        requireModelOption: expectsAgyModel,
      })
    if (expectsAgyModel && isPoisonedAgySetup(runtime, setup) && !this.core.stopped) {
      this.deps.diagnostics.log(
        'warn',
        `Prepared session ${live.id} (${agentId}): session/new returned an empty or missing model table; retrying once with a fresh connection`,
      )
      this.deps.diagnostics.event(
        agentId,
        'agy poisoned process evicted',
        `${live.id}: empty model table on prepare session/new`,
      )
      attach.providerLaunch?.bridgeLease?.release()
      await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
      this.deps.prepared?.remove(agentId, setup.sessionId)
      if (!runtime.init.capabilities.closeSession) {
        await this.deps.agents
          .recycleUnhealthy?.(agentId, 'empty model table on session/new')
          .catch(() => {})
      }
      if (gone()) throw removedWhileStarting()
      try {
        runtime = await this.deps.agents.ensureReady(agentId)
        if (gone()) throw removedWhileStarting()
        const retried = await openPrepareOnce(runtime)
        setup = retried.setup
        attach = retried.attach
      } catch (error) {
        throw mapPrepareError(error)
      }
      this.deps.prepared?.add({
        agentId,
        acpSessionId: setup.sessionId,
        cwd,
      })
      if (gone()) {
        attach.providerLaunch?.bridgeLease?.release()
        await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
        this.deps.prepared?.remove(agentId, setup.sessionId)
        throw removedWhileStarting()
      }
    }
    if (expectsAgyModel && isPoisonedAgySetup(runtime, setup)) {
      this.deps.diagnostics.log(
        'warn',
        `Prepared session ${live.id} (${agentId}): session/new still missing model table after retry; aborting prepare to preserve cached models`,
      )
      attach.providerLaunch?.bridgeLease?.release()
      await this.parts.create.removeUnlisted(live.id, runtime, setup.sessionId)
      this.deps.prepared?.remove(agentId, setup.sessionId)
      if (!runtime.init.capabilities.closeSession) {
        await this.deps.agents
          .recycleUnhealthy?.(agentId, 'empty model table on session/new')
          .catch(() => {})
      }
      throw new HostError(
        'agent_error',
        t('antigravity.model.notSpecified', { agent: this.deps.agents.name(agentId) }),
      )
    }
    this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
    if (
      live.prepared &&
      harnessOf(agentId) === 'antigravity' &&
      runtime.connection.offersFullAccess?.() === true
    ) {
      const openedMode = setup.config.find(
        (item) => item.category === 'mode' && item.type === 'select',
      )?.value
      live.prepared.fullAccess = typeof openedMode === 'string' && isFullAccessMode(openedMode)
    }
    live.record.acpSessionId = setup.sessionId
    this.parts.connection.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
    this.parts.connection.stampConfig(live.record)
    this.parts.attach.attach(live, runtime.connection)
    this.parts.release.attachedOn(live, setup.harnessVersion, false)
    await this.parts.providers.pinCodexProviderFromSetup(live, setup)
    if (gone()) throw removedWhileStarting()
    // The cache names values the session no longer lists, so it is read before it takes them.
    const cached = this.deps.options?.get(agentId)?.config ?? []
    const own = setup.config
    const cacheConfig = attach.fullAccess
      ? this.parts.startOptions.defaultConfigForCache(agentId, own, cached)
      : own
    const poisonedAgyNew = isPoisonedAgySetup(runtime, setup)
    const replaced = poisonedAgyNew
      ? []
      : (this.deps.options?.started(
          agentId,
          cacheConfig,
          pathKey(live.record.projectPath, this.deps.platform),
          setup.modelLevels,
          setup.modelSpeeds,
          live.prepared?.externalConfigChanged ? { externalConfigChanged: true } : undefined,
        ) ?? [])
    if (own.length > 0 && !poisonedAgyNew)
      void this.deps.agents.noteOptionsObserved?.(agentId, live.record.projectPath)
    this.core.update(live, {
      acpSessionId: setup.sessionId,
      config: setup.config,
      provider: live.record.provider ? { ...live.record.provider } : null,
      error: null,
    })
    const rawRemembered = this.deps.options?.rememberedOf(agentId) ?? {}
    const remembered = live.record.provider
      ? this.parts.providers.withoutRememberedModels(agentId, rawRemembered, own)
      : rawRemembered
    const startMode = this.parts.startOptions.startModeOf(agentId)
    const inherited =
      live.record.parentId !== null
        ? await this.parts.startOptions.inheritedParentModeOf(live.record.parentId, agentId, own)
        : {}
    const wanted: Record<string, string | boolean> = mergeStartValues(
      own,
      remembered,
      startMode,
      inherited,
      picks,
    )
    const modeIds = this.parts.startOptions.modeOptionIdsOf(agentId, own)
    const skipRemember = new Set<string>()
    if (live.record.provider) {
      for (const modelId of this.parts.providers.modelOptionIdsOf(agentId, own)) {
        skipRemember.add(modelId)
      }
    }
    for (const id of Object.keys(remembered)) {
      if (modeIds.has(id) && !(id in startMode) && !(id in inherited) && !(id in picks)) {
        if (wanted[id] === undefined) continue
        const opt = own.find((o) => o.id === id)
        if (!opt || !isValueOf(opt, wanted[id]!)) {
          delete wanted[id]
        } else {
          skipRemember.add(id)
        }
      }
    }
    for (const id of Object.keys(startMode)) {
      if (!(id in picks)) skipRemember.add(id)
    }
    for (const id of Object.keys(inherited)) {
      if (!(id in picks)) skipRemember.add(id)
    }
    const config = await this.parts.startOptions.applyStartOptions(
      live,
      runtime.connection,
      wanted,
      {
        skipRemember,
        stop: () => gone() || runtime.connection.isClosed,
      },
    )
    if (gone()) throw removedWhileStarting()
    if (live.prepared) {
      live.prepared.notices = [
        ...replaced.map((r) => replacedNotice(r, config, cached)),
        ...unmetValues(wanted, own, config, cached),
      ]
      this.watchPrepared(live)
    }
    this.core.update(live, { status: 'ready' })
    if (!live.record.provider) this.deps.agents.signedIn(agentId)
  }

  /** Replaces the prepared session once the agent's settings change on disk. */
  private watchPrepared(live: Live): void {
    if (this.core.stopped) return
    const prepared = live.prepared
    const targets =
      prepared && this.deps.settingsTargets?.(live.record.agentId, workDir(live.record))
    if (!prepared || !targets?.length) return
    prepared.unwatch = watchSettings(
      targets,
      () => {
        if (this.core.stopped) return
        const slot = this.preparedSlots.get(prepared.portId)
        if (!slot || live.prepared !== prepared || slot.current !== live) return
        slot.stale = true
        this.prepare({ ...prepared.params, replace: true }, prepared.portId).catch(() => {})
      },
      this.core.timings.settingsDelayMs,
      (message) => this.deps.diagnostics.log('warn', message),
    )
  }

  /** 自定义无项目根目录变更后，丢弃尚未采纳的无项目预热草稿会话并清理空目录。 */
  async dropPreparedScratch(): Promise<void> {
    const waits: Promise<void>[] = []
    for (const live of [...this.core.live.values()]) {
      if (live.prepared?.scratch && !live.prepared.adopting) {
        waits.push(this.dropPrepared(live).catch(() => {}))
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Drops un-adopted prepared draft sessions for `agentId` matching an optional predicate. */
  async dropPreparedFor(agentId: AgentId, predicate?: (live: Live) => boolean): Promise<void> {
    const waits: Promise<void>[] = []
    for (const live of [...this.core.live.values()]) {
      if (
        live.record.agentId === agentId &&
        live.prepared &&
        !live.prepared.adopting &&
        (!predicate || predicate(live))
      ) {
        waits.push(this.dropPrepared(live).catch(() => {}))
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Takes the prepared session off its window and removes it from its agent, leaving no trace. */
  async dropPrepared(live: Live, { agentGone = false } = {}): Promise<void> {
    const prepared = live.prepared
    if (!prepared) return
    live.prepared = null
    prepared.unwatch?.()
    const slot = this.preparedSlots.get(prepared.portId)
    if (slot?.current === live) slot.current = null
    if (slot?.next === live) slot.next = null
    if (slot && !slot.current && !slot.next) this.preparedSlots.delete(prepared.portId)
    live.closing = true
    const { agentId, acpSessionId, projectPath } = live.record
    const connected = live.connection !== null && !!acpSessionId
    this.parts.promptPrefixes.clearPromptPrefix(live.record)
    if (this.core.live.get(live.id) === live) this.parts.attach.dropLive(live)
    this.parts.removal.forget(live.id, [prepared.portId])
    const runtime = this.deps.agents.runtime(agentId)
    // An agent that exited took the session with it, but for one that stores it the record stays
    // for the next start to remove.
    if (connected && runtime && !agentGone) {
      await this.parts.create.removeUnlisted(live.id, runtime, acpSessionId)
      this.deps.prepared?.remove(agentId, acpSessionId)
    }
    if (prepared.scratch) await this.deps.scratch.removeIfEmpty(projectPath)
  }

  /** The prepared sessions a host that stopped without removing them left in the agent. */
  private async removeLeftovers(runtime: AgentRuntime): Promise<void> {
    for (const left of this.deps.prepared?.takeLeftovers(runtime.agentId) ?? []) {
      await this.parts.create.removeUnlisted(
        `left by an earlier run in ${left.cwd}`,
        runtime,
        left.acpSessionId,
      )
      this.deps.prepared?.remove(left.agentId, left.acpSessionId)
    }
  }

  /**
   * Effective config values from a referenced prepared session that could not be adopted (for
   * example because the new session runs in a new worktree or as a role), so one-off choices
   * such as permission mode still carry into the created session.
   */
  preparedOptionsOf(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      preparedId?: string
    },
    projectPath: string,
    options: Record<string, string | boolean>,
    portId?: string,
  ): Record<string, string | boolean> {
    if (params.preparedId === undefined) return {}
    const asked = this.core.live.get(params.preparedId)
    if (!asked?.prepared || asked.record.agentId !== params.agentId) return {}
    if (portId !== undefined && asked.prepared.portId !== portId) return {}
    if (asked.record.parentId !== (params.parentId ?? null)) return {}
    if (asked.thread.session.status !== 'ready') return {}
    if (this.preparedSlots.get(asked.prepared.portId)?.stale) return {}
    if (
      params.projectPath === null
        ? !asked.prepared.scratch
        : !samePath(asked.record.projectPath, projectPath, this.deps.platform)
    ) {
      return {}
    }
    const config = asked.thread.session.config
    const model = config.find((o) => o.category === 'model' && o.type === 'select')
    const switchedModel =
      model !== undefined && model.id in options && options[model.id] !== model.value
    const values: Record<string, string | boolean> = {}
    for (const option of config) {
      if (switchedModel && option.category === 'thought_level') continue
      values[option.id] = option.value
    }
    return values
  }

  /**
   * Resolves the prepared session to adopt for `sessions.create`: the explicit `preparedId` when
   * supplied, or the window's matching in-flight/ready prepared session for the same agent, folder
   * and parent when the first send races ahead of `sessions.prepare`'s response.
   */
  preparedCandidateForCreate(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      provider?: SessionProviderView | null
      options?: Record<string, string | boolean>
      preparedId?: string
      worktree?: { base: string; branch?: string; repositories?: string[] }
      existingWorktree?: WorktreeRecord
      startedBy?: string
      from?: FromSession
      scope?: PermissionScope
      bot?: BotSessionRef
    },
    portId?: string,
  ):
    | { preparedId: string; explicit: true }
    | { preparedId: string; explicit: false; options?: Record<string, string | boolean> }
    | null {
    if (params.worktree !== undefined || params.existingWorktree !== undefined) return null
    const resolved = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    if (params.preparedId !== undefined) {
      const held = this.core.live.get(params.preparedId)
      const heldPid = held?.record.provider?.providerId ?? null
      const wantedPid = resolved.provider?.providerId ?? null
      const heldModel = held?.record.provider?.model?.trim() || null
      const wantedModel = resolved.provider?.model?.trim() || null
      const heldExplicit = held?.record.explicitOfficial === true
      if (
        held &&
        (heldPid !== wantedPid ||
          (wantedModel !== null && heldModel !== wantedModel) ||
          heldExplicit !== resolved.explicitOfficial)
      ) {
        return null
      }
      return { preparedId: params.preparedId, explicit: true }
    }
    if (
      portId === undefined ||
      params.bot !== undefined ||
      params.scope !== undefined ||
      params.startedBy !== undefined ||
      params.from !== undefined
    ) {
      return null
    }
    const slot = this.preparedSlots.get(portId)
    if (!slot) return null
    const key = preparedKey({
      agentId: params.agentId,
      projectPath: params.projectPath,
      ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
      provider: resolved.provider,
      explicitOfficial: resolved.explicitOfficial,
    })
    const candidate = slot.next ?? (slot.stale ? null : slot.current)
    if (!candidate?.prepared || candidate.prepared.adopting || candidate.prepared.key !== key) {
      return null
    }
    return {
      preparedId: candidate.id,
      explicit: false,
      ...(params.options ? { options: resolved.options } : {}),
    }
  }

  /**
   * The first send's session: the window's prepared one, with the values it was set to, or the
   * one opening in its place when the agent's settings changed. Null when none is ready to use,
   * so the caller creates the session afresh. `prompt` is already hydrated.
   */
  async adopt(params: {
    agentId: AgentId
    preparedId: string
    parentId?: string
    prompt: UserContent[] | undefined
    device?: FromDevice
    language?: string
    /** The prompt is the user's own message, not another session's or a plugin's. */
    user: boolean
    options?: Record<string, string | boolean>
  }): Promise<SessionSummary | null> {
    const asked = this.core.live.get(params.preparedId)
    if (!asked?.prepared || asked.record.agentId !== params.agentId) return null
    if (asked.record.parentId !== (params.parentId ?? null)) return null
    const { portId, key } = asked.prepared
    const slot = this.preparedSlots.get(portId)
    const live = slot?.stale && slot.next?.prepared?.key === key ? slot.next : asked
    if (!live.prepared || live.prepared.adopting) return null
    let finishAdopting!: () => void
    const adopting = new Promise<void>((resolve) => {
      finishAdopting = resolve
    })
    const preparedRef = live.prepared
    preparedRef.adopting = adopting
    let settled = false
    const releaseAdopting = () => {
      if (settled) return
      settled = true
      if (preparedRef.adopting === adopting) preparedRef.adopting = null
      finishAdopting()
    }
    try {
      try {
        await preparedRef.opening
      } catch {
        return null
      }
      await this.parts.config.configRun(live.id)
      if (!live.prepared || this.core.live.get(live.id) !== live || !live.connection) return null
      if (live.thread.session.status !== 'ready') return null
      const requestedOptions = params.options ?? {}
      if (Object.keys(requestedOptions).length > 0) {
        const effectiveOptions = await this.parts.startOptions.effectivePrepareOptions(
          live,
          requestedOptions,
          live.thread.session.config,
        )
        if (
          !live.prepared ||
          this.core.live.get(live.id) !== live ||
          !live.connection ||
          live.thread.session.status !== 'ready'
        ) {
          return null
        }
        if (
          this.parts.startOptions.startsInFullAccess(live, effectiveOptions) !==
          live.prepared.fullAccess
        ) {
          return null
        }
      }
      if (live.record.parentId !== null) {
        const parent =
          this.core.live.get(live.record.parentId)?.record ??
          this.core.records.get(live.record.parentId)
        if (
          !parent ||
          parent.parentId !== null ||
          parent.origin === 'subagent' ||
          (params.user && parent.origin !== 'user') ||
          this.core.isArchived(parent) ||
          this.parts.worktrees.isProjectArchived(parent)
        ) {
          return null
        }
        const expected = parent.worktree?.path ?? null
        const actual = live.record.worktree?.path ?? null
        if (
          (expected === null) !== (actual === null) ||
          (expected !== null && actual !== null && !samePath(expected, actual, this.deps.platform))
        ) {
          return null
        }
        if (live.record.worktree?.removed !== undefined) return null
      }
      const prepared = live.prepared
      live.prepared = null
      prepared.unwatch?.()
      if (slot) {
        for (const other of [slot.current, slot.next]) {
          if (other && other !== live) void this.dropPrepared(other)
        }
        this.preparedSlots.delete(portId)
      }
      this.deps.prepared?.remove(live.record.agentId, live.record.acpSessionId)
      releaseAdopting()
    } finally {
      releaseAdopting()
    }
    const requestedOptions = params.options ?? {}
    const ownConfig = live.thread.session.config
    const changedOptions: Record<string, string | boolean> = {}
    for (const [id, value] of Object.entries(requestedOptions)) {
      const resolved = resolveStartOption(ownConfig, id, value)
      if (!resolved || resolved.option.value !== resolved.value) {
        changedOptions[id] = value
      }
    }
    const cachedConfig =
      Object.keys(changedOptions).length > 0
        ? (this.deps.options?.get(live.record.agentId)?.config ?? [])
        : []
    if (Object.keys(changedOptions).length > 0) {
      const skipRemember = live.record.provider
        ? this.parts.providers.modelOptionIdsOf(live.record.agentId, ownConfig)
        : undefined
      await this.parts.startOptions.applyStartOptions(live, live.connection, changedOptions, {
        ...(skipRemember ? { skipRemember } : {}),
        stop: () => live.closing || !live.connection || live.connection.isClosed,
      })
      if (live.closing || this.core.live.get(live.id) !== live) throw removedWhileStarting()
    }
    const { projectPath } = live.record
    if (!this.parts.worktrees.isScratchRecord(live.record))
      await this.deps.projects.add(projectPath)
    const projectOwner =
      live.record.parentId !== null && this.core.has(live.record.parentId)
        ? (this.core.recordOf(live.record.parentId).projectOwner ??
          this.parts.projects.projectOwnerOf(projectPath))
        : this.parts.projects.projectOwnerOf(projectPath)
    if (projectOwner) live.record.projectOwner = projectOwner
    else delete live.record.projectOwner
    const now = this.core.now()
    Object.assign(live.record, { createdAt: now, updatedAt: now, lastViewedAt: now })
    live.used = true
    live.hiddenSince = this.parts.viewers.inFront(live.id) ? null : now
    const { prompt } = params
    this.parts.titles.setLanguage(live, params.language)
    const entryId = prompt
      ? this.parts.prompts.addPrompt(
          live,
          prompt,
          now,
          undefined,
          params.device,
          undefined,
          undefined,
          params.language,
        )
      : null
    if (live.connection?.isClosed) {
      this.core.update(live, { status: 'closed' })
    }
    this.core.save(live)
    this.core.touch(live.id)
    if (prompt && entryId) {
      if (this.parts.worktrees.waitsForWorktreeSetup(live)) {
        live.heldFirst = {
          content: prompt,
          entryId,
          ...(params.device ? { device: params.device } : {}),
          ...(params.user ? { user: true as const } : {}),
          portId,
        }
        this.parts.release.refreshRelease(live)
      } else if (this.parts.worktrees.waitsForWorktree(live)) {
        // 工作树初始化已失败，不再滞留 heldFirst，允许空闲回收正常生效。
        this.parts.release.refreshRelease(live)
      } else if (Object.keys(changedOptions).length > 0 && !live.connection?.isClosed) {
        const finalConfig = live.thread.session.config
        const wanted = wantedStartOptions(changedOptions, finalConfig, [ownConfig, cachedConfig])
        const notice = lostValuesNotice(lostValues(wanted, finalConfig), {
          subject: 'start',
          held: true,
        })
        if (!notice) {
          this.parts.prompts.markFirstTurn(live, params.user)
          this.parts.turns.startTurn(live, prompt, now, entryId, portId)
        } else {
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
          this.core.update(live, {
            queue: [
              {
                id: randomUUID(),
                content: prompt,
                at: now,
                ...(params.device ? { device: params.device } : {}),
              },
              ...live.thread.session.queue,
            ],
            queuePaused: true,
          })
          this.core.persist(live)
        }
      } else {
        this.parts.prompts.markFirstTurn(live, params.user)
        this.parts.turns.startTurn(live, prompt, now, entryId, portId)
      }
    }
    return this.parts.summaries.summary(live.id)
  }
}
