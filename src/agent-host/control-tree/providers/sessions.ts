// /sessions: the sessions the session tools would list, with the title, the state and the actions
// those tools let this session take. Every call goes through them, so ownership, a Bot's grants and
// the user's auto-archive choices count here as they do there.

import type { ControlJson, ControlNode } from '@shared/control-tree'
import { LIST_LIMIT, TEXT_CHARS, TITLE_CHARS } from '../../session-tools'
import { ControlError, type ControlProvider } from '../registry'
import { ask, callerOf, pick, records, type ToolCalls } from './calls'

const STATE = [
  'id',
  'agent',
  'status',
  'error',
  'project',
  'branch',
  'updated_at',
  'parent_id',
  'started_by_you',
  'is_you',
  'archived',
  'mode',
  'model',
  'effort',
]

const NO_INPUT = { type: 'object', additionalProperties: false }

export function sessionsProvider(tools: ToolCalls): ControlProvider {
  const unknown = (): ControlError =>
    new ControlError('unavailable', 'A session has title, state, and its actions.')
  return {
    async list(segments, context): Promise<ControlNode[]> {
      if (segments.length === 0) {
        const { sessions } = await ask(tools, context, 'list_sessions', {
          project: '*',
          limit: LIST_LIMIT,
        })
        return records(sessions).map((session) => ({
          path: `/sessions/${String(session.id)}`,
          kind: 'directory',
          description: `${String(session.agent)}, ${String(session.status)}: ${String(session.title)}`,
        }))
      }
      if (segments.length > 1) return []
      const caller = callerOf(context)
      const session = await ask(tools, context, 'get_session', { id: segments[0], reply_limit: 1 })
      const path = `/sessions/${segments[0]}`
      const what = `“${String(session.title)}”`
      const own = session.is_you === true
      const may = (name: string): boolean =>
        context?.computer === undefined && tools.has(caller, name)
      const started = session.started_by_you === true
      return [
        {
          path: `${path}/title`,
          kind: 'value',
          description: `The title of ${what}`,
          schema: { type: 'string', minLength: 1, maxLength: TITLE_CHARS },
          writable: (own || started) && may('rename_session'),
        },
        { path: `${path}/state`, kind: 'value', description: `What ${what} is doing` },
        ...(started && may('send_message')
          ? [
              {
                path: `${path}/send`,
                kind: 'action' as const,
                description: `Sends ${what} a message`,
                schema: {
                  type: 'object',
                  properties: { text: { type: 'string', minLength: 1, maxLength: TEXT_CHARS } },
                  required: ['text'],
                  additionalProperties: false,
                },
              },
            ]
          : []),
        ...(started && may('stop_session')
          ? [
              {
                path: `${path}/stop`,
                kind: 'action' as const,
                description: `Stops the turn of ${what}`,
                schema: NO_INPUT,
              },
            ]
          : []),
        ...((started || own) && may('archive_session')
          ? [
              {
                path: `${path}/archive`,
                kind: 'action' as const,
                description: `Archives ${what}`,
                schema: NO_INPUT,
              },
            ]
          : []),
      ]
    },
    async read(segments, context): Promise<ControlJson> {
      const [id, part] = segments
      const session = await ask(tools, context, 'get_session', { id, reply_limit: 1 })
      if (part === 'title') return session.title ?? ''
      if (part === 'state') return pick(session, STATE)
      throw unknown()
    },
    async write(segments, value, context) {
      const [id, part] = segments
      if (part !== 'title') throw unknown()
      await ask(tools, context, 'rename_session', { id, title: value })
    },
    async run(segments, input, context) {
      const [id, action] = segments
      switch (action) {
        case 'send':
          return ask(tools, context, 'send_message', {
            id,
            text: (input as { text: string }).text,
          })
        case 'stop':
          return ask(tools, context, 'stop_session', { id })
        case 'archive':
          return ask(tools, context, 'archive_session', { id })
        default:
          throw unknown()
      }
    },
  }
}
