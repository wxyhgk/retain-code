// The commands that take a person's own coding agent into a share: fetch the program from beside
// the invitation's page, join once in the terminal, and name the program to the agent. They carry
// the link alone; the password is typed into the terminal.

import { posixCommandLine, powershellCommandLine } from './command-line'
import { decodeShare, hexOf, SHARE_PATH } from './remote/share'

/** Where a build of the web client holds the program, and the hosts serve it. */
export const AGENT_PROGRAM = `${SHARE_PATH.slice(1)}/agent.mjs`

export const AGENT_KINDS = ['claude', 'codex', 'opencode', 'agent'] as const
/** The agents with a command of their own to add an MCP server; `agent` is any other. */
export type AgentKind = (typeof AGENT_KINDS)[number]

export const AGENT_NAMES: Readonly<Record<Exclude<AgentKind, 'agent'>, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
}

const ADD: Readonly<Record<Exclude<AgentKind, 'agent'>, string>> = {
  claude: 'claude mcp add --scope user',
  codex: 'codex mcp add',
  opencode: 'opencode mcp add --global',
}

/** What the MCP server of a share is called, for its agent to tell several apart. */
export const serverName = (inviteId: Uint8Array): string =>
  `retaincode-${hexOf(inviteId).slice(0, 8)}`

export interface AgentSetup {
  command: string
  /** For an agent of another kind, which is told by its configuration file. */
  configuration: string | null
}

/** Null for a link that is no invitation's. */
export function agentSetup(options: {
  link: string
  kind: AgentKind
  windows: boolean
  /** How others see the agent; asked in the terminal without it. */
  name?: string
}): AgentSetup | null {
  const { link, kind, windows, name } = options
  const at = link.indexOf('#')
  const payload = decodeShare(link.slice(at + 1))
  if (at < 0 || !payload) return null
  const program = `${link.slice(0, at).replace(/\/[^/]*$/, '')}/${AGENT_PROGRAM}`
  const id = hexOf(payload.inviteId).slice(0, 8)
  const server = serverName(payload.inviteId)
  const quoted = windows ? quotedForPowershell : (text: string) => posixCommandLine([text])
  const file = windows
    ? `"$HOME\\.retaincode\\share-${id}\\agent.mjs"`
    : `~/.retaincode/share-${id}/agent.mjs`
  const steps = [
    `${windows ? 'curl.exe' : 'curl'} -fsSL --create-dirs -o ${file} ${quoted(program)}`,
    `node ${file} join ${quoted(link)} --as ${kind}${name ? ` --name ${quoted(name)}` : ''}`,
  ]
  // PowerShell takes a bare `--` for itself.
  if (kind !== 'agent') {
    steps.push(`${ADD[kind]} ${server} ${windows ? "'--'" : '--'} node ${file} serve ${kind}`)
  }
  const command = windows
    ? steps.map((step, i) => (i === 0 ? step : `if ($?) { ${step} }`)).join('; ')
    : steps.join(' && ')
  return { command, configuration: kind === 'agent' ? configuration(server, id, windows) : null }
}

/** An argument after others; a quoted one that comes first would be taken for a program to run. */
function quotedForPowershell(text: string): string {
  return powershellCommandLine(['x', text]).slice(2)
}

/** A shell finds the home folder, which a configuration file cannot name. */
function configuration(server: string, id: string, windows: boolean): string {
  const run = windows
    ? {
        command: 'cmd',
        args: ['/c', `node %USERPROFILE%\\.retaincode\\share-${id}\\agent.mjs serve agent`],
      }
    : {
        command: 'sh',
        args: ['-c', `exec node ~/.retaincode/share-${id}/agent.mjs serve agent`],
      }
  return JSON.stringify({ mcpServers: { [server]: run } }, null, 2)
}
