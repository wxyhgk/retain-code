// How a part of the tree reaches what a tool of Kettu's own already does: it calls the tool as the
// session that asked, so the tool's checks and its on or off hold in the tree too.

import { PRODUCT_NAME } from '@shared/product'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ControlErrorCode, ControlJson } from '@shared/control-tree'
import type { Caller } from '../../artifacts/tools'
import { ControlError, type ControlContext } from '../registry'

/** Runs one of Kettu's tools for the caller; throws `unavailable` for one the session lacks. */
export interface ToolCalls {
  /** Whether the session may use the tool now. */
  has(caller: Caller, name: string): boolean
  call(caller: Caller, name: string, input: Record<string, unknown>): Promise<CallToolResult>
}

const CODES: Readonly<Record<string, ControlErrorCode>> = {
  not_found: 'unavailable',
  invalid: 'invalid_input',
  not_allowed: 'denied',
  busy: 'conflict',
  conflict: 'conflict',
  disabled: 'unavailable',
}

/** The session name of another computer's call, which no session here has. */
export const COMPUTER_CALLER = 'computer:'

/** Who calls: the session, or a name no session has for another computer's agents. */
export function callerOf(context: ControlContext | undefined): Caller {
  if (context?.caller) return context.caller
  if (context?.computer) return { sessionId: `${COMPUTER_CALLER}${context.computer}`, project: '' }
  throw new ControlError('denied', 'Only a session or another computer may ask that.')
}

/** The tool's structured answer, or its refusal as the tree's own. */
export async function ask(
  tools: ToolCalls,
  context: ControlContext | undefined,
  name: string,
  input: Record<string, unknown>,
): Promise<Record<string, ControlJson>> {
  const caller = callerOf(context)
  if (!tools.has(caller, name)) {
    throw new ControlError('unavailable', `This session has no such part of ${PRODUCT_NAME}.`)
  }
  const result = await tools.call(caller, name, input)
  const data = (result.structuredContent ?? {}) as Record<string, ControlJson>
  if (!result.isError) return data
  const text = result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
  throw new ControlError(
    CODES[String(data.code)] ?? 'failed',
    typeof data.message === 'string' ? data.message : text || `${name} failed.`,
  )
}

export function records(value: ControlJson | undefined): { [key: string]: ControlJson }[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is { [key: string]: ControlJson } =>
          typeof item === 'object' && item !== null && !Array.isArray(item),
      )
    : []
}

/** Only the named fields, those that are there. */
export function pick(
  value: { [key: string]: ControlJson },
  keys: readonly string[],
): { [key: string]: ControlJson } {
  return Object.fromEntries(keys.flatMap((key) => (key in value ? [[key, value[key]!]] : [])))
}
