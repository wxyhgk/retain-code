// What an agent sends on its way to the SDK's dispatcher. The dispatcher takes one message per
// event-loop task and checks each update against a union of every variant, so text that has
// already arrived joins into one chunk, and the updates that streaming consists of are checked here.

import {
  methods,
  type AnyMessage,
  type SessionNotification,
} from '@agentclientprotocol/sdk/unstable'

type Rec = Record<string, unknown>

/**
 * Where `inbound` sends the updates it checked itself. Under their own method the SDK's app would
 * check each against its schema twice: for its session helper, which Kettu does not use, and for
 * the handler.
 */
export const PLAIN_UPDATE = '_kettu/plain_update'

/** Text joined to one chunk at most, so what it becomes stays a small patch. */
const JOINED_CHARS = 16 * 1024
/** Messages read ahead of the dispatcher at most; past them the agent has to wait. */
const READ_AHEAD = 1024

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const absent = (value: unknown): boolean => value === undefined
const optional =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    value === undefined || check(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const anything = (): boolean => true
const oneOf = (...values: string[]) => {
  const known = new Set<unknown>(values)
  return (value: unknown): boolean => known.has(value)
}

/** Whether a record passes every check and has no other key, so validation would keep it whole. */
function shaped(value: unknown, checks: Record<string, (value: unknown) => boolean>): boolean {
  if (!isRecord(value)) return false
  for (const key of Object.keys(value)) if (!Object.hasOwn(checks, key)) return false
  for (const key in checks) if (!checks[key]!(value[key])) return false
  return true
}

const every =
  (checks: Record<string, (value: unknown) => boolean>) =>
  (value: unknown): boolean =>
    Array.isArray(value) && value.every((item) => shaped(item, checks))

const TEXT_BLOCK = { type: oneOf('text'), text: isText }
const TEXT_CHUNK = {
  sessionUpdate: oneOf('agent_message_chunk', 'agent_thought_chunk'),
  content: (value: unknown): boolean => shaped(value, TEXT_BLOCK),
  messageId: optional(isText),
  _meta: optional(isRecord),
}
const TEXT_CONTENT = {
  type: oneOf('content'),
  content: (value: unknown): boolean => shaped(value, TEXT_BLOCK),
}
const DIFF_CONTENT = {
  type: oneOf('diff'),
  path: isText,
  oldText: (value: unknown): boolean => value === undefined || value === null || isText(value),
  newText: isText,
}
const TERMINAL_CONTENT = { type: oneOf('terminal'), terminalId: isText }
const isLine = (value: unknown): boolean =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff
const TOOL_UPDATE = {
  sessionUpdate: oneOf('tool_call', 'tool_call_update'),
  title: optional(isText),
  toolCallId: isText,
  name: optional(isText),
  kind: optional(
    oneOf(
      'read',
      'edit',
      'delete',
      'move',
      'search',
      'execute',
      'think',
      'fetch',
      'switch_mode',
      'other',
    ),
  ),
  status: optional(oneOf('pending', 'in_progress', 'completed', 'failed')),
  content: optional(
    (value) =>
      Array.isArray(value) &&
      value.every(
        (item) =>
          shaped(item, TEXT_CONTENT) ||
          shaped(item, DIFF_CONTENT) ||
          shaped(item, TERMINAL_CONTENT),
      ),
  ),
  locations: optional(every({ path: isText, line: optional(isLine) })),
  rawInput: anything,
  rawOutput: anything,
  _meta: optional(isRecord),
}
const TOOL_CALL = { ...TOOL_UPDATE, title: isText }
const PLAIN_TEXT_CHUNK = { ...TEXT_CHUNK, _meta: absent }
const UPDATE = { sessionId: isText, update: isRecord }

/**
 * The notification when it is text or a tool call in the plain form agents send, which the SDK's
 * schema would pass unchanged; null for any other, which the schema has to judge.
 */
export function plainUpdate(params: unknown): SessionNotification | null {
  if (!shaped(params, UPDATE)) return null
  const update = (params as { update: Rec }).update
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return shaped(update, TEXT_CHUNK) ? (params as unknown as SessionNotification) : null
    case 'tool_call':
      return shaped(update, TOOL_CALL) ? (params as unknown as SessionNotification) : null
    case 'tool_call_update':
      return shaped(update, TOOL_UPDATE) ? (params as unknown as SessionNotification) : null
    default:
      return null
  }
}

/** The params of a `PLAIN_UPDATE`; an agent that sends one itself is held to the same shape. */
export function checkedUpdate(params: unknown): SessionNotification {
  const update = plainUpdate(params)
  if (!update) throw new Error('Not a plain session update')
  return update
}

interface TextChunk {
  sessionId: string
  sessionUpdate: string
  messageId: unknown
  text: string
}

/** The message for `PLAIN_UPDATE` when it is such an update, else as it is. */
function routed(message: AnyMessage): AnyMessage {
  if (!('method' in message) || 'id' in message) return message
  if (message.method !== methods.client.session.update || !plainUpdate(message.params)) {
    return message
  }
  return { ...message, method: PLAIN_UPDATE }
}

/** What a routed message says when it is nothing but text of a reply or a thought. */
function textChunk(message: AnyMessage): TextChunk | null {
  if (!('method' in message) || message.method !== PLAIN_UPDATE) return null
  const { sessionId, update } = message.params as { sessionId: string; update: Rec }
  if (!shaped(update, PLAIN_TEXT_CHUNK)) return null
  return {
    sessionId,
    sessionUpdate: update.sessionUpdate as string,
    messageId: update.messageId,
    text: (update.content as { text: string }).text,
  }
}

function chunkMessage({ sessionId, sessionUpdate, messageId, text }: TextChunk): AnyMessage {
  return {
    jsonrpc: '2.0',
    method: PLAIN_UPDATE,
    params: {
      sessionId,
      update: {
        sessionUpdate,
        content: { type: 'text', text },
        ...(messageId === undefined ? {} : { messageId }),
      },
    },
  } as AnyMessage
}

/** Whether the mapper makes of the two chunks, one after the other, what it makes of them joined. */
function joins(chunk: TextChunk, next: TextChunk): boolean {
  return (
    chunk.sessionId === next.sessionId &&
    chunk.sessionUpdate === next.sessionUpdate &&
    chunk.messageId === next.messageId &&
    chunk.text.length + next.text.length <= JOINED_CHARS &&
    // A blank chunk ahead of a reply is dropped, which it would not be as part of one.
    chunk.text.trim() !== ''
  )
}

/**
 * The messages of `source` that `accept` lets through, as it returns them but for plain updates,
 * which go to `PLAIN_UPDATE`. With `join`, chunks of
 * one text that are waiting when the reader comes for the next message arrive as one: none waits
 * for another, and the messages `accept` saw stay as they were.
 */
export function inbound(
  source: ReadableStream<AnyMessage>,
  accept: (message: AnyMessage) => AnyMessage | null,
  join: () => boolean,
): ReadableStream<AnyMessage> {
  const reader = source.getReader()
  const waiting: { message: AnyMessage; chunk: TextChunk | null }[] = []
  let ended: { error?: unknown } | null = null
  let wake: (() => void) | null = null
  let drained: (() => void) | null = null

  const read = async (): Promise<void> => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const accepted = accept(value)
        if (!accepted) continue
        const message = routed(accepted)
        waiting.push({ message, chunk: join() ? textChunk(message) : null })
        wake?.()
        if (waiting.length >= READ_AHEAD) await new Promise<void>((resolve) => (drained = resolve))
      }
      ended = {}
    } catch (error) {
      ended = { error }
    }
    wake?.()
  }
  void read()

  return new ReadableStream<AnyMessage>(
    {
      async pull(controller) {
        while (waiting.length === 0) {
          if (ended) {
            if ('error' in ended) controller.error(ended.error)
            else controller.close()
            return
          }
          await new Promise<void>((resolve) => (wake = resolve))
          wake = null
        }
        const { message, chunk } = waiting[0]!
        if (!chunk) {
          waiting.shift()
          drained?.()
          controller.enqueue(message)
          return
        }
        const joined = { ...chunk }
        let taken = 1
        for (; taken < waiting.length; taken++) {
          const next = waiting[taken]!.chunk
          if (!next || !joins(joined, next)) break
          joined.text += next.text
        }
        waiting.splice(0, taken)
        drained?.()
        controller.enqueue(taken === 1 ? message : chunkMessage(joined))
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  )
}
