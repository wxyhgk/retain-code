// What Claude Code's running totals and results say a turn spent, by model.

import type { TokenTotals } from '@shared/thread'
import type { ModelUsage, ResultMessage } from './sdk'

export function tokenTotals(usage: {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}): TokenTotals {
  const input = usage.input_tokens ?? 0
  const output = usage.output_tokens ?? 0
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  return {
    total: input + output + cacheRead + cacheWrite,
    input,
    output,
    thought: null,
    cacheRead,
    cacheWrite,
  }
}

function modelTotals(usage: ModelUsage): TokenTotals {
  return tokenTotals({
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_read_input_tokens: usage.cacheReadInputTokens,
    cache_creation_input_tokens: usage.cacheCreationInputTokens,
  })
}

/** What each model spent between two readings of the running totals. */
export function spentSince(
  now: Record<string, ModelUsage>,
  before: Record<string, ModelUsage>,
): Map<string, TokenTotals> {
  const spent = new Map<string, TokenTotals>()
  for (const [model, usage] of Object.entries(now)) {
    const was = before[model]
    const delta = modelTotals(usage)
    if (was) {
      const old = modelTotals(was)
      delta.input -= old.input
      delta.output -= old.output
      delta.cacheRead = (delta.cacheRead ?? 0) - (old.cacheRead ?? 0)
      delta.cacheWrite = (delta.cacheWrite ?? 0) - (old.cacheWrite ?? 0)
      delta.total -= old.total
    }
    if (delta.total > 0) spent.set(model, delta)
  }
  return spent
}

/**
 * What the first result after a resume adds. Its running totals go on from the history's, so what
 * those ended with is taken off, sub-agents and permission checks included. Where the history's
 * are unknown or do not fit, only the main thread's own usage is sure.
 */
export function spentSinceResume(
  totals: Record<string, ModelUsage>,
  inherited: Record<string, ModelUsage> | null,
  usage: ResultMessage['usage'] | undefined,
  model: string | null,
): Map<string, TokenTotals> {
  const own = tokenTotals(usage ?? {})
  if (inherited) {
    const spent = spentSince(totals, inherited)
    const follows = Object.entries(inherited).every(
      ([name, was]) => totals[name] && modelTotals(totals[name]).total >= modelTotals(was).total,
    )
    const total = [...spent.values()].reduce((sum, tokens) => sum + tokens.total, 0)
    if (follows && total >= own.total) return spent
  }
  return new Map([[model ?? 'claude', own]])
}
