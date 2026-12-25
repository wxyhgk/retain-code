import { describe, expect, it } from 'vitest'
import { Spool } from './spool'

type Json = Record<string, unknown>

function push(spool: Spool, message: Json, at = 0, seen = true): void {
  spool.push(JSON.stringify(message), message, at, seen)
}

const delta = (text: string, extra: Json = {}): Json => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  ...extra,
})

const texts = (spool: Spool): Json[] => spool.lines().map(({ line }) => JSON.parse(line) as Json)

describe('Spool', () => {
  it('joins the pieces of one block and keeps other blocks apart', () => {
    const spool = new Spool()
    push(spool, delta('a'))
    push(spool, delta('b'))
    push(spool, delta('x', { parent_tool_use_id: 't1' }))
    push(spool, delta('c'))
    expect(texts(spool)).toEqual([
      delta('ab'),
      delta('x', { parent_tool_use_id: 't1' }),
      delta('c'),
    ])
  })

  it('never joins what a host had with what none had', () => {
    const spool = new Spool()
    push(spool, delta('a'), 1, true)
    push(spool, delta('b'), 2, false)
    expect(spool.lines().map(({ seen, at }) => ({ seen, at }))).toEqual([
      { seen: true, at: 1 },
      { seen: false, at: 2 },
    ])
  })

  it('drops a finished turn only once the host had time to store it', () => {
    const spool = new Spool()
    push(spool, { type: 'assistant', n: 1 })
    spool.rest(100)
    push(spool, { type: 'assistant', n: 2 })
    spool.settle(false, 99)
    expect(texts(spool)).toHaveLength(2)
    spool.settle(false, 100)
    expect(texts(spool)).toEqual([{ type: 'assistant', n: 2 }])
  })

  it('keeps what no host has had, and what tells of work that goes on', () => {
    const spool = new Spool()
    push(spool, { type: 'assistant', n: 1 })
    push(spool, { type: 'system', subtype: 'task_started' })
    push(spool, { type: 'assistant', n: 2 }, 0, false)
    spool.rest(0)
    spool.settle(true, 0)
    expect(texts(spool)).toEqual([
      { type: 'system', subtype: 'task_started' },
      { type: 'assistant', n: 2 },
    ])
  })

  it('trims only what a host has had', () => {
    const spool = new Spool()
    push(spool, { type: 'assistant', n: 1 })
    push(spool, { type: 'assistant', n: 2 }, 0, false)
    spool.trim(0)
    expect(texts(spool)).toEqual([{ type: 'assistant', n: 2 }])
  })
})
