// 普通会话与 Bot 主对话可用的会话工具（SESSION_TOOLS）：在最大深度为 1、受并发数与未归档子会话数限制的前提下，
// 启动并协作本机项目、其他项目或已配对主机上的会话。

// The tools are served by the parts in `session-tools/`, one for each topic; this is what the
// rest of the host sees of them.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Caller } from './artifacts/tools'
import type { SessionToolsDeps } from './session-tools/deps'
import { createSessionToolParts, type SessionToolParts } from './session-tools/parts'

export {
  isSessionToolName,
  LIST_DEFAULT,
  LIST_LIMIT,
  MAX_REPLY_LIMIT,
  SESSION_TOOLS,
  sessionRoleRestrictionNote,
  sessionToolsForRole,
  TEXT_CHARS,
  TITLE_CHARS,
} from './session-tools/definitions'
export type {
  SessionToolsDeps,
  StoppedSessionRef,
  ToolChoices,
  ToolDelivery,
  ToolMode,
  ToolSession,
  ToolSessionOrigin,
  ToolStopResult,
} from './session-tools/deps'
export type { BotDispatchBridgeResult } from './session-tools/deps'
export { combineReportTexts, reportText, sliceReply } from './session-tools/results'
export { canStop, startLimit, toolAgentStatus, type StartCandidate } from './session-tools/rules'

/** Each method is explained where a part implements it. */
export class SessionTools {
  private readonly parts: SessionToolParts

  constructor(deps: SessionToolsDeps) {
    this.parts = createSessionToolParts(deps)
  }

  call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    return this.parts.calls.call(caller, name, input)
  }
}
