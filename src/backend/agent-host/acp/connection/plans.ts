// The plans agy writes in Plan mode and OMP writes in its plan mode, shown at the turn's end for
// the user to approve.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { PermissionOption } from '@shared/thread'
import { optionAnswer, type PermissionAnswer, type SessionTarget } from '../../connection'
import { t } from '../../i18n'
import { planRevision } from '../../turns/plan-revision'
import {
  addEntry,
  findToolEntryId,
  isEntryOccupied,
  type MapperOutput,
  mergeConfig,
} from '../../session-updates'
import {
  approved,
  buildMode,
  currentMode,
  KEEP_PLANNING,
  MODE_OPTION,
  PLAN_MODE,
  planOptions,
  planWrite,
} from '../agy-plan'
import { OMP_PLAN_MODE } from '../omp-access'
import { extractOmpPlanWrite } from '../omp-elicitation'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** agy's plan files in a session: the calls of this turn that write one, and what they wrote. */
interface AgyPlans {
  calls: Map<string, string>
  written: { toolCallId: string; file: string } | null
  /** The plan an earlier turn wrote, which a rewrite need not mark for review again. */
  last: string | null
}

/** A plan agy wrote in a turn, as the entry that shows it. */
interface AgyPlan {
  entryId: string
  toolCallId: string
  file: string
  markdown: string
  options: PermissionOption[]
}

export class AcpPlans {
  /** agy's plan files, by session. */
  readonly agyPlans = new Map<string, AgyPlans>()

  readonly agyPlanTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** The mode each agy session was in before it entered Plan mode, which a plan builds in. */
  readonly agyBuildModes = new Map<string, string>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'access' | 'config' | 'omp'>,
  ) {}

  /** Notes a call that writes a session's plan file (agy artifacts or OMP `local://*.md`). */
  notePlanWrite(sessionId: string, update: SessionUpdate): void {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (this.core.omp) {
      const access = this.parts.omp.ompAccessOf(sessionId)
      if (access && (access.mode === OMP_PLAN_MODE || access.switchingTo === OMP_PLAN_MODE)) {
        const plan = extractOmpPlanWrite(update)
        if (plan !== null) access.lastPlanMarkdown = plan
      }
    }
    const plans = this.agyPlans.get(sessionId)
    if (!plans || !this.core.prompting.has(sessionId)) return
    const file = plans.calls.get(update.toolCallId) ?? planWrite(update, sessionId, plans.last)
    if (file === null) return
    plans.calls.set(update.toolCallId, file)
    if (update.status === 'completed') plans.written = { toolCallId: update.toolCallId, file }
  }

  /**
   * Ends a Plan mode turn that wrote agy's plan with the plan, read from agy's file, as an entry
   * that the user is asked to approve once the turn is over.
   */
  async showPlan(sessionId: string): Promise<void> {
    const plans = this.agyPlans.get(sessionId)
    const written = plans?.written
    const target = this.core.targets.get(sessionId)
    if (!plans || !written || !target?.readAgentFile) return
    plans.last = written.file
    const access = this.parts.access.agyAccessOf(sessionId)
    if (
      (access?.switching !== null &&
        access?.switching !== undefined &&
        access.switching !== PLAN_MODE) ||
      (access?.pending !== null && access?.pending !== undefined && access.pending !== PLAN_MODE)
    ) {
      return
    }
    const { config } = target.context().thread.session
    if (currentMode(config) !== PLAN_MODE) return
    const options = planOptions(config, [
      this.agyBuildModes.get(sessionId) ?? null,
      target.startMode(),
    ])
    if (!options) return
    const markdown = await target.readAgentFile(written.file)
    if (
      markdown === null ||
      markdown.trim() === '' ||
      this.core.targets.get(sessionId) !== target
    ) {
      return
    }
    const ctx = target.context()
    // Its own entry: the call that wrote the file keeps its row when agy asked to write it.
    const toolId = findToolEntryId(ctx, written.toolCallId) ?? `t:${written.toolCallId}`
    const basePlanId = `${toolId}#plan`
    let entryId = basePlanId
    if (isEntryOccupied(ctx, entryId)) {
      for (let n = 2; ; n++) {
        const candidate = `${basePlanId}#${n}`
        if (!isEntryOccupied(ctx, candidate)) {
          entryId = candidate
          break
        }
      }
    }
    ctx.scope?.claimed?.add(entryId)
    const out: MapperOutput = { patches: [], effects: [] }
    addEntry(ctx, out, {
      kind: 'tool',
      id: entryId,
      title: t('antigravity.plan.title'),
      toolKind: 'switch_mode',
      status: 'completed',
      content: [{ type: 'markdown', markdown }],
      locations: [],
      permission: null,
      permissionResult: null,
      planVersion: planRevision(ctx.thread, entryId).version,
    })
    target.apply(out)
    const plan = { entryId, toolCallId: written.toolCallId, file: written.file, markdown, options }
    // The host ends the turn once the prompt has answered.
    this.clearAgyPlanTimer(sessionId)
    const timer = setTimeout(() => {
      if (this.agyPlanTimers.get(sessionId) === timer) this.agyPlanTimers.delete(sessionId)
      void this.proposePlan(sessionId, target, plan)
    }, 0)
    this.agyPlanTimers.set(sessionId, timer)
  }

  clearAgyPlanTimer(sessionId: string): void {
    const timer = this.agyPlanTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.agyPlanTimers.delete(sessionId)
  }

  /**
   * Asks the user about agy's plan: build in a mode, which switches to it and sends what agy's
   * own terminal sends on approval, or keep planning in Plan mode with a note as the next message.
   */
  private async proposePlan(
    sessionId: string,
    target: SessionTarget,
    plan: AgyPlan,
  ): Promise<void> {
    // A turn that started meanwhile means the user went on without answering.
    if (
      this.core.targets.get(sessionId) !== target ||
      this.core.isClosed ||
      this.core.prompting.has(sessionId)
    ) {
      return
    }
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        {
          toolCallId: plan.toolCallId,
          toolEntryId: plan.entryId,
          output: { patches: [], effects: [] },
          options: plan.options,
          plan: plan.markdown,
        },
        // Nothing of agy's waits on the answer; the host settles the request when it must.
        new AbortController().signal,
      )
    } catch {
      return
    }
    const picked = optionAnswer(answer)
    if (picked === 'cancelled') return
    const mode = buildMode(picked.optionId)
    if (mode !== null) {
      try {
        const config = await this.parts.config.setConfigOption(sessionId, MODE_OPTION, mode)
        target.apply({
          patches: [
            {
              op: 'session.update',
              changes: { config: mergeConfig(target.context().thread.session.config, config) },
            },
          ],
          effects: [],
        })
      } catch (error) {
        // The build still runs, in Plan mode, which asks before each change as Default does.
        this.deps.hooks.log('warn', `Could not switch agy to ${mode}: ${(error as Error).message}`)
      }
      target.send(approved(plan.file), { approval: true })
    } else if (picked.optionId === KEEP_PLANNING && picked.note) {
      target.send(picked.note)
    }
  }

  /** Starts following the plan files a turn of agy session `sessionId` writes. */
  startPlanTurn(sessionId: string): void {
    const plans = this.agyPlans.get(sessionId)
    this.agyPlans.set(sessionId, {
      calls: new Map(),
      written: null,
      last: plans?.last ?? null,
    })
  }

  /** Remembers the mode an agy session leaves for planning, to go back to. */
  rememberBuildMode(sessionId: string, mode: string): void {
    this.agyBuildModes.set(sessionId, mode)
  }

  /** Forgets a session Kettu let go of. */
  forget(sessionId: string): void {
    this.agyPlans.delete(sessionId)
    this.clearAgyPlanTimer(sessionId)
    this.agyBuildModes.delete(sessionId)
  }

  close(): void {
    for (const timer of this.agyPlanTimers.values()) clearTimeout(timer)
    this.agyPlanTimers.clear()
  }
}
