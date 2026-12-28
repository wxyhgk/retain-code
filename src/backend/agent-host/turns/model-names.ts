// How an agent names a model of a model provider: "<provider id>/<model>", as people write it. The
// marker a stored choice carries is the app's own and never leaves for an agent; one that sends it
// back, from an older conversation, is still understood.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { decodeProviderModelChoice } from '@shared/agent-providers'

/** A marked choice inside a text, up to the slash after the provider's id. */
const MARKED = /kettu-provider:([A-Za-z0-9%._~-]+)\//g

/** A model's id as agents see it. */
export function plainModelName(value: string): string {
  const choice = decodeProviderModelChoice(value)
  return choice ? `${choice.providerId}/${choice.modelId}` : value
}

/**
 * The choice an agent means by `asked` among `values`: that very one, else the provider's model it
 * names in full, else the one provider's model with that name. Null when none or several fit.
 */
export function namedModel(values: readonly string[], asked: string): string | null {
  if (values.includes(asked)) return asked
  const full = values.find((value) => plainModelName(value) === asked)
  if (full !== undefined) return full
  const bare = values.filter((value) => decodeProviderModelChoice(value)?.modelId === asked)
  return bare.length === 1 ? bare[0]! : null
}

function plainText(text: string): string {
  if (!text.includes('kettu-provider:')) return text
  return text.replace(MARKED, (whole, id: string) => {
    try {
      return `${decodeURIComponent(id)}/`
    } catch {
      return whole
    }
  })
}

function plain(value: unknown): unknown {
  if (typeof value === 'string') return plainText(value)
  if (Array.isArray(value)) return value.map(plain)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [plainText(key), plain(item)]),
  )
}

/** A tool's result with every model named as agents see it. */
export function withPlainModels(result: CallToolResult): CallToolResult {
  return {
    ...result,
    content: result.content.map((item) =>
      item.type === 'text' ? { ...item, text: plainText(item.text) } : item,
    ),
    ...(result.structuredContent
      ? { structuredContent: plain(result.structuredContent) as Record<string, unknown> }
      : {}),
  }
}

/**
 * Parameters with each model an agent named turned into the choice it stands for: the `model` and
 * `models` beside an `agentId`, and those of its `change`.
 */
export function withModelChoices(
  value: unknown,
  choice: (agentId: string, model: string) => string,
  agent: string | null = null,
): unknown {
  if (Array.isArray(value)) return value.map((item) => withModelChoices(item, choice))
  if (typeof value !== 'object' || value === null) return value
  const o = value as Record<string, unknown>
  const agentId = typeof o.agentId === 'string' ? o.agentId : agent
  const named = (model: unknown): unknown =>
    agentId !== null && typeof model === 'string' ? choice(agentId, model) : model
  return Object.fromEntries(
    Object.entries(o).map(([key, item]) => {
      if (key === 'model') return [key, named(item)]
      if (key === 'models' && Array.isArray(item) && agentId !== null) return [key, item.map(named)]
      return [key, withModelChoices(item, choice, key === 'change' ? agentId : null)]
    }),
  )
}
