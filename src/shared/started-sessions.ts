// How far an agent's sessions may go starting sessions of their own through Kettu's session tools:
// a host's optional guardrails, unlimited by default and configurable in Settings › Agents.

/**
 * Optional per-starter session limits; null means unlimited.
 * - `working`: concurrent working child sessions (local + remote combined).
 * - `reports`: completion reports allowed to wake a session since the user last wrote there.
 * - `unarchived`: unarchived child sessions kept open per parent session.
 * - `tokens`: tokens one started session may use before it is stopped, those read back from the
 *   prompt cache aside.
 * - `refuseRepeats`: refuse a task nearly identical to one the same session started that still runs.
 */
export interface StartedSessionLimits {
  working: number | null
  reports: number | null
  unarchived: number | null
  tokens: number | null
  refuseRepeats: boolean
}

export const STARTED_LIMIT_KEYS = ['working', 'reports', 'unarchived', 'tokens'] as const
export type StartedLimitKey = (typeof STARTED_LIMIT_KEYS)[number]

export const DEFAULT_STARTED_LIMITS: Readonly<StartedSessionLimits> = {
  working: null,
  reports: null,
  unarchived: null,
  tokens: null,
  refuseRepeats: false,
}

/** Legacy default limits used for one-time migration of existing settings.json files to unlimited. */
export const LEGACY_DEFAULT_STARTED_LIMITS = {
  working: 3,
  reports: 10,
} as const

/** What each limit may be. The top keeps a typo from lifting a limit for good. */
const COUNT_RANGE = { min: 1, max: 100 } as const
export const STARTED_LIMIT_RANGES: Readonly<
  Record<StartedLimitKey, { readonly min: number; readonly max: number }>
> = {
  working: COUNT_RANGE,
  reports: COUNT_RANGE,
  unarchived: COUNT_RANGE,
  tokens: { min: 10_000, max: 100_000_000 },
}

export function isStartedLimit(key: StartedLimitKey, value: unknown): value is number {
  const { min, max } = STARTED_LIMIT_RANGES[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}
