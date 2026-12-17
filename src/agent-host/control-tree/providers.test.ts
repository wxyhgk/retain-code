import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { expect, it, vi } from 'vitest'
import type { HostBridgeAnswer } from '@shared/host-dispatch'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { CATALOG } from '@shared/settings-catalog'
import { SettingsTools } from '../settings/tools'
import type { ToolCalls } from './providers/calls'
import { computersProvider } from './providers/computers'
import { pluginsProvider } from './providers/plugins'
import { CONTROL_SETTINGS, settingsProvider } from './providers/settings'
import { sshProvider } from './providers/ssh'
import { controlAccess } from './providers'
import { ControlTree, type ControlContext } from './registry'

const allow = async (): Promise<void> => {}
const context: ControlContext = { caller: { sessionId: 's', project: '/p' } }

function toolsOf(answers: Record<string, Record<string, unknown>>): ToolCalls {
  return {
    has: (_caller, name) => name in answers,
    call: async (_caller, name): Promise<CallToolResult> => ({
      content: [],
      structuredContent: answers[name]!,
    }),
  }
}

it('offers only settings that open nothing up, and sets them as Kettu’s own tools do', async () => {
  for (const id of CONTROL_SETTINGS) expect(CATALOG[id], id).toMatchObject({ access: 'change' })
  const file: SettingsFile = structuredClone(DEFAULT_SETTINGS)
  const snapshot = () => ({ file, facts: {}, desktop: true })
  const settings = new SettingsTools({
    platform: 'darwin',
    read: async () => snapshot(),
    apply: async (patch) => {
      Object.assign(file.general, patch.general)
      return snapshot()
    },
    setPluginSetting: async () => {},
    local: async () => ({ agents: [], harnesses: [], modes: {}, plugins: [], facts: {} }),
    directAccess: () => true,
    ask: () => null,
    recorded: () => null,
    settle: () => {},
    open: () => true,
    words: (key) => key,
    english: (key) => key,
  })
  let on = true
  const tree = new ControlTree()
  tree.mount('kettu', 'settings', settingsProvider({ settings, on: () => on }))
  const path = '/settings/general/session-titles'
  expect(await tree.read(path)).toBe(true)
  await tree.write(path, false, allow)
  expect(file.general.sessionTitles).toBe(false)
  await expect(tree.write(path, 'maybe', allow)).rejects.toMatchObject({ code: 'invalid_input' })
  const all = await Promise.all(
    (await tree.list('/settings')).map((section) => tree.list(section.path)),
  )
  const listed = all.flat().map((node) => node.path)
  expect(listed.length).toBeGreaterThan(40)
  expect(listed.join()).not.toMatch(/permission|password|proxy|relay|secret|mcp|sandbox/i)
  for (const hidden of [
    '/settings/general/strict-permissions',
    '/settings/general/agent-passwords',
  ])
    await expect(tree.write(hidden, true, allow)).rejects.toMatchObject({ code: 'unavailable' })
  on = false
  await expect(tree.list('/settings')).rejects.toMatchObject({ code: 'unavailable' })
})

it('shows a plugin’s secret only as set or not, and lets nobody write it or a url', async () => {
  const id = 'p0123456789ab'
  const plugin = {
    id,
    enabled: true,
    development: false,
    origin: '@a/b',
    contents: {
      title: 'Tracker',
      description: '',
      version: '1.0.0',
      author: null,
      settings: [
        { key: 'token', title: 'Token', type: 'secret' },
        { key: 'other', title: 'Other', type: 'secret' },
        { key: 'server', title: 'Server', type: 'url' },
        { key: 'team', title: 'Team', type: 'string' },
      ],
    },
    // A value that should never be there must not come out either.
    values: { team: 'core', server: 'https://a.example', token: 'hunter2' },
    secretsSet: ['token'],
  } as unknown as InstalledKettuPlugin
  const setSetting = vi.fn(async () => {})
  const tree = new ControlTree()
  tree.mount(
    'kettu',
    'plugins',
    pluginsProvider({
      plugins: { list: async () => [plugin], setEnabled: vi.fn(), setSetting },
      on: () => true,
    }),
  )
  const at = `/plugins/${id}/settings`
  expect(await tree.read(`${at}/token`)).toBe('set')
  expect(await tree.read(`${at}/other`)).toBe('not set')
  expect(JSON.stringify(await tree.list(at))).not.toContain('hunter2')
  for (const key of ['token', 'server']) {
    await expect(tree.write(`${at}/${key}`, 'set', allow)).rejects.toMatchObject({ code: 'denied' })
  }
  expect(setSetting).not.toHaveBeenCalled()
  await tree.write(`${at}/team`, 'web', allow)
  expect(setSetting).toHaveBeenCalledWith(id, 'team', 'web')
  const enabled = (await tree.list(`/plugins/${id}`)).find(({ path }) => path.endsWith('/enabled'))
  expect(enabled).toMatchObject({ writable: true, always: true, permission: 'confirm' })
})

it('leaves an SSH server’s note and lease out', async () => {
  const tree = new ControlTree()
  const server = {
    alias: 'db',
    tier: 'production',
    groups: [],
    username: 'root',
    port: 22,
    note: 'password is hunter2',
    activeLease: { leaseId: 'lease-1', level: 'read', expiresAt: 1 },
  }
  tree.mount('kettu', 'ssh', sshProvider(toolsOf({ ssh_list_servers: { servers: [server] } })))
  const read = await tree.read('/ssh/db', context)
  expect(read).toMatchObject({ alias: 'db', access: 'read' })
  expect(JSON.stringify([read, await tree.list('/ssh', context)])).not.toMatch(/hunter2|lease-1/)
})

it('keeps another computer’s nodes to asking, and goes on without its tree', async () => {
  const targets = [
    { host_id: 'far', name: 'Far', online: true, self: false },
    { host_id: 'off', name: 'Off', online: false, self: false },
  ]
  let answer: HostBridgeAnswer = {
    ok: true,
    data: {
      ok: true,
      nodes: [
        { path: '/settings/x', kind: 'value', permission: 'allow', writable: true, schema: {} },
        { path: '/settings/../../y', kind: 'value' },
        { path: '/settings/z', kind: 'else' },
        'junk',
      ],
    },
  }
  const bridge = vi.fn(async () => answer)
  let bot = false
  const tree = new ControlTree()
  tree.mount(
    'kettu',
    'computers',
    computersProvider({ tools: toolsOf({ list_targets: { targets } }), bridge, isBot: () => bot }),
  )
  expect(await tree.list('/computers/far/settings', context)).toEqual([
    expect.objectContaining({ path: '/computers/far/settings/x', permission: 'confirm' }),
  ])

  answer = { ok: false, code: 'failed', message: 'needs a newer version' }
  const old = await tree.list('/computers/far', context)
  expect(old.map(({ path }) => path)).toEqual(['/computers/far/state'])
  expect(old[0]!.description).toContain('needs a newer version')
  expect(await tree.read('/computers/far/state', context)).toMatchObject({ online: true })

  bridge.mockClear()
  await expect(tree.list('/computers/off/settings/a', context)).rejects.toMatchObject({
    code: 'unavailable',
  })
  bot = true
  expect(await tree.list('/computers/far', context)).toHaveLength(1)
  await expect(tree.read('/computers/far/settings/x', context)).rejects.toMatchObject({
    code: 'unavailable',
  })
  expect(bridge).not.toHaveBeenCalled()
})

it('gives a Bot the tree only in its owner’s own chat, and never without a card', () => {
  const sessions = (over: Partial<Parameters<typeof controlAccess>[0]>) => ({
    browserSession: (id: string) => id,
    isBotWork: () => false,
    botRefOf: () => null,
    isOwnerDirectBotMain: () => false,
    directConfigAccess: () => true,
    ...over,
  })
  const bot = { botRefOf: () => ({}) as never }
  expect(controlAccess(sessions({}), 's')).toBe('direct')
  expect(controlAccess(sessions({ directConfigAccess: () => false }), 's')).toBe('ask')
  expect(controlAccess(sessions({ isBotWork: () => true }), 's')).toBe('none')
  expect(controlAccess(sessions(bot), 's')).toBe('none')
  expect(controlAccess(sessions({ ...bot, isOwnerDirectBotMain: () => true }), 's')).toBe('ask')
  expect(controlAccess(sessions({ browserSession: () => null }), 's')).toBe('none')
})
