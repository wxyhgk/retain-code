// The agent's session updates: routed to the session they are for, kept until it registers when
// they come early, and mapped to the thread.

import { clampConfigThoughtLevel } from '@shared/effort'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { parseAgyInlineWarning } from '@shared/thread'
import type { SessionTarget } from '../../connection'
import {
  type MapperContext,
  type MapperOutput,
  mergeConfig,
  hasToolContent,
} from '../../session-updates'
import { isActiveSubagentUpdate } from '../agy-subagents'
import { agyPlanUpdate, fromAgy, onAgyOwnFiles, unwrapAgyMcpTool } from '../agy-tools'
import { fromCodeMode } from '../code-mode'
import { fromCodebuddy, parseCodebuddyContextBreakdown } from '../codebuddy-tools'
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
      | 'permissions'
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
      if (this.core.codebuddy && update.sessionUpdate === 'config_option_update') {
        this.parts.config.noteCodebuddyConfig(
          sessionId,
          this.parts.config.config(update.configOptions, null),
        )
      }
      if (
        (this.core.cursor ||
          this.core.devin ||
          this.core.agy ||
          this.core.hermes ||
          this.parts.config.isLegacyModelSession(sessionId)) &&
        update.sessionUpdate === 'config_option_update'
      ) {
        const mapped = this.parts.config.config(update.configOptions, null)
        if (mapped.some((option) => option.category === 'model')) {
          this.parts.config.noteNativeModel(sessionId)
        }
        const mergedBase = mergeConfig(ctx.thread.session.config, mapped)
        const clampedBase = this.core.agy ? clampConfigThoughtLevel(mergedBase).config : mergedBase
        let next = this.core.hermes ? this.parts.config.withHermesConfig(clampedBase) : clampedBase
        if (this.core.agy) {
          next = this.parts.access.takeAgyConfig(sessionId, next)
          this.parts.agyModels.rememberAgyConfig(sessionId, next)
        }
        if (this.core.hermes || this.parts.config.isLegacyModelSession(sessionId)) {
          this.parts.config.rememberModelConfig(sessionId, next)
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
        if (update.availableCommands.some((cmd) => cmd.name.trim().toLowerCase() === 'usage')) {
          this.parts.usage.learnAcpUsage(true)
        }
        const cwd = this.parts.sessions.agySkillCwdOf(sessionId)
        const skills = cwd ? this.parts.sessions.agySkillsForCwd(cwd) : undefined
        this.parts.sessions.agyRawCommands.set(sessionId, {
          commands: update.availableCommands,
          skills,
        })
        if (cwd) this.parts.sessions.refreshAgySkillsIfStale(cwd)
        return mapSessionUpdate(update, ctx, skills, this.deps.hooks.stackableCommands)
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
      const mapped = mapSessionUpdate(
        mappedUpdate,
        ctx,
        undefined,
        this.deps.hooks.stackableCommands,
      )
      if (this.core.codebuddy && update.sessionUpdate === 'usage_update') {
        const model = ctx.thread.session.config.find((option) => option.category === 'model')?.value
        const breakdown = parseCodebuddyContextBreakdown(
          update,
          typeof model === 'string' && model ? model : null,
          ctx.now,
          ctx.thread.session.usage?.size ?? 0,
        )
        if (breakdown) {
          this.parts.context.noteCodebuddyContext(sessionId, breakdown)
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
      ? fromAgy(
          unwrapAgyMcpTool(update, ctx.scope),
          this.parts.permissions.agyKnownMcpServers(sessionId),
          update.content == null && hasToolContent(ctx, update.toolCallId),
        )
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
    if (this.parts.subagents.isMuted(sessionId)) return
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
        this.parts.usage.capture(sessionId, update.content.text)
      }
      const isAgyWarning =
        this.core.agy &&
        ((update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text' &&
          parseAgyInlineWarning(update.content.text) !== null) ||
          (update.sessionUpdate === 'notice' && update.severity === 'error'))
      if (isAgyWarning) {
        if (!replaying) this.parts.waits.onAgyWarning(sessionId)
      } else {
        this.parts.waits.onAgyUpdate(sessionId, update, replaying)
      }
      this.parts.waits.onOmpUpdate(sessionId, update, replaying)
      this.parts.replies.applyUpdate(sessionId, update, target)
      if (
        !replaying &&
        (update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk' ||
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update' ||
          update.sessionUpdate === 'compaction_update' ||
          update.sessionUpdate === 'compaction_summary_chunk')
      ) {
        this.parts.waits.onStreamActivity(sessionId)
      }
      this.parts.commands.noteCommand(sessionId, update, target)
      this.parts.subagents.noted(sessionId, update, replaying)
      this.parts.metrics.onUpdate(sessionId, update, replaying)
      return
    }
    const collector = this.parts.hidden.collectorOf(sessionId)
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
    this.parts.subagents.allowHeal(sessionId)
    const early = this.pending.get(sessionId)
    if (!early) return
    this.pending.delete(sessionId)
    const replaying = target.context().replaying
    for (const update of early.updates) {
      this.parts.replies.applyUpdate(sessionId, update, target)
      this.parts.subagents.noted(sessionId, update, replaying)
      this.parts.metrics.onAgyUpdate(sessionId, update, replaying)
    }
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.core.targets.get(sessionId) !== target) return
    this.core.targets.delete(sessionId)
    if (options?.unload) return
    this.pending.delete(sessionId)
    this.core.prompting.delete(sessionId)
    this.parts.config.cancelPendingPrompts(sessionId)
    this.parts.turns.dropCancelTrace(sessionId)
    this.parts.access.dropPending(sessionId)
    this.parts.plans.forget(sessionId)
    this.parts.commands.forget(sessionId)
    this.parts.usage.forget(sessionId)
    this.parts.metrics.forget(sessionId)
    this.parts.waits.forget(sessionId)
    this.parts.subagents.release(sessionId)
    this.parts.context.forget(sessionId)
    this.parts.replies.release(sessionId)
    this.parts.sessions.dropAgySkills(sessionId)
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_SESSIONS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  /** Updates for a session Kettu closed wait for its next register again, like early ones. */
  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  /** Whether Kettu let go of session `sessionId`. */
  isUnregistered(sessionId: string): boolean {
    return this.unregistered.has(sessionId)
  }

  /** Drops the updates that arrived for session `sessionId` before it was registered. */
  dropEarly(sessionId: string): void {
    this.pending.delete(sessionId)
  }
}
