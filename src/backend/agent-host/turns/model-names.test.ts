import { describe, expect, it } from 'vitest'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { AgentOptions } from '@shared/agent-host'
import { namedModel, plainModelName, withModelChoices, withPlainModels } from './model-names'
import { offered, pickedValues } from './started-options'

const ASTRA = encodeProviderModelChoice('lmt', 'gpt-6.3-astra')
const OTHER = encodeProviderModelChoice('other one', 'gpt-6.3-astra')
const FLASH = encodeProviderModelChoice('other one', 'vendor/flash')

describe('how agents name a provider’s model', () => {
  it('is provider and model, without the marker of the stored choice', () => {
    expect(plainModelName(ASTRA)).toBe('lmt/gpt-6.3-astra')
    expect(plainModelName(FLASH)).toBe('other one/vendor/flash')
    expect(plainModelName('opus')).toBe('opus')
  })

  it('finds the choice by its stored value, in full, or bare when only one has it', () => {
    const values = ['opus', ASTRA, OTHER, FLASH]
    expect(namedModel(values, ASTRA)).toBe(ASTRA)
    expect(namedModel(values, 'lmt/gpt-6.3-astra')).toBe(ASTRA)
    expect(namedModel(values, 'vendor/flash')).toBe(FLASH)
    expect(namedModel(values, 'gpt-6.3-astra')).toBeNull()
    expect(namedModel(values, 'opus')).toBe('opus')
    expect(namedModel(values, 'gone')).toBeNull()
  })

  it('leaves no marker in a tool’s result', () => {
    const result = withPlainModels({
      content: [{ type: 'text', text: `Runs on ${ASTRA}, not ${FLASH}.` }],
      structuredContent: { models: [{ id: FLASH }], levels: { [ASTRA]: 1 } },
    })
    expect(JSON.stringify(result)).not.toContain('kettu')
    expect(result.structuredContent).toEqual({
      models: [{ id: 'other one/vendor/flash' }],
      levels: { 'lmt/gpt-6.3-astra': 1 },
    })
  })

  it('turns the models of an action’s parameters into choices, but not a provider’s own', () => {
    const choice = (_agent: string, model: string) =>
      model === 'lmt/gpt-6.3-astra' ? ASTRA : model
    expect(
      withModelChoices(
        {
          patch: { general: { lightModel: { agentId: 'codex', model: 'lmt/gpt-6.3-astra' } } },
          pins: { agentId: 'codex', models: ['lmt/gpt-6.3-astra', 'gpt-6'] },
          bound: { agentId: 'codex', choice: { model: 'lmt/gpt-6.3-astra' } },
        },
        choice,
      ),
    ).toEqual({
      patch: { general: { lightModel: { agentId: 'codex', model: ASTRA } } },
      pins: { agentId: 'codex', models: [ASTRA, 'gpt-6'] },
      bound: { agentId: 'codex', choice: { model: 'lmt/gpt-6.3-astra' } },
    })
  })
})

describe('a model whose provider has no key', () => {
  const options: AgentOptions = {
    agentId: 'codex',
    config: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-6',
        choices: [
          { value: 'gpt-6', name: 'GPT-6' },
          { value: ASTRA, name: 'LMT · Astra', keyMissing: true },
        ],
      },
    ],
    levels: {},
    remembered: {},
    observedAt: 0,
  }

  it('says so in the list, and starts nothing', () => {
    expect(offered(options).models?.map(({ name }) => name)).toEqual([
      'GPT-6',
      'LMT · Astra (no API key set)',
    ])
    const picked = pickedValues(
      options,
      {},
      { model: 'lmt/gpt-6.3-astra' },
      { id: 'codex', name: 'Codex' },
    )
    expect('error' in picked && picked.error).toContain('providers.key:lmt')
  })
})
