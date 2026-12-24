// Setting a reattached session's options back to what they were, and telling the user about those
// the agent no longer takes.

import { resolveWorkflowStepPermission } from '@shared/permission-modes'
import { harnessOf, type AgentId, type ConfigOption, type QueuedPrompt } from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { samePath } from '../../../common/node/paths'
import { mergePreservedConfig, restoreOrder } from '../acp/agy-access'
import {
  agyModelOptionOf,
  isAgyPoisonedModelError,
  isValidAgyModelId,
  pickFallbackAgyModel,
} from '../acp/agy-model'
import { isValueOf, resolveStartOption } from '../agent-config/agent-options'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { carryMode, lostValuesNotice, type LostValue } from '../agent-config/config-notice'
import { AgentRequestError, type AgentConnection } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import type { PendingCarry } from '../storage'
import { originOf } from '../threads/origins'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import {
  agentValues,
  isSyntheticOnlyConfig,
  modeOptionId,
  resolveRestoredModelValues,
} from './config-values'
import { resentOnResume } from './resume'
import {
  FULL_ACCESS_RANK,
  startedMode,
  unrankedModeAllowed,
  safeUnrankedModeFrom,
} from '../turns/started-mode'
import { refusedChoices } from './kept-choices'

export class SessionRestoreConfig {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'diagnostics' | 'events' | 'options' | 'platform'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'checkpoints' | 'connection' | 'providers' | 'startOptions' | 'startTool' | 'turns'
    >,
  ) {}

  /**
   * A session attached in another mode than its own: the thread says so, and a prompt that waited
   * for the attach is not sent. It goes back to the front of the queue, paused, so the user can
   * check the settings and resume it, and the session shows the error until its next turn.
   */
  modeLost(live: Live, lost: LostValue[]): void {
    const turn = live.turn?.ended === false ? live.turn : null
    const notice = lostValuesNotice(lost, { subject: 'session', held: turn !== null })
    if (!notice) return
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
    if (!turn) return
    this.parts.turns.finishTurn(live, turn, null)
    const now = this.core.now()
    const item: QueuedPrompt = {
      id: randomUUID(),
      content: turn.content,
      at: now,
      ...originOf(turn.entryId === null ? undefined : live.thread.byId[turn.entryId]),
    }
    this.core.update(live, {
      status: 'ready',
      turnStartedAt: null,
      turnStartUsed: null,
      updatedAt: now,
      error: { message: notice.title },
      queue: [item, ...live.thread.session.queue],
      queuePaused: true,
    })
    this.core.persist(live)
    this.core.touch(live.id)
    this.deps.events.attention(live.id, 'error', this.core.titleOf(live), notice.title)
    this.parts.checkpoints.checkpoint(live)
  }

  /**
   * The options a takeover's agent starts with, as a new session's would: its fallback values,
   * remembered values, start mode, then what was chosen with the switch. When `carry.maxRank` is
   * set (from `switch_session_agent`), every mode value is clamped fail-closed to that ceiling.
   */
  takeoverValues(
    agentId: AgentId,
    config: readonly ConfigOption[],
    carry: PendingCarry,
    targetMode?: string,
  ): ConfigOption[] {
    const merged = this.parts.connection.mergedTakeoverValues(agentId, config, carry, targetMode)
    const byId = new Map<string, string | boolean>()
    for (const [id, raw] of Object.entries(merged)) {
      const resolved = resolveStartOption(config, id, raw)
      if (resolved && isValueOf(resolved.option, resolved.value)) {
        byId.set(resolved.option.id, resolved.value)
      }
    }
    const maxRank = carry.maxRank
    const harness = harnessOf(agentId)
    const ranked = this.parts.startTool.isRankedTarget(harness)
    const allowFull =
      maxRank !== undefined &&
      maxRank >= FULL_ACCESS_RANK &&
      this.parts.startOptions.allowsAgentFullAccess(agentId)
    return config.map((option): ConfigOption => {
      let value: string | boolean | undefined = byId.get(option.id)
      if (maxRank !== undefined && option.category === 'mode' && option.type === 'select') {
        const current = typeof value === 'string' ? value : String(option.value)
        if (ranked) {
          const clamped = startedMode(harness, current, maxRank, { allowFullAccess: allowFull })
          if (isValueOf(option, clamped)) value = clamped
        } else if (maxRank < FULL_ACCESS_RANK && !unrankedModeAllowed(current, maxRank)) {
          const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
          if (safe !== null && isValueOf(option, safe)) value = safe
        }
      }
      return value !== undefined && isValueOf(option, value) ? { ...option, value } : option
    })
  }

  /** Returns the session's saved permission mode from `own` config, `record.config`, or task policy. */
  savedModeOf(live: Live, own: readonly ConfigOption[]): string | undefined {
    const mode = own.find((option) => option.category === 'mode')?.value
    if (typeof mode === 'string') return mode
    const saved = live.record.config
    if (saved) {
      const knownId = modeOptionId(live.record.agentId)
      if (knownId !== null && typeof saved[knownId] === 'string') return saved[knownId]
      if (typeof saved[SYNTHETIC_MODE_ID] === 'string') return saved[SYNTHETIC_MODE_ID]
      const cached = this.deps.options?.get(live.record.agentId)?.config ?? []
      const cachedMode = cached.find((option) => option.category === 'mode')
      const cachedValue = cachedMode ? saved[cachedMode.id] : undefined
      if (typeof cachedValue === 'string') return cachedValue
    }
    const policy = live.taskPermission ?? live.record.permissionPolicy ?? null
    if (policy && live.record.origin === 'task') {
      return resolveWorkflowStepPermission({
        policy,
        targetAgentId: live.record.agentId,
        allowFullAccess: this.parts.startOptions.allowsAgentFullAccess(live.record.agentId),
      }).mode?.value
    }
    return undefined
  }

  /**
   * Restores saved (or takeover) config values onto a freshly resumed, loaded, or renewed agent
   * session, falling back to `record.config` when the stored thread had no real config options.
   */
  async restoreAttachedConfig(
    live: Live,
    connection: AgentConnection,
    own: ConfigOption[],
    initialConfig: ConfigOption[],
    options: {
      takeover: boolean
      carry: PendingCarry | undefined
      resumed: boolean
      targetMode?: string
      gone: () => boolean
    },
  ): Promise<{ config: ConfigOption[]; wanted: ConfigOption[] }> {
    const { record } = live
    const { takeover, carry, resumed, targetMode, gone } = options
    let config = initialConfig
    const effectiveOwn =
      isSyntheticOnlyConfig(own) && record.config && Object.keys(record.config).length > 0
        ? []
        : own
    const desiredOwn =
      !takeover && targetMode !== undefined
        ? effectiveOwn.map((option) =>
            option.category === 'mode' && option.type === 'select' && isValueOf(option, targetMode)
              ? { ...option, value: targetMode }
              : option,
          )
        : effectiveOwn
    const baseWanted = takeover ? [] : carryMode(desiredOwn, config)
    const isAgyResumed = resumed && !takeover && harnessOf(record.agentId) === 'antigravity'
    const attemptedOmitted = new Set<string>()
    let agyOmittedModelFailed = false
    if (isAgyResumed) {
      const missingNonMode = restoreOrder(
        desiredOwn.filter(
          (option) =>
            option.category !== 'mode' && !config.some((candidate) => candidate.id === option.id),
        ),
      )
      if (missingNonMode.length > 0) {
        this.deps.diagnostics.log(
          'warn',
          `Session ${live.id} (${record.agentId}): session/resume omitted config options (${missingNonMode.map((o) => o.id).join(', ')}); attempting restore`,
        )
        if (typeof connection.setConfigOption === 'function') {
          for (const option of missingNonMode) {
            if (gone() || connection.isClosed) break
            if (config.some((candidate) => candidate.id === option.id)) continue
            if (option.category === 'model' && !isValidAgyModelId(option.value)) continue
            attemptedOmitted.add(option.id)
            try {
              const updated = await connection.setConfigOption(
                record.acpSessionId,
                option.id,
                option.value,
              )
              config = mergePreservedConfig(config, updated)
            } catch (error) {
              const mappedRestoreError = agentError(error)
              if (
                option.category === 'model' &&
                isAgyPoisonedModelError(mappedRestoreError.message)
              ) {
                agyOmittedModelFailed = true
              }
              this.deps.diagnostics.log(
                'warn',
                `Session ${live.id} (${record.agentId}): could not restore omitted ${option.id}: ${mappedRestoreError.message}`,
              )
            }
          }
        }
      }
    }
    const useRecordFallback = !takeover && effectiveOwn.length === 0 && record.config !== undefined
    let values: Record<string, string | boolean>
    let skipRemember: Set<string> | undefined
    if (takeover) {
      // Pass raw merged takeover values so applyStartOptions switches `model` before resolving
      // per-model `thought_level` / speed choices against the updated config.
      const effectiveCarry = carry!
      values = this.parts.connection.mergedTakeoverValues(
        record.agentId,
        config,
        effectiveCarry,
        targetMode,
      )
      const maxRank = effectiveCarry.maxRank
      if (maxRank !== undefined) {
        const harness = harnessOf(record.agentId)
        const ranked = this.parts.startTool.isRankedTarget(harness)
        const allowFull =
          maxRank >= FULL_ACCESS_RANK &&
          this.parts.startOptions.allowsAgentFullAccess(record.agentId)
        const modeIds = this.parts.startOptions.modeOptionIdsOf(record.agentId, config)
        for (const option of config) {
          if (option.category !== 'mode' || option.type !== 'select') continue
          let raw: string | undefined
          for (const [k, v] of Object.entries(values)) {
            if (
              typeof v === 'string' &&
              (k === option.id || k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k))
            ) {
              raw = v
            }
          }
          const current = raw ?? String(option.value)
          let clamped: string | null = null
          if (ranked) {
            const candidate = startedMode(harness, current, maxRank, { allowFullAccess: allowFull })
            if (isValueOf(option, candidate)) clamped = candidate
          } else if (maxRank < FULL_ACCESS_RANK && !unrankedModeAllowed(current, maxRank)) {
            const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
            if (safe !== null && isValueOf(option, safe)) clamped = safe
          }
          if (clamped !== null) {
            for (const k of Object.keys(values)) {
              if (k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k)) delete values[k]
            }
            values[option.id] = clamped
          }
        }
      }
      skipRemember = new Set<string>()
      const explicitCarryValues = effectiveCarry.values ?? {}
      const modeIds = this.parts.startOptions.modeOptionIdsOf(record.agentId, config)
      const blockModeRemember =
        effectiveCarry.maxRank !== undefined ||
        targetMode !== undefined ||
        live.routineScope !== null ||
        live.routineMode !== null ||
        record.origin === 'task' ||
        record.origin === 'bot_work' ||
        (record.origin === 'bot_main' && !record.botModeChosen)
      for (const key of Object.keys(values)) {
        const isModeKey = key === 'mode' || key === SYNTHETIC_MODE_ID || modeIds.has(key)
        if ((isModeKey && blockModeRemember) || !(key in explicitCarryValues)) {
          skipRemember.add(key)
        }
      }
    } else {
      values = useRecordFallback ? {} : agentValues(baseWanted)
    }
    if (useRecordFallback && record.config) {
      const offeredModes = config.filter((option) => option.category === 'mode')
      const singleOfferedMode = offeredModes.length === 1 ? offeredModes[0] : undefined
      for (const [id, rawValue] of Object.entries(record.config)) {
        if (
          !config.some((option) => option.id === id) &&
          singleOfferedMode &&
          (id === SYNTHETIC_MODE_ID || id === modeOptionId(record.agentId)) &&
          isValueOf(singleOfferedMode, rawValue)
        ) {
          values[singleOfferedMode.id] = rawValue
        } else {
          values[id] = rawValue
        }
      }
      if (targetMode !== undefined) {
        const modeOption = config.find(
          (option) =>
            option.category === 'mode' && option.type === 'select' && isValueOf(option, targetMode),
        )
        if (modeOption) values[modeOption.id] = targetMode
      }
    }
    for (const id of attemptedOmitted) {
      if (!config.some((candidate) => candidate.id === id)) delete values[id]
    }
    if (record.provider) {
      // Custom provider launches own the session model on attach/resume; never let a stale saved
      // model option revert a switched provider model.
      for (const modelId of this.parts.providers.modelOptionIdsOf(record.agentId, [
        ...config,
        ...own,
      ])) {
        delete values[modelId]
      }
    }
    if (!takeover && !useRecordFallback) {
      resolveRestoredModelValues(baseWanted, config, values)
    }
    const refused = new Map<string, string>()
    if (Object.keys(values).length > 0) {
      config = await this.parts.startOptions.applyStartOptions(live, connection, values, {
        refused,
        restore: !takeover,
        ...(skipRemember && skipRemember.size > 0 ? { skipRemember } : {}),
        from: config,
        stop: () => gone() || connection.isClosed,
        resend: resumed || !takeover ? resentOnResume(record.agentId, values) : undefined,
      })
    }
    if (record.keptChoices && !gone() && !connection.isClosed) {
      for (const notice of refusedChoices(record, values, config, refused)) {
        const entry = {
          ...notice,
          id: this.core.nextId(live),
          after: agentEntryBefore(live.thread),
        }
        this.core.emit(live, [{ op: 'entry.add', entry }])
      }
    }
    if (!record.provider && harnessOf(record.agentId) === 'antigravity') {
      const modelOption = agyModelOptionOf(config)
      const brokenModelOption =
        modelOption !== undefined &&
        !isValidAgyModelId(modelOption.value) &&
        pickFallbackAgyModel(modelOption) === null
      live.agyPoisonedProcess =
        agyOmittedModelFailed ||
        connection.isAgySessionPoisoned?.(record.acpSessionId) === true ||
        brokenModelOption
    }
    if (isAgyResumed) {
      // Preserve previously known non-mode options (such as model and thought_level) if upstream
      // still omits them, while keeping mode loss detection intact.
      const preservedBase = desiredOwn.filter(
        (option) =>
          option.category !== 'mode' || config.some((candidate) => candidate.id === option.id),
      )
      if (preservedBase.some((option) => !config.some((candidate) => candidate.id === option.id))) {
        config = mergePreservedConfig(preservedBase, config)
      }
    }
    let wanted = takeover
      ? this.takeoverValues(record.agentId, config, carry!, targetMode).filter(
          (option) => !record.provider || option.category !== 'model',
        )
      : baseWanted
    if (useRecordFallback) {
      const cached = this.deps.options?.get(record.agentId)?.config ?? []
      const extra: ConfigOption[] = []
      for (const [id, value] of Object.entries(values)) {
        const resolved =
          resolveStartOption(config, id, value, { carryThoughtLevel: false }) ??
          resolveStartOption(initialConfig, id, value, { carryThoughtLevel: false }) ??
          resolveStartOption(cached, id, value, { carryThoughtLevel: false })
        if (resolved && !extra.some((option) => option.id === resolved.option.id)) {
          extra.push({ ...resolved.option, value: resolved.value })
        }
      }
      wanted = extra
    }
    return { config, wanted }
  }

  /**
   * An agent that does not have the session, while it runs with another configuration folder
   * than the session was started with, likely keeps it in that folder: the error names it.
   */
  otherConfig(live: Live, error: unknown): unknown {
    if (!(error instanceof AgentRequestError) || !this.parts.connection.isGone(live, error))
      return error
    const { agentId, configDir } = live.record
    const running = this.deps.agents.runningConfig(agentId)
    const started = configDir ?? this.deps.agents.environmentConfig(agentId)
    if (!running || !started || samePath(started, running.folder, this.deps.platform)) return error
    return new HostError('agent_error', t('session.otherConfigFolder', { path: started }), {
      code: error.code,
    })
  }
}
