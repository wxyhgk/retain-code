// The parts the agent manager is made of, each owning the state of one topic. A part names the
// others it uses in its constructor and reaches what they all share through `AgentCore`.

import { ScriptRegions } from './script-install'
import { RefusedLightModels } from '../light-refusals'
import { UsageLimits } from './usage-limits'
import { ConfigWatch } from './config-watch'
import { AccountRefresh } from './account-refresh'
import { AgentAccounts } from './accounts'
import { AdapterInstalls } from './adapter-installs'
import { AntigravityAccounts } from './antigravity'
import { ApiKeys } from './api-keys'
import { AutoUpdates } from './auto-updates'
import { AgentCore } from './core'
import { CursorReads } from './cursor'
import type { AgentManagerDeps } from './deps'
import { AgentDetection } from './detection'
import { ExternalConfig } from './external-config'
import { GrokAccounts } from './grok'
import { HarnessSettings } from './harness-settings'
import { AgentIdle } from './idle'
import { AgentInstalls } from './installs'
import { AgentLaunch } from './launch'
import { LimitReads } from './limit-reads'
import { AgentLimits } from './limits'
import { AgentOptions } from './options'
import { AgentProcesses } from './processes'
import { AgentProviders } from './providers'
import { AgentRoster } from './roster'
import { AgentSignIn } from './sign-in'
import { AgentStatuses } from './status'
import { AgentTasks } from './tasks'
import { UpdateChecks } from './update-checks'
import { AgentUpdates } from './updates'
import { AgentVersions } from './versions'

export interface AgentParts {
  readonly scriptRegions: ScriptRegions
  readonly refusedLightModels: RefusedLightModels
  readonly usageLimits: UsageLimits
  readonly configWatch: ConfigWatch
  readonly accountRefresh: AccountRefresh
  readonly accounts: AgentAccounts
  readonly adapters: AdapterInstalls
  readonly antigravity: AntigravityAccounts
  readonly apiKeys: ApiKeys
  readonly autoUpdates: AutoUpdates
  readonly cursor: CursorReads
  readonly detection: AgentDetection
  readonly externalConfig: ExternalConfig
  readonly grok: GrokAccounts
  readonly harnessSettings: HarnessSettings
  readonly idle: AgentIdle
  readonly installs: AgentInstalls
  readonly launch: AgentLaunch
  readonly limitReads: LimitReads
  readonly limits: AgentLimits
  readonly options: AgentOptions
  readonly processes: AgentProcesses
  readonly providers: AgentProviders
  readonly roster: AgentRoster
  readonly signIn: AgentSignIn
  readonly status: AgentStatuses
  readonly tasks: AgentTasks
  readonly updateChecks: UpdateChecks
  readonly updates: AgentUpdates
  readonly versions: AgentVersions
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createAgentParts(deps: AgentManagerDeps): { core: AgentCore; parts: AgentParts } {
  const parts = {} as { -readonly [K in keyof AgentParts]: AgentParts[K] }
  const core = new AgentCore(deps)
  const built: Omit<
    AgentParts,
    'scriptRegions' | 'refusedLightModels' | 'usageLimits' | 'configWatch'
  > = {
    accountRefresh: new AccountRefresh(deps, core, parts),
    accounts: new AgentAccounts(deps, core, parts),
    adapters: new AdapterInstalls(deps, core, parts),
    antigravity: new AntigravityAccounts(deps, core, parts),
    apiKeys: new ApiKeys(deps, core, parts),
    autoUpdates: new AutoUpdates(deps, core, parts),
    cursor: new CursorReads(),
    detection: new AgentDetection(deps, core, parts),
    externalConfig: new ExternalConfig(core, parts),
    grok: new GrokAccounts(),
    harnessSettings: new HarnessSettings(deps, core, parts),
    idle: new AgentIdle(deps, core, parts),
    installs: new AgentInstalls(deps, core, parts),
    launch: new AgentLaunch(deps, core, parts),
    limitReads: new LimitReads(core, parts),
    limits: new AgentLimits(deps, core, parts),
    options: new AgentOptions(deps, core, parts),
    processes: new AgentProcesses(deps, core, parts),
    providers: new AgentProviders(deps, core, parts),
    roster: new AgentRoster(deps, core, parts),
    signIn: new AgentSignIn(deps, core, parts),
    status: new AgentStatuses(deps, core, parts),
    tasks: new AgentTasks(deps, core, parts),
    updateChecks: new UpdateChecks(deps, core, parts),
    updates: new AgentUpdates(deps, core, parts),
    versions: new AgentVersions(deps, core, parts),
  }
  Object.assign(parts, built)
  // Upstream's own parts take some of what they use as they are built, so they follow, in order.
  parts.scriptRegions = new ScriptRegions()
  parts.refusedLightModels = new RefusedLightModels()
  parts.usageLimits = new UsageLimits({
    deps: deps,
    network: () => parts.installs.network,
    slots: core.slots,
    timings: core.timings,
    deferredLimitsHomes: parts.antigravity.deferredLimitsHomes,
    stopped: () => core.stopped,
    hooks: () => core.hooks,
    has: (agentId) => core.has(agentId),
    registeredSlot: (agentId) => core.registeredSlot(agentId),
    isDisabled: (agentId) => core.isDisabled(agentId),
    slot: (agentId) => core.slot(agentId),
    detectAll: () => parts.detection.detectAll(),
    ensureReady: (agentId) => parts.launch.ensureReady(agentId),
    programVersion: (h, spec) => parts.launch.programVersion(h, spec),
    startEnv: (slot) => parts.launch.startEnv(slot),
    driver: (slot) => parts.launch.driver(slot),
    sessionsChanged: (agentId) => parts.idle.sessionsChanged(agentId),
    stopProcess: (slot) => parts.processes.stopProcess(slot),
    setAccount: (slot, account, options) => parts.accounts.setAccount(slot, account, options),
    syncClaudeConfiguredAccount: (slot) => parts.accounts.syncClaudeConfiguredAccount(slot),
    syncCodexConfiguredAccount: (slot, options) =>
      parts.accounts.syncCodexConfiguredAccount(slot, options),
    readClaudeAuthStatus: (slot, options) => parts.accounts.readClaudeAuthStatus(slot, options),
    isOfficialDisabled: (agentId) => parts.limits.isOfficialDisabled(agentId),
    resetCodexCreditsTracking: (slot) => parts.limits.resetCodexCreditsTracking(slot),
    syncCodexExhaustionReset: (slot) => parts.limits.syncCodexExhaustionReset(slot),
    resetCursorExtraUsage: (slot) => parts.limits.resetCursorExtraUsage(slot),
    afterOpenings: (slot) => parts.options.afterOpenings(slot),
    scheduleOptionsRefresh: (slot) => parts.options.scheduleOptionsRefresh(slot),
    readOptions: (agentId, folder) => parts.options.readOptions(agentId, folder),
    readInHiddenSession: (...args) => parts.options.readInHiddenSession(...args),
    openCodeHome: (env) => parts.configWatch.openCodeHome(env),
    openCodeEnv: (slot) => parts.configWatch.openCodeEnv(slot),
    refreshProviders: (slot, force) => parts.providers.refreshProviders(slot, force),
    refreshBalance: (slot, force) => parts.providers.refreshBalance(slot, force),
    isProxyUnreachable: (agentId) => parts.providers.isProxyUnreachable(agentId),
    noteNetworkError: (agentId, error) => parts.providers.noteNetworkError(agentId, error),
    checkProxyUnreachable: (agentId, error) =>
      parts.providers.checkProxyUnreachable(agentId, error),
    guardAuthFlip: (slot, apply, options) => parts.providers.guardAuthFlip(slot, apply, options),
    authRequired: (agentId, options) => parts.signIn.authRequired(agentId, options),
    signedIn: (agentId, options) => parts.signIn.signedIn(agentId, options),
    binaryProgram: (slot) => parts.roster.binaryProgram(slot),
    display: (slot) => parts.roster.display(slot),
    chosenFolder: (slot) => core.chosenFolder(slot),
    ownHome: (slot) => core.ownHome(slot),
    configFolder: (agentId) => parts.roster.configFolder(agentId),
    emit: (slot) => parts.status.emit(slot),
  })
  parts.configWatch = new ConfigWatch({
    deps: deps,
    slots: core.slots,
    timings: core.timings,
    stopped: () => core.stopped,
    hooks: () => core.hooks,
    usageLimits: parts.usageLimits,
    has: (agentId) => core.has(agentId),
    isDisabled: (agentId) => core.isDisabled(agentId),
    detectAll: () => parts.detection.detectAll(),
    ensureReady: (agentId) => parts.launch.ensureReady(agentId),
    startEnv: (slot) => parts.launch.startEnv(slot),
    sessionsChanged: (agentId) => parts.idle.sessionsChanged(agentId),
    stopProcess: (slot) => parts.processes.stopProcess(slot),
    isOfficialDisabled: (agentId) => parts.limits.isOfficialDisabled(agentId),
    readOptions: (agentId, folder) => parts.options.readOptions(agentId, folder),
    readFirstOptions: (agentId, force) => parts.options.readFirstOptions(agentId, force),
    detect: (h) => parts.detection.detect(h),
    usesGenericOptionsFreshness: (slot) => parts.options.usesGenericOptionsFreshness(slot),
    refreshProviders: (slot, force) => parts.providers.refreshProviders(slot, force),
    chosenFolder: (slot) => core.chosenFolder(slot),
    readZCodeSignIn: (slot) => parts.apiKeys.readZCodeSignIn(slot),
    emit: (slot) => parts.status.emit(slot),
  })
  return { core, parts }
}
