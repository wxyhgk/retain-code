// The agent's session updates: routed to the session they are for, kept until it registers when
// they come early, and mapped to the thread.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { parseAgyInlineWarning } from '@shared/thread'
import type { SessionTarget } from '../../connection'
import { type MapperContext, type MapperOutput, mergeConfig } from '../../session-updates'
import { isActiveSubagentUpdate } from '../agy-subagents'
import { agyPlanUpdate, fromAgy, onAgyOwnFiles, unwrapAgyMcpTool } from '../agy-tools'
import { fromCodeMode } from '../code-mode'
import { fromCodebuddy, parseCodebuddyContextBreakdown } from '../codebuddy-tools'
import { mergeHermesModelConfig } from '../hermes-config'
import { ownCall, streamedWrite } from '../kettu-calls'
import { mapSessionUpdate } from '../mapper'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

// Updates for a session id nobody registered yet, such as the commands an agent sends right
// after answering `session/new`, wait here for the session to register.
const PENDING_SESSIONS = 32
const PENDING_UPDATES = 2_000
const PENDING_TTL_MS = 60_000

// OpenCode marks a subagent's updates, which it sends on the session the subagent runs under.
const CHILD_SESSION_META = 'opencode/child-session'
const CHILD_SESSIONS = 1_000
// Sessions Kettu closed: their late updates are dropped, not kept for a later register.
const CLOSED_SESSIONS = 256

export class AcpUpdates {
  readonly pending = new Map<string, { at: number; updates: SessionUpdate[] }>()
  readonly unregistered = new Set<string>()
  /** OpenCode's subagent sessions, to the session each runs under. */
  private readonly children = new Map<string, string>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      | 'access'
      | 'agyModels'
      | 'commands'
      | 'config'
      | 'context'
      | 'hidden'
      | 'metrics'
      | 'plans'
      | 'replies'
      | 'sessions'
      | 'subagents'
      | 'turns'
      | 'usage'
      | 'waits'
    >,
  ) {}

  map(sessionId: string, update: SessionUpdate, ctx: MapperContext): MapperOutput {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      if (
        (this.core.cursor ||
          this.core.agy ||
          this.core.hermes ||
          this.parts.config.legacyModelSessions.has(sessionId)) &&
        update.sessionUpdate === 'config_option_update'
      ) {
        const mapped = this.parts.config.config(update.configOptions, null)
        if (mapped.some((option) => option.category === 'model')) {
          this.parts.config.legacyModelSessions.delete(sessionId)
        }
        const mergedBase = mergeConfig(ctx.thread.session.config, mapped)
        const next = this.core.hermes
          ? mergeHermesModelConfig(mergedBase, this.parts.config.hermesConfigOption)
          : mergedBase
        if (this.core.agy) this.parts.agyModels.agySessionConfigs.set(sessionId, next)
        if (this.core.hermes || this.parts.config.legacyModelSessions.has(sessionId)) {
          this.parts.config.sessionModelConfigs.set(sessionId, next)
        }
        return {
          patches: [
            {
              op: 'session.update',
              changes: {
                config: next,
              },
            },
          ],
          effects: [],
        }
      }
      if (this.core.agy && update.sessionUpdate === 'available_commands_update') {
        this.parts.sessions.agyRawCommands.set(sessionId, update.availableCommands)
        if (update.availableCommands.some((cmd) => cmd.name.trim().toLowerCase() === 'usage')) {
          this.parts.usage.agyAcpUsageSupported = true
        }
        const cwd = this.parts.sessions.agyOpened.get(
          this.parts.subagents.agyRootOf(sessionId),
        )?.cwd
        return mapSessionUpdate(
          update,
          ctx,
          cwd ? this.parts.sessions.agySkillNames.get(cwd) : undefined,
        )
      }
      let mappedUpdate = update
      if (this.core.agy && update.sessionUpdate === 'usage_update' && !ctx.replaying) {
        const win = this.parts.context.windowStateOf(sessionId)
        if (
          win.acpSize !== null &&
          update.size !== win.acpSize &&
          update.size !== win.effectiveSize
        ) {
          win.effectiveSize = null
        }
        win.acpSize = update.size
        if (win.effectiveSize !== null && win.effectiveSize > 0) {
          mappedUpdate = { ...update, size: win.effectiveSize }
        }
      }
      const mapped = mapSessionUpdate(mappedUpdate, ctx)
      if (this.core.codebuddy && update.sessionUpdate === 'usage_update') {
        const model = ctx.thread.session.config.find((option) => option.category === 'model')?.value
        const breakdown = parseCodebuddyContextBreakdown(
          update,
          typeof model === 'string' && model ? model : null,
          ctx.now,
          ctx.thread.session.usage?.size ?? 0,
        )
        if (breakdown) {
          this.parts.context.codebuddyContext.set(sessionId, breakdown)
          if (!ctx.replaying) mapped.effects.push({ kind: 'contextRefresh' })
        }
      }
      return mapped
    }
    if (this.core.agy && onAgyOwnFiles(update, ctx)) return { patches: [], effects: [] }
    if (this.core.agy) {
      const plan = agyPlanUpdate(update, ctx)
      if (plan === 'suppress') return { patches: [], effects: [] }
      if (plan !== null) return mapSessionUpdate({ sessionUpdate: 'plan', ...plan }, ctx)
    }
    const shaped = this.core.agy
      ? fromAgy(unwrapAgyMcpTool(update, ctx.scope))
      : this.core.codebuddy
        ? fromCodebuddy(update, ctx)
        : this.core.naming === 'code'
          ? fromCodeMode(update)
          : update
    const call = ownCall(shaped, this.core.naming, ctx)
    const out = call
      ? mapSessionUpdate(call, this.core.withPlatform(ctx))
      : { patches: [], effects: [] }
    const write =
      this.deps.hooks.agentId === 'fake-agent' && !ctx.replaying ? streamedWrite(update) : null
    if (write) out.effects.push(write)
    return out
  }

  deliver(sessionId: string, update: SessionUpdate): void {
    if (this.parts.subagents.muted.has(sessionId)) return
    this.learnChild(sessionId, update)
    const target = this.core.targets.get(sessionId)
    this.parts.turns.countChunk(sessionId, update, target)
    if (target) {
      this.parts.plans.notePlanWrite(sessionId, update)
      const replaying = target.context().replaying
      if (
        this.core.agy &&
        !replaying &&
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text'
      ) {
        const captured = this.parts.usage.agyPromptUsageCapture.get(sessionId)
        if (captured) captured.push(update.content.text)
      }
      const isAgyWarning =
        this.core.agy &&
        ((update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text' &&
          parseAgyInlineWarning(update.content.text) !== null) ||
          (update.sessionUpdate === 'notice' && update.severity === 'error'))
      if (isAgyWarning) {
        if (!replaying) this.parts.waits.agyWait?.onWarning(sessionId)
      } else {
        this.parts.waits.agyWait?.onUpdate(sessionId, update, replaying)
      }
      this.parts.waits.ompWait?.onUpdate(sessionId, update, replaying)
      this.parts.replies.applyUpdate(sessionId, update, target)
      this.parts.commands.noteCommand(sessionId, update, target)
      this.parts.subagents.subagents?.noted(sessionId, update, replaying)
      this.parts.subagents.agySwarm?.noted(sessionId, update, replaying)
      this.parts.metrics.agyMetrics?.onUpdate(sessionId, update, replaying)
      if (!replaying && this.parts.metrics.acpMetrics) {
        if (
          update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk'
        ) {
          this.parts.metrics.acpMetrics.onOutput(sessionId)
        } else if (
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update'
        ) {
          const done = update.status === 'completed' || update.status === 'failed'
          this.parts.metrics.acpMetrics.onToolState(sessionId, update.toolCallId, done)
        }
      }
      return
    }
    const collector = this.parts.hidden.collectors.get(sessionId)
    if (collector) {
      collector.onUpdate(update)
      return
    }
    if (this.unregistered.has(sessionId)) {
      this.deps.hooks.ignored(sessionId, 'update for a session Kettu closed')
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (now - entry.at > PENDING_TTL_MS) {
        this.pending.delete(id)
        this.deps.hooks.ignored(
          id,
          `${entry.updates.length} updates for a session Kettu does not have`,
        )
      }
    }
    let entry = this.pending.get(sessionId)
    if (!entry) {
      if (this.pending.size >= PENDING_SESSIONS) {
        this.deps.hooks.ignored(sessionId, 'update for an unknown session')
        return
      }
      entry = { at: now, updates: [] }
      this.pending.set(sessionId, entry)
    }
    if (entry.updates.length < PENDING_UPDATES) entry.updates.push(update)
    if (this.core.agy && isActiveSubagentUpdate(update)) {
      this.parts.subagents.maybeHealUnloadedSubagent(sessionId)
    }
  }

  private learnChild(sessionId: string, update: SessionUpdate): void {
    const child = (
      update._meta as Record<string, { id?: unknown } | undefined> | null | undefined
    )?.[CHILD_SESSION_META]
    const id = child?.id
    if (typeof id !== 'string' || id === sessionId || this.children.get(id) === sessionId) {
      return
    }
    this.children.delete(id)
    this.children.set(id, sessionId)
    if (this.children.size > CHILD_SESSIONS) {
      this.children.delete(this.children.keys().next().value!)
    }
  }

  /** The session `id` runs under: its own if Kettu has it, else as OpenCode reported it. */
  rootOf(id: string): string {
    return this.core.targets.has(id) ? id : (this.children.get(id) ?? id)
  }

  /** Routes a session's updates to `target`, first replaying any that arrived early. */
  register(sessionId: string, target: SessionTarget): void {
    this.core.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    this.parts.subagents.healRetryAfter.delete(sessionId)
    const early = this.pending.get(sessionId)
    if (!early) return
    this.pending.delete(sessionId)
    const replaying = target.context().replaying
    for (const update of early.updates) {
      this.parts.replies.applyUpdate(sessionId, update, target)
      this.parts.subagents.subagents?.noted(sessionId, update, replaying)
      this.parts.subagents.agySwarm?.noted(sessionId, update, replaying)
      this.parts.metrics.agyMetrics?.onUpdate(sessionId, update, replaying)
    }
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.core.targets.get(sessionId) !== target) return
    this.core.targets.delete(sessionId)
    if (options?.unload) return
    this.pending.delete(sessionId)
    this.parts.subagents.healingSubagents.delete(sessionId)
    this.parts.subagents.healRetryAfter.delete(sessionId)
    this.core.prompting.delete(sessionId)
    this.parts.config.cancelPromptConfigWaiters(sessionId)
    this.parts.turns.cancelTraces.delete(sessionId)
    const access = this.parts.access.agyAccess.get(sessionId)
    if (access) access.pending = null
    this.parts.plans.agyPlans.delete(sessionId)
    this.parts.plans.agyBuildModes.delete(sessionId)
    this.parts.commands.agyCommands.get(sessionId)?.dispose()
    this.parts.commands.agyCommands.delete(sessionId)
    this.parts.commands.sessionProcesses.delete(sessionId)
    if (this.parts.usage.agyUsageGuest && this.parts.usage.agyUsageGuest.pid !== null) {
      const stillAlive = [...this.parts.commands.sessionProcesses.values()].some(
        (proc) => proc.pid === this.parts.usage.agyUsageGuest?.pid,
      )
      if (!stillAlive) this.parts.usage.agyUsageGuest = null
    }
    this.parts.usage.agyPromptUsageCapture.delete(sessionId)
    this.parts.commands.agyBoundProbed.delete(sessionId)
    this.parts.metrics.agyMetrics?.forget(sessionId)
    this.parts.metrics.acpMetrics?.forget(sessionId)
    this.parts.waits.agyWait?.forget(sessionId)
    this.parts.waits.ompWait?.forget(sessionId)
    this.parts.subagents.agySwarm?.forget(sessionId)
    this.parts.subagents.clearLoadedSubagentsOf(sessionId)
    this.parts.context.agyWindows.delete(sessionId)
    this.parts.context.codebuddyContext.delete(sessionId)
    this.parts.replies.agySuggestions.delete(sessionId)
    this.parts.replies.agyPendingCompact.delete(sessionId)
    this.parts.replies.clearAgyCleanResume(sessionId)
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_SESSIONS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  /** Updates for a session Kettu closed wait for its next register again, like early ones. */
  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }
}
