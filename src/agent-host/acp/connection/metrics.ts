// The timings of each turn and step, from agy's transcript or from the updates of other agents.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { TokenTotals } from '@shared/thread'
import { AcpMetrics } from '../acp-metrics'
import { AgyMetrics, agyStepReader } from '../agy-metrics'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

export class AcpTurnMetrics {
  /** Per-step timing and transcript metrics reader for Antigravity (agy) sessions. */
  private readonly agyMetrics: AgyMetrics | null = null
  /** Generic stream timing and token metrics tracker for all non-agy ACP harnesses. */
  private readonly acpMetrics: AcpMetrics | null = null

  constructor(
    deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'stores'>,
  ) {
    if (!core.agy) {
      this.acpMetrics = new AcpMetrics({
        target: (id) => this.core.targets.get(id),
      })
    }
    if (core.agy) {
      this.agyMetrics = new AgyMetrics(
        deps.hooks.agyStepReader ??
          agyStepReader(deps.hooks.home, (id) => this.parts.stores.agyAppDataDirOf(id)),
        {
          target: (id) => this.core.targets.get(id),
        },
      )
    }
  }

  onNewSession(sessionId: string): void {
    this.agyMetrics?.onNewSession(sessionId)
  }

  onExistingSession(sessionId: string): void {
    this.agyMetrics?.onExistingSession(sessionId)
  }

  /** Reads where agy's transcript stands before a turn, when agy is the agent. */
  preparePrompt(sessionId: string): Promise<void> | undefined {
    return this.agyMetrics?.preparePrompt(sessionId)
  }

  onPromptStart(sessionId: string): void {
    this.acpMetrics?.onPromptStart(sessionId)
  }

  onStepTokens(sessionId: string, tokens: TokenTotals): void {
    this.acpMetrics?.onStepTokens(sessionId, tokens)
  }

  /** Times an update of a live session. */
  onUpdate(sessionId: string, update: SessionUpdate, replaying: boolean): void {
    this.agyMetrics?.onUpdate(sessionId, update, replaying)
    if (!replaying && this.acpMetrics) {
      if (
        update.sessionUpdate === 'agent_message_chunk' ||
        update.sessionUpdate === 'agent_thought_chunk'
      ) {
        this.acpMetrics.onOutput(sessionId)
      } else if (
        update.sessionUpdate === 'tool_call' ||
        update.sessionUpdate === 'tool_call_update'
      ) {
        const done = update.status === 'completed' || update.status === 'failed'
        this.acpMetrics.onToolState(sessionId, update.toolCallId, done)
      }
    }
  }

  /** Times an update that arrived before its session was registered, for agy only. */
  onAgyUpdate(sessionId: string, update: SessionUpdate, replaying: boolean): void {
    this.agyMetrics?.onUpdate(sessionId, update, replaying)
  }

  onPromptEnd(sessionId: string, stopReason: string, tokens: TokenTotals | null): void {
    this.agyMetrics?.onPromptEnd(sessionId, stopReason)
    this.acpMetrics?.onPromptEnd(sessionId, stopReason, tokens)
  }

  /** Forgets a session Kettu let go of. */
  forget(sessionId: string): void {
    this.agyMetrics?.forget(sessionId)
    this.acpMetrics?.forget(sessionId)
  }

  close(): void {
    this.agyMetrics?.stop()
    this.acpMetrics?.stop()
  }
}
