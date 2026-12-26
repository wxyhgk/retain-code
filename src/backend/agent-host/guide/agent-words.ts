// This app's name in what its tools and guides tell agents. The texts themselves keep the
// original's name, so changes from upstream still apply to them.

import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { BUILTIN_SKILL_GROUP, builtinSkillName } from '@shared/kettu-builtin'
import { withProductName } from '@shared/product'

const SKILLS = new RegExp(
  `(?<![\\w/.-])(?:${Object.keys(BUILTIN_SKILL_GROUP).join('|')})(?![\\w/-])`,
  'g',
)

export function agentText(text: string): string {
  return withProductName(text)
    .replace(SKILLS, builtinSkillName)
    .replaceAll('kettu-* ', 'retaincode-* ')
}

/** The words of a JSON schema: each `description` and `title` that is a text, however deep. */
function schemaWords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(schemaWords)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      (key === 'description' || key === 'title') && typeof inner === 'string'
        ? agentText(inner)
        : schemaWords(inner),
    ]),
  )
}

const named = new WeakMap<Tool, Tool>()

/** One of this app's own tools as an agent is told of it: its name and arguments stay. */
export function agentTool(tool: Tool): Tool {
  let known = named.get(tool)
  if (!known) {
    known = {
      ...tool,
      ...(tool.title === undefined ? {} : { title: agentText(tool.title) }),
      ...(tool.description === undefined ? {} : { description: agentText(tool.description) }),
      inputSchema: schemaWords(tool.inputSchema) as Tool['inputSchema'],
    }
    named.set(tool, known)
  }
  return known
}
