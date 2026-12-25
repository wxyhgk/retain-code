import { expect, it } from 'vitest'
import { modeOptionIdFor, rankedModesOf } from '@shared/permission-modes'
import type { AgentId, ConfigOption } from '@shared/thread'
import { asksForAll } from './asks'

const config = (agentId: AgentId, value: string): ConfigOption[] => [
  {
    id: modeOptionIdFor(agentId)!,
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [],
  },
]

it('takes only the modes that ask or change nothing for ones that ask', () => {
  const asking = (agentId: AgentId): string[] =>
    rankedModesOf(agentId as 'claude-code').filter((mode) =>
      asksForAll(agentId, config(agentId, mode)),
    )
  expect(asking('claude-code')).toEqual(['default', 'plan'])
  for (const agentId of ['claude-code', 'codex'] as const) {
    expect(asksForAll(agentId, config(agentId, 'no-such-mode'))).toBe(false)
    expect(asksForAll(agentId, [])).toBe(false)
  }
  expect(asksForAll('fake-agent', [])).toBe(false)
})
