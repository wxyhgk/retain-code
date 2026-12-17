// /ssh: the servers of Settings › SSH Servers this session may name, as ssh_list_servers shows
// them. A note is the user's free text and may hold a password, so it stays out.

import type { ControlJson } from '@shared/control-tree'
import { SSH_LIST_SERVERS } from '../../ssh/tools'
import { ControlError, type ControlProvider } from '../registry'
import { ask, callerOf, pick, records, type ToolCalls } from './calls'

const SHOWN = ['alias', 'groups', 'tier', 'username', 'port', 'fingerprintVerified']

export function sshProvider(tools: ToolCalls): ControlProvider {
  return {
    async list(segments, context) {
      if (segments.length > 0) return []
      // The tools are there only once the user set up a server and left them on.
      if (!tools.has(callerOf(context), SSH_LIST_SERVERS)) return []
      const { servers } = await ask(tools, context, SSH_LIST_SERVERS, {})
      return records(servers).map((server) => ({
        path: `/ssh/${String(server.alias)}`,
        kind: 'value',
        description: `An SSH server (${String(server.tier)}); the ssh_* tools ask for access to it`,
      }))
    },
    async read([alias], context): Promise<ControlJson> {
      const { servers } = await ask(tools, context, SSH_LIST_SERVERS, {})
      const server = records(servers).find((each) => each.alias === alias)
      if (!server) throw new ControlError('unavailable', `There is no server ${alias}.`)
      const lease = server.activeLease as { level?: ControlJson } | null | undefined
      return { ...pick(server, SHOWN), access: lease?.level ?? 'none' }
    },
  }
}
