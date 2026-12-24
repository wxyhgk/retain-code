// OMP's (`omp acp`) permission and plan modes as Kettu manages them, its form elicitations, and the
// restore of a session whose model was deleted.

import os from 'node:os'
import {
  type CreateElicitationResponse,
  methods,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import {
  AgentRequestError,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
} from '../../connection'
import {
  appendOmpModelChange,
  findOmpSessionFile,
  replayOmpLocalHistory,
} from '../../omp/session-restore'
import type { MapperOutput } from '../../session-updates'
import { currentMode } from '../agy-plan'
import {
  DEFAULT_OMP_MODE,
  hasNativeOmpFullMode,
  OMP_AUTO_MODE,
  OMP_DEFAULT_MODE,
  OMP_FULL_ACCESS_MODE,
  OMP_PLAN_MODE,
  type OmpBuildMode,
  type OmpMode,
  OmpSessionGrants,
  restoreOmpConfig,
  supportsOmpPlanMode,
  withOmpMode,
} from '../omp-access'
import { askOmpInCard, parseOmpPlanApproval, promptOmpPlanApproval } from '../omp-elicitation'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** Per-session Kettu-managed permission and plan state for OMP (`omp acp`). */
export interface OmpAccess {
  mode: OmpMode
  beforePlan: OmpBuildMode
  switchingTo: OmpMode | null
  nativeMode: boolean
  supportsPlan: boolean
  enforced: boolean
  cwd: string | null
  grants: OmpSessionGrants
  lastPlanMarkdown: string | null
  config: ConfigOption[]
}

export class OmpModes {
  /** Per-session Kettu-managed permission state for OMP sessions. */
  readonly ompAccess = new Map<string, OmpAccess>()
  /** Monotonic counter for synthetic tool call IDs on OMP form elicitations. */
  private ompElicitationSeq = 0

  /** Monotonic counter for synthetic tool call IDs on Factory Droid form elicitations. */
  droidElicitationSeq = 0

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'config' | 'sessions' | 'turns' | 'waits'>,
  ) {}

  // Kettu-managed permission modes and form elicitations for OMP (`omp acp`).

  private async probeOmpFallbackConfig(cwd: string): Promise<{
    config: ConfigOption[]
    defaultModel: string | null
  }> {
    let createdId: string | null = null
    try {
      const res = await this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.new, {
          cwd,
          mcpServers: [],
        }),
      )
      createdId = res.sessionId
      const rawConfig = this.parts.config.config(res.configOptions, res.modes, res._meta)
      const modelOption = rawConfig.find((option) => option.category === 'model')
      let defaultModel: string | null = null
      if (modelOption?.type === 'select') {
        if (typeof modelOption.value === 'string' && modelOption.value.trim() !== '') {
          defaultModel = modelOption.value.trim()
        } else {
          defaultModel = modelOption.choices?.[0]?.value?.trim() || null
        }
      }
      return { config: restoreOmpConfig(rawConfig), defaultModel }
    } catch {
      return { config: [], defaultModel: null }
    } finally {
      if (createdId && !this.core.isClosed) {
        await this.parts.sessions.closeSession(createdId).catch(() => {})
      }
    }
  }

  async recoverOmpModelRestore<T>(
    mode: 'load' | 'resume',
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    missingModel: string,
    retry: () => Promise<T>,
  ): Promise<
    | { detached: false; response: T; modelFallback: NonNullable<SessionSetup['modelFallback']> }
    | { detached: true; setup: SessionSetup }
    | null
  > {
    const probe = await this.probeOmpFallbackConfig(cwd)
    const modelOption = probe.config.find((option) => option.category === 'model')
    const preferred = options.fallbackModel?.trim() || null
    let fallbackModel: string | null = null
    if (
      preferred &&
      preferred !== missingModel &&
      (!modelOption ||
        (modelOption.type === 'select' &&
          (modelOption.choices ?? []).some((choice) => choice.value === preferred)))
    ) {
      fallbackModel = preferred
    } else if (probe.defaultModel && probe.defaultModel !== missingModel) {
      fallbackModel = probe.defaultModel
    } else if (modelOption?.type === 'select') {
      fallbackModel =
        (modelOption.choices ?? []).find(
          (choice) => choice.value.trim() !== '' && choice.value !== missingModel,
        )?.value ?? null
    }

    const platform = this.deps.hooks.platform ?? (process.platform as Platform)
    const located = await findOmpSessionFile({
      sessionId,
      cwd,
      env: this.deps.hooks.env ?? process.env,
      home: this.deps.hooks.home ?? os.homedir(),
      platform,
    })

    if (located && fallbackModel) {
      const appended = await appendOmpModelChange({
        file: located.file,
        root: located.root,
        sessionId: located.sessionId,
        model: fallbackModel,
        platform,
      })
      if (appended) {
        this.deps.hooks.log(
          'warn',
          `OMP session ${sessionId}: could not restore deleted model ${missingModel}; retrying with ${fallbackModel}`,
        )
        try {
          const response = await retry()
          return {
            detached: false,
            response,
            modelFallback: { missingModel, fallbackModel },
          }
        } catch (retryError) {
          this.deps.hooks.log(
            'warn',
            `OMP session ${sessionId}: retry after model fallback to ${fallbackModel} failed: ${(retryError as Error).message}`,
          )
        }
      }
    }

    if (
      options.allowDetachedModelFallback === false ||
      (mode !== 'load' && options.allowDetachedModelFallback !== true)
    ) {
      return null
    }

    if (mode === 'load' && located) {
      const target = this.core.targets.get(sessionId)
      if (target) {
        await replayOmpLocalHistory({
          file: located.file,
          root: located.root,
          sessionId: located.sessionId,
          cwd,
          platform,
          signal: options.signal,
          deliver: (build) => {
            const out = build(target.context())
            if (!out || (out.patches.length === 0 && out.effects.length === 0)) return false
            target.apply(out)
            return out.patches.length > 0
          },
        })
      }
    }

    this.deps.hooks.log(
      'warn',
      `OMP session ${sessionId}: could not restore deleted model ${missingModel}; opening detached history`,
    )
    return {
      detached: true,
      setup: {
        config: probe.config,
        modelFallback: {
          missingModel,
          fallbackModel,
          detached: true,
        },
      },
    }
  }

  async openedOmp(
    sessionId: string,
    cwd: string,
    config: ConfigOption[],
    options: SessionOptions,
  ): Promise<ConfigOption[]> {
    if (!this.core.omp) return config
    const supportsPlan = supportsOmpPlanMode(config)
    const grants = new OmpSessionGrants(this.deps.hooks.platform)
    if (hasNativeOmpFullMode(config)) {
      this.ompAccess.set(sessionId, {
        mode: OMP_DEFAULT_MODE,
        beforePlan: OMP_AUTO_MODE,
        switchingTo: null,
        nativeMode: true,
        supportsPlan,
        enforced: options.enforcePermissions === true,
        cwd,
        grants,
        lastPlanMarkdown: null,
        config,
      })
      return config
    }
    const upstreamMode = currentMode(config)
    const initialMode: OmpMode =
      options.fullAccess === true && !options.hidden
        ? OMP_FULL_ACCESS_MODE
        : options.enforcePermissions === true
          ? OMP_DEFAULT_MODE
          : upstreamMode === OMP_PLAN_MODE && supportsPlan
            ? OMP_PLAN_MODE
            : DEFAULT_OMP_MODE
    if (!options.hidden && upstreamMode === OMP_PLAN_MODE && initialMode !== OMP_PLAN_MODE) {
      await this.parts.config.requestSetMode(sessionId, OMP_DEFAULT_MODE).catch(() => {})
    }
    const shown = withOmpMode(config, initialMode, supportsPlan)
    const beforePlan: OmpBuildMode =
      initialMode === OMP_DEFAULT_MODE ? OMP_DEFAULT_MODE : OMP_AUTO_MODE
    this.ompAccess.set(sessionId, {
      mode: initialMode,
      beforePlan,
      switchingTo: null,
      nativeMode: false,
      supportsPlan,
      enforced: options.enforcePermissions === true,
      cwd,
      grants,
      lastPlanMarkdown: null,
      config: shown,
    })
    return shown
  }

  async switchOmpMode(
    sessionId: string,
    access: OmpAccess,
    target: OmpMode,
  ): Promise<ConfigOption[]> {
    const previous = access.mode
    if (target === OMP_PLAN_MODE) {
      if (!access.supportsPlan) {
        throw new AgentRequestError('agent_error', 'Plan mode is not available in this OMP session')
      }
      if (previous === OMP_DEFAULT_MODE || previous === OMP_AUTO_MODE) {
        access.beforePlan = previous
      }
      access.switchingTo = OMP_PLAN_MODE
      try {
        if (previous !== OMP_PLAN_MODE) {
          await this.parts.config.requestSetMode(sessionId, OMP_PLAN_MODE)
        }
        access.mode = OMP_PLAN_MODE
      } finally {
        access.switchingTo = null
      }
    } else if (previous === OMP_PLAN_MODE) {
      access.switchingTo = target
      try {
        await this.parts.config.requestSetMode(sessionId, OMP_DEFAULT_MODE)
        access.mode = target
        access.lastPlanMarkdown = null
        if (target === OMP_DEFAULT_MODE || target === OMP_AUTO_MODE) {
          access.beforePlan = target
        }
      } finally {
        access.switchingTo = null
      }
    } else {
      access.mode = target
      if (target === OMP_DEFAULT_MODE || target === OMP_AUTO_MODE) {
        access.beforePlan = target
      }
    }
    const base = this.core.targets.get(sessionId)?.context().thread.session.config ?? access.config
    access.config = withOmpMode(
      base.length > 0 ? base : access.config,
      access.mode,
      access.supportsPlan,
    )
    return access.config
  }

  withOmpAccess(access: OmpAccess, out: MapperOutput, update?: SessionUpdate): MapperOutput {
    if (update?.sessionUpdate === 'current_mode_update' && access.switchingTo === null) {
      if (update.currentModeId === OMP_PLAN_MODE) {
        if (access.mode === OMP_DEFAULT_MODE || access.mode === OMP_AUTO_MODE) {
          access.beforePlan = access.mode
        }
        access.mode = OMP_PLAN_MODE
      } else if (access.mode === OMP_PLAN_MODE) {
        access.mode = access.beforePlan
        access.lastPlanMarkdown = null
      }
    }
    const activeMode = access.switchingTo ?? access.mode
    for (const patch of out.patches) {
      if (patch.op !== 'session.update' || !patch.changes.config) continue
      access.config = withOmpMode(patch.changes.config, activeMode, access.supportsPlan)
      patch.changes.config = access.config
    }
    return out
  }

  async handleOmpElicitation(
    sessionId: string,
    params: unknown,
    target: SessionTarget,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse | null> {
    const planPrompt = parseOmpPlanApproval(params)
    if (planPrompt) {
      const access = this.ompAccess.get(sessionId)
      const preferredMode: OmpBuildMode = access?.beforePlan ?? OMP_AUTO_MODE
      this.parts.waits.onOmpCardStart(sessionId)
      try {
        const outcome = await promptOmpPlanApproval(planPrompt, {
          toolCallId: `omp-plan-${++this.ompElicitationSeq}`,
          planMarkdown: access?.lastPlanMarkdown ?? null,
          preferredMode,
          target,
          signal,
        })
        if (outcome.approvedMode !== null && access && !access.nativeMode) {
          access.mode = outcome.approvedMode
          access.beforePlan = outcome.approvedMode
          access.lastPlanMarkdown = null
          const base = target.context().thread.session.config
          access.config = withOmpMode(
            base.length > 0 ? base : access.config,
            access.mode,
            access.supportsPlan,
          )
          target.apply({
            patches: [{ op: 'session.update', changes: { config: access.config } }],
            effects: [],
          })
        } else if (outcome.approvedMode === null && outcome.note) {
          // OMP's Refine plan elicitation carries no free-text field; steer the user's revision
          // note into the active turn so OMP refines the plan with their exact feedback.
          const note = outcome.note
          queueMicrotask(() => {
            void this.parts.turns.steer(sessionId, [{ type: 'text', text: note }]).catch(() => {})
          })
        }
        return outcome.response
      } finally {
        this.parts.waits.onOmpCardEnd(sessionId)
      }
    }
    this.parts.waits.onOmpCardStart(sessionId)
    try {
      return await askOmpInCard(params, {
        toolCallId: `omp-elicit-${++this.ompElicitationSeq}`,
        target,
        signal,
        agentName: this.deps.hooks.name,
      })
    } finally {
      this.parts.waits.onOmpCardEnd(sessionId)
    }
  }

  /** The mode Kettu manages for OMP session `sessionId`, if it does. */
  ompAccessOf(sessionId: string): OmpAccess | undefined {
    return this.ompAccess.get(sessionId)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.ompAccess.delete(sessionId)
  }

  close(): void {
    this.ompAccess.clear()
  }
}
