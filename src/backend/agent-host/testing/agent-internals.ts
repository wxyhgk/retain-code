// The part of an agent manager that owns a member, for tests that have to reach one: a spy on a
// method the parts call each other through goes on that part, which every call passes through.

import type { AgentManager } from '../agents'

export function agentPartOf<K extends keyof AgentManager>(
  agents: AgentManager,
  name: K,
): Pick<AgentManager, K> {
  const { core, parts } = agents as unknown as { core: object; parts: Record<string, object> }
  const owner = [core, ...Object.values(parts)].find((part) => name in part)
  if (!owner) throw new Error(`No part of the agent manager has ${String(name)}`)
  return owner as Pick<AgentManager, K>
}
