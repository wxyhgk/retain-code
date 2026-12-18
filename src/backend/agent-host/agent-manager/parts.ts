// The parts the agent manager is made of, each owning the state of one topic. A part names the
// others it uses in its constructor and reaches what they all share through `AgentCore`.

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
  const parts = {} as AgentParts
  const core = new AgentCore(deps)
  const built: AgentParts = {
    accountRefresh: new AccountRefresh(deps, core, parts),
    accounts: new AgentAccounts(deps, core, parts),
    adapters: new AdapterInstalls(deps, core, parts),
    antigravity: new AntigravityAccounts(deps, core, parts),
    apiKeys: new ApiKeys(deps, core, parts),
    autoUpdates: new AutoUpdates(deps, core, parts),
    cursor: new CursorReads(deps, core, parts),
    detection: new AgentDetection(deps, core, parts),
    externalConfig: new ExternalConfig(deps, core, parts),
    grok: new GrokAccounts(deps, parts),
    harnessSettings: new HarnessSettings(deps, core, parts),
    idle: new AgentIdle(deps, core, parts),
    installs: new AgentInstalls(deps, core, parts),
    launch: new AgentLaunch(deps, core, parts),
    limitReads: new LimitReads(deps, core, parts),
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
  return { core, parts }
}
