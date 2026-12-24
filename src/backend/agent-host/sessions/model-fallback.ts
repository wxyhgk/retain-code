// Another model for an OMP session whose own is gone, which would otherwise fail to open.

import type { ConfigOption, ThreadEntry } from '@shared/thread'
import { isValueOf } from '../agent-config/agent-options'
import type { AgentRuntime } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { lostValuesNotice } from '../agent-config/config-notice'
import type { AgentConnection, SessionOptions, SessionSetup } from '../connection'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { modelOf } from '../session-updates'
import type { SessionRecord } from '../storage'
import { settled } from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionConnection } from './connection'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { RECOVERED_CARRY_ID, idNumber } from './fork-values'

export class SessionModelFallback {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'diagnostics' | 'options' | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'checkpoints' | 'connection' | 'failures' | 'folderQuestions' | 'release'
    >,
  ) {}

  preferredOmpFallbackModel(
    live: Live,
    own: readonly ConfigOption[],
    exclude?: string | null,
  ): string | undefined {
    const usable = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      if (trimmed === '' || (exclude && trimmed === exclude)) return undefined
      return trimmed
    }
    const ownModel = usable(modelOf(own))
    if (ownModel) return ownModel
    const saved = usable(live.record.config?.model)
    if (saved) return saved
    const remembered = usable(this.deps.options?.rememberedOf(live.record.agentId)?.model)
    if (remembered) return remembered
    return undefined
  }

  async probeDetachedOmpFallbackConfig(
    live: Live,
    connection: AgentConnection,
    projectPath: string,
    runtime: AgentRuntime,
    missingModel: string,
  ): Promise<{ config: ConfigOption[]; fallbackModel: string | null }> {
    const pickModel = (options: readonly ConfigOption[]): string | null => {
      const opt = options.find((item) => item.category === 'model')
      if (opt?.type !== 'select') return null
      if (typeof opt.value === 'string' && opt.value.trim() !== '' && opt.value !== missingModel) {
        return opt.value.trim()
      }
      return (
        (opt.choices ?? []).find(
          (choice) => choice.value.trim() !== '' && choice.value !== missingModel,
        )?.value ?? null
      )
    }

    const cachedRaw = this.deps.options?.get(live.record.agentId)?.config ?? []
    const cached =
      cachedRaw.length > 0
        ? this.deps.agents.restoreConfig(live.record.agentId, cachedRaw, live.record)
        : []
    const cachedModel = pickModel(cached)
    if (cachedModel) return { config: cached, fallbackModel: cachedModel }

    if (typeof connection.newSession === 'function' && !connection.isClosed) {
      let createdId: string | null = null
      try {
        const opened = await connection.newSession(projectPath, { hidden: 'options' })
        createdId = opened.sessionId
        const restored = this.deps.agents.restoreConfig(
          live.record.agentId,
          opened.config,
          live.record,
        )
        return { config: restored, fallbackModel: pickModel(restored) }
      } catch {
        // Fall through to cached config if probing fails.
      } finally {
        if (createdId && runtime.init.capabilities.closeSession && !connection.isClosed) {
          await connection.closeSession(createdId).catch(() => {})
        }
      }
    }
    return { config: cached, fallbackModel: cachedModel }
  }

  async finishDetachedOmpModelFallback(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
    config: ConfigOption[],
    modelFallback: NonNullable<SessionSetup['modelFallback']>,
    modelLevels?: Record<string, ConfigOption | null>,
    modelSpeeds?: Record<string, ConfigOption | null>,
    priorEntries: readonly ThreadEntry[] = [],
  ): Promise<void> {
    attach.providerLaunch?.bridgeLease?.release()
    connection.unregister(live.record.acpSessionId, live.target)
    if (live.connection === connection) {
      live.connection = null
      live.connectionAgentId = null
      this.parts.release.syncIdleRelease()
    }
    if (live.closing || this.core.live.get(live.id) !== live) return
    // If local OMP replay emitted nothing, preserve any cached entries from memory or SQLite so
    // the detached session still renders its history instead of looking empty.
    if (live.thread.order.length === 0) {
      let restored: readonly ThreadEntry[] = priorEntries
      if (restored.length === 0 && this.deps.threads && live.record.acpSessionId !== '') {
        const stored = await this.parts.checkpoints.readThread(live.record, true).catch(() => null)
        if (stored && stored.entries.length > 0) {
          const now = this.core.now()
          const asks = this.parts.folderQuestions.entryOf(live.id)
          restored = stored.entries.map(({ entry }) => settled(entry, now, asks))
        }
      }
      if (live.closing || this.core.live.get(live.id) !== live) return
      if (restored.length > 0) {
        for (const entry of restored) {
          live.counter = Math.max(live.counter, idNumber(entry.id))
        }
        this.core.emit(
          live,
          restored.map((entry) => ({ op: 'entry.add' as const, entry })),
        )
      }
    }
    const hadHistory = live.thread.order.length > 0
    live.partial = false
    live.emptyReplay = !hadHistory
    const cachedRaw =
      config.length === 0 ? (this.deps.options?.get(live.record.agentId)?.config ?? []) : []
    const effectiveConfig =
      config.length > 0
        ? config
        : cachedRaw.length > 0
          ? this.deps.agents.restoreConfig(live.record.agentId, cachedRaw, live.record)
          : []
    const fallbackModel =
      modelFallback.fallbackModel ??
      (() => {
        const opt = effectiveConfig.find((item) => item.category === 'model')
        if (opt?.type !== 'select') return null
        if (
          typeof opt.value === 'string' &&
          opt.value.trim() !== '' &&
          opt.value !== modelFallback.missingModel
        ) {
          return opt.value.trim()
        }
        return (
          (opt.choices ?? []).find(
            (choice) => choice.value.trim() !== '' && choice.value !== modelFallback.missingModel,
          )?.value ?? null
        )
      })()
    const normalizedConfig =
      fallbackModel !== null
        ? effectiveConfig.map((option) =>
            option.category === 'model' &&
            option.type === 'select' &&
            option.value === modelFallback.missingModel &&
            isValueOf(option, fallbackModel)
              ? { ...option, value: fallbackModel }
              : option,
          )
        : effectiveConfig
    const recordChanged = this.replaceMissingOmpModelInRecord(
      live.record,
      modelFallback.missingModel,
      fallbackModel,
    )
    this.parts.connection.opened(live, normalizedConfig, modelLevels, modelSpeeds)
    this.emitModelFallbackNotice(live, { ...modelFallback, fallbackModel }, normalizedConfig)
    live.failure = null
    this.core.update(live, { status: 'closed', error: null })
    if (recordChanged && live.saved) this.core.persist(live)
    this.core.touch(live.id)
    if (hadHistory) {
      this.parts.checkpoints.checkpoint(live)
    }
  }

  /** Replaces or clears a deleted OMP model reference persisted on `record`. */
  replaceMissingOmpModelInRecord(
    record: SessionRecord,
    missingModel: string,
    fallbackModel: string | null,
  ): boolean {
    let changed = false
    if (record.model === missingModel) {
      if (fallbackModel !== null) record.model = fallbackModel
      else delete record.model
      changed = true
    }
    if (record.config) {
      for (const [key, value] of Object.entries(record.config)) {
        if (value !== missingModel) continue
        if (fallbackModel !== null) record.config[key] = fallbackModel
        else delete record.config[key]
        changed = true
      }
    }
    return changed
  }

  emitModelFallbackNotice(
    live: Live,
    modelFallback: NonNullable<SessionSetup['modelFallback']>,
    config: readonly ConfigOption[],
  ): void {
    const modelOption = config.find((option) => option.category === 'model')
    const optionName = modelOption?.name ?? 'Model'
    const actual =
      modelFallback.fallbackModel && modelOption?.type === 'select'
        ? ((modelOption.choices ?? []).find(
            (choice) => choice.value === modelFallback.fallbackModel,
          )?.name ?? modelFallback.fallbackModel)
        : modelFallback.fallbackModel
    const notice = lostValuesNotice(
      [
        {
          option: optionName,
          type: 'select',
          wanted: modelFallback.missingModel,
          actual: actual ?? null,
        },
      ],
      { subject: 'session' },
    )
    if (!notice) return
    if (
      live.thread.order.some((id) => {
        const entry = live.thread.byId[id]
        return (
          entry?.kind === 'notice' &&
          entry.title === notice.title &&
          entry.description === notice.description
        )
      })
    ) {
      return
    }
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: notice.severity,
          title: notice.title,
          description: notice.description,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /**
   * Recovers an OMP session during live attach when `omp acp` rejects the saved session because
   * its custom model was deleted: opens a fresh OMP session on an active/selected model, drops
   * stale deleted-model references, and marks cached history to be carried into the next turn.
   */
  async recoverOmpAttachModelRestore(params: {
    live: Live
    runtime: AgentRuntime
    connection: AgentConnection
    attach: SessionOptions
    own: readonly ConfigOption[]
    missingModel: string
    resolvedCwd?: string
    error?: unknown
    recoverMissingHistory?: boolean
  }): Promise<{
    setup: Awaited<ReturnType<SessionConnection['renew']>>
    providerLaunch?: SessionProviderLaunchSpec
    modelFallback: NonNullable<SessionSetup['modelFallback']>
    own: ConfigOption[]
  }> {
    const { live, runtime, connection, attach, own, missingModel, resolvedCwd, error } = params
    const { record } = live
    const unanswered = this.parts.failures.hasNeverAnswered(live)
    if (!unanswered && params.recoverMissingHistory === false && error !== undefined) {
      throw error
    }
    const freshBase = await this.parts.connection.freshAttachForRenew(live, runtime, attach)
    const freshAttach: SessionOptions = { ...freshBase }
    delete freshAttach.fallbackModel
    delete freshAttach.allowDetachedModelFallback
    let renewedSetup: Awaited<ReturnType<SessionConnection['renew']>>
    try {
      renewedSetup = await this.parts.connection.renew(
        live,
        connection,
        freshAttach,
        runtime,
        resolvedCwd,
      )
    } catch (renewErr) {
      freshAttach.providerLaunch?.bridgeLease?.release()
      throw renewErr
    }
    const cleanedOwn = own.filter(
      (option) => !(option.category === 'model' && option.value === missingModel),
    )
    const activeModelOption = renewedSetup.config.find((option) => option.category === 'model')
    const chosenModel = modelOf(cleanedOwn)
    const fallbackModel =
      (chosenModel &&
      chosenModel !== missingModel &&
      activeModelOption &&
      isValueOf(activeModelOption, chosenModel)
        ? chosenModel
        : null) ??
      modelOf(renewedSetup.config) ??
      null
    this.replaceMissingOmpModelInRecord(record, missingModel, fallbackModel)
    live.emptyReplay = false
    if (!unanswered) {
      record.carry = { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
    }
    this.core.save(live)
    this.deps.diagnostics.log(
      'warn',
      `Session ${live.id} (${record.agentId}): could not restore deleted model ${missingModel} on attach; renewed${unanswered ? '' : ' with carried context'} on ${fallbackModel ?? 'default model'}`,
    )
    return {
      setup: renewedSetup,
      providerLaunch: freshAttach.providerLaunch,
      modelFallback: { missingModel, fallbackModel },
      own: cleanedOwn,
    }
  }
}
