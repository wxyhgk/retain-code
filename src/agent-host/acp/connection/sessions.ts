// Opening and closing sessions: new, loaded, resumed and forked ones, with the folder and servers
// each agy session was opened with, and what is forgotten when one closes.

import os from 'node:os'
import {
  type McpServer as AcpMcpServer,
  type AvailableCommand,
  methods,
} from '@agentclientprotocol/sdk/unstable'
import {
  AgentRequestError,
  type ForkPoint,
  type McpServer,
  type OpenedSession,
  type RewindPoint,
  RewindPointMissingError,
  type RewoundSession,
  type SessionOptions,
  type SessionSetup,
  SideQuestionUnsupported,
} from '../../connection'
import { t } from '../../i18n'
import { parseOmpModelRestoreError } from '../../omp/session-restore'
import { HELD_MODE, mergePreservedConfig, SESSION_FLAG_META } from '../agy-access'
import { WAIT_EXIT_META } from '../agy-clean'
import { scanAgySkillsOnDisk } from '../agy-context'
import {
  AGY_FORK_MIN_VERSION,
  isAgyForkInvalidPointError,
  isAgyForkUnsupportedError,
} from '../agy-fork'
import { agyModelOptionOf } from '../agy-model'
import { currentMode, MODE_OPTION } from '../agy-plan'
import { systemPromptMeta } from '../agy-prompt'
import { DEFAULT_AGY_APP_DATA_DIR } from '../agy-store'
import { forkPointMeta } from '../fork-point'
import { GROK_DEFAULT_YOLO_META } from '../grok-access'
import { mapCommands } from '../mapper'
import { withModeValue } from './access'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** Kettu's MCP servers as ACP's. */
export function mcpServers(servers: readonly McpServer[] | undefined): AcpMcpServer[] {
  return (servers ?? []).map((server): AcpMcpServer => {
    if (server.type === 'stdio') {
      return {
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: server.env.map(({ name, value }) => ({ name, value })),
      }
    }
    return {
      type: server.type,
      name: server.name,
      url: server.url,
      headers: server.headers.map(({ name, value }) => ({ name, value })),
    }
  })
}

export class AcpSessions {
  canCloseSession = false
  /** agy takes a system prompt addition for a new session, once `initialize` has answered. */
  appendsSystemPrompt = false
  /** Agent advertises `sessionCapabilities.additionalDirectories`, once `initialize` has answered. */
  supportsAdditionalDirectories = false
  /** Where each agy session was opened and with which servers, which its sub-agents load with. */
  readonly agyOpened = new Map<string, { cwd: string; options: SessionOptions }>()
  /** Skill names discovered on disk for each agy working directory, to tag skills as stackable. */
  readonly agySkillNames = new Map<string, ReadonlySet<string>>()
  /** Latest raw commands received per agy session, re-mapped once disk skill scan finishes. */
  readonly agyRawCommands = new Map<string, readonly AvailableCommand[]>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      | 'access'
      | 'agyModels'
      | 'auth'
      | 'commands'
      | 'config'
      | 'context'
      | 'grok'
      | 'hidden'
      | 'metrics'
      | 'omp'
      | 'permissions'
      | 'plans'
      | 'replies'
      | 'stores'
      | 'subagents'
      | 'turns'
      | 'updates'
      | 'usage'
      | 'waits'
    >,
  ) {}

  get systemPromptAppend(): boolean {
    return this.appendsSystemPrompt
  }

  extraDirectories(
    options: SessionOptions,
  ): { additionalDirectories: string[] } | Record<string, never> {
    if (!this.supportsAdditionalDirectories || !options.additionalDirectories?.length) return {}
    return { additionalDirectories: [...options.additionalDirectories] }
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    const started = this.core.meta(options)
    const grokMeta =
      this.core.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.core.mergeMeta(
      started,
      this.appendsSystemPrompt && options.systemPromptAppend
        ? systemPromptMeta(options.systemPromptAppend)
        : undefined,
      grokMeta,
    )
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...meta, [SESSION_FLAG_META]: true } : meta
      return this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.new, {
          cwd,
          ...this.extraDirectories(options),
          mcpServers: mcpServers(options.mcpServers),
          ...(sent ? { _meta: sent } : {}),
        }),
      )
    }
    let full = this.parts.access.fullAccess && options.fullAccess === true && !options.hidden
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full)
    } catch (error) {
      if (!full) throw error
      // Opened without the flag, the session enters full access by a restart as its mode is set.
      this.deps.hooks.log('warn', `agy did not start with full access: ${(error as Error).message}`)
      full = false
      response = await open(false)
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(response.sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(response.sessionId, options)
    if (options.hidden) {
      this.parts.hidden.hiddenCwds.set(response.sessionId, cwd)
      if (!this.parts.hidden.hiddenSessions) this.parts.hidden.unprompted.add(response.sessionId)
      if (this.core.agy) this.parts.hidden.agyHidden.add(response.sessionId)
    } else {
      this.openedAgy(response.sessionId, cwd, options)
      this.parts.metrics.agyMetrics?.onNewSession(response.sessionId)
    }
    const hasNativeModelOption = (response.configOptions ?? []).some(
      (option) => option.category === 'model',
    )
    const ensuredConfig = await this.parts.agyModels.ensureAgyModelForSession(
      response.sessionId,
      this.parts.config.config(response.configOptions, response.modes, response._meta),
      {
        applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
        requireModelOption: !options.hidden,
      },
    )
    const openedConfig = this.parts.access.opened(
      response.sessionId,
      cwd,
      options,
      ensuredConfig,
      full,
    )
    return {
      sessionId: response.sessionId,
      config: await this.parts.config.openedHermes(
        response.sessionId,
        await this.parts.config.openedGemini(
          response.sessionId,
          await this.parts.omp.openedOmp(
            response.sessionId,
            cwd,
            await this.parts.grok.openedGrok(response.sessionId, openedConfig, options),
            options,
          ),
          options,
        ),
        hasNativeModelOption,
      ),
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const grokMeta =
      this.core.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.core.mergeMeta(
      this.core.meta(options),
      await this.parts.stores.agySessionArgsMeta(sessionId),
      grokMeta,
    )
    // The replay shows its sub-agents again, below.
    this.parts.subagents.subagents?.forget(sessionId)
    this.parts.subagents.agySwarm?.forget(sessionId)
    this.parts.subagents.clearLoadedSubagentsOf(sessionId)
    if (this.core.agy && options.afterCleanIdleRelease === true) {
      this.parts.replies.agyCleanResumes.add(sessionId)
      this.parts.replies.agySuppressedMessages.delete(sessionId)
    }
    const sendLoad = () =>
      this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.load, {
          sessionId,
          cwd,
          ...this.extraDirectories(options),
          mcpServers: mcpServers(options.mcpServers),
          ...(meta ? { _meta: meta } : {}),
        }),
      )
    let response: Awaited<ReturnType<typeof sendLoad>>
    let modelFallback: SessionSetup['modelFallback']
    try {
      response = await sendLoad()
    } catch (error) {
      this.parts.replies.clearAgyCleanResume(sessionId)
      const missingModel = this.core.omp ? parseOmpModelRestoreError(error) : null
      if (!missingModel) throw error
      const recovered = await this.parts.omp.recoverOmpModelRestore(
        'load',
        sessionId,
        cwd,
        options,
        missingModel,
        sendLoad,
      )
      if (!recovered) throw error
      if (recovered.detached) return recovered.setup
      response = recovered.response
      modelFallback = recovered.modelFallback
    } finally {
      this.parts.replies.finishAgySuggestion(sessionId, this.core.targets.get(sessionId), 'replay')
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(sessionId, options)
    this.openedAgy(sessionId, cwd, options)
    this.parts.metrics.agyMetrics?.onExistingSession(sessionId)
    await this.parts.subagents.agySwarm?.refresh(sessionId)
    await this.parts.subagents.subagents?.replay(sessionId)
    if (this.parts.subagents.agySwarm?.snapshotOf(sessionId)) {
      await this.parts.subagents.agySwarm.refresh(sessionId)
    }
    const hasNativeModelOption = (response.configOptions ?? []).some(
      (option) => option.category === 'model',
    )
    const ensuredConfig = await this.parts.agyModels.ensureAgyModelForSession(
      sessionId,
      this.parts.config.config(response.configOptions, response.modes, response._meta),
      { applyRemote: options.hidden !== 'options' && options.hidden !== 'limits' },
    )
    const openedConfig = this.parts.access.opened(sessionId, cwd, options, ensuredConfig)
    return {
      config: await this.parts.config.openedHermes(
        sessionId,
        await this.parts.config.openedGemini(
          sessionId,
          await this.parts.omp.openedOmp(
            sessionId,
            cwd,
            await this.parts.grok.openedGrok(sessionId, openedConfig, options),
            options,
          ),
          options,
        ),
        hasNativeModelOption,
      ),
      ...(modelFallback ? { modelFallback } : {}),
    }
  }

  /**
   * 在独立临时子进程中单条回放已结束的历史子代理（不附带父会话路由标记、不递归回放子孙），
   * 避免为了查看历史记录而把老子代理灌入父会话常驻的 agy 进程。
   */
  async loadStandaloneSubagent(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const meta = this.core.mergeMeta(
      this.core.meta(options),
      await this.parts.stores.agySessionArgsMeta(sessionId),
    )
    let response
    try {
      response = await this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.load, {
          sessionId,
          cwd,
          ...this.extraDirectories(options),
          mcpServers: mcpServers(options.mcpServers),
          ...(meta ? { _meta: meta } : {}),
        }),
      )
    } finally {
      this.parts.replies.finishAgySuggestion(sessionId, this.core.targets.get(sessionId), 'replay')
    }
    const hasNativeModelOption = (response.configOptions ?? []).some(
      (option) => option.category === 'model',
    )
    return {
      config: await this.parts.config.openedHermes(
        sessionId,
        this.parts.config.config(response.configOptions, response.modes, response._meta),
        hasNativeModelOption,
      ),
    }
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const grokMeta =
      this.core.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.core.mergeMeta(
      this.core.meta(options),
      await this.parts.stores.agySessionArgsMeta(sessionId),
      grokMeta,
    )
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...meta, [SESSION_FLAG_META]: true } : meta
      return this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.resume, {
          sessionId,
          cwd,
          ...this.extraDirectories(options),
          mcpServers: mcpServers(options.mcpServers),
          ...(sent ? { _meta: sent } : {}),
        }),
      )
    }
    let full = this.parts.access.fullAccess && options.fullAccess === true && !options.hidden
    if (this.core.agy && options.afterCleanIdleRelease === true) {
      this.parts.replies.agyCleanResumes.add(sessionId)
      this.parts.replies.agySuppressedMessages.delete(sessionId)
    }
    let response: Awaited<ReturnType<typeof open>>
    let modelFallback: SessionSetup['modelFallback']
    try {
      response = await open(full)
    } catch (error) {
      if (!full) {
        this.parts.replies.clearAgyCleanResume(sessionId)
        const missingModel = this.core.omp ? parseOmpModelRestoreError(error) : null
        if (!missingModel) throw error
        const recovered = await this.parts.omp.recoverOmpModelRestore(
          'resume',
          sessionId,
          cwd,
          options,
          missingModel,
          () => open(false),
        )
        if (!recovered) throw error
        if (recovered.detached) return recovered.setup
        response = recovered.response
        modelFallback = recovered.modelFallback
      } else {
        // 带完全访问参数恢复失败时回退为普通恢复，由后续模式切换逻辑再处理。
        this.deps.hooks.log(
          'warn',
          `agy did not resume with full access: ${(error as Error).message}`,
        )
        full = false
        try {
          response = await open(false)
        } catch (fallbackError) {
          this.parts.replies.clearAgyCleanResume(sessionId)
          const missingModel = this.core.omp ? parseOmpModelRestoreError(fallbackError) : null
          if (!missingModel) throw fallbackError
          const recovered = await this.parts.omp.recoverOmpModelRestore(
            'resume',
            sessionId,
            cwd,
            options,
            missingModel,
            () => open(false),
          )
          if (!recovered) throw fallbackError
          if (recovered.detached) return recovered.setup
          response = recovered.response
          modelFallback = recovered.modelFallback
        }
      }
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(sessionId, options)
    this.openedAgy(sessionId, cwd, options)
    this.parts.metrics.agyMetrics?.onExistingSession(sessionId)
    // Its process started again, without the sub-agents it ran.
    this.parts.subagents.clearLoadedSubagentsOf(sessionId)
    await this.parts.subagents.subagents?.reconcileRestarted(sessionId)
    void this.parts.subagents.agySwarm?.refresh(sessionId)
    const previousAccess = this.core.agy ? this.parts.access.agyAccess.get(sessionId) : undefined
    const hasNativeModelOption = (response.configOptions ?? []).some(
      (option) => option.category === 'model',
    )
    const resumedConfig = this.parts.config.config(
      response.configOptions,
      response.modes,
      response._meta,
    )
    const preserved = previousAccess
      ? mergePreservedConfig(
          previousAccess.rawMode !== null
            ? withModeValue(previousAccess.config, previousAccess.rawMode)
            : previousAccess.config,
          resumedConfig,
        )
      : resumedConfig
    const ensuredConfig = await this.parts.agyModels.ensureAgyModelForSession(
      sessionId,
      preserved,
      {
        applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
        preferredModel: previousAccess ? agyModelOptionOf(previousAccess.config)?.value : undefined,
      },
    )
    const openedConfig = this.parts.access.opened(sessionId, cwd, options, ensuredConfig, full)
    return {
      config: await this.parts.config.openedHermes(
        sessionId,
        await this.parts.config.openedGemini(
          sessionId,
          await this.parts.omp.openedOmp(
            sessionId,
            cwd,
            await this.parts.grok.openedGrok(sessionId, openedConfig, options),
            options,
          ),
          options,
        ),
        hasNativeModelOption,
      ),
      ...(modelFallback ? { modelFallback } : {}),
    }
  }

  /** Records the cwd and MCP servers for each agy session and discovers disk skills for tagging. */
  private openedAgy(sessionId: string, cwd: string, options: SessionOptions): void {
    if (!this.core.agy) return
    this.agyOpened.set(sessionId, { cwd, options })
    const cached = this.agySkillNames.get(cwd)
    if (cached) {
      this.agySkillNames.delete(cwd)
      this.agySkillNames.set(cwd, cached)
      return
    }
    const home = this.deps.hooks.home ?? os.homedir()
    void scanAgySkillsOnDisk(cwd, home)
      .then((entries) => {
        const names = new Set(entries.map((entry) => entry.name))
        this.agySkillNames.delete(cwd)
        this.agySkillNames.set(cwd, names)
        while (this.agySkillNames.size > 64) {
          this.agySkillNames.delete(this.agySkillNames.keys().next().value!)
        }
        if (names.size === 0 || this.core.isClosed) return
        for (const [id, raw] of this.agyRawCommands) {
          if (this.agyOpened.get(this.parts.subagents.agyRootOf(id))?.cwd !== cwd) continue
          const target = this.core.targets.get(id)
          if (!target) continue
          target.apply({
            patches: [{ op: 'session.update', changes: { commands: mapCommands(raw, names) } }],
            effects: [],
          })
        }
      })
      .catch(() => {})
  }

  /** 构造 Antigravity 旧版 CLI 不支持原生 `session/fork` 的降级提示错误。 */
  private agyForkUnsupportedError(): AgentRequestError {
    const agent = this.deps.hooks.name ?? t('agent.theAgent')
    const message = this.core.version
      ? t('session.cannotForkAgyVersion', {
          agent,
          version: this.core.version,
          minVersion: AGY_FORK_MIN_VERSION,
        })
      : t('session.cannotForkAgyUpgrade', {
          agent,
          minVersion: AGY_FORK_MIN_VERSION,
        })
    return new AgentRequestError('agent_error', message)
  }

  /**
   * `session/fork`, from ACP's unstable schema: a new session that starts from this one, up to
   * `point` for an agent with `forkAtMessage`.
   */
  async forkSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const agyStoreMeta = this.core.agy
      ? await this.parts.stores.agySessionArgsMeta(sessionId, true)
      : undefined
    const agyStoreDir = this.core.agy
      ? (this.parts.stores.agyAppDataDirs.get(sessionId) ?? null)
      : null
    if (this.core.agy && options.hidden) {
      if (!this.parts.hidden.hiddenSessions) {
        throw new SideQuestionUnsupported('Antigravity hidden sessions require agy 1.5.19 or later')
      }
      if (agyStoreDir !== null && agyStoreDir !== DEFAULT_AGY_APP_DATA_DIR) {
        // 非默认 app_data_dir（如 IDE 导入会话）不在 `agy conversations clean` 清理范围内，
        // 交由上层退回默认目录的隐藏会话摘要副本，避免在 IDE 历史中留下痕迹。
        throw new SideQuestionUnsupported(
          'Antigravity hidden forks are only cleaned in the default antigravity-cli store',
        )
      }
    }
    const grokMeta =
      this.core.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.core.mergeMeta(this.core.meta(options), agyStoreMeta, grokMeta)
    const forkMeta = point ? { ...meta, ...forkPointMeta(point) } : meta
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...(forkMeta ?? {}), [SESSION_FLAG_META]: true } : forkMeta
      return this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.fork, {
          sessionId,
          cwd,
          ...this.extraDirectories(options),
          mcpServers: mcpServers(options.mcpServers),
          ...(sent ? { _meta: sent } : {}),
        }),
      )
    }
    let full = this.parts.access.fullAccess && options.fullAccess === true && !options.hidden
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full)
    } catch (error) {
      if (this.core.agy && isAgyForkUnsupportedError(error)) {
        throw this.agyForkUnsupportedError()
      }
      if (this.core.agy && point && isAgyForkInvalidPointError(error)) {
        throw error
      }
      if (!full) throw error
      // 带完全访问参数分支失败时回退为普通分支，由后续模式恢复流程接手处理。
      this.deps.hooks.log('warn', `agy did not fork with full access: ${(error as Error).message}`)
      full = false
      try {
        response = await open(false)
      } catch (retryError) {
        if (this.core.agy && isAgyForkUnsupportedError(retryError)) {
          throw this.agyForkUnsupportedError()
        }
        throw retryError
      }
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(response.sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(response.sessionId, options)
    if (options.hidden) this.parts.hidden.hiddenCwds.set(response.sessionId, cwd)
    if (this.core.agy) {
      if (options.hidden) {
        this.parts.hidden.agyHidden.add(response.sessionId)
        this.parts.hidden.agyDirtyHidden.add(response.sessionId)
      } else {
        if (agyStoreDir !== null)
          this.parts.stores.agyAppDataDirs.set(response.sessionId, agyStoreDir)
        this.openedAgy(response.sessionId, cwd, options)
        this.parts.metrics.agyMetrics?.onExistingSession(response.sessionId)
      }
    }
    const sourceModel = this.core.agy
      ? agyModelOptionOf(this.parts.agyModels.agyKnownConfig(sessionId))?.value
      : undefined
    const hasNativeModelOption = (response.configOptions ?? []).some(
      (option) => option.category === 'model',
    )
    let baseConfig = await this.parts.agyModels.ensureAgyModelForSession(
      response.sessionId,
      this.parts.config.config(response.configOptions, response.modes, response._meta),
      {
        applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
        preferredModel: sourceModel,
      },
    )
    if (this.core.agy && !options.hidden && currentMode(baseConfig) === null) {
      // 若上游 `session/fork` 省略了 mode 选项，沿用源会话的 mode 结构（默认回落到 default），
      // 确保分支会话仍能组装完整的托管审批模式菜单。
      const sourceMode = this.parts.access.agyAccess
        .get(sessionId)
        ?.config.find((option) => option.id === MODE_OPTION && option.type === 'select')
      if (sourceMode) {
        baseConfig = [...baseConfig, { ...sourceMode, value: HELD_MODE, pending: undefined }]
      }
    }
    const forkedConfig =
      this.core.agy && !options.hidden
        ? this.parts.access.opened(response.sessionId, cwd, options, baseConfig, full)
        : baseConfig
    return {
      sessionId: response.sessionId,
      config: await this.parts.config.openedHermes(
        response.sessionId,
        await this.parts.config.openedGemini(
          response.sessionId,
          await this.parts.omp.openedOmp(
            response.sessionId,
            cwd,
            await this.parts.grok.openedGrok(response.sessionId, forkedConfig, options),
            options,
          ),
          options,
        ),
        hasNativeModelOption,
      ),
    }
  }

  /**
   * Rewinds an Antigravity session before `point` by resetting to an empty session on the first
   * prompt or calling native turn-level `session/fork` anchored at the previous assistant reply.
   */
  async rewindAgySession(
    sessionId: string,
    cwd: string,
    point: RewindPoint,
  ): Promise<RewoundSession> {
    if (point.isFirst) return { sessionId: '' }
    const target = point.previousForkPoint
    if (!target) throw new RewindPointMissingError(t('rewind.noPoint'))
    let forked: OpenedSession
    try {
      forked = await this.forkSession(sessionId, cwd, {}, target)
    } catch (error) {
      if (isAgyForkInvalidPointError(error)) {
        throw new RewindPointMissingError(t('rewind.noPoint'))
      }
      throw error
    }
    const forkedAppDataDir = this.parts.stores.agyAppDataDirs.get(forked.sessionId)
    if (this.canCloseSession) {
      await this.closeSession(forked.sessionId, { waitExit: true }).catch(() => {})
    } else {
      this.forgetSession(forked.sessionId)
    }
    if (forkedAppDataDir !== undefined) {
      this.parts.stores.agyListedAppDataDirs.set(forked.sessionId, forkedAppDataDir)
    }
    return { sessionId: forked.sessionId }
  }

  async closeSession(sessionId: string, options?: { waitExit?: boolean }): Promise<void> {
    try {
      await this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.close, {
          sessionId,
          ...(options?.waitExit ? { _meta: { [WAIT_EXIT_META]: true } } : {}),
        }),
      )
    } finally {
      this.forgetSession(sessionId)
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.delete, { sessionId }),
      )
    } finally {
      this.forgetSession(sessionId)
    }
  }

  private forgetSession(sessionId: string): void {
    this.parts.updates.pending.delete(sessionId)
    this.parts.hidden.hiddenCwds.delete(sessionId)
    this.core.prompting.delete(sessionId)
    this.parts.hidden.unprompted.delete(sessionId)
    this.parts.subagents.muted.delete(sessionId)
    this.parts.permissions.autoAllowed.delete(sessionId)
    this.parts.access.agyAccess.delete(sessionId)
    this.parts.agyModels.agySessionConfigs.delete(sessionId)
    this.parts.agyModels.agyPoisonedSessions.delete(sessionId)
    this.parts.grok.grokAccess.delete(sessionId)
    this.parts.omp.ompAccess.delete(sessionId)
    this.parts.config.legacyModelSessions.delete(sessionId)
    this.parts.config.sessionModelConfigs.delete(sessionId)
    this.parts.plans.agyPlans.delete(sessionId)
    this.parts.plans.agyBuildModes.delete(sessionId)
    this.parts.context.agyWindows.delete(sessionId)
    this.parts.context.codebuddyContext.delete(sessionId)
    this.parts.config.configQueues.delete(sessionId)
    this.parts.config.cancelPromptConfigWaiters(sessionId)
    this.parts.turns.cancelTraces.delete(sessionId)
    this.parts.stores.agyAppDataDirs.delete(sessionId)
    this.parts.hidden.agyHidden.delete(sessionId)
    this.parts.hidden.agyDirtyHidden.delete(sessionId)
    this.parts.permissions.agySessionGrants.delete(sessionId)
    this.parts.commands.agyCommands.get(sessionId)?.dispose()
    this.parts.commands.agyCommands.delete(sessionId)
    this.parts.commands.sessionProcesses.delete(sessionId)
    if (this.parts.usage.agyUsageGuest && this.parts.usage.agyUsageGuest.pid !== null) {
      const stillAlive = [...this.parts.commands.sessionProcesses.values()].some(
        (proc) => proc.pid === this.parts.usage.agyUsageGuest?.pid,
      )
      if (!stillAlive) this.parts.usage.agyUsageGuest = null
    }
    this.parts.usage.agyPromptUsageCapture.delete(sessionId)
    this.parts.commands.agyBoundProbed.delete(sessionId)
    this.agyOpened.delete(sessionId)
    this.agyRawCommands.delete(sessionId)
    this.parts.replies.agySuppressedMessages.delete(sessionId)
    this.parts.subagents.clearLoadedSubagentsOf(sessionId)
    this.parts.subagents.subagentParents.delete(sessionId)
    this.parts.subagents.subagents?.forget(sessionId)
    this.parts.subagents.agySwarm?.forget(sessionId)
    this.parts.metrics.agyMetrics?.forget(sessionId)
    this.parts.metrics.acpMetrics?.forget(sessionId)
    this.parts.waits.agyWait?.forget(sessionId)
    this.parts.waits.ompWait?.forget(sessionId)
    this.parts.replies.agySuggestions.delete(sessionId)
    this.parts.replies.agyTurnNotice.delete(sessionId)
    this.parts.replies.agyPendingCompact.delete(sessionId)
    this.parts.replies.agyNotFoundRetry.get(sessionId)?.close()
    this.parts.replies.agyNotFoundRetry.delete(sessionId)
    this.parts.replies.clearAgyCleanResume(sessionId)
    this.parts.turns.chunkUsage.delete(sessionId)
    this.parts.turns.gooseCalls.delete(sessionId)
  }
}
