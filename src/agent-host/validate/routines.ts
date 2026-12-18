// Routines and agent timers.

import { AGENT_TIMER_ID } from '@shared/agent-timers'
import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import {
  ID_CHARS,
  fields,
  none,
  position,
  routineChanges,
  routineDraft,
  routineId,
  sessionId,
  string,
  type Validators,
} from './shared'

export function routinesValidators(platform: Platform) {
  return {
    'routines.list': none,
    'routines.create': (params) => routineDraft(params, platform),
    'routines.update': (params) => {
      const o = fields(params)
      return { routineId: routineId(o), changes: routineChanges(o.changes, platform) }
    },
    'routines.delete': (params) => ({ routineId: routineId(fields(params)) }),
    'routines.runNow': (params) => ({ routineId: routineId(fields(params)) }),
    'routines.answerChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'routines.cancelRun': (params) => ({ runId: string(fields(params), 'runId', ID_CHARS) }),
    'routines.runs': (params) => {
      const o = fields(params)
      return {
        routineId: routineId(o),
        ...(o.before === undefined ? {} : { before: position(o, 'before') }),
      }
    },
    'routines.markSeen': (params) => ({ routineId: routineId(fields(params)) }),
    'timers.list': (params) => ({ sessionId: sessionId(fields(params)) }),
    'timers.cancel': (params) => {
      const o = fields(params)
      const { id } = o
      if (typeof id !== 'string' || !AGENT_TIMER_ID.test(id)) {
        throw invalidParams("id must be a timer's id")
      }
      return { sessionId: sessionId(o), id }
    },
  } satisfies Partial<Validators>
}
