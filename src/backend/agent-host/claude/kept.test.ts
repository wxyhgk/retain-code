// A session taken over in the middle of its work ends up with the thread it would have had.

import os from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { KeptChild, REPLAY_DONE } from '../keeper/client'
import type { KeptAgent, ToKeeper } from '../keeper/protocol'
import { Spool } from '../keeper/spool'
import { newTurnScope, type MapperContext, type MapperEffect } from '../session-updates'
import { KeptSession } from './kept'
import { ClaudeMapper, type Delivery } from './mapper'
import type { SdkMessage } from './sdk'

type Json = Record<string, unknown>

const ROOT = 'claude-1'

const view = {
  id: 's',
  agentId: 'claude-code',
  projectPath: os.tmpdir(),
  acpSessionId: ROOT,
  status: 'running',
  title: null,
  config: [],
  commands: [],
  usage: null,
  error: null,
  turnStartedAt: null,
  turnStartUsed: null,
  createdAt: 0,
  updatedAt: 0,
  parentId: null,
  origin: 'user',
  subagent: null,
  routine: null,
  queue: [],
  queuePaused: false,
} satisfies ThreadState['session']

const agent = (session = ROOT): KeptAgent => ({
  id: 'run-1',
  session,
  pid: 1,
  startedAt: 0,
  busy: true,
  owes: true,
  exited: false,
  files: [],
  note: null,
})

/** A host's side of one session: its thread, the mapper and what a taken over process needs. */
class Host {
  thread: ThreadState
  readonly effects: MapperEffect[] = []
  readonly posted: ToKeeper[] = []
  readonly delivered: string[] = []
  readonly targets = new Set([ROOT])
  readonly kept: KeptSession
  private readonly mapper = new ClaudeMapper(ROOT, os.tmpdir())
  private readonly scope = newTurnScope()
  private ids = 100

  constructor(stored: ThreadEntry[], adopted: KeptAgent | null) {
    this.thread = threadFromSnapshot({ session: view, entries: stored, seq: stored.length })
    const child = new KeptChild('run-1', ROOT, adopted, (message) => void this.posted.push(message))
    this.kept = new KeptSession(child, {
      sessionId: ROOT,
      deliver: (delivery) => this.deliver(delivery),
      hasTarget: (id) => this.targets.has(id),
      hasPlugins: () => false,
    })
  }

  hear(message: Json, turnOpen = true): void {
    if (!this.kept.take(message as unknown as SdkMessage, turnOpen)) return
    for (const delivery of this.mapper.live(message as unknown as SdkMessage) ?? []) {
      this.deliver(delivery)
    }
  }

  deliver(given: Delivery): void {
    const delivery = this.kept.map(given)
    if (!delivery) return
    this.delivered.push(delivery.sessionId)
    const ctx: MapperContext = {
      thread: this.thread,
      replaying: false,
      cancelling: false,
      scope: this.scope,
      now: 1_000,
      nextId: () => `e:${++this.ids}`,
      sessionIdFor: () => null,
    }
    const out = delivery.map(ctx)
    this.effects.push(...out.effects)
    this.thread = applyPatches(this.thread, out.patches)
  }

  /** As the thread is read back after a run: nothing streams any more. */
  get stored(): ThreadEntry[] {
    return threadEntries(this.thread).map((entry) =>
      'streaming' in entry ? { ...entry, streaming: false } : entry,
    )
  }
}

const event = (value: Json): Json => ({ type: 'stream_event', event: value })
const text = (value: string, index = 0): Json =>
  event({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: value } })
const open = (index: number, block: Json): Json =>
  event({ type: 'content_block_start', index, content_block: block })
const said = (id: string, content: Json[]): Json => ({
  type: 'assistant',
  message: { id, model: 'claude-haiku-5-5', content },
})
const bash = { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }

const TURN: Json[] = [
  event({ type: 'message_start', message: { id: 'm1' } }),
  open(0, { type: 'text', text: '' }),
  text('Let me '),
  text('look'),
  text(' around.'),
  said('m1', [{ type: 'text', text: 'Let me look around.' }]),
  event({ type: 'content_block_stop', index: 0 }),
  open(1, { ...bash, input: {} }),
  said('m1', [bash]),
  event({ type: 'content_block_stop', index: 1 }),
  event({ type: 'message_stop' }),
  {
    type: 'user',
    uuid: 'u1',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a.txt' }],
    },
  },
  event({ type: 'message_start', message: { id: 'm2' } }),
  open(0, { type: 'text', text: '' }),
  text('One '),
  text('file.'),
  said('m2', [{ type: 'text', text: 'One file.' }]),
  event({ type: 'content_block_stop', index: 0 }),
  event({ type: 'message_stop' }),
]

const DONE = { type: 'system', subtype: REPLAY_DONE }

/** What the keeper sends the next host when the last one went after `cut` lines. */
function replay(cut: number): Json[] {
  const spool = new Spool()
  TURN.forEach((message, i) => spool.push(JSON.stringify(message), message, i, i < cut))
  const lines = spool.lines().map(({ line, at, seen }) => ({
    ...(JSON.parse(line) as Json),
    _kept: seen ? 1 : 2,
    _at: at,
  }))
  return [...lines, DONE]
}

/** Without the times, which a replay sets to when the lines were written. */
const shown = (host: Host): unknown[] =>
  host.stored.map((entry) => ({ ...entry, at: undefined, durationMs: undefined }))

describe('taking over a session in the middle of its work', () => {
  const whole = new Host([], null)
  for (const message of TURN) whole.hear(message)

  it.each(TURN.map((_, i) => i).concat(TURN.length))(
    'gives the whole thread once, cut after %i lines',
    (cut) => {
      const first = new Host([], null)
      for (const message of TURN.slice(0, cut)) first.hear(message)
      const next = new Host(first.stored, agent())
      for (const message of replay(cut)) next.hear(message)
      expect(shown(next)).toEqual(shown(whole))
    },
  )

  it('gives the whole thread also where the last host stored less than it had', () => {
    const next = new Host([], agent())
    for (const message of replay(12)) next.hear(message)
    expect(shown(next)).toEqual(shown(whole))
  })

  it('keeps what the user answered about a call', () => {
    const stored = whole.stored.map((entry) =>
      entry.kind === 'tool' ? { ...entry, permissionResult: 'allowed' as never } : entry,
    )
    const next = new Host(stored, agent())
    for (const message of replay(TURN.length)) next.hear(message)
    const tools = next.stored.filter((entry) => entry.kind === 'tool')
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ permissionResult: 'allowed', status: 'completed' })
  })

  it('has the turn go on from when it began, and end when it ended', () => {
    const next = new Host([], agent())
    for (const message of replay(5).slice(0, -1)) next.hear(message)
    const started = next.effects.filter((effect) => effect.kind === 'agentTurn')
    expect(started).toEqual([{ kind: 'agentTurn', phase: 'started', goesOn: true, at: 0 }])
    next.hear({ type: 'result', _kept: 2, _at: 77 })
    next.hear(DONE)
    const result = { stopReason: 'end_turn' } as never
    const ended = (): Delivery => ({
      sessionId: ROOT,
      map: () => ({ patches: [], effects: [{ kind: 'agentTurn', phase: 'ended', result }] }),
    })
    next.deliver(ended())
    expect(next.effects.at(-1)).toMatchObject({ phase: 'ended', at: 77 })
    // The next turn runs with the host there.
    next.hear({ type: 'result' })
    next.deliver(ended())
    expect(next.effects.at(-1)).not.toHaveProperty('at')
  })

  it('shows only the subagents that still work, with what they wrote', () => {
    const next = new Host([], agent())
    const from = (sessionId: string, effects: MapperEffect[] = []): Delivery => ({
      sessionId,
      map: () => ({ patches: [], effects }),
    })
    const subagent = (sessionId: string, kind: 'running' | 'idle'): MapperEffect =>
      ({ kind: 'subagent', sessionId, state: { kind } }) as MapperEffect
    next.hear({ type: 'system', subtype: 'x', _kept: 1, _at: 1 })
    next.deliver(from(ROOT, [subagent('done', 'running'), subagent('works', 'running')]))
    next.deliver(from('done'))
    next.deliver(from('works'))
    next.deliver(from(ROOT, [subagent('done', 'idle')]))
    expect(next.effects).toEqual([])
    next.delivered.length = 0
    next.hear(DONE)
    expect(next.effects).toMatchObject([
      { kind: 'agentTurn', phase: 'started' },
      { kind: 'subagent', sessionId: 'works' },
    ])
    expect(next.delivered).toEqual([ROOT, 'works'])
  })

  it('asks for the lines once the session shows and has its history', () => {
    const next = new Host([], agent())
    next.targets.delete(ROOT)
    next.kept.begin()
    expect(next.posted).toEqual([])
    next.targets.add(ROOT)
    next.kept.shown()
    next.kept.shown()
    expect(next.posted).toEqual([{ type: 'replay', id: 'run-1' }])
  })
})
