// Where a client says its reader is.

import type { Platform } from '@shared/platform'
import type { PresencePlace, PresenceSpot, ThreadPlace } from '@shared/presence'
import { invalidParams } from '../../errors'
import {
  absolutePath,
  fields,
  flag,
  ID_CHARS,
  nonNegInt,
  relativePath,
  sessionId,
  string,
} from '../fields'
import { gitPath, objectId } from '../git'
import type { ValidatorsOf } from './types'

type Fields = Record<string, unknown>

function threadPlace(o: Fields): ThreadPlace {
  const { part } = o
  if (typeof part !== 'number' || !(part >= 0 && part <= 1)) {
    throw invalidParams('part must be from 0 to 1')
  }
  return {
    entryId: string(o, 'entryId', ID_CHARS),
    block: o.block === null ? null : nonNegInt(o, 'block'),
    part,
  }
}

function lineOf(o: Fields, key: string): number | null {
  if (o[key] === null) return null
  const line = nonNegInt(o, key)
  if (line === 0) throw invalidParams(`${key} counts from 1`)
  return line
}

/** A path that stays in its folder, since the host tells others of the folder alone. */
function pathInside(o: Fields, key: string, platform: Platform): string {
  const path = relativePath(o, key, platform)
  if (path.split(/[\\/]/).includes('..')) throw invalidParams(`${key} leaves its folder`)
  return path
}

function spotOf(o: Fields, platform: Platform): PresenceSpot {
  switch (o.kind) {
    case 'thread':
      return { kind: o.kind, at: o.at === null ? null : threadPlace(fields(o.at)) }
    case 'file':
      return {
        kind: o.kind,
        projectPath: absolutePath(o, 'projectPath', platform),
        path: pathInside(o, 'path', platform),
        top: lineOf(o, 'top'),
        line: lineOf(o, 'line'),
      }
    case 'diff':
      return {
        kind: o.kind,
        projectPath: absolutePath(o, 'projectPath', platform),
        ownRepo: flag(o, 'ownRepo'),
        path: gitPath(o, 'path'),
        oldPath: o.oldPath === null ? null : gitPath(o, 'oldPath'),
        ref: o.ref === null ? null : objectId(o, 'ref'),
        file: o.file === null ? null : pathInside(o, 'file', platform),
      }
    case 'changes':
      return {
        kind: o.kind,
        projectPath: absolutePath(o, 'projectPath', platform),
        path: o.path === null ? null : gitPath(o, 'path'),
      }
    case 'discussion':
      return { kind: o.kind }
    default:
      throw invalidParams('Unknown kind of place')
  }
}

function placeOf(o: Fields, platform: Platform): PresencePlace {
  return {
    sessionId: sessionId(o),
    spot: o.spot === null ? null : spotOf(fields(o.spot), platform),
  }
}

export function presenceValidators(platform: Platform): ValidatorsOf<'presence'> {
  return {
    'presence.list': () => undefined,
    'presence.report': (params) => {
      const o = fields(params)
      return {
        place: o.place === null ? null : placeOf(fields(o.place), platform),
        away: flag(o, 'away'),
        following: o.following === null ? null : string(o, 'following', ID_CHARS),
      }
    },
  }
}
