import { describe, expect, it } from 'vitest'
import { writeOptionHook } from '../claude/pre-tool-use'
import { awayAnswer, hookTable } from './away'
import type { AwayRules } from './protocol'

const WRITE = writeOptionHook(() => '').matcher
const hooks = hookTable({
  PreToolUse: [{ hookCallbackIds: ['plugins'] }, { matcher: WRITE, hookCallbackIds: ['write'] }],
  Stop: [{ hookCallbackIds: ['stop'] }],
  SubagentStop: [{ hookCallbackIds: ['other'] }],
})
const rules: AwayRules = { mode: 'default', plugins: false, hosted: ['retaincode'] }

function ask(id: string, tool = 'Bash', input: unknown = { command: 'ls' }, with_ = rules) {
  return awayAnswer(
    {
      subtype: 'hook_callback',
      callback_id: id,
      input: { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input },
    },
    hooks,
    with_,
  )
}

describe('what the keeper answers while no app is there', () => {
  it('leaves every permission question to the user', async () => {
    const request = { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } }
    expect(await awayAnswer(request, hooks, rules)).toBe('hold')
    expect(await awayAnswer({ subtype: 'elicitation' }, hooks, rules)).toBe('hold')
  })

  it('lets the end of a turn pass and has the host hear of it', async () => {
    expect(await ask('stop')).toEqual({ response: {}, tell: true })
  })

  it('holds hooks it does not know', async () => {
    expect(await ask('other')).toBe('hold')
    expect(await ask('unknown')).toBe('hold')
  })

  it('holds the tools of the servers Kettu hosts', async () => {
    expect(await ask('plugins', 'mcp__retaincode__open')).toBe('hold')
    expect(await ask('plugins', 'mcp__kettuish__open')).toEqual({ response: {}, tell: false })
  })

  it('holds every tool where a plugin looks at it first', async () => {
    expect(await ask('plugins')).toEqual({ response: {}, tell: false })
    expect(await ask('plugins', 'Bash', {}, { ...rules, plugins: true })).toBe('hold')
  })

  it('answers the write check as the host would', async () => {
    const input = { command: 'git diff --output=/tmp/x' }
    const [check] = writeOptionHook(() => 'default').hooks
    const hookInput = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: input }
    const response = await check!(hookInput as never, undefined, {
      signal: new AbortController().signal,
    })
    expect(await ask('write', 'Bash', input)).toEqual({ response, tell: false })
    expect(JSON.stringify(response)).toContain('ask')
  })
})
