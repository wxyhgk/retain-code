// The parts the agent host is made of, each owning the state of one topic. A part names the others
// it uses in its constructor and reaches what they all share through `HostCore`.

import type { Handlers } from '../rpc'
import { HostActivity } from './activity'
import { HostAgents } from './agents'
import { HostArtifacts } from './artifacts'
import { HostBots } from './bots'
import { HostBrowser } from './browser'
import { HostCards } from './cards'
import { HostClients } from './clients'
import { HostComputer } from './computer'
import { HostControl } from './control'
import { HostCore } from './core'
import { HostDiscussion } from './discussion'
import { HostExternalMcp } from './external-mcp'
import { HostFileAccess } from './file-access'
import { HostFiles } from './files'
import { HostGit } from './git'
import { HostGuests } from './guests'
import { HostHandoff } from './handoff'
import { HostLifecycle } from './lifecycle'
import { HostLightTasks } from './light-tasks'
import { HostMachine } from './machine'
import { HostMarket } from './market'
import { HostMcpLibrary } from './mcp-library'
import { HostMcpRouter } from './mcp-router'
import { HostMemory } from './memory'
import { HostNotices } from './notices'
import type { HostOptions } from './options'
import { HostPlugins } from './plugins'
import { HostPresence } from './presence'
import { HostProviders } from './providers'
import { HostRemote } from './remote'
import { HostRoutines } from './routines'
import { HostSecrets } from './secrets'
import { HostService } from './service'
import { HostSessions } from './sessions'
import { HostSettingsAccess } from './settings'
import { HostSsh } from './ssh'
import { HostSnapshots } from './snapshots'
import { HostStores } from './stores'
import { HostSurfaces } from './surfaces'
import { HostWeb } from './web'
import { HostWorkflows } from './workflows'
import type { ProjectFolderMove, ProjectFolderChangeResult } from '@shared/project-move'

export interface HostParts {
  readonly activity: HostActivity
  readonly agents: HostAgents
  readonly artifacts: HostArtifacts
  readonly bots: HostBots
  readonly browser: HostBrowser
  readonly cards: HostCards
  readonly clients: HostClients
  readonly computer: HostComputer
  readonly control: HostControl
  readonly discussion: HostDiscussion
  readonly externalMcp: HostExternalMcp
  readonly fileAccess: HostFileAccess
  readonly files: HostFiles
  readonly git: HostGit
  readonly guests: HostGuests
  readonly handoff: HostHandoff
  readonly lifecycle: HostLifecycle
  readonly lightTasks: HostLightTasks
  readonly machine: HostMachine
  readonly market: HostMarket
  readonly mcpLibrary: HostMcpLibrary
  readonly mcpRouter: HostMcpRouter
  readonly memory: HostMemory
  readonly notices: HostNotices
  readonly plugins: HostPlugins
  readonly presence: HostPresence
  readonly providers: HostProviders
  readonly remote: HostRemote
  readonly routines: HostRoutines
  readonly secrets: HostSecrets
  readonly service: HostService
  readonly sessions: HostSessions
  readonly settings: HostSettingsAccess
  readonly ssh: HostSsh
  readonly snapshots: HostSnapshots
  readonly stores: HostStores
  readonly surfaces: HostSurfaces
  readonly web: HostWeb
  readonly workflows: HostWorkflows
}

/** The requests of the clients that keys of the form `K` name, which one part answers. */
export type HandlersOf<K extends string> = Pick<Handlers, Extract<keyof Handlers, K>>

/**
 * Builds the parts, then their services in the order the host has always built them, which some
 * of them depend on. Every part exists before any service is built, so a service that reaches
 * another part early finds it, its service not yet set, as before.
 */
export function createHostParts(
  options: HostOptions,
  moves: readonly ProjectFolderMove[] = [],
  lastFolderChange: ProjectFolderChangeResult | null = null,
): { core: HostCore; parts: HostParts } {
  const parts = {} as { -readonly [K in keyof HostParts]: HostParts[K] }
  const core = new HostCore(options, moves)
  const built: HostParts = {
    activity: new HostActivity(options, core, parts),
    agents: new HostAgents(options, core, parts),
    artifacts: new HostArtifacts(options, core, parts),
    bots: new HostBots(options, core, parts),
    browser: new HostBrowser(options, core, parts),
    cards: new HostCards(options, core, parts),
    clients: new HostClients(options, core, parts),
    computer: new HostComputer(options, core, parts),
    control: new HostControl(options, core, parts),
    discussion: new HostDiscussion(options, core, parts),
    externalMcp: new HostExternalMcp(options, core, parts),
    fileAccess: new HostFileAccess(options, core, parts),
    files: new HostFiles(options, core, parts),
    git: new HostGit(options, core, parts),
    guests: new HostGuests(options, core, parts),
    handoff: new HostHandoff(options, core, parts),
    lifecycle: new HostLifecycle(options, core, parts, lastFolderChange),
    lightTasks: new HostLightTasks(options, core, parts),
    machine: new HostMachine(options, core, parts),
    market: new HostMarket(options, core, parts),
    mcpLibrary: new HostMcpLibrary(options, core, parts),
    mcpRouter: new HostMcpRouter(options, core, parts),
    memory: new HostMemory(options, core, parts),
    notices: new HostNotices(options, core, parts),
    plugins: new HostPlugins(options, core, parts),
    presence: new HostPresence(options, core, parts),
    providers: new HostProviders(options, core, parts),
    remote: new HostRemote(options, core, parts),
    routines: new HostRoutines(options, core, parts),
    secrets: new HostSecrets(options, core, parts),
    service: new HostService(options, core, parts),
    sessions: new HostSessions(options, core, parts),
    settings: new HostSettingsAccess(options, core, parts),
    ssh: new HostSsh(options, core, parts),
    snapshots: new HostSnapshots(options, core),
    stores: new HostStores(options, core),
    surfaces: new HostSurfaces(options, core, parts),
    web: new HostWeb(options, core, parts),
    workflows: new HostWorkflows(options, core, parts),
  }
  Object.assign(parts, built)
  parts.web.build()
  parts.files.build()
  parts.stores.build()
  parts.market.buildPublishing()
  parts.settings.build()
  parts.control.buildTree()
  parts.fileAccess.build()
  parts.cards.build()
  parts.routines.buildTimers()
  parts.ssh.build()
  parts.control.buildApps()
  parts.routines.buildTools()
  parts.mcpLibrary.buildTools()
  parts.bots.buildTools()
  core.buildFolders()
  parts.agents.buildRecords()
  parts.providers.buildLibrary()
  parts.git.buildStar()
  parts.agents.buildOptions()
  parts.mcpRouter.build()
  parts.mcpLibrary.buildTakeover()
  parts.market.buildCatalog()
  parts.artifacts.build()
  parts.computer.build()
  parts.memory.build()
  parts.workflows.buildLibrary()
  parts.plugins.build()
  parts.remote.build()
  parts.computer.buildRouter()
  parts.service.build()
  parts.control.mount()
  parts.machine.build()
  parts.providers.build()
  parts.sessions.build()
  parts.lifecycle.watchStorage()
  parts.routines.build()
  parts.bots.build()
  parts.workflows.build()
  parts.artifacts.buildRuntime()
  parts.browser.build()
  parts.clients.build()
  parts.git.build()
  parts.lifecycle.buildSync()
  return { core, parts }
}
