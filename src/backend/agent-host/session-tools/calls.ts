// Serves a call: checks the tool name and its arguments and runs the tool.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Caller } from '../artifacts/tools'
import { HISTORY_TOOL } from '../turns/carried-context'
import { args } from './args'
import { SessionToolError } from './errors'
import type { SessionToolParts } from './parts'
import { LIST_TARGETS_TOOL } from './schema'
import { failure } from './text'

export class ToolCalls {
  constructor(
    private readonly parts: Pick<
      SessionToolParts,
      'agentLists' | 'archive' | 'edits' | 'reads' | 'sends' | 'starts' | 'stops'
    >,
  ) {}

  /** Serves a call; a refusal becomes a tool error, anything else a failure of the request. */
  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    try {
      return await this.run(caller, name, input)
    } catch (error) {
      if (error instanceof SessionToolError) return failure(error)
      throw error
    }
  }

  private run(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    switch (name) {
      case LIST_TARGETS_TOOL:
        args(input, [])
        return this.parts.agentLists.listTargets(caller)
      case 'list_agents':
        return this.parts.agentLists.listAgents(caller, args(input, ['agent', 'host', 'limits']))
      case 'list_sessions':
        return this.parts.reads.list(
          caller,
          args(input, ['host', 'project', 'query', 'include_archived', 'limit']),
        )
      case 'get_session':
        return this.parts.reads.get(
          caller,
          args(input, ['id', 'host', 'reply_offset', 'reply_limit']),
        )
      case 'rename_session':
        return this.parts.edits.rename(caller, args(input, ['title', 'id', 'host']))
      case 'archive_session':
        return this.parts.archive.archive(caller, args(input, ['id', 'host']))
      case 'archive_completed_subsessions':
        return this.parts.archive.archiveCompletedSubsessions(
          caller,
          args(input, ['host', 'include_failed', 'exclude']),
        )
      case 'unarchive_session':
        return this.parts.archive.unarchive(caller, args(input, ['id', 'host']))
      case 'mark_session_read':
        return this.parts.edits.markRead(caller, args(input, ['id', 'host']))
      case 'set_session_visibility':
        return this.parts.edits.setVisibility(caller, args(input, ['id', 'host', 'visibility']))
      case 'start_session':
        return this.parts.starts.start(
          caller,
          args(input, [
            'prompt',
            'host',
            'project',
            'worktree',
            'repositories',
            'baseBranch',
            'title',
            'agent',
            'model',
            'effort',
            'service_tier',
            'mode',
            'role',
            'report',
            'detach',
            'replaces',
            'retry_of',
            'after',
            'visibility',
          ]),
        )
      case 'send_message':
        return this.parts.sends.send(caller, args(input, ['id', 'host', 'text', 'report', 'now']))
      case 'switch_session_agent':
        return this.parts.sends.switchAgent(
          caller,
          args(input, [
            'id',
            'host',
            'agent',
            'model',
            'effort',
            'service_tier',
            'mode',
            'summarize',
            'text',
            'report',
          ]),
        )
      case 'stop_session':
        return this.parts.stops.stop(caller, args(input, ['id', 'host', 'cascade']))
      case HISTORY_TOOL:
        return this.parts.reads.history(caller, args(input, ['id', 'host', 'before_turn', 'limit']))
      default:
        throw new Error(`Unknown tool ${name}`)
    }
  }
}
