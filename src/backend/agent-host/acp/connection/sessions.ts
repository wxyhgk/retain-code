// Opening and closing sessions: new, loaded, resumed and forked ones, with the folder and servers
// each agy session was opened with, and what is forgotten when one closes.

import { AUTH_REQUIRED } from './core'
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
  ForkSubagentUnsupportedError,
  RewindUnsupportedError,
} from '../../connection'
import { t } from '../../i18n'
import { parseOmpModelRestoreError } from '../../omp/session-restore'
import { HELD_MODE, mergePreservedConfig, SESSION_FLAG_META } from '../agy-access'
import { WAIT_EXIT_META } from '../agy-clean'
import { scanAgySkillsOnDisk, agySkillCommandNames } from '../agy-context'
import {
  AGY_FORK_MIN_VERSION,
  isAgyForkInvalidPointError,
  isAgyForkUnsupportedError,
  isAgyForkSubagentUnsupportedError,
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
import { agyStore, agyStoreFile, agyStoreFileInGeminiDir } from '../agy-subagents'
import { harnessOf } from '@shared/agents'
import { devecoSignedOut } from '../deveco'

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

/** Cache lifetime for disk-scanned agy skill names before re-scanning for newly installed plugins. */
const AGY_SKILL_SCAN_TTL_MS = 30_000

/** Upper bound for awaiting a local agy disk skill scan before falling back to async re-tagging. */
const AGY_SKILL_AWAIT_MS = 2_000

function sameStringSet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean {
  if (!a || a.size !== b.size) return false
  for (const item of b) {
    if (!a.has(item)) return false
  }
  return true
}

export class AcpSessions {
  canCloseSession = false
  /** agy takes a system prompt addition for a new session, once `initialize` has answered. */
  appendsSystemPrompt = false
  /** Agent advertises `sessionCapabilities.additionalDirectories`, once `initialize` has answered. */
  supportsAdditionalDirectories = false
  /** Where each agy session was opened and with which servers, which its sub-agents load with. */
  readonly agyOpened = new Map<string, { cwd: string; options: SessionOptions }>()

  /** Working directory recorded before session/load or session/resume so mid-resume commands tag immediately. */
  readonly agySkillCwds = new Map<string, string>()
  /** Skill names discovered on disk for each agy working directory, to tag skills as stackable. */
  readonly agySkillNames = new Map<string, { names: ReadonlySet<string>; scannedAt: number }>()

  /** In-flight disk skill scans per agy working directory, to avoid duplicate concurrent scans. */
  readonly agySkillScans = new Map<string, Promise<ReadonlySet<string> | undefined>>()
  /** Latest raw commands received per agy session, re-mapped once disk skill scan finishes. */
  readonly agyRawCommands = new Map<
    string,
    { commands: readonly AvailableCommand[]; skills: ReadonlySet<string> | undefined }
  >()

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
    this.parts.config.refuseDriverProvider(options)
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
      return this.core.withCursorWorkspaceTrust(cwd, options, () =>
        this.core.withCrowMcpDiagnostic(() =>
          this.core.call(() =>
            this.core.connection.agent.request(methods.agent.session.new, {
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    let full =
      this.parts.access.offersFullAccess() && options.fullAccess === true && !options.hidden
    const noPersist = this.parts.access.hidesWithoutPersisting && options.hidden !== undefined
    const skillScan = this.core.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full || noPersist)
    } catch (error) {
      if (!full) throw error
      // Opened without the flag, the session enters full access by a restart as its mode is set.
      this.deps.hooks.log('warn', `agy did not start with full access: ${(error as Error).message}`)
      full = false
      response = await open(false)
    }
    if (
      this.deps.hooks.agentId &&
      harnessOf(this.deps.hooks.agentId) === 'deveco' &&
      devecoSignedOut(response.configOptions)
    ) {
      throw new AgentRequestError('auth_required', t('deveco.auth.required'), AUTH_REQUIRED)
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(response.sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(response.sessionId, options)
    if (options.hidden) {
      this.parts.hidden.openedHidden(response.sessionId, cwd)
      if (this.core.agy) await this.finishAgySkillScan(response.sessionId, cwd, skillScan)
    } else {
      await this.openedAgy(response.sessionId, cwd, options, skillScan)
      this.parts.metrics.onNewSession(response.sessionId)
    }
    const hasNativeModelOption = this.parts.config.hasNativeModelOption(response.configOptions)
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
    const config = await this.parts.config.openedProviderModel(
      response.sessionId,
      await this.parts.config.openedHermes(
        response.sessionId,
        await this.parts.omp.openedOmp(
          response.sessionId,
          cwd,
          await this.parts.grok.openedGrok(response.sessionId, openedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.parts.config.noteCodebuddyUnsyncedModel(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.parts.config.refuseDriverProvider(options)
    const grokMeta =
      this.core.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.core.mergeMeta(
      this.core.meta(options),
      await this.parts.stores.agySessionArgsMeta(sessionId),
      grokMeta,
    )
    // The replay shows its sub-agents again, below; drop stale background commands from any prior run.
    this.parts.commands.clearSessionCommands(sessionId)
    this.parts.subagents.resetForLoad(sessionId)
    if (this.core.agy && options.afterCleanIdleRelease === true) {
      this.parts.replies.markCleanResume(sessionId)
    }
    const sendLoad = () =>
      this.core.withCursorWorkspaceTrust(cwd, options, () =>
        this.core.withCrowMcpDiagnostic(() =>
          this.core.call(() =>
            this.core.connection.agent.request(methods.agent.session.load, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(meta ? { _meta: meta } : {}),
            }),
          ),
        ),
      )
    const hadSkillCwd = this.agySkillCwds.has(sessionId)
    if (this.core.agy) this.agySkillCwds.set(sessionId, cwd)
    this.parts.permissions.rememberAgyMcpServers(sessionId, options)
    const skillScan = this.core.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof sendLoad>>
    let modelFallback: SessionSetup['modelFallback']
    try {
      response = await sendLoad()
    } catch (error) {
      this.parts.replies.clearAgyCleanResume(sessionId)
      const missingModel = this.core.omp ? parseOmpModelRestoreError(error) : null
      if (!missingModel) {
        if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
        throw error
      }
      const recovered = await this.parts.omp.recoverOmpModelRestore(
        'load',
        sessionId,
        cwd,
        options,
        missingModel,
        sendLoad,
      )
      if (!recovered) {
        if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
        throw error
      }
      if (recovered.detached) return recovered.setup
      response = recovered.response
      modelFallback = recovered.modelFallback
    } finally {
      this.parts.replies.finishAgySuggestion(sessionId, this.core.targets.get(sessionId), 'replay')
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(sessionId, options)
    await this.openedAgy(sessionId, cwd, options, skillScan)
    this.parts.metrics.onExistingSession(sessionId)
    await this.parts.subagents.refreshSwarm(sessionId)
    await this.parts.subagents.replaySubagents(sessionId)
    if (this.parts.subagents.hasSwarmSnapshot(sessionId)) {
      await this.parts.subagents.refreshSwarm(sessionId)
    }
    const hasNativeModelOption = this.parts.config.hasNativeModelOption(response.configOptions)
    const ensuredConfig = await this.parts.agyModels.ensureAgyModelForSession(
      sessionId,
      this.parts.config.config(response.configOptions, response.modes, response._meta),
      { applyRemote: options.hidden !== 'options' && options.hidden !== 'limits' },
    )
    const openedConfig = this.parts.access.opened(sessionId, cwd, options, ensuredConfig)
    const config = await this.parts.config.openedProviderModel(
      sessionId,
      await this.parts.config.openedHermes(
        sessionId,
        await this.parts.omp.openedOmp(
          sessionId,
          cwd,
          await this.parts.grok.openedGrok(sessionId, openedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.parts.config.noteCodebuddyUnsyncedModel(sessionId, config, options)
    return {
      config,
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
    const hasNativeModelOption = this.parts.config.hasNativeModelOption(response.configOptions)
    return {
      config: await this.parts.config.openedHermes(
        sessionId,
        this.parts.config.config(response.configOptions, response.modes, response._meta),
        hasNativeModelOption,
        options,
      ),
    }
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.parts.config.refuseDriverProvider(options)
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
      return this.core.withCursorWorkspaceTrust(cwd, options, () =>
        this.core.withCrowMcpDiagnostic(() =>
          this.core.call(() =>
            this.core.connection.agent.request(methods.agent.session.resume, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    let full =
      this.parts.access.offersFullAccess() && options.fullAccess === true && !options.hidden
    if (this.core.agy && options.afterCleanIdleRelease === true) {
      this.parts.replies.markCleanResume(sessionId)
    }
    const hadSkillCwd = this.agySkillCwds.has(sessionId)
    if (this.core.agy) this.agySkillCwds.set(sessionId, cwd)
    this.parts.permissions.rememberAgyMcpServers(sessionId, options)
    const skillScan = this.core.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof open>>
    let modelFallback: SessionSetup['modelFallback']
    try {
      response = await open(full)
    } catch (error) {
      if (!full) {
        this.parts.replies.clearAgyCleanResume(sessionId)
        const missingModel = this.core.omp ? parseOmpModelRestoreError(error) : null
        if (!missingModel) {
          if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
          throw error
        }
        const recovered = await this.parts.omp.recoverOmpModelRestore(
          'resume',
          sessionId,
          cwd,
          options,
          missingModel,
          () => open(false),
        )
        if (!recovered) {
          if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
          throw error
        }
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
          if (!missingModel) {
            if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
            throw fallbackError
          }
          const recovered = await this.parts.omp.recoverOmpModelRestore(
            'resume',
            sessionId,
            cwd,
            options,
            missingModel,
            () => open(false),
          )
          if (!recovered) {
            if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
            throw fallbackError
          }
          if (recovered.detached) return recovered.setup
          response = recovered.response
          modelFallback = recovered.modelFallback
        }
      }
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(sessionId, options)
    await this.openedAgy(sessionId, cwd, options, skillScan)
    this.parts.metrics.onExistingSession(sessionId)
    // Its process started again, without the sub-agents or background commands it ran.
    this.parts.commands.clearSessionCommands(sessionId)
    this.parts.subagents.clearLoadedSubagentsOf(sessionId)
    await this.parts.subagents.reconcileRestarted(sessionId)
    void this.parts.subagents.refreshSwarm(sessionId)
    const previousAccess = this.core.agy ? this.parts.access.agyAccessOf(sessionId) : undefined
    const hasNativeModelOption = this.parts.config.hasNativeModelOption(response.configOptions)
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
    const config = await this.parts.config.openedProviderModel(
      sessionId,
      await this.parts.config.openedHermes(
        sessionId,
        await this.parts.omp.openedOmp(
          sessionId,
          cwd,
          await this.parts.grok.openedGrok(sessionId, openedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.parts.config.noteCodebuddyUnsyncedModel(sessionId, config, options)
    return {
      config,
      ...(modelFallback ? { modelFallback } : {}),
    }
  }

  /** Records the cwd and MCP servers for each agy session and discovers disk skills for tagging. */
  private async openedAgy(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    skillScan: Promise<ReadonlySet<string> | undefined> | null = null,
  ): Promise<void> {
    if (!this.core.agy) return
    this.agyOpened.set(sessionId, { cwd, options })
    this.agySkillCwds.set(sessionId, cwd)
    await this.finishAgySkillScan(sessionId, cwd, skillScan)
  }

  agySkillCwdOf(sessionId: string): string | undefined {
    let id: string | undefined = sessionId
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const cwd =
        this.agyOpened.get(id)?.cwd ??
        this.parts.hidden.hiddenCwds.get(id) ??
        this.agySkillCwds.get(id)
      if (cwd !== undefined) return cwd
      id = this.parts.subagents.subagentParents.get(id)
    }
    return undefined
  }

  agySkillsForCwd(cwd: string): ReadonlySet<string> | undefined {
    return this.agySkillNames.get(cwd)?.names
  }

  refreshAgySkillsIfStale(cwd: string): void {
    if (!this.core.agy || this.core.isClosed) return
    const cached = this.agySkillNames.get(cwd)
    if (cached && Date.now() - cached.scannedAt < AGY_SKILL_SCAN_TTL_MS) return
    void this.ensureAgySkills(cwd)
  }

  private retagAgyCommands(cwd: string, names: ReadonlySet<string>, onlyRoot?: string): void {
    if (this.core.isClosed) return
    for (const [id, entry] of this.agyRawCommands) {
      if (entry.commands.length === 0) continue
      if (entry.skills === undefined && names.size === 0) continue
      if (sameStringSet(entry.skills, names)) continue
      if (onlyRoot !== undefined && this.parts.subagents.agyRootOf(id) !== onlyRoot) continue
      if (this.agySkillCwdOf(id) !== cwd) continue
      const target = this.core.targets.get(id)
      if (!target) continue
      entry.skills = names
      target.apply({
        patches: [
          {
            op: 'session.update',
            changes: {
              commands: mapCommands(entry.commands, names, this.deps.hooks.stackableCommands),
            },
          },
        ],
        effects: [],
      })
    }
  }

  private ensureAgySkills(cwd: string): Promise<ReadonlySet<string> | undefined> {
    if (!this.core.agy || this.core.isClosed) return Promise.resolve(undefined)
    const cached = this.agySkillNames.get(cwd)
    if (cached && Date.now() - cached.scannedAt < AGY_SKILL_SCAN_TTL_MS) {
      this.agySkillNames.delete(cwd)
      this.agySkillNames.set(cwd, cached)
      return Promise.resolve(cached.names)
    }
    const existing = this.agySkillScans.get(cwd)
    if (existing) return existing
    const home = this.core.agyHomeDir() ?? os.homedir()
    const scan = scanAgySkillsOnDisk(cwd, home, this.deps.hooks.agyGeminiDir)
      .then((entries) => {
        if (this.core.isClosed) return undefined
        const names = agySkillCommandNames(entries)
        this.agySkillNames.delete(cwd)
        this.agySkillNames.set(cwd, { names, scannedAt: Date.now() })
        while (this.agySkillNames.size > 64) {
          this.agySkillNames.delete(this.agySkillNames.keys().next().value!)
        }
        this.retagAgyCommands(cwd, names)
        return names
      })
      .catch(() => this.agySkillNames.get(cwd)?.names)
      .finally(() => {
        if (this.agySkillScans.get(cwd) === scan) this.agySkillScans.delete(cwd)
      })
    this.agySkillScans.set(cwd, scan)
    return scan
  }

  private async finishAgySkillScan(
    sessionId: string,
    cwd: string,
    skillScan: Promise<ReadonlySet<string> | undefined> | null,
  ): Promise<void> {
    if (!this.core.agy || this.core.isClosed) return
    const pending = skillScan ?? this.ensureAgySkills(cwd)
    let timer: ReturnType<typeof setTimeout> | null = null
    const names = await Promise.race([
      pending,
      new Promise<ReadonlySet<string> | undefined>((resolve) => {
        timer = setTimeout(() => resolve(this.agySkillsForCwd(cwd)), AGY_SKILL_AWAIT_MS)
        timer.unref?.()
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    if (names) this.retagAgyCommands(cwd, names, sessionId)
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

  private agyForkSubagentUnsupportedError(error: unknown): ForkSubagentUnsupportedError {
    const agent = this.deps.hooks.name ?? t('agent.theAgent')
    const candidate = error as { code?: unknown; data?: unknown } | null | undefined
    const code = typeof candidate?.code === 'number' ? candidate.code : null
    return new ForkSubagentUnsupportedError(
      t('session.cannotForkAgySubagent', { agent }),
      code,
      candidate?.data,
    )
  }

  private agyRewindSubagentUnsupportedError(error: unknown): RewindUnsupportedError {
    const agent = this.deps.hooks.name ?? t('agent.theAgent')
    const candidate = error as { code?: unknown; data?: unknown } | null | undefined
    const code = typeof candidate?.code === 'number' ? candidate.code : null
    return new RewindUnsupportedError(
      t('rewind.agySubagentUnsupported', { agent }),
      'subagent',
      code,
      candidate?.data,
    )
  }

  async canAgyForkRewind(sessionId: string): Promise<boolean> {
    if (this.parts.subagents.subagents) {
      return !(await this.parts.subagents.subagents.hasStoredChildren(sessionId))
    }
    for (const parentId of this.parts.subagents.subagentParents.values()) {
      if (parentId === sessionId) return false
    }
    const store =
      this.deps.hooks.agyStore ??
      agyStore(
        this.deps.hooks.agyGeminiDir
          ? agyStoreFileInGeminiDir(this.deps.hooks.agyGeminiDir)
          : agyStoreFile(this.deps.hooks.home),
        (parentId) => {
          const dir = this.parts.stores.agyAppDataDirOf(parentId)
          if (!dir) return undefined
          return this.deps.hooks.agyGeminiDir
            ? agyStoreFileInGeminiDir(this.deps.hooks.agyGeminiDir, dir)
            : agyStoreFile(this.deps.hooks.home, dir)
        },
      )
    try {
      const rows = await store([sessionId])
      return rows.length === 0
    } catch {
      return true
    }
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
    this.parts.config.refuseDriverProvider(options)
    const agyStoreMeta = this.core.agy
      ? await this.parts.stores.agySessionArgsMeta(sessionId, true)
      : undefined
    const agyStoreDir = this.core.agy
      ? (this.parts.stores.storedAgyAppDataDir(sessionId) ?? null)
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
      return this.core.withCursorWorkspaceTrust(cwd, options, () =>
        this.core.withCrowMcpDiagnostic(() =>
          this.core.call(() =>
            this.core.connection.agent.request(methods.agent.session.fork, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    let full =
      this.parts.access.offersFullAccess() && options.fullAccess === true && !options.hidden
    const skillScan = this.core.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full)
    } catch (error) {
      if (this.core.agy && isAgyForkSubagentUnsupportedError(error)) {
        if (options.hidden) {
          throw new SideQuestionUnsupported(
            'Antigravity does not support forking conversations that have invoked subagents',
          )
        }
        throw this.agyForkSubagentUnsupportedError(error)
      }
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
        if (this.core.agy && isAgyForkSubagentUnsupportedError(retryError)) {
          if (options.hidden) {
            throw new SideQuestionUnsupported(
              'Antigravity does not support forking conversations that have invoked subagents',
            )
          }
          throw this.agyForkSubagentUnsupportedError(retryError)
        }
        if (this.core.agy && isAgyForkUnsupportedError(retryError)) {
          throw this.agyForkUnsupportedError()
        }
        throw retryError
      }
    }
    this.parts.auth.readPlan(response._meta)
    this.parts.commands.recordSessionProcess(response.sessionId, response._meta)
    this.parts.permissions.allowWithoutAsking(response.sessionId, options)
    if (options.hidden) this.parts.hidden.rememberCwd(response.sessionId, cwd)
    if (this.core.agy) {
      if (options.hidden) {
        this.parts.hidden.forkedAgyHidden(response.sessionId)
        await this.finishAgySkillScan(response.sessionId, cwd, skillScan)
      } else {
        if (agyStoreDir !== null)
          this.parts.stores.rememberAgyAppDataDir(response.sessionId, agyStoreDir)
        await this.openedAgy(response.sessionId, cwd, options, skillScan)
        this.parts.metrics.onExistingSession(response.sessionId)
      }
    }
    const sourceModel = this.core.agy
      ? agyModelOptionOf(this.parts.agyModels.agyKnownConfig(sessionId))?.value
      : undefined
    const hasNativeModelOption = this.parts.config.hasNativeModelOption(response.configOptions)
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
      const sourceMode = this.parts.access
        .agyAccessOf(sessionId)
        ?.config.find((option) => option.id === MODE_OPTION && option.type === 'select')
      if (sourceMode) {
        baseConfig = [...baseConfig, { ...sourceMode, value: HELD_MODE, pending: undefined }]
      }
    }
    const forkedConfig =
      this.core.agy && !options.hidden
        ? this.parts.access.opened(response.sessionId, cwd, options, baseConfig, full)
        : baseConfig
    const config = await this.parts.config.openedProviderModel(
      response.sessionId,
      await this.parts.config.openedHermes(
        response.sessionId,
        await this.parts.omp.openedOmp(
          response.sessionId,
          cwd,
          await this.parts.grok.openedGrok(response.sessionId, forkedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.parts.config.noteCodebuddyUnsyncedModel(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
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
      if (
        error instanceof ForkSubagentUnsupportedError ||
        isAgyForkSubagentUnsupportedError(error)
      ) {
        throw this.agyRewindSubagentUnsupportedError(error)
      }
      if (isAgyForkInvalidPointError(error)) {
        throw new RewindPointMissingError(t('rewind.noPoint'))
      }
      throw error
    }
    const forkedAppDataDir = this.parts.stores.storedAgyAppDataDir(forked.sessionId)
    if (this.canCloseSession) {
      await this.closeSession(forked.sessionId, { waitExit: true }).catch(() => {})
    } else {
      this.forgetSession(forked.sessionId)
    }
    if (forkedAppDataDir !== undefined) {
      this.parts.stores.rememberListedAgyAppDataDir(forked.sessionId, forkedAppDataDir)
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
    this.parts.updates.dropEarly(sessionId)
    this.parts.hidden.forget(sessionId)
    this.core.prompting.delete(sessionId)
    this.parts.permissions.forget(sessionId)
    this.parts.access.forget(sessionId)
    this.parts.agyModels.forget(sessionId)
    this.parts.grok.forget(sessionId)
    this.parts.omp.forget(sessionId)
    this.parts.plans.forget(sessionId)
    this.parts.context.forget(sessionId)
    this.parts.config.forget(sessionId)
    this.parts.stores.forget(sessionId)
    this.parts.commands.forget(sessionId)
    this.parts.usage.forget(sessionId)
    this.agyOpened.delete(sessionId)
    this.dropAgySkills(sessionId)
    this.parts.subagents.forget(sessionId)
    this.parts.metrics.forget(sessionId)
    this.parts.waits.forget(sessionId)
    this.parts.replies.forget(sessionId)
    this.parts.turns.forget(sessionId)
  }

  /** Forgets where agy session `sessionId` reads its skills, and the commands it told of. */
  dropAgySkills(sessionId: string): void {
    this.agySkillCwds.delete(sessionId)
    this.agyRawCommands.delete(sessionId)
  }

  /** Where agy session `sessionId` was opened, and how. */
  agyOpenedOf(sessionId: string): { cwd: string; options: SessionOptions } | undefined {
    return this.agyOpened.get(sessionId)
  }

  isAgyOpened(sessionId: string): boolean {
    return this.agyOpened.has(sessionId)
  }

  /** The skills agy offers in `cwd`, once read. */
  agySkillNamesOf(cwd: string): ReadonlySet<string> | undefined {
    return this.agySkillNames.get(cwd)?.names
  }

  /** Notes what opening a session can ask for, once `initialize` answers. */
  learnCapabilities(capabilities: {
    canCloseSession: boolean
    appendsSystemPrompt: boolean
    supportsAdditionalDirectories: boolean
  }): void {
    this.canCloseSession = capabilities.canCloseSession
    this.appendsSystemPrompt = capabilities.appendsSystemPrompt
    this.supportsAdditionalDirectories = capabilities.supportsAdditionalDirectories
  }
}
