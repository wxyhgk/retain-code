// The parts of the control tree this host has, and who may use it. A further part is one more
// `tree.mount`; `/apps` is mounted by the apps made in Kettu.

import type { SessionManager } from '../../sessions'
import type { ControlTree } from '../registry'
import type { ControlAccess } from '../service'
import { artifactsProvider } from './artifacts'
import type { ToolCalls } from './calls'
import { computersProvider, type ComputersProviderDeps } from './computers'
import { pluginsProvider, type PluginsProviderDeps } from './plugins'
import { sessionsProvider } from './sessions'
import { settingsProvider, type SettingsProviderDeps } from './settings'
import { sshProvider } from './ssh'

export const KETTU_OWNER = 'kettu'

export interface ControlProvidersDeps {
  tools: ToolCalls
  settings: SettingsProviderDeps['settings']
  plugins: PluginsProviderDeps['plugins']
  bridge: ComputersProviderDeps['bridge']
  isBot: ComputersProviderDeps['isBot']
  settingsOn(): boolean
  pluginsOn(): boolean
}

export function mountControlProviders(tree: ControlTree, deps: ControlProvidersDeps): void {
  const { tools, settings, plugins, bridge, isBot } = deps
  tree.mount(KETTU_OWNER, 'settings', settingsProvider({ settings, on: deps.settingsOn }))
  tree.mount(KETTU_OWNER, 'sessions', sessionsProvider(tools))
  tree.mount(KETTU_OWNER, 'computers', computersProvider({ tools, bridge, isBot }))
  tree.mount(KETTU_OWNER, 'ssh', sshProvider(tools))
  tree.mount(KETTU_OWNER, 'plugins', pluginsProvider({ plugins, on: deps.pluginsOn }))
  tree.mount(KETTU_OWNER, 'artifacts', artifactsProvider(tools))
}

type Sessions = Pick<
  SessionManager,
  'browserSession' | 'isBotWork' | 'botRefOf' | 'isOwnerDirectBotMain' | 'directConfigAccess'
>

/** What the session's agent may do through the tree, by the rules Kettu's settings tools follow. */
export function controlAccess(sessions: Sessions, sessionId: string): ControlAccess {
  if (sessions.browserSession(sessionId) === null || sessions.isBotWork(sessionId)) return 'none'
  // A Bot acts on what others wrote except in the owner's own chat, and has no grants there.
  if (sessions.botRefOf(sessionId)) return sessions.isOwnerDirectBotMain(sessionId) ? 'ask' : 'none'
  return sessions.directConfigAccess(sessionId) ? 'direct' : 'ask'
}
