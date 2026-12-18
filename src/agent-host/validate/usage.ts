// Usage records and the host load watch.

import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import {
  PATH_CHARS,
  clock,
  dayStarts,
  fields,
  none,
  optionalUsageFilterValue,
  range,
  shortcuts,
  type Validators,
} from './shared'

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
