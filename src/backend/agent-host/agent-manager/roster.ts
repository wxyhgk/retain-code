// The agents the user has and what each runs with: the added agents, the list the windows show,
// an agent's folders, configuration and capabilities, and what is restored from disk.

import os from 'node:os'
import path from 'node:path'
import type { AgentDetails, AgentStatus, McpStatus } from '@shared/agent-host'
import { type AddedAgent, type HostSettings, piPermissionModesEnabled } from '@shared/settings'
import { type AgentId, type ConfigOption, type HarnessId, harnessOf } from '@shared/thread'
import { type Env, getEnv } from '../../../common/node/find-command'
import { canShareHome, sharedHomeSource } from '../../../common/node/shared-agent-home'
import { readInstallFiles } from '../install/adapter-install'
import { configLocations, mcpLocation, readAgentDetails } from '../agent-config/agent-details'
import type { ExitInfo } from '../system/agent-process'
import {
  binaryProgramOf,
  carriesAgents,
  type CommandWords,
  displayCommand,
  userProgramFound,
  type AgentDefinition,
} from '../catalog'
import { pruneStaleCodexSpendLimits } from '../codex/account'
import { planWindow } from '../session-updates'
import type { AgentsFile } from '../storage'
import type { ToolListing } from '../turns/tool-gateway'
import type { AgentManagerDeps, AgentRuntime, RunningConfig } from './deps'
import { Slot, rememberedJson } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { Harness } from './slot'
import { pruneFabricatedAntigravityLimits } from '../vendor-usage/antigravity'
import { restoreLimitsOwner } from './limits-owner'

export class AgentRoster {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'adaptersDir'
      | 'diagnostics'
      | 'env'
      | 'homeDir'
      | 'nodeRuntime'
      | 'platform'
      | 'removed'
      | 'sessionRouterPath'
      | 'settings'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'configWatch'
      | 'detection'
      | 'installs'
      | 'launch'
      | 'limits'
      | 'processes'
      | 'status'
      | 'usageLimits'
      | 'versions'
    >,
  ) {}

  /**
   * 同步新增智能体槽位（创建新槽位、移除已删槽位），并同步默认智能体的自定义展示名。
   * 返回被移除的智能体 id，由宿主关闭其关联会话。
   */
  syncAgents(
    added: readonly AddedAgent[],
    agents: HostSettings['agents'] = this.deps.settings().agents,
  ): AgentId[] {
    const removed: AgentId[] = []
    for (const slot of [...this.core.slots.values()]) {
      if (!slot.added) {
        slot.customName = agents[slot.def.id]?.name ?? null
        continue
      }
      const now = added.find((agent) => agent.id === slot.id)
      if (now) {
        slot.added = now
        continue
      }
      this.core.slots.delete(slot.id)
      removed.push(slot.id)
    }
    for (const agent of added) {
      if (this.core.slots.has(agent.id)) continue
      const h = this.core.harnesses.get(harnessOf(agent.id))
      // An agent of a harness this build does not have stays in the settings, unlisted.
      if (!h || !carriesAgents(h.def)) continue
      const slot = new Slot(agent.id, h, agent)
      if (h.detection) {
        slot.state = h.detection.state
        slot.detail = h.detection.state === 'available' ? null : h.detection.detail
      }
      this.core.slots.set(agent.id, slot)
    }
    return removed
  }

  pluginAgents(): AgentId[] {
    return [...this.core.slots.values()].flatMap(({ id, def }) => (def.plugin ? [id] : []))
  }

  /** Whether an agent of a plugin is there and starts as `def` says. */
  startsAs(agentId: AgentId, def: AgentDefinition): boolean {
    const now = this.core.slots.get(agentId)?.def
    const start = ({ launch, launchEnv }: AgentDefinition) => JSON.stringify([launch, launchEnv])
    return now !== undefined && start(now) === start(def)
  }

  /**
   * Adds an agent a plugin brings, at once, or gives the one there its new name and icon; what it
   * answers with waits until its program was looked for, which takes the user's environment.
   */
  async addPluginAgent(agentId: AgentId, def: AgentDefinition): Promise<AgentStatus> {
    const there = this.core.slots.get(agentId)
    if (there) {
      const renamed = JSON.stringify(there.def) !== JSON.stringify(def)
      there.h.def = def
      if (renamed) this.parts.status.emit(there)
    } else {
      const h = new Harness(def, agentId)
      this.core.harnesses.set(agentId, h)
      this.core.slots.set(agentId, new Slot(agentId, h, null))
    }
    // Before the first detection it is looked for with the others; after, on its own.
    if (this.parts.detection.detected) {
      await this.parts.detection.detected
      const { h } = this.core.slot(agentId)
      if (!h.detection) await (h.detecting ?? this.parts.detection.detect(h))
    }
    return this.parts.status.status(agentId)
  }

  /** Stops an agent a plugin brought and takes it off the list. */
  async removePluginAgent(agentId: AgentId): Promise<void> {
    const slot = this.core.slots.get(agentId)
    if (!slot?.def.plugin) return
    await slot.h.detecting?.catch(() => {})
    if (this.core.slots.get(agentId) !== slot) return
    this.core.slots.delete(agentId)
    this.core.harnesses.delete(agentId)
    await this.parts.processes.stopProcess(slot)
    this.deps.removed?.(agentId)
    void this.parts.installs.pluginTrees?.stopped(agentId)
  }

  mcpServersByName(agentId: AgentId): boolean {
    return this.core.slots.get(agentId)?.def.mcpServersByName ?? false
  }

  toolGateway(agentId: AgentId): boolean {
    return this.core.slots.get(agentId)?.def.toolGateway ?? false
  }

  /** How Kettu's server lists its tools to the agent, by how its harness declares MCP tools. */
  toolListing(agentId: AgentId): ToolListing {
    const def = this.core.slots.get(agentId)?.def
    if (def?.toolGateway) return 'core'
    return def?.defersMcpTools ? 'all' : 'named'
  }

  async list(): Promise<AgentStatus[]> {
    await this.parts.detection.detectAll()
    // Re-evaluate configured third-party gateway accounts from local config files so edits to
    // Claude settings.json or Codex config.toml clear stale sign-in state on reconnect or list.
    const configuredChecks: Promise<unknown>[] = []
    for (const slot of this.core.slots.values()) {
      if (
        !this.core.has(slot.id) ||
        this.core.isDisabled(slot.id) ||
        slot.h.detection?.state !== 'available'
      ) {
        continue
      }
      if (
        slot.def.id === 'claude-code' &&
        (slot.signIn === 'required' ||
          slot.account === null ||
          slot.account.kind === 'none' ||
          (slot.account.kind === 'account' &&
            !slot.claudeTokenIdentityAuthoritative &&
            (slot.account.email !== null || slot.account.tier !== undefined)))
      ) {
        configuredChecks.push(this.parts.accounts.syncClaudeConfiguredAccount(slot))
      } else if (
        slot.def.id === 'codex' &&
        (!slot.runtime ||
          slot.signIn === 'required' ||
          slot.signIn === 'unknown' ||
          slot.account === null ||
          slot.account.kind === 'none')
      ) {
        configuredChecks.push(this.parts.accounts.syncCodexConfiguredAccount(slot))
      }
    }
    if (configuredChecks.length > 0) await Promise.all(configuredChecks)
    void this.parts.configWatch.refreshStaleConfigOptions()
    return this.parts.status.statuses()
  }

  /**
   * The harnesses whose user program the last detection found, in catalog order; call after
   * `detectAll`.
   */
  userPrograms(): HarnessId[] {
    return [...this.core.harnesses.values()]
      .filter((h) => !!h.detection && userProgramFound(h.def, h.detection, this.deps.adaptersDir))
      .map((h) => h.def.id)
  }

  runtime(agentId: AgentId): AgentRuntime | null {
    const slot = this.core.slots.get(agentId)
    return slot && this.core.has(agentId) && !this.core.isDisabled(agentId) && !slot.stopping
      ? slot.runtime
      : null
  }

  /**
   * 标记指定 Agent 当前运行实例及历史能力缓存不支持省略 `cwd` 的跨目录会话列表，
   * 并广播最新状态与持久化缓存，避免导入弹窗反复触发上游参数错误。
   */
  markListAllSessionsUnsupported(agentId: AgentId): void {
    const slot = this.core.slots.get(agentId)
    if (!slot) return
    let changed = false
    if (slot.runtime && slot.runtime.init.capabilities.listAllSessions !== false) {
      slot.runtime.init.capabilities.listAllSessions = false
      changed = true
    }
    if (slot.init && slot.init.capabilities.listAllSessions !== false) {
      slot.init.capabilities.listAllSessions = false
      changed = true
    }
    if (slot.initRecord && slot.initRecord.capabilities.listAllSessions !== false) {
      slot.initRecord = {
        ...slot.initRecord,
        capabilities: { ...slot.initRecord.capabilities, listAllSessions: false },
      }
      changed = true
    }
    if (changed) this.parts.status.emit(slot)
  }

  restoreConfig(
    agentId: AgentId,
    config: readonly ConfigOption[],
    legacy?: unknown,
  ): ConfigOption[] {
    // Removed added agents no longer have their own slot; fall back to the harness slot so
    // stored threads remain readable without throwing Unknown agent.
    const slot = this.core.slots.get(agentId) ?? this.core.slots.get(harnessOf(agentId))
    if (!slot) return [...config]
    const restored = this.parts.launch.driver(slot).restoreConfig?.(config, legacy, agentId) ?? [
      ...config,
    ]
    if (slot.def.id === 'pi' && !piPermissionModesEnabled(this.deps.settings())) {
      const origin =
        typeof legacy === 'object' && legacy !== null && 'origin' in legacy
          ? (legacy as { origin?: unknown }).origin
          : undefined
      const enforced = origin === 'routine' || origin === 'task' || origin === 'bot_work'
      if (!enforced) return restored.filter((option) => option.category !== 'mode')
    }
    return restored
  }

  /** Where the agent reads its configuration and which CLI its adapter runs, for its page. */
  async details(agentId: AgentId): Promise<AgentDetails> {
    const slot = this.core.slot(agentId)
    await this.parts.detection.detectAll()
    const { launch, id: harnessId } = slot.def
    const adapter = slot.h.detection?.state === 'available' ? slot.h.detection.adapter : null
    // The install in use, as for diagnostics: the one a start picks, or the fallback until then.
    const inUse = adapter?.current?.dir ?? adapter?.fallback?.dir
    return readAgentDetails(harnessId, {
      getEnv: (name) => this.deps.env.get(name, agentId),
      chosen: this.core.chosenFolder(slot),
      home: os.homedir(),
      platform: this.deps.platform,
      adapterDir:
        launch.kind === 'package'
          ? (inUse ??
            (adapter ? path.join(this.deps.adaptersDir, harnessId, adapter.version) : null))
          : null,
      log: (level, message) => this.deps.diagnostics.log(level, message),
    })
  }

  mcpDiscoveryAgents(): { id: AgentId; harness: HarnessId; folder: string | null }[] {
    return [...this.core.slots.values()]
      .filter((slot) => this.core.has(slot.id))
      .map((slot) => ({
        id: slot.id,
        harness: slot.def.id,
        folder: this.core.chosenFolder(slot),
      }))
  }

  /** The places, one per agent with an `mcpConfig`, where each keeps MCP servers of its own. */
  async mcpPlaces(): Promise<McpStatus['places']> {
    const { platform } = this.deps
    const places: McpStatus['places'] = []
    for (const slot of this.core.slots.values()) {
      const config = slot.def.mcpConfig
      if (!config) continue
      const location = await mcpLocation(
        slot.def.id,
        (name) => this.deps.env.get(name, slot.id),
        os.homedir(),
        platform,
        this.core.chosenFolder(slot),
        (level, message) => this.deps.diagnostics.log(level, message),
      )
      if (!location) continue
      places.push({
        agentId: slot.id,
        path: location.path,
        exists: location.exists,
        env: location.env,
        chosen: location.chosen,
        project: config.project,
        listCommand: config.listCommand ?? null,
      })
    }
    return places
  }

  /** What the agents reported in an earlier run, shown until each reports again. */
  restore(file: AgentsFile): void {
    let pruned = false
    for (const [agentId, entry] of Object.entries(file.agents) as [
      AgentId,
      AgentsFile['agents'][AgentId],
    ][]) {
      const slot = this.core.slots.get(agentId)
      if (!slot || !entry) continue
      slot.account = entry.account
      slot.claudeTokenIdentityAuthoritative = false
      slot.claudeAuthStatusOAuthToken = false
      // Drop persisted limits for harnesses that do not read plan limits, agents whose official
      // source is disabled, and any window an earlier run kept under one of Claude Code's other
      // names.
      const officialDisabled = this.parts.limits.isOfficialDisabled(agentId)
      const keptRaw =
        !officialDisabled && this.parts.usageLimits.hasLimits(agentId)
          ? entry.limits.filter((limit) => planWindow(limit.window) === limit.window)
          : []
      const kept =
        slot.def.id === 'codex'
          ? pruneStaleCodexSpendLimits(keptRaw)
          : slot.def.id === 'antigravity'
            ? pruneFabricatedAntigravityLimits(keptRaw)
            : keptRaw
      if (kept.length !== entry.limits.length) pruned = true
      slot.limits = new Map(kept.map((limit) => [limit.window, limit]))
      if (slot.def.id === 'antigravity' && kept.length > 0) {
        // Carry over the latest persisted reading timestamp so app restarts honor the cooldown.
        slot.limitsReadAt = Math.max(0, ...kept.map((limit) => limit.observedAt))
      }
      const keptBalances =
        !officialDisabled && this.parts.usageLimits.hasLimits(agentId) ? (entry.balances ?? []) : []
      if (keptBalances.length !== (entry.balances?.length ?? 0)) pruned = true
      slot.balances = keptBalances
      this.parts.limits.resetCodexCreditsTracking(slot)
      slot.initRecord = entry.init ?? null
      slot.apiKey = entry.apiKey === true
      slot.answeredSignIn = entry.signIn ?? null
      if (this.parts.usageLimits.sharesAntigravitySignIn(slot)) {
        slot.agyAcceptedEmail = entry.acceptedEmail ?? entry.account?.email ?? null
      }
      restoreLimitsOwner(slot, entry.limitsOwner)
      if (slot.limits.size !== kept.length) pruned = true
      slot.remembered = rememberedJson(slot, officialDisabled)
      if (slot.def.id === 'antigravity') this.parts.usageLimits.decideSignIn(slot)
      this.parts.status.emit(slot)
    }
    if (pruned) this.parts.status.remember()
  }

  /**
   * The resolved executable for a binary harness: the active launch's program when running, else
   * detection's resolved CLI or spec executable, falling back to the display command.
   */
  binaryProgram(slot: Slot): string {
    const running = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
    if (running && slot.def.launch.kind === 'binary') {
      return running.program ?? running.command
    }
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const resolved = binaryProgramOf(slot.def, detection)
      if (resolved) return resolved
    }
    return slot.h.binaryProgram ?? this.display(slot).command
  }

  display(slot: Slot): CommandWords {
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const spec = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
      const shown = spec ?? detection.spec
      if (shown) return shown.display
    }
    const override = this.deps.settings().agents[slot.def.id]?.binaryPath ?? null
    return displayCommand(
      slot.def,
      this.deps.nodeRuntime,
      override,
      this.deps.adaptersDir,
      this.deps.sessionRouterPath ?? null,
      this.parts.versions.versionChoice(slot.h)?.wanted ?? null,
    )
  }

  /** The launch's words with the flag that gives the process the agent's own folder, if any. */
  folderArgs(slot: Slot): string[] {
    const home = this.core.ownHome(slot)
    const flag = slot.def.configFlag
    if (!home || !flag) return []
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    return [flag.flag, paths.join(home, flag.under)]
  }

  /** Whether Kettu's MCP server is on for this agent, from the settings. */
  kettuOn(agentId: AgentId): boolean {
    return !this.deps.settings().mcp.kettu.off.includes(agentId)
  }

  /** The configuration folder `env` gives the agent; null for an agent whose folder is fixed. */
  configIn(slot: Slot, env: Env): RunningConfig | null {
    if (!carriesAgents(slot.def)) return null
    const { platform } = this.deps
    const chosen = this.core.chosenFolder(slot)
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
      chosen,
    )
    const folder = locations.find((location) => location.id === 'folder')?.candidates[0]
    return folder === undefined ? null : { folder, chosen }
  }

  running(slot: Slot): boolean {
    return slot.state === 'ready' || slot.state === 'starting'
  }

  /** The configuration folder of the agent's running process; null while none runs. */
  runningConfig(agentId: AgentId): RunningConfig | null {
    const slot = this.core.slots.get(agentId)
    return slot && this.running(slot) ? slot.launchConfig : null
  }

  /**
   * Whether two agents of one harness keep their sessions in one place, so a session either made
   * resumes under the other: the default agent at the harness's own folder, and added agents that
   * share it.
   */
  sharesHistory(a: AgentId, b: AgentId): boolean {
    if (a === b) return false
    const harness = harnessOf(a)
    if (harness !== harnessOf(b) || !canShareHome(harness)) return false
    const shares = (agentId: AgentId): boolean => {
      const slot = this.core.slots.get(agentId)
      if (!slot) return false
      if (slot.added) return slot.added.sharedConfig === true
      if (this.core.chosenFolder(slot) !== null) return false
      const folder = this.environmentConfig(agentId)
      const own = sharedHomeSource(harness, os.homedir(), this.deps.platform)
      return folder === null || path.resolve(folder) === path.resolve(own)
    }
    return shares(a) && shares(b)
  }

  /** The configuration folder the environment gives the harness, without an agent's own. */
  environmentConfig(agentId: AgentId): string | null {
    const slot = this.core.slots.get(agentId)
    if (!slot?.def.configVariable) return null
    const { platform } = this.deps
    const env = this.deps.env.agentEnv()
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
    )
    return locations.find((location) => location.id === 'folder')?.candidates[0] ?? null
  }

  /** The files of the adapter version in use, for diagnostics. */
  async adapterFiles(agentId: AgentId): Promise<{ installed: unknown; lock: unknown } | null> {
    const detection = this.core.slots.get(agentId)?.h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    if (!adapter) return null
    const dir = adapter.current?.dir ?? adapter.fallback?.dir
    return dir ? readInstallFiles(dir) : null
  }

  /** The raw capabilities of each agent's last `initialize`, for diagnostics. */
  rawCapabilities(agentId: AgentId): unknown {
    return this.core.slots.get(agentId)?.init?.raw ?? null
  }

  ids(): AgentId[] {
    return [...this.core.slots.keys()].filter((id) => this.core.has(id))
  }

  /**
   * The user's own program of the agent's harness and the agent's environment, for the harness's
   * own commands such as Claude Code's `plugin`; null when detection found no program.
   */
  async harnessProgram(agentId: AgentId): Promise<{ program: string; env: Env } | null> {
    const slot = this.core.registeredSlot(agentId)
    await this.parts.detection.detectAll()
    const program = this.parts.versions.userProgram(slot.h)
    return program ? { program: program.path, env: this.deps.env.agentEnv(agentId) } : null
  }

  /** The agent's own configuration folder, as the agent resolves it; null when it has none. */
  configFolder(agentId: AgentId): string | null {
    const slot = this.core.slots.get(agentId)
    if (!slot) return null
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(agentId)
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      this.deps.homeDir ?? os.homedir(),
      platform,
      this.core.chosenFolder(slot),
    )
    return locations.find((location) => location.id === 'folder')?.candidates[0] ?? null
  }

  /** Recent exit status and stderr from this agent's current or just-ended run. */
  exitContext(agentId: AgentId): { info: ExitInfo | null; stderr: string } {
    const slot = this.core.slots.get(agentId)
    if (!slot) return { info: null, stderr: '' }
    const stderr = slot.runStderr.toString()
    if (slot.lastExit) return { info: slot.lastExit.info, stderr }
    const child =
      slot.lastChildExit && Date.now() - slot.lastChildExit.at < 10_000 ? slot.lastChildExit : null
    return { info: child?.info ?? null, stderr }
  }
}
