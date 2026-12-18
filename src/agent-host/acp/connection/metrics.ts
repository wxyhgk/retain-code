// The timings of each turn and step, from agy's transcript or from the updates of other agents.

import { AcpMetrics } from '../acp-metrics'
import { AgyMetrics, agyStepReader } from '../agy-metrics'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

export class AcpTurnMetrics {
  /** Per-step timing and transcript metrics reader for Antigravity (agy) sessions. */
  readonly agyMetrics: AgyMetrics | null = null
  /** Generic stream timing and token metrics tracker for all non-agy ACP harnesses. */
  readonly acpMetrics: AcpMetrics | null = null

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
}
