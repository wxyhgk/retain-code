// A stand-in for an agent host, for tests that call a method of one on a stub: the stub is the
// host's core and every part, so what a part reads of itself, of the core or of another part is the
// stub's, and a method the stub leaves out is the one the part has. A member the stub holds wins
// over a part of the same name.

import type { AgentHost } from '../host'
import { HostActivity } from '../host/activity'
import { HostAgents } from '../host/agents'
import { HostArtifacts } from '../host/artifacts'
import { HostBots } from '../host/bots'
import { HostBrowser } from '../host/browser'
import { HostCards } from '../host/cards'
import { HostClients } from '../host/clients'
import { HostComputer } from '../host/computer'
import { HostControl } from '../host/control'
import { HostDiscussion } from '../host/discussion'
import { HostHandoff } from '../host/handoff'
import { HostExternalMcp } from '../host/external-mcp'
import { HostFileAccess } from '../host/file-access'
import { HostFiles } from '../host/files'
import { HostGit } from '../host/git'
import { HostGuests } from '../host/guests'
import { HostLifecycle } from '../host/lifecycle'
import { HostLightTasks } from '../host/light-tasks'
import { HostMachine } from '../host/machine'
import { HostMarket } from '../host/market'
import { HostMcpLibrary } from '../host/mcp-library'
import { HostMcpRouter } from '../host/mcp-router'
import { HostMemory } from '../host/memory'
import { HostNotices } from '../host/notices'
import { HostPlugins } from '../host/plugins'
import { HostPresence } from '../host/presence'
import { HostProviders } from '../host/providers'
import { HostRemote } from '../host/remote'
import { HostRoutines } from '../host/routines'
import { HostSecrets } from '../host/secrets'
import { HostService } from '../host/service'
import { HostSessions } from '../host/sessions'
import { HostSettingsAccess } from '../host/settings'
import { HostSsh } from '../host/ssh'
import { HostSnapshots } from '../host/snapshots'
import { HostStores } from '../host/stores'
import { HostSurfaces } from '../host/surfaces'
import { HostWeb } from '../host/web'
import { HostWorkflows } from '../host/workflows'
import type { HostParts } from '../host/parts'

const PARTS: Record<keyof HostParts, object> = {
  activity: HostActivity.prototype,
  agents: HostAgents.prototype,
  artifacts: HostArtifacts.prototype,
  bots: HostBots.prototype,
  browser: HostBrowser.prototype,
  cards: HostCards.prototype,
  clients: HostClients.prototype,
  computer: HostComputer.prototype,
  control: HostControl.prototype,
  discussion: HostDiscussion.prototype,
  handoff: HostHandoff.prototype,
  externalMcp: HostExternalMcp.prototype,
  fileAccess: HostFileAccess.prototype,
  files: HostFiles.prototype,
  git: HostGit.prototype,
  guests: HostGuests.prototype,
  lifecycle: HostLifecycle.prototype,
  lightTasks: HostLightTasks.prototype,
  machine: HostMachine.prototype,
  market: HostMarket.prototype,
  mcpLibrary: HostMcpLibrary.prototype,
  mcpRouter: HostMcpRouter.prototype,
  memory: HostMemory.prototype,
  notices: HostNotices.prototype,
  plugins: HostPlugins.prototype,
  presence: HostPresence.prototype,
  providers: HostProviders.prototype,
  remote: HostRemote.prototype,
  routines: HostRoutines.prototype,
  secrets: HostSecrets.prototype,
  service: HostService.prototype,
  sessions: HostSessions.prototype,
  settings: HostSettingsAccess.prototype,
  ssh: HostSsh.prototype,
  snapshots: HostSnapshots.prototype,
  stores: HostStores.prototype,
  surfaces: HostSurfaces.prototype,
  web: HostWeb.prototype,
  workflows: HostWorkflows.prototype,
}

export function stubHost(stub: object): AgentHost {
  const view: object = new Proxy(stub, {
    get: (target, name) => {
      const own: unknown = Reflect.get(target, name)
      if (own !== undefined) return own
      if (name === 'core' || name === 'parts' || (typeof name === 'string' && name in PARTS))
        return view
      const part = Object.values(PARTS).find((proto) => name in proto)
      return part ? (Reflect.get(part, name) as unknown) : undefined
    },
  })
  return view as AgentHost
}
