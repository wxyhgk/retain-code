// Usage records and the host load watch.

import type { Platform } from '@shared/platform'
import type { ClockRequest, ClockZone } from '@shared/usage'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { PATH_CHARS, fields, none, shortcuts, time, type Fields, type Validators } from './shared'

/** Optional usage drill-down filter: allows '' (unknown model / no project), rejects NUL. */
function optionalUsageFilterValue(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(t('validate.tooLong', { key, max }))
  if (value.includes('\0')) throw invalidParams(`${key} must not contain a NUL character`)
  return value
}

// Fifty years of days, past any history an agent keeps.
const USAGE_DAYS = 18_263

function dayStarts(o: Fields): number[] {
  const value = o.dayStarts
  if (!Array.isArray(value) || value.length > USAGE_DAYS + 1) {
    throw invalidParams(`dayStarts must be an array of at most ${USAGE_DAYS + 1} times`)
  }
  const days = value.map((day: unknown, index) => {
    if (typeof day !== 'number' || !Number.isSafeInteger(day) || day < 0) {
      throw invalidParams(`dayStarts[${index}] must be a time in ms`)
    }
    return day
  })
  if (days.some((day, index) => index > 0 && day <= days[index - 1]!)) {
    throw invalidParams('dayStarts must ascend')
  }
  return days
}

function range(o: Fields): { from: number; to: number } {
  const from = time(o, 'from')
  const to = time(o, 'to')
  if (to < from) throw invalidParams('to must not be before from')
  return { from, to }
}

// Two changes of the clocks a year over fifty years, with room to spare.
const CLOCK_ZONES = 256
// UTC offsets run from -12:00 to +14:00, in quarter hours.
const QUARTER_MS = 900_000
const OFFSET_MIN = -720
const OFFSET_MAX = 840

function clock(value: unknown): ClockRequest {
  const o = fields(value)
  const { from, to } = range(o)
  if (!Array.isArray(o.zones) || o.zones.length === 0 || o.zones.length > CLOCK_ZONES) {
    throw invalidParams(`clock.zones must be a list of 1 to ${CLOCK_ZONES} zones`)
  }
  const zones = o.zones.map((zone: unknown, index): ClockZone => {
    const z = fields(zone)
    const start = time(z, 'from')
    if (start % QUARTER_MS !== 0) {
      throw invalidParams(`clock.zones[${index}].from must begin a quarter hour`)
    }
    const offset = z.offset
    if (
      typeof offset !== 'number' ||
      !Number.isInteger(offset) ||
      offset % 15 !== 0 ||
      offset < OFFSET_MIN ||
      offset > OFFSET_MAX
    ) {
      throw invalidParams(
        `clock.zones[${index}].offset must be quarter hours from ${OFFSET_MIN} to ${OFFSET_MAX} minutes`,
      )
    }
    return { from: start, offset }
  })
  if (zones.some((zone, index) => index > 0 && zone.from <= zones[index - 1]!.from)) {
    throw invalidParams('clock.zones must ascend')
  }
  if (zones[0]!.from > from) throw invalidParams('clock.zones must start at or before clock.from')
  return { from, to, zones }
}

export function usageValidators(platform: Platform) {
  const { agent } = shortcuts(platform)
  return {
    'host.load.watch': none,
    'host.load.unwatch': none,
    'usage.summary': (params) => {
      const o = fields(params)
      if (o.scope !== 'computer' && o.scope !== 'kettu') {
        throw invalidParams('scope must be computer or kettu')
      }
      const model = optionalUsageFilterValue(o, 'model', 512)
      const project = optionalUsageFilterValue(o, 'project', PATH_CHARS)
      return {
        dayStarts: dayStarts(o),
        ...range(o),
        scope: o.scope,
        ...(o.clock === undefined ? {} : { clock: clock(o.clock) }),
        ...(model === undefined ? {} : { model }),
        ...(project === undefined ? {} : { project }),
      }
    },
    'usage.total': (params) => range(fields(params)),
    'usage.status': none,
    'usage.sync': none,
    'usage.reimport': agent,
    'usage.clearRecord': none,
  } satisfies Partial<Validators>
}
