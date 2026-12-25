// A session whose Claude Code runs in the keeper, apart from the app. A host that comes back takes
// the process over in the middle of its work: it goes through what the process wrote since it last
// had nothing to do, once for what an earlier host showed already and then for what nobody has seen.

import type { KeeperClient, KeptChild, KeptMark } from '../keeper/client'
import { REPLAY_DONE } from '../keeper/client'
import type { KeptAgent } from '../keeper/protocol'
import type { McpServer, SessionOptions } from '../connection'
import { findToolEntryId } from '../session-updates'
import type { MapperContext, MapperEffect, MapperOutput } from '../session-updates'
import type { SessionChoices } from './config'
import type { Delivery } from './mapper'
import type { McpServerConfig, ModelUsage, PermissionMode, Query, SdkMessage } from './sdk'

/** What a host needs of the last one to go on with a session, kept with the process. */
export interface KeptNote {
  choices: SessionChoices
  openMode: PermissionMode
  buildMode: PermissionMode | null
  resumed: boolean
  totals: Record<string, ModelUsage> | undefined
  inherited: Record<string, ModelUsage> | null
}

/** The fields of a session the note holds. */
type Noted = KeptNote & { options: SessionOptions; kept: KeptSession | null }

type SubagentEffect = Extract<MapperEffect, { kind: 'subagent' }>

/** Longer than a thread's change waits to be stored. */
const STORED_MS = 6_000
const TARGETS_WAIT_MS = 10_000
const TARGETS_POLL_MS = 25
const SERVERS_WAIT_MS = 10_000

/** Entries that grow as they stream, which a replay writes again from their start. */
const STREAMED = new Set(['agent', 'thought', 'compaction'])

/** Servers as the SDK's `mcpServers` record, by name. */
export function claudeServers(servers: readonly McpServer[]): Record<string, McpServerConfig> {
  return Object.fromEntries(
    servers.map((server): [string, McpServerConfig] => [
      server.name,
      server.type === 'stdio'
        ? {
            type: 'stdio',
            command: server.command,
            args: [...server.args],
            env: Object.fromEntries(server.env.map((v) => [v.name, v.value])),
          }
        : {
            type: server.type,
            url: server.url,
            headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
          },
    ]),
  )
}

/** The servers Kettu itself hosts, at an address that is new after each start of the host. */
function hostedServers(options: SessionOptions): McpServer[] {
  return (options.mcpServers ?? []).filter(
    (server) =>
      server.type !== 'stdio' &&
      /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])[:/]/.test(server.url),
  )
}

/**
 * Where a session's process runs: `adopt` for one an earlier host left in the keeper, `keeper` for
 * a new one there, null for a child of this host.
 */
export async function keptPlace(
  keeper: KeeperClient | null | undefined,
  sessionId: string,
  options: SessionOptions,
  how: { resume: boolean; from?: string; quiet?: boolean },
): Promise<{ keeper: KeeperClient; adopt: KeptAgent | null } | null> {
  if (!keeper || !options.keep || options.hidden || how.quiet) return null
  const left = keeper.find(sessionId)
  if (left && how.resume && !how.from) return { keeper, adopt: left }
  if (left) keeper.drop(left.id)
  return (await keeper.ready()) ? { keeper, adopt: null } : null
}

export class KeptSession {
  private replay: Replay | null
  /** When the last result came, for one written while no host was there. */
  private answeredAt: number | null = null
  private begun = false

  constructor(
    readonly child: KeptChild,
    private readonly host: {
      sessionId: string
      deliver(delivery: Delivery): void
      hasTarget(sessionId: string): boolean
      hasPlugins(): boolean
    },
  ) {
    this.replay = child.adopted ? new Replay(host.sessionId) : null
  }

  get adopted(): boolean {
    return this.child.adopted !== null
  }

  /** Keeps with the process what the next host needs, as it stands now. */
  note(session: Noted): void {
    const { choices, openMode, buildMode, resumed, totals, inherited } = session
    this.child.note(
      { choices: { ...choices }, openMode, buildMode, resumed, totals, inherited },
      {
        mode: choices.mode,
        plugins: this.host.hasPlugins(),
        hosted: hostedServers(session.options).map((server) => server.name),
      },
    )
  }

  /** Takes over what the last host kept, and gives the process this host's own MCP servers. */
  async restore(session: Noted, query: Query): Promise<void> {
    const note = this.child.adopted?.note as Partial<KeptNote> | null | undefined
    if (note) {
      if (note.choices) session.choices = { ...session.choices, ...note.choices }
      if (note.openMode) session.openMode = note.openMode
      session.buildMode = note.buildMode ?? null
      session.resumed = note.resumed ?? true
      session.totals = note.totals
      session.inherited = note.inherited ?? null
    }
    const servers = hostedServers(session.options)
    if (servers.length === 0) return
    // One that does not answer must not hold up the session.
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, SERVERS_WAIT_MS)))
    await Promise.race([query.setMcpServers(claudeServers(servers)), late]).finally(() =>
      clearTimeout(timer),
    )
  }

  /** The session has its history, so what its process wrote can follow once it shows. */
  begin(): void {
    this.begun = true
    this.shown()
  }

  shown(): void {
    if (!this.begun || !this.host.hasTarget(this.host.sessionId)) return
    if (this.replay?.start()) this.child.replay()
  }

  /** Whether an earlier host had the line, so what it says of the session itself is older news. */
  wasSeen(message: SdkMessage): boolean {
    return (message as KeptMark)._kept === 1
  }

  /** The turn is over: what it wrote is soon in the stored thread, and needs no keeping. */
  private rested(): void {
    setTimeout(() => this.child.shown(), STORED_MS).unref()
  }

  /** Called with each message first; false for the keeper's own, which says nothing of Claude's. */
  take(message: SdkMessage, turnOpen: boolean): boolean {
    const done =
      message.type === 'system' && (message as { subtype?: string }).subtype === REPLAY_DONE
    const { replay } = this
    const mark = message as KeptMark
    // A turn's end is told a moment after its result, when the replay may be through.
    if (message.type === 'result') this.answeredAt = mark._at ?? null
    if (message.type === 'system') {
      const { subtype, state } = message as { subtype?: string; state?: string }
      if (done || (subtype === 'session_state_changed' && state === 'idle')) this.rested()
    }
    if (!replay) return !done
    replay.at = mark._at ?? null
    if (replay.seen) replay.turnAt = turnOpen ? (replay.turnAt ?? replay.at) : null
    if (replay.seen && mark._kept !== 1) {
      for (const delivery of replay.showWork(turnOpen)) this.host.deliver(delivery)
    }
    if (!done) return true
    this.replay = null
    void this.releaseAsked(replay.openChildren())
    return false
  }

  /** The delivery as a replay sends it on, or null when it waits or says nothing new. */
  map(delivery: Delivery): Delivery | null {
    const mapped = this.replay ? this.replay.map(delivery) : delivery
    const { answeredAt } = this
    return mapped && answeredAt !== null ? endingAt(mapped, answeredAt) : mapped
  }

  /** The process's open questions name subagents, whose sessions come back a moment later. */
  private async releaseAsked(children: readonly string[]): Promise<void> {
    const until = Date.now() + TARGETS_WAIT_MS
    while (!children.every((id) => this.host.hasTarget(id)) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, TARGETS_POLL_MS))
    }
    this.child.release()
  }
}

/** Going through a process's lines again, in a thread that may hold part of what they say. */
class Replay {
  /** The lines are ones an earlier host had. */
  seen = true
  /** When the line at hand was written. */
  at: number | null = null
  /** When the turn that goes on wrote its first line. */
  turnAt: number | null = null
  private started = false
  /** The streamed entries this replay wrote, by session; older ones are written over. */
  private readonly written = new Map<string, Set<string>>()
  /** Subagents that work, with what they wrote, until it is known which of them still do. */
  private readonly children = new Map<
    string,
    { effect: SubagentEffect | null; ended: boolean; deliveries: Delivery[] }
  >()
  private background: MapperEffect | null = null

  constructor(private readonly root: string) {}

  start(): boolean {
    if (this.started) return false
    this.started = true
    return true
  }

  openChildren(): string[] {
    return [...this.children].filter(([, child]) => !child.ended).map(([id]) => id)
  }

  map(delivery: Delivery): Delivery | null {
    const { sessionId } = delivery
    if (!this.seen) return this.rewriting(delivery, (output) => output)
    if (sessionId !== this.root) {
      this.child(sessionId).deliveries.push(this.rewriting(delivery, (output) => output))
      return null
    }
    return this.rewriting(delivery, (output) => this.known(output))
  }

  /** The lines an earlier host had are through: shows the work that still goes on. */
  showWork(turnOpen: boolean): Delivery[] {
    this.seen = false
    const effects: MapperEffect[] = []
    if (turnOpen) {
      const at = this.turnAt
      effects.push({
        kind: 'agentTurn',
        phase: 'started',
        goesOn: true,
        ...(at !== null ? { at } : {}),
      })
    }
    if (this.background) effects.push(this.background)
    const out: Delivery[] = []
    for (const child of this.children.values()) {
      if (child.ended || !child.effect) continue
      effects.push(child.effect)
      out.push(...child.deliveries)
      child.deliveries = []
    }
    return [{ sessionId: this.root, map: () => ({ patches: [], effects }) }, ...out]
  }

  private child(id: string) {
    let child = this.children.get(id)
    if (!child) this.children.set(id, (child = { effect: null, ended: false, deliveries: [] }))
    return child
  }

  /** What the earlier host's thread does not have: which work goes on, and lost entries. */
  private known(output: MapperOutput): MapperOutput {
    for (const effect of output.effects) {
      if (effect.kind === 'waitingBackground') this.background = effect
      if (effect.kind !== 'subagent') continue
      const child = this.child(effect.sessionId)
      child.effect = { ...child.effect, ...effect }
      const state = effect.state?.kind
      if (state) child.ended = state === 'idle' || state === 'cleared'
      if (child.ended) child.deliveries = []
    }
    return {
      patches: output.patches.filter((patch) => patch.op !== 'session.update'),
      effects: output.effects.filter(
        ({ kind }) => kind === 'background' || kind === 'backgroundRunning',
      ),
    }
  }

  private rewriting(delivery: Delivery, change: (output: MapperOutput) => MapperOutput): Delivery {
    const { sessionId } = delivery
    let written = this.written.get(sessionId)
    if (!written) this.written.set(sessionId, (written = new Set()))
    const at = this.at
    return {
      ...delivery,
      map: (ctx) => {
        const output = change(delivery.map(withoutOlder(ctx, written, at)))
        for (const patch of output.patches) {
          if (patch.op === 'entry.add') written.add(patch.entry.id)
        }
        return output
      },
    }
  }
}

/** A turn that ends in it ended at `at`. */
function endingAt(delivery: Delivery, at: number): Delivery {
  return {
    ...delivery,
    map: (ctx) => {
      const output = delivery.map(ctx)
      const effects = output.effects.map((effect) =>
        effect.kind === 'agentTurn' && effect.phase === 'ended' ? { ...effect, at } : effect,
      )
      return { ...output, effects }
    },
  }
}

/**
 * The thread without the streamed entries an earlier host wrote, so each starts over in place. A
 * tool call goes on in the entry it has, whatever its status, since the user's answer is there.
 */
function withoutOlder(
  ctx: MapperContext,
  written: ReadonlySet<string>,
  at: number | null,
): MapperContext {
  const { byId } = ctx.thread
  const hidden = (id: string | symbol): boolean => {
    if (typeof id !== 'string' || written.has(id)) return false
    const entry = byId[id]
    return entry !== undefined && STREAMED.has(entry.kind)
  }
  const shown = new Proxy(byId, {
    get: (target, id) => (hidden(id) ? undefined : Reflect.get(target, id)),
    has: (target, id) => !hidden(id) && Reflect.has(target, id),
  })
  const { scope } = ctx
  const toolOf = (id: string) => scope.tools.get(id) ?? findToolEntryId(ctx, id) ?? undefined
  const tools = new Proxy(scope.tools, {
    get: (target, key) => {
      if (key === 'get') return toolOf
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === 'function' ? (value.bind(target) as unknown) : value
    },
  })
  return {
    ...ctx,
    now: at ?? ctx.now,
    // What the mapper sets on the scope itself has to reach it.
    scope: new Proxy(scope, {
      get: (target, key) => (key === 'tools' ? tools : (Reflect.get(target, key) as unknown)),
    }),
    thread: { ...ctx.thread, byId: shown },
    ...(ctx.hasEntry ? { hasEntry: (id) => !hidden(id) && ctx.hasEntry!(id) } : {}),
  }
}
