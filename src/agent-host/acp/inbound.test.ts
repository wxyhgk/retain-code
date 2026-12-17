import type { AnyMessage } from '@agentclientprotocol/sdk/unstable'
import { expect, it } from 'vitest'
import { checkedUpdate, inbound, PLAIN_UPDATE, plainUpdate } from './inbound'

const chunk = (text: string, more: Record<string, unknown> = {}, sessionId = 's'): AnyMessage =>
  ({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        ...more,
      },
    },
  }) as AnyMessage
const textOf = (message: AnyMessage): unknown =>
  (message as { params?: { update?: { content?: { text?: string } } } }).params?.update?.content
    ?.text

async function through(
  messages: AnyMessage[],
  join: boolean,
): Promise<{ seen: AnyMessage[]; got: AnyMessage[] }> {
  const seen: AnyMessage[] = []
  const source = new ReadableStream<AnyMessage>({
    start(controller) {
      for (const message of messages) controller.enqueue(message)
      controller.close()
    },
  })
  const stream = inbound(
    source,
    (message) => {
      seen.push(message)
      return textOf(message) === 'dropped' ? null : message
    },
    () => join,
  )
  // As for a reader that is still busy with the message before.
  await new Promise((resolve) => setTimeout(resolve, 5))
  const got: AnyMessage[] = []
  for await (const message of stream) got.push(message)
  return { seen, got }
}

it('joins only text that is waiting and belongs together, in order', async () => {
  const request = { jsonrpc: '2.0', id: 1, method: 'fs/read', params: {} } as AnyMessage
  const messages = [
    chunk('\n'),
    chunk('a'),
    chunk('b'),
    chunk('dropped'),
    chunk('c', { messageId: 'm' }),
    chunk('d', { messageId: 'm' }),
    chunk('e', { messageId: 'm', _meta: { tokens: 1 } }),
    chunk('f', { messageId: 'm' }),
    request,
    chunk('g', { messageId: 'm' }),
    chunk('h', { messageId: 'm' }, 'other'),
    chunk('i', { sessionUpdate: 'agent_thought_chunk' }, 'other'),
    chunk('j', { sessionUpdate: 'agent_thought_chunk' }, 'other'),
    chunk('x'.repeat(16 * 1024)),
    chunk('y'),
  ]
  const { seen, got } = await through(messages, true)
  expect(seen).toEqual(messages)
  expect(got.map(textOf)).toEqual([
    '\n',
    'ab',
    'cd',
    'e',
    'f',
    undefined,
    'g',
    'h',
    'ij',
    'x'.repeat(16 * 1024),
    'y',
  ])
  expect(got[1]).toEqual({ ...chunk('ab'), method: PLAIN_UPDATE })
  expect(got[2]).toEqual({ ...chunk('cd', { messageId: 'm' }), method: PLAIN_UPDATE })
  expect(got[5]).toEqual(request)
  const odd = chunk('a', { extra: 1 })
  expect((await through([odd], true)).got).toEqual([odd])
  expect((await through(messages, false)).got).toHaveLength(messages.length - 1)
})

it('reads a bounded number of messages ahead, and loses none', async () => {
  let read = 0
  const source = new ReadableStream<AnyMessage>({
    pull(controller) {
      if (read === 5000) return controller.close()
      controller.enqueue(chunk(`${read++},`))
    },
  })
  const stream = inbound(
    source,
    (message) => message,
    () => false,
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(read).toBeLessThan(1100)
  const texts: unknown[] = []
  for await (const message of stream) texts.push(textOf(message))
  expect(texts).toEqual(Array.from({ length: 5000 }, (_, i) => `${i},`))
})

it('passes on the end and the failure of the source', async () => {
  const failing = new ReadableStream<AnyMessage>({
    pull(controller) {
      controller.error(new Error('gone'))
    },
  })
  const reader = inbound(
    failing,
    (message) => message,
    () => true,
  ).getReader()
  await expect(reader.read()).rejects.toThrow('gone')
})

it('takes only updates the schema would leave as they are', () => {
  const tool = (more: Record<string, unknown>, sessionUpdate = 'tool_call_update'): unknown => ({
    sessionId: 's',
    update: { sessionUpdate, toolCallId: 't', ...more },
  })
  const content = [
    { type: 'content', content: { type: 'text', text: 'x' } },
    { type: 'diff', path: '/a', oldText: null, newText: 'b' },
    { type: 'terminal', terminalId: 'q' },
  ]
  const plain = [
    (chunk('a', { messageId: 'm', _meta: {} }) as { params: unknown }).params,
    tool({ status: 'completed', content, locations: [{ path: '/a', line: 3 }], rawOutput: 1 }),
    tool({ title: 'Read', kind: 'read', rawInput: {} }, 'tool_call'),
  ]
  for (const params of plain) expect(plainUpdate(params)).toBe(params)
  const others = [
    null,
    { sessionId: 1, update: {} },
    (chunk('a', { messageId: null }) as { params: unknown }).params,
    (chunk('a', { extra: 1 }) as { params: unknown }).params,
    (chunk('a', { content: { type: 'image', data: '' } }) as { params: unknown }).params,
    (chunk('a', { content: { type: 'text', text: 'a', annotations: {} } }) as { params: unknown })
      .params,
    tool({}, 'tool_call'),
    tool({ status: 'odd' }),
    tool({ content: [{ type: 'content', content: { type: 'text' } }] }),
    tool({ locations: [{ path: '/a', line: -1 }] }),
    tool({ constructor: 1 }),
    tool({}, 'plan'),
  ]
  for (const params of others) {
    expect(plainUpdate(params)).toBeNull()
    expect(() => checkedUpdate(params)).toThrow()
  }
})
