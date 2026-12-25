import { describe, expect, it } from 'vitest'
import { GUEST_CHANNEL } from '@shared/from-channel'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import { partsOf, summaryOf, turnsOf, type Turn } from './content'

const user = (id: string, text: string, more: object = {}): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
  ...more,
})
const agent = (id: string, markdown: string): ThreadEntry =>
  ({ kind: 'agent', id, markdown, attachments: [], streaming: false }) as never as ThreadEntry
const tool = (id: string, more: Partial<ToolEntry>): ThreadEntry =>
  ({
    kind: 'tool',
    id,
    toolKind: 'execute',
    title: 'Run',
    status: 'completed',
    content: [],
    locations: [],
    ...more,
  }) as never as ThreadEntry
const clean = (text: string): string => text.replaceAll('SECRET', '-')
const parts = (turn: Turn | undefined, tools = true, changes = true) =>
  partsOf(turn!, { tools, changes, clean })

describe('the turns of a snapshot', () => {
  const thread = [
    user('u1', '## First **question**'),
    { kind: 'thought', id: 't', markdown: 'A private thought', streaming: false },
    agent('a1', 'Looking'),
    user('u2', 'By the way', { steered: true }),
    agent('a2', 'Done'),
    user('ok', 'Approved', { approval: true }),
    user('u3', 'Second', {
      channel: { channelKey: GUEST_CHANNEL, title: 'Share', senderLabel: 'Grace' },
    }),
  ] as ThreadEntry[]

  it('begin with what was asked, and hold only what was said', () => {
    const turns = turnsOf(thread)
    expect(turns.map(summaryOf)).toEqual([
      { id: 'u1', question: 'First question', answer: 'Done', at: null },
      { id: 'u3', question: 'Second', answer: '', at: null },
    ])
    expect(parts(turns[0]).map((part) => 'markdown' in part && part.markdown)).toEqual([
      '## First **question**',
      'Looking',
      'By the way',
      'Done',
    ])
    // Whoever joined did not agree to have their name published.
    const guest = parts(turns[1])
    expect(guest[0]).toMatchObject({ kind: 'message', from: 'guest' })
    expect(JSON.stringify(guest)).not.toContain('Grace')
  })
})

describe('the steps and changes of a snapshot', () => {
  const change = tool('e', {
    toolKind: 'edit',
    title: 'Edit',
    locations: [{ path: 'a.ts' }],
    content: [{ type: 'diff', path: 'a.ts', oldText: 'one\ntwo\n', newText: 'one\nSECRET\n' }],
  } as never)
  const run = tool('r', {
    rawInput: 'cat big',
    content: [
      {
        type: 'markdown',
        markdown: `\`\`\`\n${'x'.repeat(11_998)}SECRET${'y'.repeat(9_000)}\n\`\`\``,
      },
    ],
  } as never)
  const env = tool('s', {
    toolKind: 'read',
    title: 'Read',
    locations: [{ path: '/p/.env' }],
    content: [{ type: 'markdown', markdown: 'PLAIN=words' }],
  } as never)
  const wrote = tool('w', {
    toolKind: 'edit',
    title: 'Write',
    locations: [{ path: '/p/.env' }],
    content: [{ type: 'diff', path: '/p/.env', oldText: null, newText: 'PLAIN=words\n' }],
  } as never)
  const turn: Turn = { id: 'u', entries: [user('u', 'Go'), run, env, change, wrote] }

  it('are in it only when they are asked for', () => {
    expect(parts(turn, false, false).map(({ kind }) => kind)).toEqual(['message'])
    expect(parts(turn, false).map(({ kind }) => kind)).toEqual(['message', 'change', 'change'])
  })

  it('are cleaned before they are cut, so no half of a secret stays', () => {
    const step = parts(turn).find((part) => part.kind === 'step' && part.step === 'run')
    if (step?.kind !== 'step') throw new Error('No step')
    expect(step).toMatchObject({ target: 'cat big', cut: true, state: 'done' })
    expect(step.output).not.toMatch(/[SECRT]/)
    expect(step.output.length).toBeLessThan(17_000)
    expect(parts(turn).find((part) => part.kind === 'change')).toMatchObject({
      path: 'a.ts',
      added: 1,
      removed: 1,
      patch: '@@ -1,2 +1,2 @@\n one\n-two\n+-',
    })
  })

  it('never hold what is in a file of secrets', () => {
    const all = parts(turn)
    expect(JSON.stringify(all)).not.toContain('PLAIN')
    expect(all.at(-1)).toMatchObject({ path: '/p/.env', patch: '', left: 'secret' })
  })
})
