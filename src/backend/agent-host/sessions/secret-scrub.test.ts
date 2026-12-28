import { describe, expect, it } from 'vitest'
import type { Patch, ThreadEntry, ToolEntry } from '@shared/thread'
import { SECRET_PLACEHOLDER, SecretScrub, SecretValues } from './secret-scrub'

const KEY = 'sk-live-0123456789abcdefWXYZ'

function tool(fields: Partial<ToolEntry>): ToolEntry {
  return {
    kind: 'tool',
    id: 't1',
    title: 'mcp__retaincode__change_settings',
    toolKind: 'other',
    status: 'pending',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...fields,
  }
}

/** A thread that applies what the scrubber lets through, as `emit()` does. */
function thread(values = new SecretValues()) {
  const scrub = new SecretScrub(values)
  const scope = {}
  const byId: Record<string, ThreadEntry> = {}
  const emit = (patch: Patch): Patch => {
    const out = scrub.scrub(scope, patch, (id) => byId[id])
    if (out.op === 'entry.add') byId[out.entry.id] = out.entry
    if (out.op === 'entry.update') {
      byId[out.id] = { ...byId[out.id]!, ...out.changes } as ThreadEntry
    }
    return out
  }
  return { emit, byId, values }
}

const changes = (list: { id: string; value: unknown }[]) => JSON.stringify({ changes: list })

describe('SecretScrub', () => {
  it('hides the key of a provider run_settings_action adds, also in input cut short', () => {
    const input = JSON.stringify({
      action: 'providers.create',
      params: { name: 'LMT', apiKey: KEY, headers: { 'x-team': KEY } },
    })
    const t = thread()
    const title = 'mcp__retaincode__run_settings_action'
    t.emit({ op: 'entry.add', entry: tool({ title, rawInput: input }) })
    expect(JSON.stringify(t.byId.t1)).not.toContain(KEY)
    expect(JSON.stringify(t.byId.t1)).toContain('LMT')
    t.emit({
      op: 'entry.add',
      entry: tool({ id: 't2', title, rawInput: input.slice(0, input.indexOf(KEY) + 20) }),
    })
    expect(JSON.stringify(t.byId.t2)).not.toContain('sk-live')
  })

  it('hides a script that calls run_settings_action with a key, whatever its title', () => {
    const script =
      'const r = await tools.retaincode.call_retaincode_tool({ tool: "run_settings_action", ' +
      `arguments: { action: "providers.create", params: { name: "LMT", apiKey: "${KEY}" } } })`
    const t = thread()
    t.emit({ op: 'entry.add', entry: tool({ title: 'execute', rawInput: script }) })
    expect(JSON.stringify(t.byId.t1)).not.toContain(KEY)
    t.emit({
      op: 'entry.update',
      id: 't1',
      changes: { title: 'retaincode.call_retaincode_tool', rawInput: script },
    })
    expect(JSON.stringify(t.byId.t1)).not.toContain(KEY)
  })

  it('hides a secret row’s value in change_settings’ input, also when it comes later', () => {
    const t = thread()
    t.emit({
      op: 'entry.add',
      entry: tool({ rawInput: changes([{ id: 'agents.api-key:deepseek', value: KEY }]) }),
    })
    expect(JSON.stringify(t.byId.t1)).not.toContain(KEY)
    expect(JSON.parse((t.byId.t1 as ToolEntry).rawInput!)).toEqual({
      changes: [{ id: 'agents.api-key:deepseek', value: SECRET_PLACEHOLDER }],
    })

    const later = thread()
    later.emit({ op: 'entry.add', entry: tool({ id: 't2', title: 'retaincode: change_settings' }) })
    const sent = later.emit({
      op: 'entry.update',
      id: 't2',
      changes: { rawInput: changes([{ id: 'providers.key:openai', value: KEY }]) },
    })
    expect(JSON.stringify(sent)).not.toContain(KEY)
    expect(JSON.stringify(later.byId.t2)).not.toContain(KEY)
  })

  it('hides it through the gateway and in a script that reads as no JSON', () => {
    const t = thread()
    t.emit({
      op: 'entry.add',
      entry: tool({
        title: 'mcp__retaincode__call_retaincode_tool',
        rawInput: JSON.stringify({
          tool: 'change_settings',
          arguments: { changes: [{ id: 'plugins.secret:p1:token', value: KEY }] },
        }),
      }),
    })
    expect(JSON.stringify(t.byId.t1)).not.toContain(KEY)
    t.emit({
      op: 'entry.add',
      entry: tool({
        id: 't2',
        title: 'kettu.change_settings',
        rawInput: `await tools.retaincode.change_settings({ changes: [{ id: 'agents.api-key:glm', value: '${KEY}' }] })`,
      }),
    })
    expect((t.byId.t2 as ToolEntry).rawInput).toBe(SECRET_PLACEHOLDER)
  })

  it('leaves change_settings’ other rows as they are, the same objects', () => {
    const t = thread()
    const patch: Patch = {
      op: 'entry.add',
      entry: tool({
        rawInput: changes([
          { id: 'general.send-key', value: 'mod-enter' },
          { id: 'agents.api-key:deepseek', value: null },
        ]),
      }),
    }
    expect(t.emit(patch)).toBe(patch)
  })

  it('hides read_secret’s result and its structured value, also when they come later', () => {
    const t = thread()
    t.emit({ op: 'entry.add', entry: tool({ title: 'mcp__retaincode__read_secret' }) })
    const message = `The user allowed you to see Agents › DeepSeek › API key. Its value:\n${KEY}\n`
    t.emit({
      op: 'entry.update',
      id: 't1',
      changes: {
        status: 'completed',
        content: [{ type: 'markdown', markdown: message }],
        structured: { message, revealed: true, id: 'agents.api-key:deepseek', value: KEY },
      },
    })
    const stored = t.byId.t1 as ToolEntry
    expect(JSON.stringify(stored)).not.toContain(KEY)
    expect(stored.structured).toMatchObject({ revealed: true, id: 'agents.api-key:deepseek' })
    expect(stored.structured).not.toHaveProperty('value')
    expect(t.emit({ op: 'entry.appendOutput', id: 't1', text: KEY })).toMatchObject({
      text: SECRET_PLACEHOLDER,
    })
  })

  it('hides a known secret wherever it shows up, such as an agent echoing it', () => {
    const values = new SecretValues()
    values.add(KEY)
    values.add('short')
    const t = thread(values)
    const sent = t.emit({ op: 'entry.appendText', id: 'a1', text: `Your key is ${KEY}.` })
    expect(sent).toEqual({
      op: 'entry.appendText',
      id: 'a1',
      text: `Your key is ${SECRET_PLACEHOLDER}.`,
    })
    const untouched: Patch = { op: 'entry.appendText', id: 'a1', text: 'a short word' }
    expect(t.emit(untouched)).toBe(untouched)

    values.setSource('providers', ['provider-key-0123456789'])
    const bash = t.emit({
      op: 'entry.add',
      entry: tool({ id: 't3', title: 'Bash', rawInput: 'curl -H "x: provider-key-0123456789"' }),
    })
    expect(JSON.stringify(bash)).not.toContain('provider-key-0123456789')
    values.setSource('providers', [])
    expect(values.list()).toEqual([KEY])
  })

  it('leaves every patch the same object when no secret is known', () => {
    const t = thread()
    const patches: Patch[] = [
      { op: 'entry.add', entry: tool({ id: 't5', title: 'Bash', rawInput: `echo ${KEY}` }) },
      { op: 'entry.update', id: 't5', changes: { status: 'completed' } },
      { op: 'entry.appendText', id: 'a1', text: KEY },
      { op: 'session.update', changes: { title: KEY } },
    ]
    for (const patch of patches) expect(t.emit(patch)).toBe(patch)
  })
})
