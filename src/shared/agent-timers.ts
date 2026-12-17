// An agent's own timers: it asks to be woken in its own session later, with a note to itself.

/** A timer that still waits, as the session shows it. */
export interface AgentTimer {
  id: string
  sessionId: string
  /** What the agent told itself to do once woken. */
  note: string
  createdAt: number
  /** When it wakes the session. */
  at: number
}

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export const AGENT_TIMER_LIMITS = {
  /** Timers one session may have waiting at once. */
  perSession: 5,
  minDelayMs: MINUTE,
  maxAheadMs: 7 * DAY,
  /** A timer that comes due later than this, as after days with Kettu closed, is dropped. */
  maxLateMs: DAY,
  /** Wake-ups in a row, with no message from the user between them, timers still waiting included. */
  wakesInRow: 10,
  noteChars: 1_000,
} as const

export const AGENT_TIMER_ID = /^tm-[0-9a-f]{8}$/
