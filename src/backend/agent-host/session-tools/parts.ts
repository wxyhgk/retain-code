// The parts the session tools are made of, each owning the state of one topic. A part names the
// others it uses in its constructor.

import { AgentLists } from './agent-lists'
import { AgentPicks } from './agent-picks'
import { SessionArchive } from './archive'
import { BotAccess } from './bot-access'
import { BotMainStarts } from './bot-main-starts'
import { ToolCalls } from './calls'
import { ChildSlots } from './child-slots'
import { SessionEdits } from './edits'
import { SessionReads } from './reads'
import { SessionSends } from './sends'
import { SessionStarts } from './starts'
import { SessionStops } from './stops'
import { ToolTargets } from './targets'
import type { SessionToolsDeps } from './types'

export interface SessionToolParts {
  readonly agentLists: AgentLists
  readonly archive: SessionArchive
  readonly botMainStarts: BotMainStarts
  readonly bots: BotAccess
  readonly calls: ToolCalls
  readonly edits: SessionEdits
  readonly picks: AgentPicks
  readonly reads: SessionReads
  readonly sends: SessionSends
  readonly slots: ChildSlots
  readonly starts: SessionStarts
  readonly stops: SessionStops
  readonly targets: ToolTargets
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createSessionToolParts(deps: SessionToolsDeps): SessionToolParts {
  const parts = {} as SessionToolParts
  const built: SessionToolParts = {
    agentLists: new AgentLists(deps, parts),
    archive: new SessionArchive(deps, parts),
    botMainStarts: new BotMainStarts(deps, parts),
    bots: new BotAccess(deps, parts),
    calls: new ToolCalls(parts),
    edits: new SessionEdits(deps, parts),
    picks: new AgentPicks(deps),
    reads: new SessionReads(deps, parts),
    sends: new SessionSends(deps, parts),
    slots: new ChildSlots(deps, parts),
    starts: new SessionStarts(deps, parts),
    stops: new SessionStops(deps, parts),
    targets: new ToolTargets(deps, parts),
  }
  Object.assign(parts, built)
  return parts
}
