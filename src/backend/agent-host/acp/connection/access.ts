// agy's permission modes as Kettu manages them: managed Auto, and full access, which restarts the
// session's process once its turn and background work have ended.

import { methods, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { ConfigOption, PendingConfig } from '@shared/thread'
import { agentEntryBefore } from '../../artifacts/entries'
import { AgentRequestError, type SessionOptions, type AgentInit } from '../../connection'
import { t } from '../../i18n'
import { addEntry, type MapperOutput } from '../../session-updates'
import {
  AGY_PROCESS_LOST_KEY,
  AUTO_MODE,
  FULL_ACCESS,
  HELD_MODE,
  mergePreservedConfig,
  needsRestore,
  restoreOrder,
  SESSION_FLAG_META,
  withAgyModes,
} from '../agy-access'
import { agyModelOptionOf } from '../agy-model'
import { currentMode, MODE_OPTION } from '../agy-plan'
import { mcpServers } from './sessions'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** agy 会话的访问模式与重启状态（同时承载完全访问重启与 Kettu 托管 Auto 模式）。 */
interface AgyAccess {
  cwd: string
  options: SessionOptions
  /** 底层进程是否以 `--dangerously-skip-permissions` 启动。 */
  full: boolean
  /** 当前是否处于 Kettu 托管的 Auto 模式（底层 agy 保持 default，审批统一经 Kettu 风险引擎）。 */
  managedAuto: boolean
  /** 底层 agy 进程当前实际的 mode 值（未覆盖前）。 */
  rawMode: string | null
  /** 展示给界面的最新配置列表（含补齐的 auto 与完全访问选项）。 */
  config: ConfigOption[]
  /** 等待当前回合或后台任务结束后切换到的目标模式。 */
  pending: string | null
  /** 正在重启 agy 进程切换到的目标模式。 */
  switching: string | null
  /** The restart under way, which the session's next requests wait for. */
  restarting: Promise<void> | null
}

/** 返回将 `mode` 选项值覆盖为 `mode` 后的配置副本。 */
export function withModeValue(config: readonly ConfigOption[], mode: string): ConfigOption[] {
  return config.map((option) =>
    option.id === MODE_OPTION && option.type === 'select' ? { ...option, value: mode } : option,
  )
}

export class AgyAccessModes {
  /** agy 会话的托管模式与完全访问状态（按 sessionId 索引）。 */
  readonly agyAccess = new Map<string, AgyAccess>()
  /** agy offers full access, once `initialize` has answered. */
  fullAccess = false
  /** CodeBuddy's session router advertised `--no-session-persistence` for hidden option probes. */
  codebuddyNoPersist = false

  /** Session removal capabilities captured at `initialize`, reused on deferred router updates. */
  initCapabilities: Pick<AgentInit['capabilities'], 'closeSession' | 'deleteSession'> | null = null

  /** Latest authoritative `_kettu/router_capabilities` payload from the session router, if any. */
  routerCapabilitiesMeta: Record<string, unknown> | null = null

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      | 'agyModels'
      | 'auth'
      | 'commands'
      | 'config'
      | 'context'
      | 'grok'
      | 'omp'
      | 'permissions'
      | 'replies'
      | 'sessions'
      | 'stores'
      | 'subagents'
      | 'updates'
    >,
  ) {}

  /** 读取 agy 会话（含子智能体继承自父会话）当前生效的权限模式值。 */
  agyMode(sessionId: string): string | null {
    let id: string | undefined = sessionId
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const access = this.agyAccess.get(id)
      if (access?.full) return FULL_ACCESS
      if (access?.managedAuto) return AUTO_MODE
      const mode =
        currentMode(this.core.targets.get(id)?.context().thread.session.config ?? []) ??
        currentMode(access?.config ?? [])
      if (mode !== null) return mode
      id = this.parts.subagents.agyParentOf(id)
    }
    return null
  }

  // agy 的托管模式与完全访问切换。

  /** 按当前托管状态组装展示给 UI 的 agy 配置列表。 */
  formatAgyConfig(
    config: readonly ConfigOption[],
    access: Pick<AgyAccess, 'full' | 'managedAuto'>,
    pending: PendingConfig | null = null,
  ): ConfigOption[] {
    return withAgyModes(config, {
      full: access.full,
      managedAuto: access.managedAuto,
      includeFull: this.fullAccess,
      pending,
    })
  }

  /** Takes a config agy reported itself, and returns it as the UI shows it. */
  takeAgyConfig(sessionId: string, config: ConfigOption[]): ConfigOption[] {
    const access = this.agyAccess.get(sessionId)
    if (!access) return config
    access.rawMode = currentMode(config) ?? access.rawMode
    access.config = this.formatAgyConfig(config, access, this.pendingState(sessionId, access))
    return access.config
  }

  /** 计算当前会话在完全访问切换上的挂起/重启状态。 */
  pendingState(sessionId: string, access: AgyAccess): PendingConfig | null {
    if (access.switching !== null) return { value: access.switching, wait: 'restarting' }
    if (access.pending !== null) {
      return {
        value: access.pending,
        wait: this.core.prompting.has(sessionId)
          ? 'turn'
          : this.parts.commands.runsCommands(sessionId)
            ? 'background'
            : 'restarting',
      }
    }
    return null
  }

  /**
   * 记录刚打开的 agy 会话状态，并按托管策略补齐 Auto 与完全访问模式选项。
   */
  opened(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    config: ConfigOption[],
    full = false,
  ): ConfigOption[] {
    if (!this.core.agy) return config
    const rawMode = currentMode(config)
    const state = { full, managedAuto: false }
    const shown = this.formatAgyConfig(config, state)
    this.agyAccess.set(sessionId, {
      cwd,
      options,
      full,
      managedAuto: false,
      rawMode,
      config: shown,
      pending: null,
      switching: null,
      restarting: null,
    })
    this.parts.agyModels.rememberAgyConfig(sessionId, shown)
    this.parts.context.syncAgyWindowModel(sessionId, shown, false)
    return shown
  }

  /** 将 agy 或 Grok 上报的配置更新合并上托管权限模式，避免被底层默认值或局部更新覆盖。 */
  withAccess(sessionId: string, out: MapperOutput, update?: SessionUpdate): MapperOutput {
    const grokAccess = this.parts.grok.grokAccessOf(sessionId)
    if (grokAccess && !grokAccess.nativeMode) {
      return this.parts.grok.withGrokAccess(sessionId, grokAccess, out, update)
    }
    const ompAccess = this.parts.omp.ompAccessOf(sessionId)
    if (ompAccess && !ompAccess.nativeMode) {
      return this.parts.omp.withOmpAccess(ompAccess, out, update)
    }
    const access = this.agyAccess.get(sessionId)
    if (!access) return out
    const pending = this.pendingState(sessionId, access)
    for (const patch of out.patches) {
      if (patch.op !== 'session.update' || !patch.changes.config) continue
      // 重启进程期间 agy 会在 session/resume 完成前推送 default 模式，保持重启前模式值与 restarting 提示。
      if (access.switching !== null) {
        const keptMode = currentMode(access.config)
        const preserved = mergePreservedConfig(access.config, patch.changes.config)
        const stabilized =
          keptMode !== null && !access.full ? withModeValue(preserved, keptMode) : preserved
        patch.changes.config = this.formatAgyConfig(stabilized, access, pending)
        continue
      }
      access.rawMode = currentMode(patch.changes.config) ?? access.rawMode
      access.config = this.formatAgyConfig(patch.changes.config, access, pending)
      patch.changes.config = access.config
      this.parts.agyModels.rememberAgyConfig(sessionId, access.config)
      this.parts.context.syncAgyWindowModel(sessionId, patch.changes.config, true)
    }
    return out
  }

  /** Returns the richest known config for an agy session across connection and target state. */
  private knownAgyConfig(sessionId: string, access: AgyAccess): ConfigOption[] {
    const targetConfig = this.core.targets.get(sessionId)?.context().thread.session.config ?? []
    return mergePreservedConfig(targetConfig, access.config)
  }

  /**
   * 处理支持完全访问的 agy 会话模式切换：空闲时立即重启进程，有回合或后台任务时挂起并返回待切换状态。
   */
  async switchAccess(
    sessionId: string,
    access: AgyAccess,
    mode: string,
  ): Promise<ConfigOption[] | null> {
    const full = mode === FULL_ACCESS
    if (full === access.full) {
      const hadPending = access.pending !== null
      access.pending = null
      if (full) {
        access.config = this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access)
        return access.config
      }
      // 取消之前挂起的完全访问切换（重新选中当前已生效模式）时直接清掉 pending，无需再发 RPC。
      if (hadPending && currentMode(access.config) === mode) {
        access.config = this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access)
        return access.config
      }
      return null
    }
    // 重启会中断当前回合以及跨回合运行的后台命令或子智能体，挂起并向界面同步等待原因。
    if (this.core.prompting.has(sessionId) || this.parts.commands.runsCommands(sessionId)) {
      access.pending = mode
      access.config = this.formatAgyConfig(
        this.knownAgyConfig(sessionId, access),
        access,
        this.pendingState(sessionId, access),
      )
      return access.config
    }
    access.pending = null
    return this.restartAgy(sessionId, access, full, mode)
  }

  /**
   * 同步在会话配置队列（及无前序阻塞时的重启态）占位后异步执行挂起的 agy 完全访问切换，
   * 确保不阻塞当前回合结束与取消收敛，同时兜底捕获异常防止产生 unhandledRejection。
   */
  triggerSwitchPending(sessionId: string, options: { aborted?: boolean } = {}): boolean {
    if (!this.agyAccess.get(sessionId)?.pending) return false
    void this.switchPending(sessionId, options).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.hooks.log(
        'warn',
        `Unexpected error during background agy access switch for ${sessionId}: ${message}`,
      )
    })
    return true
  }

  /**
   * Executes a pending full-access switch once turns and background work finish, serialized behind
   * any in-flight config mutation so restarts snapshot settled config.
   */
  private async switchPending(
    sessionId: string,
    options: { aborted?: boolean } = {},
  ): Promise<void> {
    if (!this.agyAccess.get(sessionId)?.pending) return
    await this.parts.config.serializeConfig(sessionId, async () => {
      const access = this.agyAccess.get(sessionId)
      const mode = access?.pending
      if (!access || !mode) return
      if (this.core.isClosed || this.parts.updates.isUnregistered(sessionId)) {
        access.pending = null
        return
      }
      if (this.core.prompting.has(sessionId) || this.parts.commands.runsCommands(sessionId)) {
        // When a turn was aborted and persistent background work still blocks restart, clear the
        // pending switch instead of stranding the session in an indefinite wait state.
        if (options.aborted && !this.core.prompting.has(sessionId)) {
          access.pending = null
          access.config = this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access)
          this.core.targets.get(sessionId)?.apply({
            patches: [{ op: 'session.update', changes: { config: access.config } }],
            effects: [],
          })
          return
        }
        const next = this.pendingState(sessionId, access)
        const prev = access.config.find((option) => option.id === MODE_OPTION)?.pending
        if (next && (prev?.wait !== next.wait || prev?.value !== next.value)) {
          access.config = this.formatAgyConfig(access.config, access, next)
          this.core.targets.get(sessionId)?.apply({
            patches: [{ op: 'session.update', changes: { config: access.config } }],
            effects: [],
          })
        }
        return
      }
      access.pending = null
      const full = mode === FULL_ACCESS
      if (
        full === access.full ||
        this.core.isClosed ||
        this.parts.updates.isUnregistered(sessionId)
      )
        return
      try {
        const config = await this.restartAgy(sessionId, access, full, mode)
        this.core.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config } }],
          effects: [],
        })
      } catch (error) {
        const message = (error as Error).message
        this.deps.hooks.log(
          'warn',
          `Could not switch agy session ${sessionId} to ${mode}: ${message}`,
        )
        const target = this.core.targets.get(sessionId)
        if (!target) return
        const ctx = target.context()
        const out: MapperOutput = {
          patches: [{ op: 'session.update', changes: { config: access.config } }],
          effects: [],
        }
        addEntry(ctx, out, {
          kind: 'notice',
          id: ctx.nextId(),
          severity: 'error',
          title: t(
            full ? 'antigravity.fullAccess.enterFailed' : 'antigravity.fullAccess.leaveFailed',
          ),
          description: message,
          after: agentEntryBefore(ctx.thread),
        })
        target.apply(out)
      }
    })
  }

  /**
   * Restarts the agy process to enter or leave full access while preserving other config options,
   * reporting restarting state in the meantime and rolling back on failure.
   */
  private async restartAgy(
    sessionId: string,
    access: AgyAccess,
    full: boolean,
    mode: string,
  ): Promise<ConfigOption[]> {
    const before = {
      full: access.full,
      managedAuto: access.managedAuto,
      rawMode: access.rawMode,
      config: this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access),
    }
    const was = currentMode(before.config)
    access.switching = mode
    this.core.targets.get(sessionId)?.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            config: this.formatAgyConfig(before.config, before, {
              value: mode,
              wait: 'restarting',
            }),
          },
        },
      ],
      effects: [],
    })
    const switchStartedAt = Date.now()
    const run = this.resumeAgy(sessionId, access, full, mode, before.config)
      .then((config) => {
        access.switching = null
        return config
      })
      .catch(async (error: unknown) => {
        if (
          this.parts.updates.isUnregistered(sessionId) ||
          this.agyAccess.get(sessionId) !== access ||
          this.core.isClosed
        ) {
          access.switching = null
          throw await this.core.toAsyncError(error, switchStartedAt)
        }
        let recovered = false
        try {
          access.config = await this.resumeAgy(
            sessionId,
            access,
            before.full,
            was === null || was === FULL_ACCESS ? HELD_MODE : was,
            before.config,
          )
          recovered = true
        } catch {
          access.full = before.full
          access.managedAuto = before.managedAuto
          access.rawMode = before.rawMode
          access.config = this.formatAgyConfig(before.config, before)
        } finally {
          access.switching = null
        }
        this.core.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config: access.config } }],
          effects: [],
        })
        const failed = await this.core.toAsyncError(error, switchStartedAt)
        if (!recovered) {
          // 主切换与回滚重启均失败时，路由器中该会话子进程已终止，附带失联标记让上层释放连接以便下次自动重连。
          const baseData =
            typeof failed.data === 'object' && failed.data !== null && !Array.isArray(failed.data)
              ? (failed.data as Record<string, unknown>)
              : {}
          throw new AgentRequestError(failed.kind, failed.message, failed.code, {
            ...baseData,
            [AGY_PROCESS_LOST_KEY]: true,
          })
        }
        throw failed
      })
    const restarting = run.then(
      () => {},
      () => {},
    )
    access.restarting = restarting
    try {
      return await run
    } finally {
      if (access.restarting === restarting) access.restarting = null
    }
  }

  private async resumeAgy(
    sessionId: string,
    access: AgyAccess,
    full: boolean,
    mode: string,
    values: readonly ConfigOption[],
  ): Promise<ConfigOption[]> {
    const meta = this.core.mergeMeta(
      this.core.meta(access.options),
      await this.parts.stores.agySessionArgsMeta(sessionId, true),
      full ? { [SESSION_FLAG_META]: true } : undefined,
    )
    const beforeRawMode = access.rawMode
    this.parts.replies.markCleanResume(sessionId)
    let response
    try {
      response = await this.core.connection.agent.request(methods.agent.session.resume, {
        sessionId,
        cwd: access.cwd,
        ...this.parts.sessions.extraDirectories(access.options),
        mcpServers: mcpServers(access.options.mcpServers),
        ...(meta ? { _meta: meta } : {}),
      })
    } catch (error) {
      this.parts.replies.clearAgyCleanResume(sessionId)
      throw error
    }
    // If Kettu detached or closed this session while session/resume was in flight, tear down the
    // newly spawned child instead of leaving an orphaned process behind.
    if (this.parts.updates.isUnregistered(sessionId) || this.agyAccess.get(sessionId) !== access) {
      this.parts.replies.clearAgyCleanResume(sessionId)
      if (!this.core.isClosed) {
        void this.core.connection.agent
          .request(methods.agent.session.close, { sessionId })
          .catch(() => {})
      }
      throw new AgentRequestError('closed', 'The session was closed')
    }
    const managedAuto = !full && mode === AUTO_MODE
    access.full = full
    access.managedAuto = managedAuto
    this.parts.subagents.clearLoadedSubagentsOf(sessionId)
    await this.parts.subagents.reconcileRestarted(sessionId)
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(sessionId, access.options)
    let config = this.parts.config.config(response.configOptions, response.modes)
    const omitted = restoreOrder(values)
      .filter((option) => !config.some((candidate) => candidate.id === option.id))
      .map((option) => option.id)
    if (omitted.length > 0) {
      this.deps.hooks.log(
        'warn',
        `agy session ${sessionId} resume omitted config options (${omitted.join(', ')}); attempting restore`,
      )
    }
    for (const option of restoreOrder(values)) {
      if (!needsRestore(config, option)) continue
      try {
        const updated = await this.parts.config.requestConfig(sessionId, option.id, option.value)
        config = mergePreservedConfig(config, updated)
      } catch (error) {
        this.deps.hooks.log(
          'warn',
          `agy session ${sessionId} kept ${option.id} after a restart: ${(error as Error).message}`,
        )
      }
    }
    config = await this.parts.agyModels.ensureAgyModelForSession(sessionId, config, {
      applyRemote: true,
      preferredModel: agyModelOptionOf(values)?.value,
    })
    const wanted = full || managedAuto ? HELD_MODE : mode
    if (currentMode(config) !== wanted) {
      const modeMissing = currentMode(config) === null
      try {
        const updated = await this.parts.config.requestConfig(sessionId, MODE_OPTION, wanted)
        config = mergePreservedConfig(config, updated)
      } catch (error) {
        if (!(modeMissing && wanted === HELD_MODE && beforeRawMode === HELD_MODE)) {
          throw error
        }
        this.deps.hooks.log(
          'warn',
          `agy session ${sessionId} resume omitted mode option and refused ${wanted}: ${(error as Error).message}`,
        )
      }
    }
    const hadMode = currentMode(config) !== null
    config = mergePreservedConfig(values, config)
    if (!hadMode) {
      config = withModeValue(config, wanted)
    }
    access.rawMode = currentMode(config) ?? wanted
    access.config = this.formatAgyConfig(config, access)
    this.parts.agyModels.rememberAgyConfig(sessionId, access.config)
    this.parts.context.syncAgyWindowModel(sessionId, access.config, true)
    return access.config
  }

  /** The access Kettu manages for agy session `sessionId`, if it does. */
  agyAccessOf(sessionId: string): AgyAccess | undefined {
    return this.agyAccess.get(sessionId)
  }

  /** Whether agy offers full access, as its `initialize` answered. */
  offersFullAccess(): boolean {
    return this.fullAccess
  }

  /** Whether a hidden session opens without being kept on disk. */
  get hidesWithoutPersisting(): boolean {
    return this.codebuddyNoPersist
  }

  /** Drops the switch a session Kettu let go of still waited for. */
  dropPending(sessionId: string): void {
    const access = this.agyAccess.get(sessionId)
    if (access) access.pending = null
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.agyAccess.delete(sessionId)
  }
}
