// The parts an ACP connection is made of, each owning the state of one topic. A part names the
// others it uses in its constructor and reaches what they all share through `AcpCore`.

import { AgyAccessModes } from './access'
import { AgyModels } from './agy-models'
import { AcpAuth } from './auth'
import { AcpCommands } from './commands'
import { AcpConfig } from './config'
import { AcpContext } from './context'
import { AcpCore } from './core'
import type { AcpDeps } from './deps'
import { GrokModes } from './grok'
import { AcpHidden } from './hidden'
import { AcpInitialize } from './initialize'
import { AcpTurnMetrics } from './metrics'
import { OmpModes } from './omp'
import { AcpPermissions } from './permissions'
import { AcpPlans } from './plans'
import { AgyReplies } from './replies'
import { AcpSessions } from './sessions'
import { AgyStores } from './stores'
import { AcpSubagents } from './subagents'
import { AcpTurns } from './turns'
import { AcpUpdates } from './updates'
import { AgyLiveUsage } from './usage'
import { AcpWaits } from './waits'
import { AcpWire } from './wire'

export interface AcpParts {
  readonly access: AgyAccessModes
  readonly agyModels: AgyModels
  readonly auth: AcpAuth
  readonly commands: AcpCommands
  readonly config: AcpConfig
  readonly context: AcpContext
  readonly grok: GrokModes
  readonly hidden: AcpHidden
  readonly init: AcpInitialize
  readonly metrics: AcpTurnMetrics
  readonly omp: OmpModes
  readonly permissions: AcpPermissions
  readonly plans: AcpPlans
  readonly replies: AgyReplies
  readonly sessions: AcpSessions
  readonly stores: AgyStores
  readonly subagents: AcpSubagents
  readonly turns: AcpTurns
  readonly updates: AcpUpdates
  readonly usage: AgyLiveUsage
  readonly waits: AcpWaits
  readonly wire: AcpWire
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createAcpParts(deps: AcpDeps): { core: AcpCore; parts: AcpParts } {
  const parts = {} as AcpParts
  const core = new AcpCore(deps, parts)
  const built: AcpParts = {
    access: new AgyAccessModes(deps, core, parts),
    agyModels: new AgyModels(deps, core, parts),
    auth: new AcpAuth(deps, core),
    commands: new AcpCommands(deps, core, parts),
    config: new AcpConfig(deps, core, parts),
    context: new AcpContext(deps, core, parts),
    grok: new GrokModes(core, parts),
    hidden: new AcpHidden(deps, core, parts),
    init: new AcpInitialize(deps, core, parts),
    metrics: new AcpTurnMetrics(deps, core, parts),
    omp: new OmpModes(deps, core, parts),
    permissions: new AcpPermissions(deps, core, parts),
    plans: new AcpPlans(deps, core, parts),
    replies: new AgyReplies(deps, core, parts),
    sessions: new AcpSessions(deps, core, parts),
    stores: new AgyStores(deps, core, parts),
    subagents: new AcpSubagents(deps, core, parts),
    turns: new AcpTurns(deps, core, parts),
    updates: new AcpUpdates(deps, core, parts),
    usage: new AgyLiveUsage(deps, core, parts),
    waits: new AcpWaits(deps, core, parts),
    wire: new AcpWire(deps, core, parts),
  }
  Object.assign(parts, built)
  return { core, parts }
}
