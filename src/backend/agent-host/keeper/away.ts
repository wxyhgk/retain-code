// What a kept agent gets answered while no app is there. Everything that is the user's to decide
// waits for them; only the checks that would have let the agent go on by themselves are answered.

import { writeOptionHook } from '../claude/pre-tool-use'
import type { AwayRules } from './protocol'

type Json = Record<string, unknown>

/** The hooks an `initialize` request registered, by the id Claude Code calls each with. */
export interface HookTable {
  [callbackId: string]: { event: string; matcher: string | null }
}

export function hookTable(hooks: unknown): HookTable {
  const table: HookTable = {}
  if (typeof hooks !== 'object' || hooks === null) return table
  for (const [event, matchers] of Object.entries(hooks)) {
    if (!Array.isArray(matchers)) continue
    for (const entry of matchers as { matcher?: unknown; hookCallbackIds?: unknown }[]) {
      if (!Array.isArray(entry.hookCallbackIds)) continue
      const matcher = typeof entry.matcher === 'string' ? entry.matcher : null
      for (const id of entry.hookCallbackIds) table[String(id)] = { event, matcher }
    }
  }
  return table
}

export type AwayAnswer =
  /** The agent waits until a host is back. */
  | 'hold'
  /** Answered; `tell` when a host still has to hear of it. */
  | { response: Json; tell: boolean }

const WRITE_MATCHER = writeOptionHook(() => '').matcher

export async function awayAnswer(
  request: Json,
  hooks: HookTable,
  rules: AwayRules,
): Promise<AwayAnswer> {
  if (request.subtype !== 'hook_callback') return 'hold'
  const hook = hooks[String(request.callback_id)]
  if (!hook) return 'hold'
  if (hook.event === 'Stop' || hook.event === 'PostModelSwitch') return { response: {}, tell: true }
  if (hook.event !== 'PreToolUse') return 'hold'
  const input = request.input as { tool_name?: unknown; tool_input?: unknown } | null
  const tool = input?.tool_name
  if (typeof tool !== 'string') return 'hold'
  if (rules.hosted.some((server) => tool.startsWith(`mcp__${server}__`))) return 'hold'
  if (hook.matcher === WRITE_MATCHER) {
    const [check] = writeOptionHook(() => rules.mode).hooks
    const response = await check!(input as Parameters<typeof check & object>[0], undefined, {
      signal: new AbortController().signal,
    })
    return { response: response as Json, tell: false }
  }
  // The hook without a matcher is the plugins', which let everything pass where there are none.
  if (hook.matcher === null && !rules.plugins) return { response: {}, tell: false }
  return 'hold'
}
