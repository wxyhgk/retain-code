// Answers to what agents ask: permissions, decisions, the inbox, generated UI, settings
// changes, and the cards a session asks the user to answer.

import { browserSettings } from '@shared/remote/host-admin'
import { type HostParams } from '@shared/agent-host'
import {
  BOT_MAX_TARGETS,
  isBotHostProjectMode,
  type BotHostProjectMode,
  type BotTargetAccessDecision,
} from '@shared/bots'
import { GENUI_KEY_PATTERN, GENUI_LIMITS, validateGenUiState, type GenUiState } from '@shared/genui'
import { DECISION_LIMITS } from '@shared/decision'
import { AGENT_INBOX_LIMITS, validateAgentInboxAnswer } from '@shared/agent-inbox'
import { type ProblemReportOutcome } from '@shared/thread'
import { invalidParams } from '../errors'
import {
  ID_CHARS,
  PATH_CHARS,
  TEXT_CHARS,
  fields,
  grantLevel,
  memoryDecision,
  optionalFlag,
  optionalString,
  permissionResponseParams,
  sessionId,
  string,
  type Validators,
} from './shared'

export function asksValidators() {
  return {
    'settings.answerChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'change' && o.decision !== 'keep') {
        throw invalidParams('decision must be change or keep')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'settings.undoChange': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'settings.pageAnswer': (params) => {
      const o = fields(params)
      const error = optionalString(o, 'error', PATH_CHARS)
      return {
        callId: string(o, 'callId', ID_CHARS),
        settings: o.settings === null ? null : browserSettings(o.settings),
        ...(error !== undefined ? { error } : {}),
      }
    },
    'genui.saveState': (params) => {
      const o = fields(params)
      const checked = validateGenUiState(o.state)
      if (!checked.ok) throw invalidParams(checked.error)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        state: checked.value,
      }
    },
    'genui.submit': (params) => {
      const o = fields(params)
      const action = string(o, 'action', 64)
      if (!GENUI_KEY_PATTERN.test(action)) {
        throw invalidParams('action must be a valid identifier')
      }
      const checkedState = validateGenUiState(o.state)
      if (!checkedState.ok) throw invalidParams(checkedState.error)
      let payload: Record<string, string | number | boolean | null | string[]> | undefined
      if (o.payload !== undefined) {
        const checkedPayload = validateGenUiState(o.payload)
        if (!checkedPayload.ok) throw invalidParams(checkedPayload.error)
        payload = checkedPayload.value
      }
      const label = optionalString(o, 'label', GENUI_LIMITS.maxLabelChars)
      const summary = optionalString(o, 'summary', GENUI_LIMITS.maxSummaryChars)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        action,
        state: checkedState.value,
        ...(label !== undefined ? { label } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(payload !== undefined ? { payload } : {}),
      }
    },
    'genui.dismiss': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'genui.promote': (params) => {
      const o = fields(params)
      let state: GenUiState | undefined
      if (o.state !== undefined) {
        const checked = validateGenUiState(o.state)
        if (!checked.ok) throw invalidParams(checked.error)
        state = checked.value
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(state !== undefined ? { state } : {}),
      }
    },
    'decisions.answer': (params) => {
      const o = fields(params)
      if (o.kind !== 'pick' && o.kind !== 'revise' && o.kind !== 'none') {
        throw invalidParams('kind must be pick, revise, or none')
      }
      const optionId = optionalString(o, 'optionId', DECISION_LIMITS.maxOptionIdChars)
      const note = optionalString(o, 'note', DECISION_LIMITS.maxNoteChars)
      if (o.kind === 'pick' && !optionId) {
        throw invalidParams('optionId is required when kind is pick')
      }
      if (o.kind === 'revise' && (!note || note.trim() === '')) {
        throw invalidParams('note is required when kind is revise')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        kind: o.kind,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(note !== undefined ? { note } : {}),
      }
    },
    'decisions.undo': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'agentInbox.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const result: HostParams<'agentInbox.list'> = {}
      if (o.status !== undefined) {
        if (o.status !== 'open' && o.status !== 'done' && o.status !== 'all') {
          throw invalidParams('status must be open, done, or all')
        }
        result.status = o.status
      }
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > AGENT_INBOX_LIMITS.maxListLimit
        ) {
          throw invalidParams(
            `limit must be an integer between 1 and ${AGENT_INBOX_LIMITS.maxListLimit}`,
          )
        }
        result.limit = o.limit
      }
      return result
    },
    'agentInbox.answer': (params) => {
      const o = fields(params)
      const id = string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars)
      const checked = validateAgentInboxAnswer(o.answer)
      if (!checked.ok) throw invalidParams(checked.error)
      const label = optionalString(o, 'label', AGENT_INBOX_LIMITS.maxLabelChars)
      return {
        id,
        answer: checked.value,
        ...(label !== undefined ? { label } : {}),
      }
    },
    'agentInbox.markRead': (params) => {
      const o = fields(params)
      const id = string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars)
      const unread = optionalFlag(o, 'unread')
      return unread === undefined ? { id } : { id, unread }
    },
    'agentInbox.markAllRead': (params) => {
      fields(params ?? {})
      return {}
    },
    'agentInbox.later': (params) => {
      const o = fields(params)
      const id = string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars)
      if (o.until !== undefined) {
        if (typeof o.until !== 'number' || !Number.isFinite(o.until) || o.until <= 0) {
          throw invalidParams('until must be a positive timestamp')
        }
        return { id, until: o.until }
      }
      return { id }
    },
    'agentInbox.reopen': (params) => {
      const o = fields(params)
      return { id: string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars) }
    },
    'agentInbox.archive': (params) => {
      const o = fields(params)
      return { id: string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars) }
    },
    'agentInbox.archiveReports': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const autoGeneratedOnly = optionalFlag(o, 'autoGeneratedOnly')
      return autoGeneratedOnly === undefined ? {} : { autoGeneratedOnly }
    },
    'permissions.respond': (params) => permissionResponseParams(params),
    'sessions.answerProjectMcp': (params) => {
      const o = fields(params)
      if (o.decision !== 'use' && o.decision !== 'all' && o.decision !== 'skip') {
        throw invalidParams('decision must be use, all or skip')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'sessions.answerProjectHooks': (params) => {
      const o = fields(params)
      if (o.decision !== 'use' && o.decision !== 'all' && o.decision !== 'skip') {
        throw invalidParams('decision must be use, all or skip')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'sessions.allowProjectConfig': (params) => ({ sessionId: sessionId(fields(params)) }),
    'sessions.trustGeminiFolder': (params) => {
      const o = fields(params)
      const id = sessionId(o)
      if (o.optionId === undefined && o.value === undefined) return { sessionId: id }
      const value = o.value
      if (typeof value !== 'boolean' && typeof value !== 'string') {
        throw invalidParams('value must be a string or a boolean')
      }
      if (typeof value === 'string' && (value.length === 0 || value.length > TEXT_CHARS)) {
        throw invalidParams(`value must be 1 to ${TEXT_CHARS} characters`)
      }
      return { sessionId: id, optionId: string(o, 'optionId', ID_CHARS), value }
    },
    'sessions.answerReport': (params) => {
      const o = fields(params)
      const outcome = fields(o.outcome)
      let parsed: ProblemReportOutcome
      if (outcome.kind === 'sent') {
        parsed = { kind: 'sent', reportId: string(outcome, 'reportId', ID_CHARS) }
      } else if (outcome.kind === 'saved' || outcome.kind === 'skipped') {
        parsed = { kind: outcome.kind }
      } else {
        throw invalidParams('outcome.kind must be sent, saved or skipped')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        outcome: parsed,
      }
    },
    'sessions.answerMemory': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: memoryDecision(o),
      }
    },
    'sessions.answerBotTargetAccess': (params) => {
      const o = fields(params)
      if (
        o.decision !== 'allow_once' &&
        o.decision !== 'allow_permanent' &&
        o.decision !== 'decline'
      ) {
        throw invalidParams('decision must be allow_once, allow_permanent, or decline')
      }
      const decision: BotTargetAccessDecision = o.decision
      let projectMode: BotHostProjectMode | undefined
      if (o.projectMode !== undefined) {
        if (!isBotHostProjectMode(o.projectMode)) {
          throw invalidParams('projectMode must be all_projects or selected_projects')
        }
        projectMode = o.projectMode
      }
      let projectPaths: string[] | undefined
      if (o.projectPaths !== undefined) {
        if (!Array.isArray(o.projectPaths) || o.projectPaths.length > BOT_MAX_TARGETS) {
          throw invalidParams(`projectPaths must be an array of at most ${BOT_MAX_TARGETS} paths`)
        }
        projectPaths = []
        for (const item of o.projectPaths) {
          if (typeof item !== 'string' || item.trim().length === 0 || item.length > PATH_CHARS) {
            throw invalidParams('projectPaths entries must be non-empty path strings')
          }
          projectPaths.push(item.trim())
        }
      }
      let registerProject: boolean | undefined
      if (o.registerProject !== undefined) {
        if (typeof o.registerProject !== 'boolean') {
          throw invalidParams('registerProject must be a boolean')
        }
        registerProject = o.registerProject
      }
      let unregisterProject: boolean | undefined
      if (o.unregisterProject !== undefined) {
        if (typeof o.unregisterProject !== 'boolean') {
          throw invalidParams('unregisterProject must be a boolean')
        }
        unregisterProject = o.unregisterProject
      }
      if (registerProject === true && unregisterProject === true) {
        throw invalidParams('registerProject and unregisterProject cannot both be true')
      }
      if (registerProject === true && decision !== 'allow_permanent') {
        throw invalidParams('registerProject requires decision allow_permanent')
      }
      if (unregisterProject === true && decision !== 'allow_permanent') {
        throw invalidParams('unregisterProject requires decision allow_permanent')
      }
      if (
        decision !== 'decline' &&
        (projectMode ?? 'selected_projects') === 'selected_projects' &&
        (!projectPaths || projectPaths.length === 0)
      ) {
        throw invalidParams('Select at least one project when authorizing selected_projects')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision,
        ...(projectMode === undefined ? {} : { projectMode }),
        ...(projectPaths === undefined ? {} : { projectPaths }),
        ...(o.level === undefined ? {} : { level: grantLevel(o.level) }),
        ...(registerProject === undefined ? {} : { registerProject }),
        ...(unregisterProject === undefined ? {} : { unregisterProject }),
      }
    },
    'sessions.undoMemory': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'sessions.answerBotSshAccess': (params) => {
      const o = fields(params)
      if (
        o.decision !== 'allow_once' &&
        o.decision !== 'allow_permanent' &&
        o.decision !== 'decline'
      ) {
        throw invalidParams('decision must be allow_once, allow_permanent, or decline')
      }
      if (o.level !== undefined && o.level !== 'read' && o.level !== 'exec') {
        throw invalidParams('level must be read or exec')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.level === undefined ? {} : { level: o.level }),
      }
    },
    'sessions.answerSshAccess': (params) => {
      const o = fields(params)
      if (o.decision !== 'allow' && o.decision !== 'allow_readonly' && o.decision !== 'deny') {
        throw invalidParams('decision must be allow, allow_readonly, or deny')
      }
      const dur = o.durationMinutes
      if (dur !== undefined && dur !== 15 && dur !== 30 && dur !== 0) {
        throw invalidParams('durationMinutes must be 15, 30, or 0')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(dur === undefined ? {} : { durationMinutes: dur }),
      }
    },
    'sessions.answerSshExec': (params) => {
      const o = fields(params)
      if (o.decision !== 'run' && o.decision !== 'deny') {
        throw invalidParams('decision must be run or deny')
      }
      if (o.canary !== undefined && typeof o.canary !== 'boolean') {
        throw invalidParams('canary must be a boolean')
      }
      if (
        o.canaryAlias !== undefined &&
        (typeof o.canaryAlias !== 'string' || o.canaryAlias.length > 80)
      ) {
        throw invalidParams('canaryAlias must be a string')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.canary === undefined ? {} : { canary: o.canary }),
        ...(o.canaryAlias === undefined ? {} : { canaryAlias: o.canaryAlias }),
      }
    },
    'sessions.answerSshRollout': (params) => {
      const o = fields(params)
      if (o.decision !== 'continue' && o.decision !== 'stop') {
        throw invalidParams('decision must be continue or stop')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
  } satisfies Partial<Validators>
}
