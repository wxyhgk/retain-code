// The time left of a plan's limit, in the interface's language.

import { formatCountdown, type CountdownTextCatalog } from '@shared/plan-limits'
import { i18n } from './i18n'

export const COUNTDOWN_CATALOG: CountdownTextCatalog & { resetsIn: (time: string) => string } = {
  minutes: (count) => i18n.t('sidebar:countdown.minutes', { count }),
  hours: (count) => i18n.t('sidebar:countdown.hours', { count }),
  hoursMinutes: (hours, minutes) => i18n.t('sidebar:countdown.hoursMinutes', { hours, minutes }),
  days: (count) => i18n.t('sidebar:countdown.days', { count }),
  daysHours: (days, hours) => i18n.t('sidebar:countdown.daysHours', { days, hours }),
  resetsIn: (time) => i18n.t('planReset.in', { time }),
}

/** Time left in its two largest units: "42m", "4h 46m", "5d 19h"; null once it has passed. */
export function countdown(ms: number): string | null {
  return formatCountdown(ms, COUNTDOWN_CATALOG)
}
