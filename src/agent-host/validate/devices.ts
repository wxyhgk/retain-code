// Devices and what agents reach on them: the browser, computer use, the control tree, SSH.

import {
  CONTROL_GRANT_MINUTES,
  CONTROL_PATH_CHARS,
  CONTROL_ROOTS,
  controlSegments,
  type ControlGrantMinutes,
  type ControlJson,
  type ControlRoot,
} from '@shared/control-tree'
import { CONTROL_VALUE_CHARS } from '../control-tree/registry'
import {
  parseSessionBrowserTabs,
  type BrowserCallAnswer,
  type BrowserOriginAnswer,
  type BrowserOriginDecision,
} from '@shared/browser'
import { isControlOutcome, isSurfaceAccessDecision } from '@shared/control'
import {
  isComputerAppDecision,
  isComputerToolName,
  type RemoteComputerCaller,
  type RemoteComputerControlAction,
} from '@shared/computer-use'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import {
  ID_CHARS,
  URL_CHARS,
  fields,
  flag,
  optionalString,
  sessionId,
  string,
  type Fields,
  type Validators,
} from './shared'

/** A browser call's or a site question's id, which the side that made it gave. */
function callId(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a whole number from 1`)
  }
  return value
}

const ORIGIN_ANSWERS: ReadonlySet<unknown> = new Set<BrowserOriginAnswer>([
  'session',
  'project',
  'deny',
  'timeout',
])
const ORIGIN_DECISIONS: ReadonlySet<unknown> = new Set<BrowserOriginDecision>([
  'session',
  'project',
  'deny',
])

/** An http(s) origin as a browser names it: scheme, host and port alone. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
  } catch {
    return false
  }
}

export function devicesValidators() {
  return {
    // The host checks the answer's shape as it checks main's.
    'browser.answer': (params) => {
      const o = fields(params)
      return { callId: callId(o, 'callId'), answer: fields(o.answer) as BrowserCallAnswer }
    },
    'browser.waiting': (params) => {
      const o = fields(params)
      return { callId: callId(o, 'callId'), waiting: flag(o, 'waiting') }
    },
    'browser.origin': (params) => {
      const o = fields(params)
      const origin = string(o, 'origin', URL_CHARS)
      if (!isOrigin(origin)) throw invalidParams('origin must be an http or https origin')
      return { sessionId: sessionId(o), requestId: callId(o, 'requestId'), origin }
    },
    'browser.originSettled': (params) => {
      const o = fields(params)
      if (!ORIGIN_ANSWERS.has(o.decision)) {
        throw invalidParams('decision must be session, project, deny or timeout')
      }
      return {
        requestId: callId(o, 'requestId'),
        decision: o.decision as BrowserOriginAnswer,
      }
    },
    'browser.handedBack': (params) => {
      const o = fields(params)
      const durationMs = o.durationMs
      if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) {
        throw invalidParams('durationMs must be a whole number of milliseconds')
      }
      return { sessionId: sessionId(o), durationMs }
    },
    'browser.askSettled': (params) => {
      const o = fields(params)
      if (!isControlOutcome(o.outcome)) throw invalidParams('outcome must be done or skipped')
      return { sessionId: sessionId(o), outcome: o.outcome }
    },
    'browser.tabs': (params) => ({ sessionId: sessionId(fields(params)) }),
    'browser.reportTabs': (params) => {
      const o = fields(params)
      const tabs = parseSessionBrowserTabs(o.tabs)
      if (!tabs) throw invalidParams('tabs must be a list of browser tabs')
      return { sessionId: sessionId(o), tabs }
    },
    'control.answerAsk': (params) => {
      const o = fields(params)
      if (!isControlOutcome(o.outcome)) throw invalidParams('outcome must be done or skipped')
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        outcome: o.outcome,
      }
    },
    'browser.answerOrigin': (params) => {
      const o = fields(params)
      if (!ORIGIN_DECISIONS.has(o.decision)) {
        throw invalidParams('decision must be session, project or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision as BrowserOriginDecision,
      }
    },
    'devices.allowed': (params) => {
      fields(params ?? {})
      return {}
    },
    'devices.forget': (params) => {
      const o = fields(params)
      const deviceId = string(o, 'deviceId', 256)
      if (!/^(ios-sim|ios|android|avd):[\w.:\-@]+$/.test(deviceId)) {
        throw invalidParams('deviceId is not a device id')
      }
      return { deviceId }
    },
    'devices.revokeAccess': (params) => {
      const o = fields(params)
      const deviceId = string(o, 'deviceId', 256)
      if (!/^(ios-sim|ios|android|avd):[\w.:\-@]+$/.test(deviceId)) {
        throw invalidParams('deviceId is not a device id')
      }
      return { sessionId: sessionId(o), deviceId }
    },
    'surfaces.answerAccess': (params) => {
      const o = fields(params)
      if (!isSurfaceAccessDecision(o.decision))
        throw invalidParams('decision must be allow or deny')
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'terminals.revokeAccess': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), terminalId: string(o, 'terminalId', ID_CHARS) }
    },
    'devices.answerAccess': (params) => {
      const o = fields(params)
      if (o.decision !== 'session' && o.decision !== 'always' && o.decision !== 'deny') {
        throw invalidParams('decision must be session, always or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'computer.answerApp': (params) => {
      const o = fields(params)
      if (!isComputerAppDecision(o.decision)) {
        throw invalidParams('decision must be session, always or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'controlTree.state': () => undefined,
    'controlTree.setRoot': (params) => {
      const o = fields(params)
      if (!CONTROL_ROOTS.includes(o.root as ControlRoot)) throw invalidParams('Unknown root')
      if (typeof o.enabled !== 'boolean') throw invalidParams('enabled must be a boolean')
      return { root: o.root as ControlRoot, enabled: o.enabled }
    },
    'controlTree.grant': (params) => {
      const o = fields(params)
      const holder = fields(o.for)
      const session = optionalString(holder, 'session', ID_CHARS)
      const computer = optionalString(holder, 'computer', ID_CHARS)
      if ((session === undefined) === (computer === undefined)) {
        throw invalidParams('for must name one session or one computer')
      }
      if (!controlSegments(o.prefix)?.length) throw invalidParams('prefix must be a path below /')
      if (!CONTROL_GRANT_MINUTES.includes(o.minutes as ControlGrantMinutes)) {
        throw invalidParams('minutes must be 15, 60 or 240')
      }
      return {
        prefix: o.prefix as string,
        for: session !== undefined ? { session } : { computer: computer! },
        minutes: o.minutes as ControlGrantMinutes,
      }
    },
    'controlTree.endGrant': (params) => {
      const id = optionalString(fields(params), 'id', ID_CHARS)
      return id === undefined ? {} : { id }
    },
    'controlTree.audit': (params) => {
      const o = fields(params)
      for (const key of ['before', 'limit'] as const) {
        if (o[key] !== undefined && !(Number.isSafeInteger(o[key]) && (o[key] as number) > 0)) {
          throw invalidParams(`${key} must be a whole number above 0`)
        }
      }
      return {
        ...(o.before !== undefined ? { before: o.before as number } : {}),
        ...(o.limit !== undefined ? { limit: o.limit as number } : {}),
      }
    },
    'controlTree.remote': (params) => {
      const o = fields(params)
      const path = string(o, 'path', CONTROL_PATH_CHARS)
      const value = (key: 'value' | 'input'): ControlJson => {
        if (o[key] === undefined) throw invalidParams(`${key} is missing`)
        if (JSON.stringify(o[key]).length > CONTROL_VALUE_CHARS) {
          throw invalidParams(t('validate.tooLong', { key, max: CONTROL_VALUE_CHARS }))
        }
        return o[key] as ControlJson
      }
      switch (o.kind) {
        case 'list':
        case 'read':
          return { kind: o.kind, path }
        case 'write':
          return { kind: 'write', path, value: value('value') }
        case 'run':
          return { kind: 'run', path, input: value('input') }
        default:
          throw invalidParams('kind must be list, read, write or run')
      }
    },
    'ssh.listLeases': (params) => {
      if (params === undefined) return undefined
      const o = fields(params)
      return o.sessionId === undefined ? {} : { sessionId: sessionId(o) }
    },
    'ssh.revokeLease': (params) => {
      const o = fields(params)
      if (
        o.leaseId !== undefined &&
        (typeof o.leaseId !== 'string' || o.leaseId.length > ID_CHARS)
      ) {
        throw invalidParams('leaseId must be a valid string')
      }
      if (o.all !== undefined && typeof o.all !== 'boolean') {
        throw invalidParams('all must be a boolean')
      }
      return {
        ...(o.leaseId === undefined ? {} : { leaseId: o.leaseId }),
        ...(o.all === undefined ? {} : { all: o.all }),
      }
    },
    'ssh.listForwards': (params) => {
      if (params === undefined) return undefined
      const o = fields(params)
      return o.sessionId === undefined ? {} : { sessionId: sessionId(o) }
    },
    'ssh.stopForward': (params) => {
      const o = fields(params)
      if (
        o.id !== undefined &&
        (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > ID_CHARS)
      ) {
        throw invalidParams('id must be a valid string')
      }
      if (o.all !== undefined && typeof o.all !== 'boolean') {
        throw invalidParams('all must be a boolean')
      }
      return {
        ...(o.id === undefined ? {} : { id: o.id }),
        ...(o.sessionId === undefined ? {} : { sessionId: sessionId(o) }),
        ...(o.all === undefined ? {} : { all: o.all }),
      }
    },
    'ssh.probeServers': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.serverIds) || o.serverIds.length === 0 || o.serverIds.length > 100) {
        throw invalidParams('serverIds must be an array of 1 to 100 ids')
      }
      const ids: string[] = []
      for (const item of o.serverIds) {
        if (typeof item !== 'string' || item.length === 0 || item.length > ID_CHARS) {
          throw invalidParams('serverIds must contain valid id strings')
        }
        ids.push(item)
      }
      return { serverIds: ids }
    },
    'computer.stop': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.takeOver': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.handBack': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.show': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.declineSetup': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'computer.remoteCall': (params) => {
      const o = fields(params)
      const tool = o.tool
      if (typeof tool !== 'string' || !isComputerToolName(tool)) {
        throw invalidParams('tool must be a computer_* tool name')
      }
      const rawCaller = fields(o.caller)
      const caller: RemoteComputerCaller = {
        sourceHostName: string(rawCaller, 'sourceHostName', 200),
        sourceSessionId: string(rawCaller, 'sourceSessionId', ID_CHARS),
        agentId: optionalString(rawCaller, 'agentId', 120) ?? '',
        agentName: string(rawCaller, 'agentName', 200),
        sessionTitle: optionalString(rawCaller, 'sessionTitle', 300) ?? '',
      }
      const rawInput = o.input
      if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
        throw invalidParams('input must be an object')
      }
      return { caller, tool, input: rawInput as Record<string, unknown> }
    },
    'computer.remoteControl': (params) => {
      const o = fields(params)
      const sourceSessionId = string(o, 'sourceSessionId', ID_CHARS)
      const action = o.action
      if (
        action !== 'take-over' &&
        action !== 'hand-back' &&
        action !== 'stop' &&
        action !== 'release'
      ) {
        throw invalidParams('action must be "take-over", "hand-back", "stop", or "release"')
      }
      return { sourceSessionId, action: action as RemoteComputerControlAction }
    },
  } satisfies Partial<Validators>
}
