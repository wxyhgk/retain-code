import { describe, expect, it, vi } from 'vitest'
import type { SettingsSnapshot } from '@shared/host-control'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { Caller } from '../artifacts/tools'
import { gateFor, type AccessTier } from '../permission-gates'
import type { ActionHost } from './actions'
import {
  RUN_SETTINGS_ACTION,
  SettingsTools,
  type SettingsAnswer,
  type SettingsToolsDeps,
} from './tools'

const KEY = 'sk-live-0123456789abcdefWXYZ'
const CALLER = { sessionId: 's1', agentId: 'codex', project: '/project' } as Caller

function makeTools(
  tier: AccessTier,
  answer: SettingsAnswer = { decision: 'change' },
  directAccess = false,
) {
  const requests: [string, unknown][] = []
  const replies: Record<string, unknown> = {
    'providers.create': { id: 'lmt', key: { set: true }, authKind: 'bearer', isLocal: false },
    'providers.get': { id: 'lmt', headers: { 'x-team': 'hush' }, key: { set: true } },
    'agentProviders.get': { bindings: [{ providerId: 'old' }] },
  }
  const file = {
    ...DEFAULT_SETTINGS,
    proxy: { mode: 'custom', url: 'http://user:hunter2@proxy.test:80' },
    marketplace: { mcp: [{ name: 'a', env: { TOKEN: 'abc' } }] },
  }
  const owner = vi.fn<ActionHost['owner']>(async () => null)
  const change = vi.fn<ActionHost['change']>(async () => null)
  const ask = vi.fn<SettingsToolsDeps['ask']>(() => ({
    entryId: 'card',
    answer: Promise.resolve(answer),
  }))
  const recorded = vi.fn<SettingsToolsDeps['recorded']>(() => 'line')
  const hideSecret = vi.fn()
  const tools = new SettingsTools({
    platform: 'darwin',
    read: async () => ({ file: DEFAULT_SETTINGS, facts: {}, desktop: true }) as SettingsSnapshot,
    apply: async () => {
      throw new Error('not here')
    },
    setPluginSetting: async () => {},
    local: async () => ({ agents: [], harnesses: [], modes: {}, plugins: [], facts: {} }),
    directAccess: () => directAccess,
    gate: (_session, action) => gateFor(tier, action),
    actions: {
      request: async (method, params) => {
        requests.push([method, params])
        return replies[method] ?? null
      },
      owner,
      file: async () => file,
      change,
      model: (_agent, model) => model,
    },
    hideSecret,
    ask,
    recorded,
    settle: () => {},
    open: () => true,
    words: (key) => key,
    english: (key) => key,
  })
  const run = (input: unknown, caller = CALLER) => tools.call(caller, RUN_SETTINGS_ACTION, input)
  return { run, requests, owner, change, ask, recorded, hideSecret }
}

const CREATE = {
  action: 'providers.create',
  params: {
    name: 'LMT',
    endpoints: { responses: 'https://api.example.com/v1' },
    apiKey: KEY,
    agents: ['codex'],
  },
}

describe('run_settings_action', () => {
  it('adds a provider with its key in Auto, turns it on beside the others, and shows no secret', async () => {
    const t = makeTools('auto')
    const result = await t.run(CREATE)
    expect(result.isError).toBeUndefined()
    expect(t.requests).toEqual([
      [
        'providers.create',
        { name: 'LMT', endpoints: { responses: 'https://api.example.com/v1' }, apiKey: KEY },
      ],
      ['providers.refreshModels', { providerIds: ['lmt'], force: true }],
      ['agentProviders.get', { agentId: 'codex' }],
      [
        'agentProviders.setSelected',
        { agentId: 'codex', selections: [{ providerId: 'old' }, { providerId: 'lmt' }] },
      ],
      ['providers.get', { providerId: 'lmt' }],
    ])
    expect(t.ask).not.toHaveBeenCalled()
    expect(t.hideSecret).toHaveBeenCalledWith(KEY)
    const shown = JSON.stringify([t.recorded.mock.calls, result])
    expect(shown).not.toContain(KEY)
    expect(shown).not.toContain('hush')
    expect(shown).toContain('LMT')
    expect(shown).toContain('responses https://api.example.com/v1')
  })

  it('asks below Auto and does nothing when the user says no', async () => {
    const t = makeTools('ask', { decision: 'keep' })
    await t.run(CREATE)
    expect(t.ask).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(t.ask.mock.calls)).not.toContain(KEY)
    expect(t.requests).toEqual([])
    const yes = makeTools('ask')
    await yes.run(CREATE)
    expect(yes.requests[0]![0]).toBe('providers.create')
  })

  it('adds a provider without a card in a session of the user’s own, but asks for the rest', async () => {
    const own = makeTools('ask', { decision: 'keep' }, true)
    await own.run(CREATE)
    expect(own.ask).not.toHaveBeenCalled()
    expect(own.requests[0]![0]).toBe('providers.create')
    // Any part of the settings file, permissions too, so Ask mode still asks.
    await own.run({ action: 'settings.change', params: { patch: { general: {} } } })
    await own.run({ action: 'providers.remove', params: { providerId: 'lmt' } })
    expect(own.ask).toHaveBeenCalledTimes(2)
    expect(own.change).not.toHaveBeenCalled()
  })

  it('asks in Auto before it erases data, and not in Full access', async () => {
    const auto = makeTools('auto', { decision: 'keep' })
    await auto.run({ action: 'sessions.removeAll' })
    expect(auto.ask).toHaveBeenCalledTimes(1)
    expect(auto.requests).toEqual([])
    const full = makeTools('full')
    await full.run({ action: 'sessions.removeAll' })
    expect(full.ask).not.toHaveBeenCalled()
    expect(full.requests).toEqual([['sessions.removeAll', undefined]])
  })

  it('is closed to plugins', async () => {
    const t = makeTools('full')
    const plugin = { ...CALLER, external: { transport: 'plugin' } } as Caller
    expect((await t.run(CREATE, plugin)).isError).toBe(true)
    expect(t.requests).toEqual([])
  })

  it('reads the settings file without its secrets, which cannot be written back', async () => {
    const t = makeTools('ask')
    const read = async (section: string) =>
      JSON.stringify(await t.run({ action: 'settings.read', params: { section } }))
    expect(await read('proxy')).not.toContain('hunter2')
    expect(await read('marketplace')).not.toContain('abc')
    expect(t.ask).not.toHaveBeenCalled()
    const back = await t.run({
      action: 'settings.change',
      params: { patch: { marketplace: { mcp: [{ env: { TOKEN: '[hidden]' } }] } } },
    })
    expect(back.isError).toBe(true)
    expect(t.change).not.toHaveBeenCalled()
  })

  it('says which actions there are, and refuses what is none', async () => {
    const t = makeTools('full')
    expect(JSON.stringify(await t.run({}))).toContain('providers.create')
    expect((await t.run({ action: 'constructor' })).isError).toBe(true)
    expect((await t.run({ action: 'settings.useOwnRelay' })).isError).toBe(true)
    expect(t.owner).not.toHaveBeenCalled()
  })
})
