import { isKettuServer, KETTU_SERVER, kettuToolName, mcpCallOf } from '@shared/mcp-call'

/** The name of Kettu's MCP server, as agents list it among theirs. */
export const SERVICE_NAME = KETTU_SERVER

/**
 * Kettu's own tool a name such as `mcp__<server>__<tool>` stands for, or null for another's. A
 * session begun before the server had its name today still calls it by the former one.
 */
export function ownToolOf(name: string): string | null {
  const call = name.startsWith('mcp__') ? mcpCallOf(name) : null
  return call?.server === SERVICE_NAME ? call.tool : null
}

export { isKettuServer, kettuToolName }
