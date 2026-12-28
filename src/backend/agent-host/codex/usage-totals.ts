// Codex's token counts: added up, compared, and as the thread shows them.

import type { TokenTotals } from '@shared/thread'
import type { TokenUsageBreakdown } from './protocol'

export function totals(usage: TokenUsageBreakdown): TokenTotals {
  return {
    total: usage.totalTokens,
    // Codex counts the cached and cache-written input in its input; Kettu counts them apart.
    input: Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteInputTokens),
    output: usage.outputTokens,
    thought: usage.reasoningOutputTokens,
    cacheRead: usage.cachedInputTokens,
    cacheWrite: usage.cacheWriteInputTokens,
  }
}

export function addUsage(
  sum: TokenUsageBreakdown | null,
  next: TokenUsageBreakdown,
): TokenUsageBreakdown {
  if (!sum) return { ...next }
  return {
    totalTokens: sum.totalTokens + next.totalTokens,
    inputTokens: sum.inputTokens + next.inputTokens,
    cachedInputTokens: sum.cachedInputTokens + next.cachedInputTokens,
    cacheWriteInputTokens: sum.cacheWriteInputTokens + next.cacheWriteInputTokens,
    outputTokens: sum.outputTokens + next.outputTokens,
    reasoningOutputTokens: sum.reasoningOutputTokens + next.reasoningOutputTokens,
  }
}

export function sameUsage(a: TokenUsageBreakdown, b: TokenUsageBreakdown): boolean {
  return (
    a.totalTokens === b.totalTokens &&
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.cacheWriteInputTokens === b.cacheWriteInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens
  )
}
