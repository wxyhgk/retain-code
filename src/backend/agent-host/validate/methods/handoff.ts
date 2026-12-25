// The requests about handing a session over and taking one.

import { HANDOFF_ID, HANDOFF_LIMITS, type HandoffPlace } from '@shared/handoff'
import type { Platform } from '@shared/platform'
import { isSharePassword } from '@shared/remote/share'
import { invalidParams } from '../../errors'
import {
  absolutePath,
  agentId,
  count,
  fields,
  flag,
  ID_CHARS,
  nonNegInt,
  optionalString,
  sessionId,
  string,
} from '../fields'
import type { ValidatorsOf } from './types'

function handoffId(o: Record<string, unknown>): string {
  if (typeof o.id !== 'string' || !HANDOFF_ID.test(o.id)) throw invalidParams('id is no id')
  return o.id
}

function password(o: Record<string, unknown>): string | null {
  if (o.password === null) return null
  if (!isSharePassword(o.password)) throw invalidParams('password is too short or too long')
  return o.password
}

function placeOf(value: unknown, platform: Platform): HandoffPlace | null {
  if (value === null) return null
  const o = fields(value)
  if (o.kind !== 'project' && o.kind !== 'folder') throw invalidParams('place has an unknown kind')
  return { kind: o.kind, path: absolutePath(o, 'path', platform) }
}

export function handoffValidators(platform: Platform): ValidatorsOf<'handoff'> {
  return {
    'handoff.preview': (params) => {
      const o = fields(params)
      return { id: handoffId(o), sessionId: sessionId(o), secretHistory: flag(o, 'secretHistory') }
    },
    'handoff.make': (params) => {
      const o = fields(params)
      const choice = fields(o.choice)
      return {
        id: handoffId(o),
        sessionId: sessionId(o),
        choice: {
          code: flag(choice, 'code'),
          secretHistory: flag(choice, 'secretHistory'),
          notes: flag(choice, 'notes'),
        },
        from: o.from === null ? null : (optionalString(o, 'from', HANDOFF_LIMITS.name) ?? ''),
        password: password(o),
        target: o.target === null ? null : absolutePath(o, 'target', platform),
      }
    },
    'handoff.read': (params) => {
      const o = fields(params)
      const length = count(o, 'length')
      if (length > HANDOFF_LIMITS.chunk) throw invalidParams('length is past what one part holds')
      return { id: handoffId(o), offset: nonNegInt(o, 'offset'), length }
    },
    'handoff.drop': (params) => ({ id: handoffId(fields(params)) }),
    'handoff.inspect': (params) => {
      const o = fields(params)
      return { id: handoffId(o), path: absolutePath(o, 'path', platform), password: password(o) }
    },
    'handoff.take': (params) => {
      const o = fields(params)
      return {
        id: handoffId(o),
        place: placeOf(o.place, platform),
        agentId: agentId(o),
        model: o.model === null ? null : string(o, 'model', ID_CHARS),
        effort: o.effort === null ? null : string(o, 'effort', ID_CHARS),
      }
    },
  }
}
