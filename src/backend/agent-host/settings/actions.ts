// What the Settings page does beyond changing a row, as an agent runs it: adding a model provider,
// turning one on for an agent, installing an agent, choosing a program or a folder. Each action goes
// through the same checks as the page's own request; this file only says which there are, what they
// take and how a card or the thread names them.

import type { HostMethod } from '@shared/agent-host'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { redactProxyCredentials } from '@shared/proxy-text'
import type { SettingId } from '@shared/settings-catalog'
import type { SettingsPatch } from '@shared/settings'
import { maskParams } from './secret-params'

/** What stands for a secret an agent reads; sent back, it is refused. */
export const HIDDEN = '[hidden]'
const PARAM_CHARS = 300
const SUBJECT = new Set(['name', 'path', 'folder', 'providerId', 'pluginId', 'workflowId', 'id'])

/** What an action reaches the app with, each with the checks of the page's own request. */
export interface ActionHost {
  request(method: HostMethod, params: unknown): Promise<unknown>
  /** What the owner of the settings file does: programs, folders, devices, relays, SSH servers. */
  owner(method: string, params: unknown): Promise<unknown>
  /** The settings file, and a change to it. */
  file(): Promise<Record<string, unknown>>
  change(patch: SettingsPatch): Promise<unknown>
  /** The choice of an agent's menu a model named as `list_agents` does stands for. */
  model(agentId: string, model: string): string
}

export interface SettingAction {
  /** What it does, for the agent. */
  about: string
  /** Its parameters as a type; none when absent. */
  params?: string
  /** The row of the Settings page nearest to it, where its card takes the user. */
  at: SettingId
  /** It only reads, so it asks nobody and leaves no line. */
  reads?: true
  /** What it removes cannot be made again. */
  erases?: true
  /** It runs without a card in a session of the user's own, in Ask mode too, as most rows change. */
  direct?: true
  run(host: ActionHost, params: Record<string, unknown>): Promise<unknown>
}

type Placed = Omit<SettingAction, 'run'> & { run?: SettingAction['run'] }

/** Actions that are one request of the host's own, under its name. */
function requests(actions: Partial<Record<HostMethod, Placed>>): Record<string, SettingAction> {
  return Object.fromEntries(
    Object.entries(actions).map(([method, action]) => [
      method,
      {
        ...action,
        run: (host: ActionHost, params: Record<string, unknown>) =>
          host.request(method as HostMethod, action.params ? params : undefined),
      },
    ]),
  )
}

/** Actions the owner of the settings file runs, under the same name there. */
function owned(actions: Record<string, Placed>): Record<string, SettingAction> {
  return Object.fromEntries(
    Object.entries(actions).map(([method, action]) => [
      method,
      { ...action, run: (host: ActionHost, params: unknown) => host.owner(method, params) },
    ]),
  )
}

const providers = { at: 'providers.list' } as const
const agents = { at: 'agents.agents' } as const
const program = { at: 'harnesses.installed' } as const
const project = { at: 'worktrees.folders' } as const
const plugins = { at: 'roles.plugins' } as const
const remote = { at: 'remote.devices' } as const
const relays = { at: 'remote.topology' } as const
const sync = { at: 'sync.master' } as const
const ssh = { at: 'ssh-servers.servers' } as const
const AGENT = '{ agentId: string }'
const PROVIDER = '{ providerId: string }'
const PATH = '{ path: string }'
const PLUGIN = '{ pluginId: string }'
const MODELS =
  'models?: { id: string; name?: string; contextWindow: number | null; price: null; ' +
  "enabled: boolean; source: 'custom' }[]"
const ENDPOINTS = '{ chat?: string; responses?: string; anthropic?: string; gemini?: string }'

/** Turns a provider on for an agent beside those it has. */
async function turnOn(host: ActionHost, agentId: unknown, providerId: unknown): Promise<unknown> {
  const config = (await host.request('agentProviders.get', { agentId })) as AgentProvidersConfig
  const kept = config.bindings.map((binding) => ({ providerId: binding.providerId }))
  if (kept.some((selection) => selection.providerId === providerId)) return config
  return host.request('agentProviders.setSelected', {
    agentId,
    selections: [...kept, { providerId }],
  })
}

export const SETTING_ACTIONS: Record<string, SettingAction> = {
  'settings.read': {
    about:
      'One section of the settings file as it is, or without section the names of all of them. ' +
      'Secrets read as [hidden].',
    params: '{ section?: string }',
    at: 'advanced.data-folder',
    reads: true,
    run: async (host, { section }) => {
      const file = await host.file()
      if (section === undefined || section === null) return { sections: Object.keys(file) }
      if (typeof section !== 'string' || !Object.hasOwn(file, section)) {
        throw new Error(`There is no section ${String(section)}: ${Object.keys(file).join(', ')}.`)
      }
      return { [section]: shownFile(file[section]) }
    },
  },
  'settings.change': {
    about:
      'Changes the settings file by a patch shaped as settings.read shows it, for lists and ' +
      'settings that are no row of find_settings: fields merge, a list is replaced whole. ' +
      'Leave out what reads [hidden].',
    params: '{ patch: { [section: string]: object } }',
    at: 'advanced.data-folder',
    run: async (host, { patch }) => {
      await host.change(patch as SettingsPatch)
      const file = await host.file()
      return Object.fromEntries(
        Object.keys((patch ?? {}) as object).map((section) => [section, shownFile(file[section])]),
      )
    },
  },

  ...requests({
    'providers.list': {
      ...providers,
      reads: true,
      about: 'Every model provider: its id, addresses, whether its key is set, state and models.',
    },
  }),
  'providers.presets': {
    ...providers,
    reads: true,
    about: 'The providers the app knows, whose presetId fills in addresses and models.',
    run: async (host) => {
      const state = (await host.request('providers.presets', undefined)) as {
        presets?: { id: string; name: string }[]
      }
      return { presets: (state.presets ?? []).map(({ id, name }) => ({ id, name })) }
    },
  },
  'providers.create': {
    ...providers,
    direct: true,
    about:
      'Adds a model provider, reads its models and turns it on for the agents named. An address ' +
      'is that of the API, such as https://api.example.com/v1; fill in the protocols it speaks: ' +
      'chat for OpenAI Chat Completions, responses for OpenAI Responses (which Codex prefers), ' +
      'anthropic for Claude, gemini for Gemini. No restart is needed.',
    params:
      `{ name: string; endpoints: ${ENDPOINTS}; apiKey?: string; id?: string; presetId?: string; ` +
      `authKind?: 'bearer' | 'x-api-key' | 'none'; headers?: { [name: string]: string }; ${MODELS}; ` +
      'agents?: string[] }',
    run: async (host, params) => {
      const { agents: chosen, ...input } = params
      if (chosen !== undefined && !Array.isArray(chosen)) {
        throw new Error('agents must be a list of agent ids.')
      }
      const created = (await host.request('providers.create', input)) as ModelProvider
      const providerId = created.id
      const notes: string[] = []
      if (!created.key?.set && created.authKind !== 'none' && !created.isLocal) {
        notes.push('It has no API key yet, so its models do not answer.')
      } else {
        await host
          .request('providers.refreshModels', { providerIds: [providerId], force: true })
          .catch((error: unknown) =>
            notes.push(`Its models could not be read: ${(error as Error).message}`),
          )
      }
      for (const agentId of (chosen ?? []) as unknown[]) {
        await turnOn(host, agentId, providerId).catch((error: unknown) =>
          notes.push(`It is not on for ${String(agentId)}: ${(error as Error).message}`),
        )
      }
      const provider = await host.request('providers.get', { providerId })
      return { provider, ...(notes.length > 0 ? { notes } : {}) }
    },
  },
  ...requests({
    'providers.update': {
      ...providers,
      direct: true,
      about: 'Changes a provider. Its key is set with change_settings (providers.key:<id>).',
      params:
        `{ providerId: string; patch: { name?: string; endpoints?: ${ENDPOINTS}; authKind?: string; ` +
        `headers?: object; disabled?: boolean; ${MODELS} } }`,
    },
    'providers.remove': {
      ...providers,
      about: 'Removes a provider, its key and its place in every agent.',
      params: PROVIDER,
    },
    'providers.test': {
      ...providers,
      reads: true,
      about: 'Tries a provider with its stored key, listing its models or asking one of them.',
      params: "{ providerId: string; probeMode?: 'models' | 'minimal_request'; modelId?: string }",
    },
    'providers.refreshModels': {
      ...providers,
      direct: true,
      about: 'Reads the models of providers again; of all of them without ids.',
      params: '{ providerIds?: string[]; force?: boolean }',
    },
    'providers.discover': {
      ...providers,
      reads: true,
      about: 'The providers already in the configuration files of the agents, to import.',
      params: '{ agentId?: string }',
    },
    'providers.import': {
      ...providers,
      direct: true,
      about: 'Adds a provider providers.discover found, with the key its file holds.',
      params: '{ agentId: string; discoveredId: string; name: string; bindAgent?: boolean }',
    },
    'agentProviders.get': {
      ...agents,
      reads: true,
      about: 'The providers that are on for an agent, its default and whether its own is off.',
      params: AGENT,
    },
  }),
  'agentProviders.turnOn': {
    ...agents,
    direct: true,
    about: 'Turns a provider on for an agent, beside those it has.',
    params: '{ agentId: string; providerId: string }',
    run: (host, { agentId, providerId }) => turnOn(host, agentId, providerId),
  },
  ...requests({
    'agentProviders.disconnect': {
      ...agents,
      direct: true,
      about: 'Turns a provider off for an agent.',
      params: '{ agentId: string; providerId: string }',
    },
    'agentProviders.updateBinding': {
      ...agents,
      direct: true,
      about:
        'Changes how an agent uses a provider that is on for it; model names are the ' +
        'provider’s own.',
      params:
        '{ agentId: string; binding: { providerId: string; mainModel?: string; ' +
        'fastModel?: string | null; subagentModel?: string | null; ' +
        'contextWindow?: number | null; convert?: boolean; terminal?: { enabled: boolean } } }',
    },
    'agentProviders.setDefault': {
      ...agents,
      direct: true,
      about: 'What new sessions of an agent start on: its own account or a provider’s model.',
      params:
        "{ agentId: string; choice: null | { kind: 'official'; model?: string } | " +
        "{ kind: 'provider'; providerId: string; model?: string } }",
    },
    'agentProviders.setOfficialDisabled': {
      ...agents,
      direct: true,
      about: 'Hides an agent’s own account and models, or shows them again.',
      params: '{ agentId: string; disabled: boolean }',
    },

    'agents.install': { ...program, about: 'Installs an agent.', params: AGENT },
    'agents.uninstall': {
      ...program,
      about: 'Uninstalls an agent; removeProgram also removes a program the app did not install.',
      params: '{ agentId: string; removeProgram?: boolean }',
    },
    'agents.reinstall': { ...program, about: 'Installs an agent again.', params: AGENT },
    'agents.update': { ...program, about: 'Updates an agent.', params: AGENT },
    'agents.checkUpdates': { ...program, about: 'Looks for newer versions of the agents.' },
    'agents.skipUpdate': { ...program, about: 'Skips the update an agent has.', params: AGENT },
    'agents.unskipUpdate': { ...program, about: 'Offers a skipped update again.', params: AGENT },
    'agents.refreshOptions': {
      ...agents,
      about: 'Reads an agent’s models and modes again.',
      params: AGENT,
    },
    'agents.logout': { ...agents, about: 'Signs an agent out of its account.', params: AGENT },
    'agents.setPinnedModels': {
      ...agents,
      about: 'The models at the top of an agent’s menu, as list_agents names them.',
      params: '{ agentId: string; models: string[] }',
    },
    'agents.autoCompact': {
      ...agents,
      reads: true,
      about: 'When an agent compacts on its own.',
      params: AGENT,
    },
    'agents.setAutoCompact': {
      ...agents,
      about: 'Sets when an agent compacts, for one model or with null for all of them.',
      params: '{ agentId: string; change: { model: string | null; value: number | null } }',
    },
    'agents.claudeSettings': {
      ...agents,
      reads: true,
      about: 'What a Claude Code agent’s page edits in its settings file.',
      params: AGENT,
    },
    'agents.setClaudeSetting': {
      ...agents,
      about: 'Changes one of those.',
      params:
        "{ agentId: string; change: { setting: 'autoCompactWindow'; model: string | null; " +
        "value: number | null } | { setting: 'promptCacheTtl'; value: string | null } }",
    },
    'agents.setCodebuddySite': {
      ...agents,
      about: 'The site a CodeBuddy Code agent uses.',
      params: '{ agentId: string; change: { site: string } }',
    },
    'market.setSkillTerminal': {
      ...agents,
      about: 'Whether the skills of the app also reach an agent run in a terminal.',
      params: '{ agentId: string; on: boolean }',
    },
  }),
  ...owned({
    'settings.addAgent': {
      ...agents,
      about:
        'Adds one more agent of a kind, for a second account; folder null makes a new ' +
        'configuration folder. The user signs it in.',
      params: '{ harnessId: string; name: string; folder: string | null; sharedConfig?: boolean }',
    },
    'settings.renameAgent': {
      ...agents,
      about: 'Renames an added agent.',
      params: '{ agentId: string; name: string }',
    },
    'settings.setAgentColor': {
      ...agents,
      about: 'The color of an agent.',
      params: '{ agentId: string; color: string | null }',
    },
    'settings.removeAgent': {
      ...agents,
      about: 'Removes an added agent; trash moves its configuration folder to the trash.',
      params: '{ agentId: string; trash: boolean }',
    },
    'settings.setAgentBinary': {
      ...program,
      about: 'The program a kind of agent runs; null goes back to the one found by itself.',
      params: '{ harnessId: string; path: string | null }',
    },
    'settings.setShellPath': {
      at: 'terminal.shell',
      about: 'The shell of new terminals; null goes back to the system’s.',
      params: '{ path: string | null }',
    },
    'settings.setInboxDir': {
      ...remote,
      about: 'The folder files from other devices arrive in; null goes back to the default.',
      params: '{ path: string | null }',
    },
  }),

  ...requests({
    'projects.list': { ...project, reads: true, about: 'The projects, by path.' },
    'projects.add': { ...project, about: 'Adds a folder as a project.', params: PATH },
    'projects.update': {
      ...project,
      about: 'Changes a project.',
      params:
        '{ path: string; name?: string | null; folders?: string[]; ignoreRepositories?: string[]; ' +
        'groupId?: string | null }',
    },
    'projects.archive': { ...project, about: 'Archives a project.', params: PATH },
    'projects.unarchive': { ...project, about: 'Brings an archived project back.', params: PATH },
    'projects.remove': {
      ...project,
      about: 'Takes a project off the list; its folder stays.',
      params: PATH,
    },
    'projects.worktreeSettings': {
      ...project,
      reads: true,
      about: 'How a project makes its worktrees.',
      params: PATH,
    },
    'projects.updateWorktreeSettings': {
      ...project,
      about: 'Changes how a project makes its worktrees.',
      params:
        '{ path: string; changes: { branchTemplate?: string; copy?: string[]; ' +
        'setup?: string | null; waitForSetup?: boolean; setupMinutes?: number; ' +
        "repositories?: 'all' | string[]; defaultWorkspace?: string; botsOnCurrentBranch?: boolean } }",
    },
    'projectConfig.consents': {
      at: 'project-config.permissions',
      reads: true,
      about: 'The folders whose own MCP servers, hooks and settings the user allowed.',
    },
    'projectConfig.reset': {
      at: 'project-config.permissions',
      about: 'Forgets that for a folder, so it asks again.',
      params: '{ folder: string }',
    },

    'memory.setEnabled': {
      at: 'memory.enabled',
      about: 'Turns memory on or off.',
      params: '{ enabled: boolean }',
    },
    'memory.setBotEnabled': {
      at: 'memory.enabled',
      about: 'Turns the Bots’ memory on or off.',
      params: '{ enabled: boolean }',
    },
    'workflows.settings': {
      at: 'agents.workflow-suggest',
      reads: true,
      about: 'Whether workflows are suggested, and which agents Auto picks from.',
    },
    'workflows.setSettings': {
      at: 'agents.workflow-suggest',
      about: 'Changes those; a null pool lifts its limit.',
      params:
        '{ suggest?: boolean; autoPick?: { [agentId: string]: boolean | null }; ' +
        'autoModelPool?: { agentId: string; model: string }[] | null }',
    },
    'workflows.setEnabled': {
      at: 'agents.workflow-suggest',
      about: 'Turns a workflow on or off.',
      params: '{ workflowId: string; enabled: boolean }',
    },

    'plugins.list': {
      ...plugins,
      reads: true,
      about: 'The installed plugins with their settings.',
    },
    'plugins.setEnabled': {
      ...plugins,
      about: 'Turns a plugin on or off.',
      params: '{ pluginId: string; enabled: boolean }',
    },
    'plugins.setSetting': {
      ...plugins,
      about: 'Sets a setting of a plugin, also a list.',
      params: '{ pluginId: string; key: string; value: string | number | boolean | string[] }',
    },
    'plugins.setToolAgents': {
      ...plugins,
      about: 'Which agents get a plugin’s tools.',
      params: "{ pluginId: string; agents: 'all' | string[] }",
    },
    'plugins.setListenLan': {
      ...plugins,
      about: 'Whether the local network reaches what a plugin listens on.',
      params: '{ pluginId: string; open: boolean }',
    },
    'plugins.checkUpdates': {
      ...plugins,
      about: 'Looks for newer versions of a plugin, or of all.',
      params: '{ pluginId?: string }',
    },
    'plugins.applyUpdate': { ...plugins, about: 'Installs the update that waits.', params: PLUGIN },
    'plugins.uninstall': { ...plugins, about: 'Uninstalls a plugin.', params: PLUGIN },

    'devices.forget': {
      at: 'devices.allowed-devices',
      about: 'Forgets a phone agents were allowed to use.',
      params: '{ deviceId: string }',
    },
    'usage.sync': { at: 'usage.clear-record', about: 'Reads the usage logs again.' },
    'usage.clearRecord': {
      at: 'usage.clear-record',
      erases: true,
      about: 'Deletes the usage record.',
    },
    'sessions.removeAll': {
      at: 'advanced.remove-sessions',
      erases: true,
      about: 'Deletes every session of the app for good.',
    },
  }),

  ...owned({
    'remote.status': {
      ...remote,
      reads: true,
      about: 'Remote access: whether it runs, the paired devices and the relays.',
    },
    'remote.renameDevice': {
      ...remote,
      about: 'Renames a paired device.',
      params: '{ id: string; name: string }',
    },
    'remote.removeDevice': {
      ...remote,
      about: 'Removes a paired device, which can no longer connect.',
      params: '{ id: string }',
    },
    'remote.removeOwnRelay': {
      ...relays,
      about: 'Removes a relay of the user’s own.',
      params: '{ id: string }',
    },
    'remote.reorderRelays': {
      ...relays,
      about: 'The order the relays are tried in.',
      params: '{ order: string[] }',
    },
    'sync.status': { ...sync, reads: true, about: 'Settings sync between the user’s computers.' },
    'sync.now': { ...sync, about: 'Syncs the settings now.' },
    'sync.setEnabled': {
      ...sync,
      about: 'Turns settings sync on or off; it needs the user’s sign-in.',
      params: '{ enabled: boolean }',
    },
    'sync.setDomain': {
      ...sync,
      about: 'Whether one part of sync.status syncs.',
      params: '{ domain: string; enabled: boolean }',
    },
    'sshVault.get': { ...ssh, reads: true, about: 'The SSH servers.' },
    'sshVault.setEnabled': {
      ...ssh,
      about: 'Whether agents may use the SSH servers.',
      params: '{ enabled: boolean }',
    },
    'sshVault.upsertServer': {
      ...ssh,
      about: 'Adds an SSH server, or with id changes one.',
      params:
        '{ input: { id?: string; name?: string; host: string; port?: number; username: string; ' +
        "groups?: string[]; tier: 'standard' | 'production'; note?: string } }",
    },
    'sshVault.deleteServers': {
      ...ssh,
      about: 'Removes SSH servers.',
      params: '{ ids: string[] }',
    },
  }),
  'remote.addOwnRelay': {
    ...relays,
    about: 'Adds a relay of the user’s own once it passes its check.',
    params: '{ url: string; relayKey?: string; pin?: string; name?: string }',
    run: (host, { relayKey, ...params }) =>
      host.owner('remote.addOwnRelay', { pin: null, ...params, key: relayKey ?? null }),
  },
  'remote.updateOwnRelay': {
    ...relays,
    about: 'Changes a relay of the user’s own.',
    params:
      '{ id: string; name?: string | null; url?: string; relayKey?: string | null; ' +
      'pin?: string | null; enabled?: boolean }',
    run: (host, { relayKey, ...params }) =>
      host.owner('remote.updateOwnRelay', {
        ...params,
        ...(relayKey !== undefined ? { key: relayKey } : {}),
      }),
  },
}

/** A part of the settings file as an agent may read it. */
function shownFile(value: unknown): unknown {
  const masked = maskParams(value, HIDDEN)
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return node.includes('://') && node.includes('@') ? redactProxyCredentials(node) : node
    }
    if (Array.isArray(node)) return node.map(visit)
    if (typeof node !== 'object' || node === null) return node
    return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, visit(item)]))
  }
  return visit(masked)
}

/** The parameters whose names the card says in the user's language. */
const NAMED_PARAMS: ReadonlySet<string> = new Set(['apiKey', 'endpoints', 'models', 'agents'])

/** A value in plain words instead of JSON: an item's ID stands bare, and what is not set is left out. */
function valueText(value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? value.map(valueText).join(', ') : '[]'
  if (typeof value !== 'object' || value === null) return String(value)
  const { id } = value as { id?: unknown }
  return Object.entries(value)
    .flatMap(([key, item]) => {
      if (item === null || item === undefined || (key !== 'id' && item === id)) return []
      if (key === 'id') return [valueText(item)]
      return [item === true ? key : `${key} ${valueText(item)}`]
    })
    .join(' ')
}

/** An action's parameters as its card and line show them, without what is secret. */
export function paramsText(
  params: Record<string, unknown>,
  agentNames: readonly { id: string; name: string }[],
  words: (key: string) => string,
): string {
  const agentName = (id: unknown): string =>
    agentNames.find((agent) => agent.id === id)?.name ?? String(id)
  const parts = Object.entries(maskParams(params, '••••')).flatMap(([key, value]) => {
    if (value === undefined) return []
    if (key === 'agentId') return [agentName(value)]
    // What the action is about, such as a provider's name, needs no word for it.
    if (SUBJECT.has(key) && typeof value === 'string') return [value]
    const name = NAMED_PARAMS.has(key) ? words(`agentSettings.param.${key}`) : key
    const text =
      key === 'agents' && Array.isArray(value) ? value.map(agentName).join(', ') : valueText(value)
    return [`${name}: ${text}`]
  })
  const text = parts.join(' · ')
  return text.length > PARAM_CHARS ? `${text.slice(0, PARAM_CHARS)}…` : text
}

const CHANGE = ['settings.change'] as const
const WORKTREES = ['projects.updateWorktreeSettings'] as const

/** The actions that change a row, where `at` does not say. */
const ROW_ACTIONS: Partial<Record<SettingId, readonly string[]>> = {
  'general.light-model': CHANGE,
  'general.thinking-translation-model': CHANGE,
  'general.other-connections': CHANGE,
  'conversation.board-placement': CHANGE,
  'conversation.new-session-board': CHANGE,
  'conversation.archive-inactive': CHANGE,
  'appearance.theme': CHANGE,
  'browser.remembered-sites': CHANGE,
  'browser.allowed-sites': CHANGE,
  'bots.mcp-tools': CHANGE,
  'computer-use.allow-remote-agent-automation': CHANGE,
  'computer-use.allowed-apps': CHANGE,
  'agents.order': CHANGE,
  'agents.add-agent': ['settings.addAgent'],
  'agents.remove': ['settings.removeAgent'],
  'agents.favorite-models': ['agents.setPinnedModels'],
  'agents.auto-compact': ['agents.setAutoCompact', 'agents.setClaudeSetting'],
  'agents.prompt-cache': ['agents.setClaudeSetting'],
  'agents.workflow-auto': ['workflows.setSettings'],
  'agents.workflow-default-step-agent': CHANGE,
  'agents.workflow-custom-models': CHANGE,
  'agents.idle-fallback': CHANGE,
  'agents.config-folder': CHANGE,
  'harnesses.install': ['agents.install', 'agents.uninstall', 'agents.reinstall', 'agents.update'],
  'harnesses.program': ['settings.setAgentBinary'],
  'providers.discovered': ['providers.import'],
  'memory.enabled': ['memory.setEnabled'],
  'memory.botEnabled': ['memory.setBotEnabled'],
  'worktrees.folders': [
    ...WORKTREES,
    'projects.add',
    'projects.update',
    'projects.archive',
    'projects.unarchive',
    'projects.remove',
  ],
  'git.worktree-root': CHANGE,
  'remote.topology': ['remote.addOwnRelay', 'remote.updateOwnRelay', 'remote.removeOwnRelay'],
  'remote.relay-regions': CHANGE,
  'remote.direct-listen': CHANGE,
  'remote.direct-own': CHANGE,
  'remote.user-forwards': CHANGE,
  'remote.allow-lan-forwards': CHANGE,
  'remote.inbox-dir': ['settings.setInboxDir'],
  'remote.inbox-confirm': CHANGE,
  'remote.inbox-min-free': CHANGE,
  'advanced.scratch-root': CHANGE,
  'advanced.detailed-records': CHANGE,
  'ssh-servers.enabled': ['sshVault.setEnabled'],
  'shortcuts.toggleWindow': CHANGE,
  'shortcuts.captureArea': CHANGE,
  'shortcuts.captureAreaGlobal': CHANGE,
}

/** The actions a row that takes no value is changed with. */
export function actionsAt(id: SettingId): string[] {
  const more = ROW_ACTIONS[id]
  if (more) return [...more]
  return Object.entries(SETTING_ACTIONS)
    .filter(([, action]) => action.at === id && !action.reads)
    .map(([name]) => name)
}

/** The actions as the tool lists them. */
export function actionsText(): string {
  return Object.entries(SETTING_ACTIONS)
    .map(([id, { about, params, reads }]) => {
      const takes = params ? ` params ${params}` : ' no params'
      return `- ${id}${reads ? ' (reads)' : ''}: ${about}${takes}`
    })
    .join('\n')
}
