import { harnessOf } from '@shared/agents'
import { effectiveModeOf, isRankedHarness, permissionModeRank } from '@shared/permission-modes'
import type { AgentId, ConfigOption } from '@shared/thread'

/**
 * Whether an agent in this configuration asks before each command and change. An agent whose modes
 * nobody ranked may do anything by itself, so it counts as one that does not ask.
 */
export function asksForAll(agentId: AgentId, config: readonly ConfigOption[]): boolean {
  const harness = harnessOf(agentId)
  const mode = effectiveModeOf(agentId, config)?.value
  return isRankedHarness(harness) && mode !== undefined && permissionModeRank(harness, mode) === 1
}
