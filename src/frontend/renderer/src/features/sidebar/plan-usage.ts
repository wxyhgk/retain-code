import type { PlanLimit } from '@shared/agent-host'
import { formatPlanReset, formatPlanResetShort } from '@shared/plan-limits'
import { COUNTDOWN_CATALOG, countdown } from '@renderer/lib/plan-countdown'

export { countdown }

export type UsageTone = 'low' | 'medium' | 'high' | 'critical'

/**
 * A usage level, as the context's ring and percentage show it: below 50% used, 50 to 79%, 80 to
 * 94%, and from 95% or once the limit is reached. It goes by the whole percentage shown, so "80%"
 * never sits beside the level below. A plan limit's bar takes limitLevel instead.
 */
export function usageTone(limit: Pick<PlanLimit, 'usedPercent' | 'state'>): UsageTone {
  const used = Math.round(limit.usedPercent ?? 0)
  if (limit.state === 'reached' || used >= 95) return 'critical'
  if (used >= 80) return 'high'
  if (used >= 50) return 'medium'
  return 'low'
}

/** A percentage's text color at each usage level. */
export const USAGE_TONE_TEXT: Record<UsageTone, string> = {
  low: 'text-tertiary',
  medium: 'text-tertiary',
  high: 'text-warning',
  critical: 'text-danger',
}

/**
 * Formats a plan limit window's reset time as a two-largest-unit relative countdown
 * (e.g. "Resets in 5d 19h" or "Resets in 4h 46m"); returns null once the reset has passed.
 */
export function planReset(at: number, now = Date.now()): string | null {
  return formatPlanReset(at, now, COUNTDOWN_CATALOG)
}

/** Compact reset countdown without the "Resets in" prefix ("5d 19h", "4h 46m"); null once passed. */
export function planResetShort(at: number, now = Date.now()): string | null {
  return formatPlanResetShort(at, now, COUNTDOWN_CATALOG)
}
