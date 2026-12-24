// Carrying on by itself, where the user turned that on, a session a crash or an ordinary restart
// cut off: which ones, and what they are told.

import { PRODUCT_NAME } from '@shared/product'
import type { SessionInterrupted } from '@shared/thread'

/** Older work is left for the user: what it was about has likely moved on. */
export const RESTART_RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** A session carried on this often within the window may be what takes Kettu down. */
export const RESTART_RESUME_LOOP_MAX = 3
export const RESTART_RESUME_LOOP_MS = 5 * 60 * 1000

/** Tolerates a small clock change, not a time far ahead. */
const FUTURE_SKEW_MS = 60 * 1000

export function isFreshInterruption(interrupted: SessionInterrupted, now: number): boolean {
  return interrupted.at <= now + FUTURE_SKEW_MS && now - interrupted.at <= RESTART_RESUME_MAX_AGE_MS
}

/** The times with this one added, or null when the session was carried on too often lately. */
export function nextAutoResumes(
  times: readonly number[] | undefined,
  now: number,
): number[] | null {
  // A time ahead of the clock counts too: the clock went back, and the guard only errs to stopping.
  const recent = (times ?? []).filter((at) => now - at < RESTART_RESUME_LOOP_MS)
  if (recent.length >= RESTART_RESUME_LOOP_MAX) return null
  return [...recent, now]
}

/**
 * The prompt. What was started may have finished or still run, so nothing that changes something
 * is done twice on a guess. After T3 Code's restart continuation (MIT, Copyright (c) 2026 T3 Tools
 * Inc., https://github.com/pingdotgg/t3code).
 */
export function restartResumePrompt(interrupted: SessionInterrupted): string {
  const what =
    interrupted.reason === 'crash'
      ? `${PRODUCT_NAME} exited unexpectedly`
      : `${PRODUCT_NAME} restarted`
  const when = interrupted.waitingBackground
    ? 'while this session was waiting on background tasks or subagents'
    : 'in the middle of your last turn'
  return (
    `${what} ${when}. ${PRODUCT_NAME} is sending this by itself; the user may not be watching. ` +
    'Carry on from where you were cut off. Commands and operations you had started may have ' +
    'finished, or may still be running. Before you repeat any step that changes something, such as ' +
    'writing files, installing, submitting a job, pushing or sending, first check that it did not ' +
    'take effect and is not still running. If you cannot tell, say so and do not repeat it. Do not ' +
    'redo finished steps.'
  )
}
