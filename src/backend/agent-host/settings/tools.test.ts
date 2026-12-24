import { resolveShortcut } from '@shared/shortcuts'
import { describe, expect, it, vi } from 'vitest'
import type { SettingsSnapshot } from '@shared/host-control'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'
import { SETTINGS_PARTS, SETTINGS_SECTIONS, settingsPlace } from '@shared/settings-catalog'
import type { SettingChangeItem } from '@shared/thread'
import {
  CHANGE_SETTINGS,
  FIND_SETTINGS,
  READ_SECRET,
  SETTINGS_TOOLS,
  SettingsTools,
  type SettingsToolsDeps,
} from './tools'

type SchemaNode = Record<string, unknown>

/** Recursively asserts strict JSON Schema compatibility: every schema node has `type` or typed `anyOf`/`oneOf`. */
function assertStrictJsonSchema(node: unknown, context: string): void {
  expect(node, `${context} must be an object`).toBeTypeOf('object')
  expect(node, `${context} must not be null`).not.toBeNull()
  const schema = node as SchemaNode
  const hasType = typeof schema.type === 'string' || Array.isArray(schema.type)
  const variants = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null

  expect(
    hasType || (variants !== null && variants.length > 0),
    `${context} must declare a 'type' or non-empty 'anyOf'/'oneOf'`,
  ).toBe(true)

  if (variants) {
    variants.forEach((variant, i) => {
      assertStrictJsonSchema(variant, `${context}.anyOf[${i}]`)
    })
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [key, prop] of Object.entries(schema.properties as Record<string, unknown>)) {
      assertStrictJsonSchema(prop, `${context}.properties.${key}`)
    }
  }
  if (schema.items !== undefined) {
    assertStrictJsonSchema(schema.items, `${context}.items`)
  }
}

function makeTools(initial: Partial<SettingsFile> = {}) {
  let file: SettingsFile = structuredClone({
    ...DEFAULT_SETTINGS,
    ...initial,
    general: { ...DEFAULT_SETTINGS.general, ...initial.general },
    startedSessions: { ...DEFAULT_SETTINGS.startedSessions, ...initial.startedSessions },
  })
  const applied: SettingsPatch[] = []
  const snapshot = (): SettingsSnapshot => ({
    file: structuredClone(file),
    facts: {},
    desktop: true,
  })
  const deps: SettingsToolsDeps = {
    platform: 'darwin',
    read: async () => snapshot(),
    apply: async (patch) => {
      applied.push(patch)
      file = {
        ...file,
        ...(patch.general ? { general: { ...file.general, ...patch.general } } : {}),
        ...(patch.shortcuts ? { shortcuts: { ...file.shortcuts, ...patch.shortcuts } } : {}),
        ...(patch.startedSessions
          ? { startedSessions: { ...file.startedSessions, ...patch.startedSessions } }
          : {}),
      }
      return snapshot()
    },
    setPluginSetting: vi.fn(async () => {}),
    local: async () => ({
      agents: [{ id: 'codex', name: 'Codex', harnessId: 'codex' }],
      harnesses: [{ id: 'codex', name: 'Codex' }],
      modes: {},
      plugins: [],
      facts: {},
    }),
    directAccess: () => true,
    ask: () => ({ entryId: 'ask-1', answer: Promise.resolve({ decision: 'change' }) }),
    recorded: () => 'rec-1',
    settle: () => {},
    open: () => true,
    words: (key) => key,
    english: (key) => key,
  }
  return { tools: new SettingsTools(deps), applied, readFile: () => file }
}

describe('SETTINGS_TOOLS JSON Schema (#5289)', () => {
  it('declares explicit JSON Schema types on every property of every settings tool', () => {
    for (const tool of SETTINGS_TOOLS) {
      assertStrictJsonSchema(tool.inputSchema, `${tool.name}.inputSchema`)
    }
  })

  it('declares boolean, number, string, and null variants for change_settings value', () => {
    const tool = SETTINGS_TOOLS.find((item) => item.name === CHANGE_SETTINGS)
    expect(tool).toBeDefined()
    const changes = (tool!.inputSchema.properties as Record<string, SchemaNode>).changes
    const item = changes.items as SchemaNode
    const props = item.properties as Record<string, SchemaNode>
    expect(item.required).toEqual(['id', 'value'])
    expect(item.additionalProperties).toBe(false)
    expect(props.value.anyOf).toEqual([
      { type: 'boolean' },
      { type: 'number' },
      { type: 'string' },
      { type: 'null' },
    ])
    expect(typeof props.value.description).toBe('string')
  })
})

describe('SettingsTools change_settings runtime value validation (#5289)', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('accepts boolean, integer, string, and null values according to catalog rules', async () => {
    const { tools, readFile } = makeTools({
      general: {
        ...DEFAULT_SETTINGS.general,
        sessionTitles: true,
        defaultAgent: 'codex',
        sendKey: 'enter',
      },
      startedSessions: { ...DEFAULT_SETTINGS.startedSessions, working: 10 },
    })

    const res = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'general.session-titles', value: false },
        { id: 'general.send-key', value: 'mod-enter' },
        { id: 'general.default-agent', value: null },
        { id: 'agents.started-working', value: 5 },
      ],
    })

    expect(res.isError).not.toBe(true)
    expect(readFile().general.sessionTitles).toBe(false)
    expect(readFile().general.sendKey).toBe('mod-enter')
    expect(readFile().general.defaultAgent).toBeNull()
    expect(readFile().startedSessions.working).toBe(5)
  })

  it('rejects invalid scalar types and non-integer numbers per catalog contract', async () => {
    const { tools } = makeTools()

    const badBool = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: 123 }],
    })
    expect(badBool.isError).toBe(true)

    const badFloat = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.started-working', value: 3.5 }],
    })
    expect(badFloat.isError).toBe(true)

    const badObject = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.send-key', value: { nested: true } }],
    })
    expect(badObject.isError).toBe(true)
  })
})

describe('standalone Harnesses settings section', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('keeps roles and harnesses as top-level sections separate from agents', () => {
    expect(SETTINGS_SECTIONS).toContain('roles')
    expect(SETTINGS_SECTIONS).toContain('harnesses')
    expect(SETTINGS_SECTIONS.indexOf('roles')).toBe(SETTINGS_SECTIONS.indexOf('agents') + 1)
    expect(SETTINGS_SECTIONS.indexOf('harnesses')).toBe(SETTINGS_SECTIONS.indexOf('roles') + 1)
    expect(Object.hasOwn(SETTINGS_PARTS, 'roles')).toBe(false)
    expect(Object.hasOwn(SETTINGS_PARTS, 'harnesses')).toBe(false)
    expect(settingsPlace('roles', null)).toEqual({ section: 'roles', item: null })
    expect(settingsPlace('harnesses', null)).toEqual({ section: 'harnesses', item: null })
    expect(settingsPlace('harnesses', 'codex')).toEqual({ section: 'harnesses', item: 'codex' })
  })

  it('routes agents.user-roles under sections.roles in find_settings', async () => {
    const { tools } = makeTools()
    const res = await tools.call(caller, FIND_SETTINGS, { query: 'roles.groups.custom' })
    expect(res.isError).not.toBe(true)
    const structured = res.structuredContent as {
      rows: Array<{ id: string; place: string }>
    }
    const row = structured.rows.find((item) => item.id === 'agents.user-roles')
    expect(row).toBeDefined()
    expect(row?.place).toContain('sections.roles')
    expect(row?.place).not.toContain('sections.agents')
  })

  it('reports harness settings under sections.harnesses in find_settings', async () => {
    const { tools } = makeTools()
    const res = await tools.call(caller, FIND_SETTINGS, { query: 'harnesses.autoUpdate.name' })
    expect(res.isError).not.toBe(true)
    const structured = res.structuredContent as {
      rows: Array<{ id: string; place: string }>
    }
    const row = structured.rows.find((item) => item.id === 'harnesses.auto-update:codex')
    expect(row).toBeDefined()
    expect(row?.place).toContain('sections.harnesses')
    expect(row?.place).not.toContain('sections.agents')
  })
})

describe('dedicated global Updates settings section', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('places updates right above about in SETTINGS_SECTIONS and routes update settings there', async () => {
    expect(SETTINGS_SECTIONS).toContain('updates')
    expect(SETTINGS_SECTIONS.indexOf('updates')).toBe(SETTINGS_SECTIONS.indexOf('about') - 1)
    expect(settingsPlace('updates', null)).toEqual({ section: 'updates', item: null })

    const { tools } = makeTools()
    const res = await tools.call(caller, FIND_SETTINGS, { query: 'about.automatic.name' })
    expect(res.isError).not.toBe(true)
    const structured = res.structuredContent as {
      rows: Array<{ id: string; place: string }>
    }
    const row = structured.rows.find((item) => item.id === 'about.automatic')
    expect(row).toBeDefined()
    expect(row?.place).toContain('sections.updates')
    expect(row?.place).not.toContain('sections.about')
  })
})

describe('SettingsTools direct-config fast-path, high-risk confirmation, and bot_work refusal', () => {
  const caller = { sessionId: 'bot-main-1', agentId: 'codex' as const, project: '/bot-space' }

  function makeBotSettingsTools(options: {
    directAccess: boolean
    fullAccess?: boolean
    isBotWork?: boolean
    askDecision?: 'change' | 'keep'
  }) {
    let file: SettingsFile = structuredClone(DEFAULT_SETTINGS)
    const askSpy = vi.fn(() => ({
      entryId: 'ask-1',
      answer: Promise.resolve({ decision: options.askDecision ?? 'change' }),
    }))
    const recordedSpy = vi.fn(() => 'rec-1')
    const applySpy = vi.fn(async (patch: SettingsPatch) => {
      file = {
        ...file,
        ...(patch.general ? { general: { ...file.general, ...patch.general } } : {}),
        ...(patch.cloud ? { cloud: { ...file.cloud, ...patch.cloud } } : {}),
        ...(patch.proxy ? { proxy: patch.proxy } : {}),
        ...(patch.startedSessions
          ? { startedSessions: { ...file.startedSessions, ...patch.startedSessions } }
          : {}),
        ...(patch.bots ? { bots: { ...file.bots, ...patch.bots } } : {}),
        ...(patch.remote?.direct
          ? {
              remote: {
                ...file.remote,
                direct: { ...file.remote.direct, ...patch.remote.direct },
              },
            }
          : {}),
        ...(patch.disabledAgents ? { disabledAgents: patch.disabledAgents } : {}),
        ...(patch.mcp?.kettu?.off
          ? { mcp: { ...file.mcp, kettu: { ...file.mcp.kettu, off: patch.mcp.kettu.off } } }
          : {}),
        ...(patch.agentProxies
          ? {
              agentProxies: {
                ...file.agentProxies,
                ...Object.fromEntries(
                  Object.entries(patch.agentProxies).filter(([, value]) => value !== null),
                ),
              },
            }
          : {}),
        ...(patch.browser ? { browser: { ...file.browser, ...patch.browser } } : {}),
      }
      return { file: structuredClone(file), facts: {}, desktop: true }
    })
    const setMemorySpy = vi.fn(async () => {})
    const deps: SettingsToolsDeps = {
      platform: 'darwin',
      read: async () => ({ file: structuredClone(file), facts: {}, desktop: true }),
      apply: applySpy,
      setPluginSetting: vi.fn(async () => {}),
      setMemorySetting: setMemorySpy,
      local: async () => ({
        agents: [
          { id: 'codex', name: 'Codex', harnessId: 'codex' },
          { id: 'pi', name: 'Pi', harnessId: 'pi' },
        ],
        harnesses: [
          { id: 'codex', name: 'Codex' },
          { id: 'pi', name: 'Pi' },
        ],
        modes: {
          codex: [
            { value: 'read-only', name: 'Read only' },
            { value: 'agent-full-access', name: 'Full access' },
          ],
        },
        plugins: [],
        memoryBackends: [
          {
            id: 'plugin:p0123456789ab:mem0',
            name: 'Mem0',
            layers: ['global', 'project', 'bot'],
          },
        ],
        facts: {
          'memory.defaultBackend': 'builtin',
          'memory.layerOverrides.global': null,
          'memory.layerOverrides.project': null,
          'memory.layerOverrides.bot': null,
        },
      }),
      directAccess: () => options.directAccess,
      fullAccess: () => options.fullAccess === true,
      isBotWork: options.isBotWork !== undefined ? () => options.isBotWork! : undefined,
      ask: askSpy,
      recorded: recordedSpy,
      settle: vi.fn(),
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    }
    return {
      tools: new SettingsTools(deps),
      askSpy,
      recordedSpy,
      applySpy,
      setMemorySpy,
      readFile: () => file,
    }
  }

  it('applies ordinary settings directly with inline Undo when directAccess is true', async () => {
    const h = makeBotSettingsTools({ directAccess: true })
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'general.session-titles', value: false },
        { id: 'advanced.proxy', value: 'http://127.0.0.1:7890' },
        { id: 'agents.proxy:codex', value: 'direct' },
        { id: 'browser.proxy', value: 'direct' },
        { id: 'general.cloud', value: false },
        { id: 'agents.enabled:codex', value: false },
        { id: 'agents.kettu-mcp:codex', value: false },
        { id: 'remote.direct-port', value: 45678 },
        { id: 'agents.started-working', value: 12 },
        { id: 'agents.bots-max-concurrent', value: 10 },
      ],
    })
    expect(res.isError).not.toBe(true)
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.applySpy).toHaveBeenCalledTimes(1)
    expect(h.recordedSpy).toHaveBeenCalledTimes(1)
    expect(h.readFile().general.sessionTitles).toBe(false)
    expect(h.readFile().proxy).toMatchObject({ mode: 'custom', url: 'http://127.0.0.1:7890' })
    expect(h.readFile().cloud.enabled).toBe(false)
    expect(h.readFile().remote.direct.port).toBe(45678)
    expect(h.readFile().startedSessions.working).toBe(12)
    expect(h.readFile().bots.maxConcurrent).toBe(10)
  })

  it('still requires confirmation card for high-risk security boundary settings even when directAccess is true', async () => {
    const highRiskCases: Array<{ id: string; value: boolean | string }> = [
      { id: 'general.agent-passwords', value: true },
      { id: 'computer-use.enabled', value: true },
      { id: 'browser.default-engine', value: 'extension' },
      { id: 'browser.isolate-tabs', value: false },
      { id: 'agents.start-mode:codex', value: 'agent-full-access' },
      { id: 'agents.pi-permission-modes:pi', value: true },
      { id: 'remote.remote', value: true },
      { id: 'remote.direct', value: false },
      { id: 'remote.direct-web', value: true },
      { id: 'remote.discoverable', value: false },
      { id: 'remote.relay', value: false },
      { id: 'remote.own-relay', value: true },
      { id: 'about.source', value: 'github' },
      { id: 'memory.defaultBackend', value: 'plugin:p0123456789ab:mem0' },
      { id: 'memory.layerOverrides.global', value: 'plugin:p0123456789ab:mem0' },
      { id: 'memory.layerOverrides.project', value: 'plugin:p0123456789ab:mem0' },
      { id: 'memory.layerOverrides.bot', value: 'plugin:p0123456789ab:mem0' },
    ]
    for (const item of highRiskCases) {
      const h = makeBotSettingsTools({ directAccess: true, askDecision: 'keep' })
      const res = await h.tools.call(caller, CHANGE_SETTINGS, { changes: [item] })
      expect(h.askSpy, item.id).toHaveBeenCalledTimes(1)
      expect(h.applySpy, item.id).not.toHaveBeenCalled()
      expect(h.setMemorySpy, item.id).not.toHaveBeenCalled()
      expect(res.structuredContent, item.id).toMatchObject({ changed: false })
    }

    // Once user confirms on the card, setMemorySetting is called cleanly.
    const approved = makeBotSettingsTools({ directAccess: true, askDecision: 'change' })
    const okRes = await approved.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'memory.defaultBackend', value: 'plugin:p0123456789ab:mem0' }],
    })
    expect(approved.askSpy).toHaveBeenCalledTimes(1)
    expect(approved.setMemorySpy).toHaveBeenCalledWith(
      'memory.defaultBackend',
      'plugin:p0123456789ab:mem0',
    )
    expect(okRes.structuredContent).toMatchObject({ changed: true })
  })

  it('requires confirmation card for ordinary settings when directAccess is false', async () => {
    const h = makeBotSettingsTools({ directAccess: false, askDecision: 'keep' })
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: false }],
    })
    expect(h.askSpy).toHaveBeenCalledTimes(1)
    expect(h.applySpy).not.toHaveBeenCalled()
    expect(res.structuredContent).toMatchObject({ changed: false })
  })

  it('refuses change_settings from bot_work sessions without posting a settings card', async () => {
    const h = makeBotSettingsTools({ directAccess: true, isBotWork: true })
    const res = await h.tools.call({ sessionId: 'bot-work-1', project: '/repo' }, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: false }],
    })
    expect(res.isError).toBe(true)
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.applySpy).not.toHaveBeenCalled()
    const first = res.content[0]
    expect(first && 'text' in first ? first.text : '').toMatch(/main conversation/i)
  })

  it('applies asksAlways settings directly in Full access even when directAccess is false or isBotWork is true', async () => {
    const h = makeBotSettingsTools({ directAccess: false, fullAccess: true, isBotWork: true })
    const res = await h.tools.call({ sessionId: 'full-1', project: '/repo' }, CHANGE_SETTINGS, {
      changes: [{ id: 'memory.defaultBackend', value: 'plugin:p0123456789ab:mem0' }],
    })
    expect(res.isError).toBeUndefined()
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.setMemorySpy).toHaveBeenCalledWith(
      'memory.defaultBackend',
      'plugin:p0123456789ab:mem0',
    )
    expect(h.recordedSpy).toHaveBeenCalledTimes(1)
    expect(res.structuredContent).toMatchObject({ changed: true })
  })
})

describe('SettingsTools find_settings changed', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('lists only the rows that left their default, with the default to go back to', async () => {
    const { tools, readFile } = makeTools({
      // Asks every time it changes, so a reset is never offered.
      general: { ...DEFAULT_SETTINGS.general, sendKey: 'mod-enter', strictPermissions: true },
    })
    const found = await tools.call(caller, FIND_SETTINGS, { changed: true })
    const { rows } = found.structuredContent as { rows: { id: string; default: unknown }[] }
    expect(rows.map(({ id }) => id)).toEqual(['general.send-key'])
    expect(rows[0]!.default).toBe('enter')
    await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: rows[0]!.id, value: rows[0]!.default }],
    })
    expect(readFile().general.sendKey).toBe('enter')
    const after = await tools.call(caller, FIND_SETTINGS, { changed: true })
    expect(after.structuredContent).toMatchObject({ rows: [] })
  })
})

describe('SettingsTools shortcuts', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }
  const change = (tools: SettingsTools, value: string) =>
    tools.call(caller, CHANGE_SETTINGS, { changes: [{ id: 'shortcuts.newSession', value }] })

  it('sets keys, refuses those in use and goes back to the default', async () => {
    const { tools, readFile } = makeTools()
    await change(tools, 'Mod+Alt+U')
    expect(readFile().shortcuts.overrides).toEqual({ newSession: 'Mod+Alt+U' })
    const taken = await change(tools, resolveShortcut('searchSessions'))
    expect(taken.isError).toBe(true)
    expect(readFile().shortcuts.overrides).toEqual({ newSession: 'Mod+Alt+U' })
    expect((await change(tools, 'U')).isError).toBe(true)
    await change(tools, '')
    expect(readFile().shortcuts.overrides).toEqual({})
  })
})

describe('SettingsTools secrets', () => {
  const caller = { sessionId: 's1', agentId: 'deepseek' as const, project: '/project' }
  const KEY = 'sk-live-0123456789abcdefWXYZ'

  type Decision = 'change' | 'keep' | 'expired' | 'ended'

  function makeSecretTools(
    options: {
      direct?: boolean
      decision?: Decision
      secretAccess?: boolean
      isBotWork?: boolean
      stored?: Record<string, string>
    } = {},
  ) {
    const stored = new Map(Object.entries(options.stored ?? {}))
    const ask = vi.fn<SettingsToolsDeps['ask']>(() => ({
      entryId: 'ask-1',
      answer: Promise.resolve({ decision: options.decision ?? 'change' }),
    }))
    const recorded = vi.fn<SettingsToolsDeps['recorded']>(() => 'rec-1')
    const settle = vi.fn<SettingsToolsDeps['settle']>(() => {})
    const setSecret = vi.fn(async (id: string, item: string, value: string | null) => {
      if (value === null) stored.delete(`${id}:${item}`)
      else stored.set(`${id}:${item}`, value)
    })
    const readSecret = vi.fn(
      async (id: string, item: string) => stored.get(`${id}:${item}`) ?? null,
    )
    const deps: SettingsToolsDeps = {
      platform: 'darwin',
      read: async () => ({ file: structuredClone(DEFAULT_SETTINGS), facts: {}, desktop: true }),
      apply: async () => ({ file: structuredClone(DEFAULT_SETTINGS), facts: {}, desktop: true }),
      setPluginSetting: vi.fn(async () => {}),
      local: async () => ({
        agents: [
          { id: 'deepseek', name: 'DeepSeek', harnessId: 'deepseek' },
          { id: 'codex', name: 'Codex', harnessId: 'codex' },
        ],
        harnesses: [
          { id: 'deepseek', name: 'DeepSeek' },
          { id: 'codex', name: 'Codex' },
        ],
        modes: {},
        plugins: [
          {
            id: 'p0123456789ab',
            title: 'Weather',
            settings: [{ key: 'token', type: 'secret', title: 'Token' }],
          },
        ],
        providers: [{ id: 'openai', name: 'OpenAI' }],
        facts: {
          'agents.api-key:deepseek': stored.has('agents.api-key:deepseek'),
          // Codex takes no key of Kettu's.
          'agents.api-key:codex': null,
          'plugins.secret:p0123456789ab:token': stored.has('plugins.secret:p0123456789ab:token'),
          'providers.key:openai': stored.has('providers.key:openai'),
        },
      }),
      directAccess: () => options.direct ?? true,
      secretAccess: () => options.secretAccess ?? true,
      isBotWork: () => options.isBotWork ?? false,
      setSecret,
      readSecret,
      ask,
      recorded,
      settle,
      open: () => true,
      words: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key),
      english: (key) => key,
    }
    return { tools: new SettingsTools(deps), ask, recorded, settle, setSecret, readSecret, stored }
  }

  type Harness = ReturnType<typeof makeSecretTools>

  /** Everything the tools handed the thread, as JSON, and the result. */
  function seen(h: Harness, result: unknown): string {
    return JSON.stringify([h.ask.mock.calls, h.recorded.mock.calls, h.settle.mock.calls, result])
  }

  const text = (result: { content: unknown[] }): string =>
    result.content.map((part) => (part as { text?: string }).text ?? '').join('\n')

  it('sets an agent API key only through a card, even with direct access', async () => {
    const h = makeSecretTools({ direct: true })
    const result = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.api-key:deepseek', value: `  ${KEY}  ` }],
    })
    expect(result.isError).not.toBe(true)
    expect(h.ask).toHaveBeenCalledTimes(1)
    expect(h.recorded).not.toHaveBeenCalled()
    expect(h.setSecret).toHaveBeenCalledWith('agents.api-key', 'deepseek', KEY)
    expect(h.settle).toHaveBeenCalledWith('s1', 'ask-1', { kind: 'changed' })
    const item = h.ask.mock.calls[0]![1].items[0]!
    expect(item.secret).toBe('write')
    expect(item.from.value).toBe(false)
    expect(item.to.value).toBe(true)
    expect(item.to.text).toContain('WXYZ')
    expect(seen(h, result)).not.toContain(KEY)
    expect(seen(h, result)).not.toContain(KEY.slice(0, -4))
  })

  it('sets plugin secrets and provider keys through the same card', async () => {
    const h = makeSecretTools()
    const result = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'plugins.secret:p0123456789ab:token', value: KEY },
        { id: 'providers.key:openai', value: 'short-key' },
      ],
    })
    expect(result.isError).not.toBe(true)
    expect(h.ask).toHaveBeenCalledTimes(1)
    expect(h.setSecret).toHaveBeenCalledWith('plugins.secret', 'p0123456789ab:token', KEY)
    expect(h.setSecret).toHaveBeenCalledWith('providers.key', 'openai', 'short-key')
    const items = h.ask.mock.calls[0]![1].items
    // A short secret shows none of its characters.
    expect(items[1]!.to.text).toBe('agentSettings.set')
    expect(seen(h, result)).not.toContain(KEY)
    expect(seen(h, result)).not.toContain('short-key')
  })

  it.each(['keep', 'expired', 'ended'] as const)(
    'writes nothing when the card is %s',
    async (decision) => {
      const h = makeSecretTools({ decision })
      const result = await h.tools.call(caller, CHANGE_SETTINGS, {
        changes: [{ id: 'agents.api-key:deepseek', value: KEY }],
      })
      expect(h.ask).toHaveBeenCalledTimes(1)
      expect(h.setSecret).not.toHaveBeenCalled()
      expect(result.structuredContent).toMatchObject({ changed: false })
      expect(seen(h, result)).not.toContain(KEY)
    },
  )

  it('clears a secret with null, and has nothing to clear when it is not set', async () => {
    const h = makeSecretTools({ stored: { 'agents.api-key:deepseek': KEY } })
    const result = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.api-key:deepseek', value: null }],
    })
    expect(result.isError).not.toBe(true)
    expect(h.setSecret).toHaveBeenCalledWith('agents.api-key', 'deepseek', null)
    const item = h.ask.mock.calls[0]![1].items[0]!
    expect(item.to).toEqual({ value: false, text: 'agentSettings.notSet' })
    expect(seen(h, result)).not.toContain(KEY)

    const again = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.api-key:deepseek', value: null }],
    })
    expect(again.structuredContent).toMatchObject({ changed: false })
    expect(h.ask).toHaveBeenCalledTimes(1)
  })

  it('refuses values that are no secret, without a card', async () => {
    for (const value of [123, true, { key: KEY }, '', '   ', 'two words', 'line\nbreak', 'nul\0']) {
      const h = makeSecretTools()
      const result = await h.tools.call(caller, CHANGE_SETTINGS, {
        changes: [{ id: 'agents.api-key:deepseek', value }],
      })
      expect(result.isError, JSON.stringify(value)).toBe(true)
      expect(h.ask).not.toHaveBeenCalled()
      expect(h.setSecret).not.toHaveBeenCalled()
    }
  })

  it('refuses an agent that takes no key, the Cloudflare account and Bot work sessions', async () => {
    const h = makeSecretTools()
    for (const id of ['agents.api-key:codex', 'sharing.cloudflare']) {
      const result = await h.tools.call(caller, CHANGE_SETTINGS, { changes: [{ id, value: KEY }] })
      expect(result.isError, id).toBe(true)
      expect(text(result), id).not.toContain(KEY)
    }
    const cloudflare = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'sharing.cloudflare', value: KEY }],
    })
    expect(text(cloudflare)).toMatch(/on the page/)
    const bot = makeSecretTools({ isBotWork: true })
    const refused = await bot.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.api-key:deepseek', value: KEY }],
    })
    expect(refused.isError).toBe(true)
    expect(h.ask).not.toHaveBeenCalled()
    expect(bot.ask).not.toHaveBeenCalled()
    expect(h.setSecret).not.toHaveBeenCalled()
  })

  it('offers no undo for a secret', async () => {
    const h = makeSecretTools({ stored: { 'agents.api-key:deepseek': KEY } })
    const item: SettingChangeItem = {
      id: 'agents.api-key:deepseek',
      place: 'Agents › DeepSeek',
      name: 'API key',
      from: { value: false, text: 'Not set' },
      to: { value: true, text: 'Set' },
      secret: 'write',
      section: 'agents',
      item: 'deepseek',
      row: 'api-key',
    }
    await expect(h.tools.undo('s1', [item])).rejects.toThrow(/undo/i)
    // An item written without the mark is refused as well.
    const unmarked = { ...item }
    delete unmarked.secret
    await expect(h.tools.undo('s1', [unmarked])).rejects.toThrow(/undo/i)
    expect(h.setSecret).not.toHaveBeenCalled()
  })

  it('lists secrets as set or not, and says an agent may set them through a card', async () => {
    const h = makeSecretTools({ stored: { 'providers.key:openai': KEY } })
    const found = await h.tools.call(caller, FIND_SETTINGS, { query: 'agents.key.row' })
    const { rows } = found.structuredContent as {
      rows: { id: string; valueText?: string; change: string }[]
    }
    expect(rows.find((row) => row.id === 'providers.key:openai')).toMatchObject({
      valueText: 'agentSettings.set',
      change: 'asks',
    })
    expect(rows.find((row) => row.id === 'agents.api-key:codex')?.change).toBe('no')
    expect(JSON.stringify(found)).not.toContain(KEY)
    expect(h.readSecret).not.toHaveBeenCalled()
  })

  describe('read_secret', () => {
    it('shows the value only after the user allows it, even with direct access', async () => {
      const h = makeSecretTools({ direct: true, stored: { 'agents.api-key:deepseek': KEY } })
      const result = await h.tools.call(caller, READ_SECRET, { id: 'agents.api-key:deepseek' })
      expect(result.isError).not.toBe(true)
      expect(h.ask).toHaveBeenCalledTimes(1)
      expect(text(result)).toContain(KEY)
      expect(result.structuredContent).toMatchObject({ revealed: true, value: KEY })
      const item = h.ask.mock.calls[0]![1].items[0]!
      expect(item.secret).toBe('read')
      expect(h.settle).toHaveBeenCalledWith('s1', 'ask-1', { kind: 'changed' })
      expect(
        JSON.stringify([h.ask.mock.calls, h.recorded.mock.calls, h.settle.mock.calls]),
      ).not.toContain(KEY)
    })

    it.each(['keep', 'expired', 'ended'] as const)(
      'gives no value when the card is %s',
      async (decision) => {
        const h = makeSecretTools({
          decision,
          stored: { 'plugins.secret:p0123456789ab:token': KEY },
        })
        const result = await h.tools.call(caller, READ_SECRET, {
          id: 'plugins.secret:p0123456789ab:token',
        })
        expect(h.ask).toHaveBeenCalledTimes(1)
        expect(result.structuredContent).toMatchObject({ revealed: false })
        expect(seen(h, result)).not.toContain(KEY)
      },
    )

    it('refuses Bot work, read-only and delegated sessions without a card', async () => {
      for (const options of [{ isBotWork: true }, { secretAccess: false }]) {
        const h = makeSecretTools({ ...options, stored: { 'providers.key:openai': KEY } })
        const result = await h.tools.call(caller, READ_SECRET, { id: 'providers.key:openai' })
        expect(result.isError, JSON.stringify(options)).toBe(true)
        expect(h.ask).not.toHaveBeenCalled()
        expect(h.readSecret).not.toHaveBeenCalled()
        expect(text(result)).not.toContain(KEY)
      }
    })

    it('says a secret that is not set has nothing to read, and refuses other rows', async () => {
      const h = makeSecretTools()
      const unset = await h.tools.call(caller, READ_SECRET, { id: 'providers.key:openai' })
      expect(unset.isError).not.toBe(true)
      expect(unset.structuredContent).toMatchObject({ revealed: false })
      for (const id of ['sharing.cloudflare', 'general.send-key', 'agents.api-key:codex']) {
        const refused = await h.tools.call(caller, READ_SECRET, { id })
        expect(refused.isError, id).toBe(true)
      }
      expect(h.ask).not.toHaveBeenCalled()
    })
  })
})
