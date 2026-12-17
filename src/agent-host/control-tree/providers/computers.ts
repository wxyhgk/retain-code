// /computers: the computers this session may reach and how each is, and below an online one that
// computer's own tree, over the encrypted connection the two already have. It answers for itself:
// it only lets read unless its user allowed this computer more, and a change is asked here too.

import {
  controlSegments,
  type ControlErrorCode,
  type ControlJson,
  type ControlNode,
  type ControlRemoteCall,
} from '@shared/control-tree'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import { ControlError, type ControlContext, type ControlProvider } from '../registry'
import { ask, callerOf, pick, records, type ToolCalls } from './calls'

const STATE = ['name', 'platform', 'online', 'self', 'working_sessions', 'projects', 'agents']
const SELF = 'this'
const CODES: ReadonlySet<string> = new Set<ControlErrorCode>([
  'unavailable',
  'denied',
  'invalid_input',
  'conflict',
  'failed',
])
/** The most nodes taken from another computer's listing. */
const REMOTE_NODES = 2000

export interface ComputersProviderDeps {
  tools: ToolCalls
  bridge(call: HostBridgeCall): Promise<HostBridgeAnswer>
  /** A Bot's session, which only sees the computers it is granted and never goes into their trees. */
  isBot(sessionId: string): boolean
}

type Computer = { [key: string]: ControlJson }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A node of another computer's tree as one of this tree's; null for what is none. */
function adopted(value: unknown, prefix: string, name: string): ControlNode | null {
  if (!isObject(value)) return null
  const { path, kind, description, schema, readable, writable, always } = value
  if (kind !== 'directory' && kind !== 'value' && kind !== 'action') return null
  if (!controlSegments(path)?.length) return null
  return {
    path: `${prefix}${path as string}`,
    kind,
    description: `On ${name}${typeof description === 'string' ? `: ${description}` : ''}`,
    ...(isObject(schema) ? { schema: schema as NonNullable<ControlNode['schema']> } : {}),
    ...(readable === false ? { readable: false } : {}),
    ...(writable === true ? { writable: true } : {}),
    ...(always === true ? { always: true } : {}),
    // Whatever it says there, a change of another computer is asked here.
    permission: 'confirm',
  }
}

export function computersProvider(deps: ComputersProviderDeps): ControlProvider {
  const computers = async (context: ControlContext | undefined): Promise<Computer[]> => {
    const { targets } = await ask(deps.tools, context, 'list_targets', {})
    return records(targets)
  }
  const idOf = (computer: Computer): string =>
    computer.self === true ? SELF : String(computer.host_id)
  const find = async (
    id: string | undefined,
    context: ControlContext | undefined,
  ): Promise<Computer> => {
    const computer = (await computers(context)).find((each) => idOf(each) === id)
    if (!computer) throw new ControlError('unavailable', 'There is no such computer.')
    return computer
  }
  /** Whether the session may go into that computer's tree at all. */
  const open = (computer: Computer, context: ControlContext | undefined): boolean =>
    computer.self !== true &&
    computer.online === true &&
    context?.caller !== undefined &&
    !deps.isBot(callerOf(context).sessionId)

  const forward = async (
    segments: string[],
    context: ControlContext | undefined,
    call: (path: string) => ControlRemoteCall,
  ): Promise<{ data: Record<string, unknown>; computer: Computer }> => {
    const computer = await find(segments[0], context)
    if (!open(computer, context)) {
      throw new ControlError(
        'unavailable',
        computer.online === true
          ? "This session cannot go into that computer's control tree."
          : `${String(computer.name)} is offline.`,
      )
    }
    const answer = await deps.bridge({
      kind: 'control_tree',
      hostId: segments[0]!,
      call: call(`/${segments.slice(1).join('/')}`),
    })
    if (!answer.ok) {
      throw new ControlError(
        answer.code === 'offline' ? 'unavailable' : 'failed',
        answer.message.slice(0, 500),
      )
    }
    const { data } = answer
    if (!isObject(data)) throw new ControlError('failed', 'That computer answered nothing usable.')
    if (data.ok !== true) {
      throw new ControlError(
        CODES.has(String(data.code)) ? (data.code as ControlErrorCode) : 'failed',
        `${String(computer.name)}: ${String(data.message ?? 'it refused').slice(0, 500)}`,
      )
    }
    return { data, computer }
  }
  return {
    async list(segments, context): Promise<ControlNode[]> {
      if (segments.length === 0) {
        return (await computers(context)).map((computer) => ({
          path: `/computers/${idOf(computer)}`,
          kind: 'directory',
          description:
            `${String(computer.name)}, ${computer.online === true ? 'online' : 'offline'}` +
            (computer.self === true ? ', this computer' : ''),
        }))
      }
      const prefix = `/computers/${segments[0]}`
      const remote = async (): Promise<ControlNode[]> => {
        const { data, computer } = await forward(segments, context, (path) => ({
          kind: 'list',
          path,
        }))
        const nodes = Array.isArray(data.nodes) ? data.nodes.slice(0, REMOTE_NODES) : []
        return nodes.flatMap((node) => adopted(node, prefix, String(computer.name)) ?? [])
      }
      if (segments.length > 1) return segments[1] === 'state' ? [] : remote()
      const computer = await find(segments[0], context)
      const state: ControlNode = {
        path: `${prefix}/state`,
        kind: 'value',
        description: `What ${String(computer.name)} is and does`,
      }
      if (!open(computer, context)) return [state]
      try {
        return [state, ...(await remote())]
      } catch (error) {
        // An older version, or one whose user switched the tree off, still has its state.
        if (!(error instanceof ControlError)) throw error
        return [{ ...state, description: `${state.description}. No tree: ${error.message}` }]
      }
    },
    async read(segments, context): Promise<ControlJson> {
      if (segments.length === 2 && segments[1] === 'state') {
        return pick(await find(segments[0], context), STATE)
      }
      const { data } = await forward(segments, context, (path) => ({ kind: 'read', path }))
      return (data.value ?? null) as ControlJson
    },
    async write(segments, value, context) {
      await forward(segments, context, (path) => ({ kind: 'write', path, value }))
    },
    async run(segments, input, context) {
      const { data } = await forward(segments, context, (path) => ({ kind: 'run', path, input }))
      return (data.value ?? null) as ControlJson
    },
  }
}
