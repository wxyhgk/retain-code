// Agent supervision: detection, lazy start, one process per agent, idle stop, crash counting,
// sign-in state and the AgentStatus every port sees. A harness's detection, installs and updates
// are shared by its agents: its default agent and those added with folders of their own. The work
// is done by the parts in `agent-manager/`, one for each topic; this is what the rest of the host
// sees of them.

import type {
  AgentDetails,
  AgentInstallMethod,
  AgentProviderAction,
  AgentStatus,
  AgyFolderProbe,
  AutoCompactChange,
  AutoCompactSettings,
  ClaudeSettingChange,
  ClaudeSettings,
  CodebuddySettings,
  CodebuddySiteChange,
  InstallOffer,
  McpStatus,
  PlanLimit,
  ResetSpendCode,
  OptionsRefresh,
} from '@shared/agent-host'
import type { AgentProcess } from '@shared/host-control'
import type { HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, HarnessId } from '@shared/thread'
import type { Env } from '../../common/node/find-command'
import type {
  AgentManagerDeps,
  AgentRuntime,
  AgentSessionHooks,
  CachedAgentUsageSnapshot,
  RunningConfig,
} from './agent-manager/deps'
import type { ExitInfo } from './system/agent-process'
import type { ApiKeyInput } from './agent-config/api-key'
import type { ListedModel } from './claude/user-settings'
import type { CodexRequest } from './codex/rpc'
import type { OpenCodeSessions } from './model-requests/opencode'
import type {
  AgentsFile,
  AgentUpdatesFile,
  HarnessManifestFile,
  RegistryListingFile,
} from './storage'
import type { ToolListing } from './turns/tool-gateway'
import type { AgentCore } from './agent-manager/core'
import { createAgentParts, type AgentParts } from './agent-manager/parts'
import { QUIT_REASON } from './system/process-tree'
import type { AgentDefinition } from './catalog'

export {
  type AgentLauncher,
  type AgentManagerDeps,
  type AgentRuntime,
  type AgentSessionHooks,
  type AgentTimings,
  type CachedAgentUsageSnapshot,
  processLauncher,
} from './agent-manager/deps'
export { agentError } from './agent-manager/errors'

/** Each method is explained where a part implements it. */
export class AgentManager {
  private readonly core: AgentCore
  private readonly parts: AgentParts
  readonly refusedLightModels: AgentParts['refusedLightModels']

  constructor(deps: AgentManagerDeps) {
    const { core, parts } = createAgentParts(deps)
    this.core = core
    this.parts = parts
    this.refusedLightModels = this.parts.refusedLightModels
    this.parts.roster.syncAgents(deps.settings().addedAgents, deps.settings().agents)
  }

  get hooks(): AgentSessionHooks {
    return this.core.hooks
  }

  set hooks(hooks: AgentSessionHooks) {
    this.core.hooks = hooks
  }

  has(agentId: AgentId): boolean {
    return this.core.has(agentId)
  }

  isDisabled(agentId: AgentId): boolean {
    return this.core.isDisabled(agentId)
  }

  assertEnabled(agentId: AgentId): void {
    this.core.assertEnabled(agentId)
  }

  name(agentId: AgentId): string {
    return this.core.name(agentId)
  }

  mcpServersByName(agentId: AgentId): boolean {
    return this.parts.roster.mcpServersByName(agentId)
  }

  toolGateway(agentId: AgentId): boolean {
    return this.parts.roster.toolGateway(agentId)
  }

  toolListing(agentId: AgentId): ToolListing {
    return this.parts.roster.toolListing(agentId)
  }

  detectAll(): Promise<void> {
    return this.parts.detection.detectAll()
  }

  list(): Promise<AgentStatus[]> {
    return this.parts.roster.list()
  }

  userPrograms(): HarnessId[] {
    return this.parts.roster.userPrograms()
  }

  check(agentId?: AgentId): Promise<AgentStatus[]> {
    return this.parts.detection.check(agentId)
  }

  reloadEnvironment(): Promise<AgentStatus[]> {
    return this.parts.detection.reloadEnvironment()
  }

  redetect(): Promise<AgentStatus[]> {
    return this.parts.detection.redetect()
  }

  settingsChanged(previous: HostSettings, next: HostSettings): Promise<AgentId[]> {
    return this.parts.detection.settingsChanged(previous, next)
  }

  runtime(agentId: AgentId): AgentRuntime | null {
    return this.parts.roster.runtime(agentId)
  }

  markListAllSessionsUnsupported(agentId: AgentId): void {
    this.parts.roster.markListAllSessionsUnsupported(agentId)
  }

  ensureReady(agentId: AgentId): Promise<AgentRuntime> {
    return this.parts.launch.ensureReady(agentId)
  }

  restoreConfig(
    agentId: AgentId,
    config: readonly ConfigOption[],
    legacy?: unknown,
  ): ConfigOption[] {
    return this.parts.roster.restoreConfig(agentId, config, legacy)
  }

  uninstall(
    agentId: AgentId,
    removeProgram?: boolean,
  ): Promise<{ command: string | null; error: string | null }> {
    return this.parts.installs.uninstall(agentId, removeProgram)
  }

  reinstall(agentId: AgentId): Promise<void> {
    return this.parts.installs.reinstall(agentId)
  }

  restoreUpdates(file: AgentUpdatesFile): void {
    this.parts.updateChecks.restoreUpdates(file)
  }

  restoreRegistry(file: RegistryListingFile): void {
    this.parts.versions.restoreRegistry(file)
  }

  restoreManifest(file: HarnessManifestFile): void {
    this.parts.versions.restoreManifest(file)
  }

  scheduleUpdateChecks(): void {
    this.parts.updateChecks.scheduleUpdateChecks()
  }

  scheduleRegistryReads(delayMs?: number): void {
    this.parts.versions.scheduleRegistryReads(delayMs)
  }

  removeAntigravityUsageServer(): Promise<void> {
    return this.parts.antigravity.removeAntigravityUsageServer()
  }

  startLimitReads(): void {
    this.parts.limits.startLimitReads()
  }

  checkUpdates(): Promise<AgentStatus[]> {
    return this.parts.updateChecks.checkUpdates()
  }

  update(agentId: AgentId): Promise<void> {
    return this.parts.updates.update(agentId)
  }

  updateCli(agentId: AgentId): Promise<void> {
    return this.parts.updates.updateCli(agentId)
  }

  skipUpdate(agentId: AgentId): Promise<void> {
    return this.parts.updates.skipUpdate(agentId)
  }

  unskipUpdate(agentId: AgentId): Promise<void> {
    return this.parts.updates.unskipUpdate(agentId)
  }

  install(agentId: AgentId, method?: AgentInstallMethod['id']): Promise<void> {
    return this.parts.installs.install(agentId, method)
  }

  installOffer(agentId: AgentId): Promise<InstallOffer> {
    return this.parts.installs.installOffer(agentId)
  }

  cancelTask(agentId: AgentId): Promise<void> {
    return this.parts.tasks.cancelTask(agentId)
  }

  retry(agentId: AgentId): Promise<void> {
    return this.parts.launch.retry(agentId)
  }

  sessionsChanged(agentId: AgentId): void {
    this.parts.idle.sessionsChanged(agentId)
  }

  sessionActivityChanged(agentId: AgentId): void {
    this.parts.idle.sessionActivityChanged(agentId)
  }

  recycleUnhealthy(agentId: AgentId, reason?: string): Promise<void> {
    return this.parts.idle.recycleUnhealthy(agentId, reason)
  }

  stop(agentId: AgentId): Promise<void> {
    return this.parts.processes.stop(agentId)
  }

  /**
   * Stops every agent in parallel, with the documented sequence, and every task and check, for a
   * quit. After `quitStopMs` it kills what still runs instead, so that the host still writes its
   * state before main kills it; what that misses stays in the process record for the next host.
   */
  async stopAll(): Promise<void> {
    this.core.stopped = true
    for (const slot of this.core.slots.values()) slot.launchAbort?.abort(QUIT_REASON)
    this.parts.antigravity.shutdown()
    const checking = this.parts.updateChecks.shutdown()
    this.parts.versions.shutdown()
    this.parts.limits.shutdown()
    this.parts.externalConfig.shutdown()
    this.parts.limitReads.shutdown()
    const tasks = this.parts.tasks.shutdown()
    const updates = this.parts.autoUpdates.shutdown()
    await this.parts.processes.stopAll([checking, ...updates, ...tasks])
  }

  terminalConfigChanged(agentId: AgentId, cleared?: boolean): Promise<void> {
    return this.parts.accounts.terminalConfigChanged(agentId, cleared)
  }

  limitsOf(agentId: AgentId): PlanLimit[] {
    return this.parts.limits.limitsOf(agentId)
  }

  setLimit(agentId: AgentId, limit: PlanLimit): void {
    this.parts.limits.setLimit(agentId, limit)
  }

  allowLimits(agentId: AgentId): void {
    this.parts.limits.allowLimits(agentId)
  }

  setExtraUsage(agentId: AgentId, inUse: boolean): void {
    this.parts.limits.setExtraUsage(agentId, inUse)
  }

  whileOpening<T>(agentId: AgentId, start: Promise<T>): Promise<T> {
    return this.parts.options.whileOpening(agentId, start)
  }

  refreshLimits(
    agentId: AgentId,
    options?: { force?: boolean; probePlan?: boolean; skipCooldown?: boolean },
  ): Promise<void> {
    return this.parts.limits.refreshLimits(agentId, options)
  }

  hasLimits(agentId: AgentId): boolean {
    return this.parts.limits.hasLimits(agentId)
  }

  hasContext(agentId: AgentId): boolean {
    return this.parts.limits.hasContext(agentId)
  }

  spendReset(
    agentId: AgentId,
    creditId: string,
    requestId: string,
  ): Promise<{ code: ResetSpendCode }> {
    return this.parts.limitReads.spendReset(agentId, creditId, requestId)
  }

  readOptions(agentId: AgentId, folder?: string): Promise<void> {
    return this.parts.options.readOptions(agentId, folder)
  }

  readConfig(agentId: AgentId, folder: string): Promise<ConfigOption[] | null> {
    return this.parts.options.readConfig(agentId, folder)
  }

  readFirstOptions(agentId: AgentId, force = false): Promise<void> {
    return this.parts.options.readFirstOptions(agentId, force)
  }

  hasStaleConfigOptions(agentId: AgentId, folder?: string): Promise<boolean> {
    return this.parts.options.hasStaleConfigOptions(agentId, folder)
  }

  refreshStaleConfigOptions(): Promise<void> {
    return this.parts.options.refreshStaleConfigOptions()
  }

  syncExternalConfig(agentId: AgentId, folder?: string): Promise<boolean> {
    return this.parts.externalConfig.syncExternalConfig(agentId, folder)
  }

  noteOptionsObserved(agentId: AgentId, folder?: string): Promise<void> {
    return this.parts.options.noteOptionsObserved(agentId, folder)
  }

  startOpenCodeConfigWatch(): void {
    this.parts.externalConfig.startOpenCodeConfigWatch()
  }

  details(agentId: AgentId): Promise<AgentDetails> {
    return this.parts.roster.details(agentId)
  }

  mcpDiscoveryAgents(): { id: AgentId; harness: HarnessId; folder: string | null }[] {
    return this.parts.roster.mcpDiscoveryAgents()
  }

  mcpPlaces(): Promise<McpStatus['places']> {
    return this.parts.roster.mcpPlaces()
  }

  restore(file: AgentsFile): void {
    this.parts.roster.restore(file)
  }

  refreshAccount(
    agentId: AgentId,
    options?: { force?: boolean; afterSignIn?: boolean },
  ): Promise<void> {
    return this.parts.accountRefresh.refreshAccount(agentId, options)
  }

  openCode(agentId: AgentId): OpenCodeSessions | null {
    return this.parts.providers.openCode(agentId)
  }

  providerAction(input: AgentProviderAction): Promise<void> {
    return this.parts.providers.providerAction(input)
  }

  authRequired(agentId: AgentId, options?: { credentialExpired?: boolean; error?: unknown }): void {
    this.parts.signIn.authRequired(agentId, options)
  }

  signedIn(agentId: AgentId, options?: { verified?: boolean }): void {
    this.parts.signIn.signedIn(agentId, options)
  }

  authenticate(
    agentId: AgentId,
    methodId: string,
    client: { device: boolean; openLink(url: string): void },
  ): Promise<void> {
    return this.parts.signIn.authenticate(agentId, methodId, client)
  }

  cancelSignIn(agentId: AgentId): void {
    this.parts.signIn.cancelSignIn(agentId)
  }

  logout(agentId: AgentId): Promise<void> {
    return this.parts.signIn.logout(agentId)
  }

  clearCredentials(agentId: AgentId): Promise<void> {
    return this.parts.signIn.clearCredentials(agentId)
  }

  startAntigravityLogin(agentId: AgentId): Promise<{ url: string }> {
    return this.parts.antigravity.startAntigravityLogin(agentId)
  }

  finishAntigravityLogin(agentId: AgentId, code: string): Promise<{ email: string | null }> {
    return this.parts.antigravity.finishAntigravityLogin(agentId, code)
  }

  cancelAntigravityLogin(agentId: AgentId): void {
    this.parts.antigravity.cancelAntigravityLogin(agentId)
  }

  probeAntigravityFolder(folder: string): Promise<AgyFolderProbe> {
    return this.parts.antigravity.probeAntigravityFolder(folder)
  }

  clearLegacyApiKeyFlag(agentId: AgentId): void {
    this.parts.apiKeys.clearLegacyApiKeyFlag(agentId)
  }

  setApiKey(agentId: AgentId, input: ApiKeyInput): Promise<void> {
    return this.parts.apiKeys.setApiKey(agentId, input)
  }

  clearApiKey(agentId: AgentId): Promise<void> {
    return this.parts.apiKeys.clearApiKey(agentId)
  }

  readApiKey(agentId: AgentId): Promise<string | null> {
    return this.parts.apiKeys.readApiKey(agentId)
  }

  agentEnvChanged(agentId: AgentId): Promise<void> {
    return this.parts.apiKeys.agentEnvChanged(agentId)
  }

  offersFullAccess(agentId: AgentId): boolean {
    return this.parts.harnessSettings.offersFullAccess(agentId)
  }

  defaultMode(agentId: AgentId, cwd: string | null): Promise<string | null> {
    return this.parts.harnessSettings.defaultMode(agentId, cwd)
  }

  claudeSettings(agentId: AgentId, listed: readonly ListedModel[]): Promise<ClaudeSettings> {
    return this.parts.harnessSettings.claudeSettings(agentId, listed)
  }

  setClaudeSetting(agentId: AgentId, change: ClaudeSettingChange): Promise<void> {
    return this.parts.harnessSettings.setClaudeSetting(agentId, change)
  }

  autoCompact(
    agentId: AgentId,
    config: readonly ConfigOption[] | undefined,
    codex: () => Promise<CodexRequest>,
  ): Promise<AutoCompactSettings> {
    return this.parts.harnessSettings.autoCompact(agentId, config, codex)
  }

  setAutoCompact(
    agentId: AgentId,
    change: AutoCompactChange,
    codex: () => Promise<CodexRequest>,
  ): Promise<void> {
    return this.parts.harnessSettings.setAutoCompact(agentId, change, codex)
  }

  codebuddySettings(agentId: AgentId): Promise<CodebuddySettings> {
    return this.parts.harnessSettings.codebuddySettings(agentId)
  }

  setCodebuddySite(agentId: AgentId, change: CodebuddySiteChange): Promise<void> {
    return this.parts.harnessSettings.setCodebuddySite(agentId, change)
  }

  runningConfig(agentId: AgentId): RunningConfig | null {
    return this.parts.roster.runningConfig(agentId)
  }

  sharesHistory(a: AgentId, b: AgentId): boolean {
    return this.parts.roster.sharesHistory(a, b)
  }

  /** The folder an agent's own configuration is in, when Kettu sets one for it. */
  chosenFolder(agentId: AgentId): string | null {
    const slot = this.core.slots.get(agentId)
    return slot ? this.core.chosenFolder(slot) : null
  }

  environmentConfig(agentId: AgentId): string | null {
    return this.parts.roster.environmentConfig(agentId)
  }

  status(agentId: AgentId): AgentStatus {
    return this.parts.status.status(agentId)
  }

  statuses(): AgentStatus[] {
    return this.parts.status.statuses()
  }

  cachedUsageLimits(agentId?: AgentId): CachedAgentUsageSnapshot[] {
    return this.parts.limits.cachedUsageLimits(agentId)
  }

  adapterFiles(agentId: AgentId): Promise<{ installed: unknown; lock: unknown } | null> {
    return this.parts.roster.adapterFiles(agentId)
  }

  rawCapabilities(agentId: AgentId): unknown {
    return this.parts.roster.rawCapabilities(agentId)
  }

  ids(): AgentId[] {
    return this.parts.roster.ids()
  }

  harnessProgram(agentId: AgentId): Promise<{ program: string; env: Env } | null> {
    return this.parts.roster.harnessProgram(agentId)
  }

  configFolder(agentId: AgentId): string | null {
    return this.parts.roster.configFolder(agentId)
  }

  exitContext(agentId: AgentId): { info: ExitInfo | null; stderr: string } {
    return this.parts.roster.exitContext(agentId)
  }

  processes(): AgentProcess[] {
    return this.parts.processes.processes()
  }

  openCodeSkillsChanged(): Promise<void> {
    return this.parts.apiKeys.openCodeSkillsChanged()
  }

  noteCodexLimitRejected(agentId: AgentId, now = Date.now()): void {
    this.parts.limits.noteCodexLimitRejected(agentId, now)
  }

  noteCodexTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    this.parts.limits.noteCodexTurnSucceeded(agentId, details)
  }

  officialDisabledChanged(agentId: AgentId, disabled: boolean): void {
    this.parts.limits.officialDisabledChanged(agentId, disabled)
  }

  refreshProviderStates(agentId?: AgentId): void {
    this.parts.limits.refreshProviderStates(agentId)
  }

  onProxyRecovered(info: { scope: 'global' | 'agent'; affectedAgents: AgentId[] }): void {
    this.parts.providers.onProxyRecovered(info)
  }

  checkProxyUnreachable(agentId: AgentId, error?: unknown): Promise<boolean> {
    return this.parts.providers.checkProxyUnreachable(agentId, error)
  }

  noteNetworkError(agentId: AgentId, error: unknown): void {
    this.parts.providers.noteNetworkError(agentId, error)
  }

  isProxyUnreachable(agentId: AgentId): boolean {
    return this.parts.providers.isProxyUnreachable(agentId)
  }

  refreshOptions(agentId: AgentId): Promise<OptionsRefresh> {
    return this.parts.options.refreshOptions(agentId)
  }

  checkSharedAccount(agentId: AgentId, accept?: string): Promise<string | null> {
    return this.parts.limitReads.checkSharedAccount(agentId, accept)
  }

  noteCursorLimitRejected(agentId: AgentId, now = Date.now()): void {
    this.parts.limits.noteCursorLimitRejected(agentId, now)
  }

  noteCursorTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    this.parts.limits.noteCursorTurnSucceeded(agentId, details)
  }

  probeUnresponsive(agentId: AgentId, reason: string): Promise<boolean> {
    return this.parts.idle.probeUnresponsive(agentId, reason)
  }

  removePluginAgent(agentId: AgentId): Promise<void> {
    return this.parts.roster.removePluginAgent(agentId)
  }

  addPluginAgent(agentId: AgentId, def: AgentDefinition): Promise<AgentStatus> {
    return this.parts.roster.addPluginAgent(agentId, def)
  }

  startsAs(agentId: AgentId, def: AgentDefinition): boolean {
    return this.parts.roster.startsAs(agentId, def)
  }

  pluginAgents(): AgentId[] {
    return this.parts.roster.pluginAgents()
  }
}
