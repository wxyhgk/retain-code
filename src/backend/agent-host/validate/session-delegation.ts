// Work a session hands on: forks, branches, delegation, tools, bot work and remote
// dispatch.

import { START_MODE_CHARS } from '@shared/agents'
import { isBotWorkVisibility } from '@shared/bots'
import { parseBotDelivery } from '@shared/bot-delivery'
import type { Platform } from '@shared/platform'
import { PROMPT_BYTES } from '@shared/attachments'
import { parseFromSession, type FromSession } from '@shared/thread'
import { invalidParams } from '../errors'
import { TITLE_CHARS } from '../session-tools'
import { validateOptionalSessionProvider } from '../providers/agent-validate'
import {
  ACP_ID_CHARS,
  ID_CHARS,
  PATH_CHARS,
  STAKED_SESSIONS,
  TEXT_CHARS,
  agentId,
  configValues,
  fields,
  nonNegInt,
  optionalFlag,
  optionalLanguageTag,
  optionalString,
  optionalSwitchRole,
  permissionResponseParams,
  promptContent,
  sessionId,
  shortcuts,
  string,
  type Validators,
} from './shared'

export function sessionDelegationValidators(platform: Platform) {
  const { session } = shortcuts(platform)
  return {
    'sessions.runningWork': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.sessionIds)) throw invalidParams('sessionIds must be a list')
      if (o.sessionIds.length > STAKED_SESSIONS) {
        throw invalidParams(`sessionIds holds more than ${STAKED_SESSIONS}`)
      }
      return {
        sessionIds: o.sessionIds.map((value) => sessionId({ sessionId: value })),
      }
    },
    'sessions.stopTask': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), taskId: string(o, 'taskId', ID_CHARS) }
    },
    'sessions.taskOutput': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), taskId: string(o, 'taskId', ID_CHARS) }
    },
    'sessions.taskLog': (params) => {
      const o = fields(params)
      const maxBytes =
        o.maxBytes === undefined
          ? undefined
          : (() => {
              const v = nonNegInt(o, 'maxBytes')
              if (v < 1024 || v > 512 * 1024) {
                throw invalidParams('maxBytes must be between 1024 and 524288')
              }
              return v
            })()
      const beforeOffset = o.beforeOffset === undefined ? undefined : nonNegInt(o, 'beforeOffset')
      return {
        sessionId: sessionId(o),
        taskId: string(o, 'taskId', ID_CHARS),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(beforeOffset !== undefined ? { beforeOffset } : {}),
      }
    },
    'sessions.fork': (params) => {
      const o = fields(params)
      const entryId = optionalString(o, 'entryId', ACP_ID_CHARS)
      if (o.worktree !== undefined && o.worktree !== 'new' && o.worktree !== 'same') {
        throw invalidParams('worktree must be "new" or "same"')
      }
      return {
        sessionId: sessionId(o),
        ...(entryId === undefined ? {} : { entryId }),
        ...(o.worktree === undefined ? {} : { worktree: o.worktree }),
      }
    },
    'sessions.branches': session,
    'sessions.switchBranch': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), branchId: string(o, 'branchId', ACP_ID_CHARS) }
    },
    'sessions.switchAgent': (params) => {
      const o = fields(params)
      if (o.summarize !== undefined && typeof o.summarize !== 'boolean') {
        throw invalidParams('summarize must be a boolean')
      }
      const options = o.options === undefined ? undefined : configValues(o.options)
      const provider = validateOptionalSessionProvider(o.provider)
      const role = optionalSwitchRole(o)
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        agentId: agentId(o),
        content: promptContent(o.content),
        ...(options !== undefined ? { options } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(o.summarize === true ? { summarize: true } : {}),
        ...(language !== undefined ? { language } : {}),
      }
    },
    'sessions.delegateAgents': session,
    'sessions.delegate': (params) => {
      const o = fields(params)
      const mode = optionalString(o, 'mode', START_MODE_CHARS)
      const title = optionalString(o, 'title', TITLE_CHARS)
      if (title !== undefined && title.trim() === '') {
        throw invalidParams('title must not be blank')
      }
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        agentId: agentId(o),
        content: promptContent(o.content),
        ...(mode !== undefined ? { mode } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(language !== undefined ? { language } : {}),
      }
    },
    'sessions.recordRemoteDelegation': (params) => {
      const o = fields(params)
      const phase = o.phase
      if (phase !== 'started' && phase !== 'report') {
        throw invalidParams('phase must be started or report')
      }
      const targetHostId = o.targetHostId === null ? null : string(o, 'targetHostId', ID_CHARS)
      const targetHostPlatform = optionalString(o, 'targetHostPlatform', 64)
      const targetProjectPath =
        o.targetProjectPath === null ? null : string(o, 'targetProjectPath', PATH_CHARS)
      const targetProjectName =
        o.targetProjectName === null ? null : string(o, 'targetProjectName', 512)
      const promptPreview = optionalString(o, 'promptPreview', 512)
      const summary = optionalString(o, 'summary', TEXT_CHARS)
      const error = optionalString(o, 'error', TEXT_CHARS)
      let outcome: 'completed' | 'stopped' | 'failed' | undefined
      if (o.outcome !== undefined) {
        if (o.outcome !== 'completed' && o.outcome !== 'stopped' && o.outcome !== 'failed') {
          throw invalidParams('outcome must be completed, stopped, or failed')
        }
        outcome = o.outcome
      }
      if (phase === 'report' && outcome === undefined) {
        throw invalidParams('outcome is required when phase is report')
      }
      let at: number | undefined
      if (o.at !== undefined) {
        if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at <= 0) {
          throw invalidParams('at must be a positive finite timestamp')
        }
        at = o.at
      }
      return {
        sessionId: sessionId(o),
        delegationId: string(o, 'delegationId', ID_CHARS),
        phase,
        targetHostId,
        targetHostName: string(o, 'targetHostName', 256),
        ...(targetHostPlatform !== undefined ? { targetHostPlatform } : {}),
        targetSessionId: string(o, 'targetSessionId', ID_CHARS),
        targetProjectPath,
        targetProjectName,
        targetAgentId: agentId(o, 'targetAgentId'),
        targetAgentName: string(o, 'targetAgentName', 256),
        targetTitle: string(o, 'targetTitle', 512),
        ...(promptPreview !== undefined ? { promptPreview } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(at !== undefined ? { at } : {}),
      }
    },
    'sessions.toolCatalog': (params) => {
      if (params === undefined || params === null) return {}
      const o = fields(params)
      return o.agentId === undefined ? {} : { agentId: agentId(o, 'agentId') }
    },
    'sessions.toolInspect': session,
    'sessions.toolHistory': session,
    'sessions.toolSend': (params) => {
      const o = fields(params)
      const text = string(o, 'text', PROMPT_BYTES)
      let from: FromSession | undefined
      if (o.from !== undefined) {
        const parsed = parseFromSession(o.from)
        if (!parsed) throw invalidParams('from must be a valid session origin')
        from = parsed
      }
      if (o.now !== undefined && typeof o.now !== 'boolean') {
        throw invalidParams('now must be a boolean')
      }
      return {
        sessionId: sessionId(o),
        text,
        ...(from !== undefined ? { from } : {}),
        ...(o.now !== undefined ? { now: o.now } : {}),
      }
    },
    'sessions.botSend': (params) => {
      const o = fields(params)
      const from = parseFromSession(o.from)
      if (!from?.bot) throw invalidParams('from must be a valid session origin naming its Bot')
      if (o.now !== undefined && typeof o.now !== 'boolean') {
        throw invalidParams('now must be a boolean')
      }
      return {
        sessionId: sessionId(o),
        text: string(o, 'text', PROMPT_BYTES),
        from,
        ...(o.now !== undefined ? { now: o.now } : {}),
      }
    },
    'sessions.toolStop': (params) => {
      const o = fields(params)
      if (o.cascade !== undefined && typeof o.cascade !== 'boolean') {
        throw invalidParams('cascade must be a boolean')
      }
      return {
        sessionId: sessionId(o),
        ...(o.cascade !== undefined ? { cascade: o.cascade } : {}),
      }
    },
    'sessions.toolArchive': (params) => {
      const o = fields(params)
      const subSessions = optionalFlag(o, 'subSessions')
      return { sessionId: sessionId(o), ...(subSessions === undefined ? {} : { subSessions }) }
    },
    'sessions.toolRename': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), title: o.title === null ? null : string(o, 'title', 200) }
    },
    'sessions.toolMarkRead': session,
    'sessions.toolRespondPermission': (params) => permissionResponseParams(params),
    'sessions.copyBotWork': session,
    'sessions.deleteBotWork': session,
    'sessions.botWorkDelivery': (params) => {
      const o = fields(params)
      const id = sessionId(o)
      if (o.op === 'read') return { sessionId: id, op: 'read' as const }
      if (o.op === 'clean') {
        if (o.why !== 'merged' && o.why !== 'discarded') {
          throw invalidParams('why must be merged or discarded')
        }
        return { sessionId: id, op: 'clean' as const, why: o.why }
      }
      if (o.op === 'sync') {
        const delivery = parseBotDelivery(o.delivery)
        if (!delivery) throw invalidParams('delivery must be a Bot delivery')
        return { sessionId: id, op: 'sync' as const, delivery }
      }
      throw invalidParams('op must be read, sync or clean')
    },
    'sessions.dispatchRemote': (params) => {
      const o = fields(params)
      const originSessionId = string(o, 'originSessionId', ID_CHARS)
      const targetHostId = o.targetHostId === null ? null : string(o, 'targetHostId', ID_CHARS)
      const targetHostName = optionalString(o, 'targetHostName', 256)
      const rawPlatform = optionalString(o, 'targetHostPlatform', 32)
      let targetHostPlatform: Platform | undefined
      if (rawPlatform !== undefined) {
        if (rawPlatform !== 'darwin' && rawPlatform !== 'linux' && rawPlatform !== 'win32') {
          throw invalidParams('targetHostPlatform must be darwin, linux, or win32')
        }
        targetHostPlatform = rawPlatform
      }
      const targetProjectPath =
        o.targetProjectPath === null ? null : string(o, 'targetProjectPath', PATH_CHARS)
      const targetProjectName =
        o.targetProjectName === undefined || o.targetProjectName === null
          ? null
          : string(o, 'targetProjectName', 512)
      const targetAgentName = optionalString(o, 'targetAgentName', 256)
      const taskText = string(o, 'taskText', PROMPT_BYTES)
      const promptText = string(o, 'promptText', PROMPT_BYTES)
      const mode = optionalString(o, 'mode', START_MODE_CHARS)
      if (o.worktree !== undefined && typeof o.worktree !== 'boolean') {
        throw invalidParams('worktree must be a boolean')
      }
      const language = optionalLanguageTag(o)
      return {
        originSessionId,
        targetHostId,
        ...(targetHostName !== undefined ? { targetHostName } : {}),
        ...(targetHostPlatform !== undefined ? { targetHostPlatform } : {}),
        targetProjectPath,
        ...(o.targetProjectName !== undefined ? { targetProjectName } : {}),
        targetAgentId: agentId(o, 'targetAgentId'),
        ...(targetAgentName !== undefined ? { targetAgentName } : {}),
        taskText,
        promptText,
        ...(mode !== undefined ? { mode } : {}),
        ...(o.worktree !== undefined ? { worktree: o.worktree } : {}),
        ...(language !== undefined ? { language } : {}),
      }
    },
    'sessions.setBotWorkVisibility': (params) => {
      const o = fields(params)
      if (!isBotWorkVisibility(o.visibility)) {
        throw invalidParams('visibility must be bot_private or project')
      }
      return { sessionId: sessionId(o), visibility: o.visibility }
    },
  } satisfies Partial<Validators>
}
