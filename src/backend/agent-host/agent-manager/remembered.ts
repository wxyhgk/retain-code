// What is written to disk of each agent and harness, to show it before they run again.

import type { AgentId } from '@shared/thread'
import type { AgentsFile, AgentUpdatesFile } from '../storage'
import type { Harness } from './harness'
import type { Slot } from './slot'

// A signed-out account is not kept: whether it is still signed out shows once the agent runs.
export function rememberedEntry(
  slot: Slot,
  officialDisabled = false,
): AgentsFile['agents'][AgentId] | null {
  const account = slot.account?.kind === 'none' ? null : slot.account
  const limits = officialDisabled ? [] : [...slot.limits.values()]
  const init = slot.initRecord
  const signIn = slot.answeredSignIn
  return account || limits.length > 0 || init || slot.apiKey || signIn
    ? {
        account,
        limits,
        ...(init ? { init } : {}),
        ...(slot.apiKey ? { apiKey: true } : {}),
        ...(signIn ? { signIn } : {}),
      }
    : null
}

export function rememberedJson(slot: Slot, officialDisabled = false): string {
  return JSON.stringify(rememberedEntry(slot, officialDisabled))
}

export function updateJson(h: Harness): string {
  return JSON.stringify(updateEntry(h))
}

export function updateEntry(h: Harness): AgentUpdatesFile['agents'][AgentId] {
  const runs = {
    ...(h.ran ? { ran: h.ran } : {}),
    ...(h.stay ? { stay: h.stay } : {}),
    ...(h.failed ? { failed: h.failed } : {}),
    ...(h.moved ? { moved: h.moved } : {}),
  }
  if (h.attemptedAt === null && Object.keys(runs).length === 0) return undefined
  return {
    checkedAt: h.checkedAt,
    attemptedAt: h.attemptedAt,
    latest: h.latest,
    ...(h.cliLatest ? { cli: h.cliLatest } : {}),
    ...(h.skipped ? { skipped: h.skipped } : {}),
    ...(h.cliSkipped ? { skippedCli: h.cliSkipped } : {}),
    ...runs,
  }
}
