// One read of an agent's plan limits, and Codex's resets of them.

import type { ResetSpendCode } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

export class LimitReads {
  constructor(
    private readonly core: AgentCore,
    private readonly parts: Pick<AgentParts, 'usageLimits'>,
  ) {}

  /** Drops the reads of the reset credits that wait to be tried again, at quit. */
  shutdown(): void {
    for (const slot of this.core.slots.values()) {
      if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
  }

  /**
   * Spends one of Codex's reset credits, which cannot be undone, then reads the windows and the
   * credits again: both changed with it, so neither is edited here.
   */
  spendReset(
    agentId: AgentId,
    creditId: string,
    requestId: string,
  ): Promise<{ code: ResetSpendCode }> {
    return this.parts.usageLimits.spendReset(agentId, creditId, requestId)
  }

  /**
   * The account the default Antigravity agent's shared sign-in was changed to outside Kettu, until
   * the user accepts it with `accept`; null when it is the one they know. An agent with a sign-in
   * of its own never has one. Clients ask before they send a message.
   */
  checkSharedAccount(agentId: AgentId, accept?: string): Promise<string | null> {
    return this.parts.usageLimits.checkSharedAccount(agentId, accept)
  }
}
