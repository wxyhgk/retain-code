// Which sessions a start of the host takes up again, and what becomes of the others' agents.

import { describe, expect, it, vi } from 'vitest'
import type { KeptAgent } from '../keeper/protocol'
import type { SessionRecord } from '../storage'
import { KeptSessions } from './kept'

const agent = (session: string, extra: Partial<KeptAgent> = {}): KeptAgent => ({
  id: `run-${session}`,
  session,
  pid: 1,
  startedAt: 0,
  busy: false,
  owes: false,
  exited: false,
  files: [],
  note: null,
  ...extra,
})

const record = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    id,
    acpSessionId: `acp-${id}`,
    agentId: 'claude-code',
    origin: 'user',
    ...extra,
  }) as SessionRecord

function setup(agents: KeptAgent[], records: SessionRecord[], taken: readonly string[] = []) {
  const left = new Map(agents.map((item) => [item.id, item]))
  const drop = vi.fn((id: string) => void left.delete(id))
  const markInterrupted = vi.fn()
  const attachClosed = vi.fn(() => Promise.resolve())
  const keeper = {
    get waiting() {
      return [...left.values()]
    },
    find: (session: string) => [...left.values()].find((item) => item.session === session) ?? null,
    holds: () => false,
    adopted: (session: string) => taken.includes(session),
    drop,
  }
  const kept = new KeptSessions(
    { keeper, diagnostics: { log: () => {} } } as never,
    {
      records: new Map(records.map((item) => [item.id, item])),
      isArchived: (item: SessionRecord) => item.archivedAt !== undefined,
      stopped: false,
      now: () => 5,
    } as never,
    {
      release: { revive: () => Promise.resolve({ connection: null }) },
      connection: { attachClosed },
      recovery: { markInterrupted },
    } as never,
  )
  return { kept, drop, markInterrupted, attachClosed }
}

describe('sessions whose agents worked on without the app', () => {
  it('takes up those with something to show, and ends the rest', () => {
    const { kept, drop } = setup(
      [
        agent('acp-busy', { busy: true }),
        agent('acp-done', { owes: true }),
        agent('acp-idle'),
        agent('acp-gone', { busy: true }),
        agent('acp-routine', { busy: true }),
      ],
      [record('busy'), record('done'), record('idle'), record('routine', { origin: 'routine' })],
    )
    expect([...kept.find()]).toEqual(['busy', 'done'])
    expect(drop.mock.calls.flat()).toEqual(['run-acp-idle', 'run-acp-gone', 'run-acp-routine'])
  })

  it('does not send a message again that reached the agent', () => {
    const { kept } = setup([agent('acp-a', { busy: true })], [record('a'), record('b')])
    kept.find()
    const message = { giving: true, content: [] }
    const given = kept.given({
      sessions: [
        { sessionId: 'a', message },
        { sessionId: 'b', message },
      ],
    } as never)
    expect(given?.sessions).toEqual([{ sessionId: 'a' }, { sessionId: 'b', message }])
  })

  it('says a session was cut off when its agent could not be taken over', async () => {
    const lost = setup([agent('acp-a', { busy: true })], [record('a')])
    lost.kept.find()
    await lost.kept.attachAll()
    expect(lost.attachClosed).toHaveBeenCalledOnce()
    expect(lost.drop).toHaveBeenCalledWith('run-acp-a')
    expect(lost.markInterrupted).toHaveBeenCalledWith('a', { at: 5, reason: 'restart' })

    const taken = setup([agent('acp-a', { busy: true })], [record('a')], ['acp-a'])
    taken.kept.find()
    await taken.kept.attachAll()
    expect(taken.markInterrupted).not.toHaveBeenCalled()
  })
})
