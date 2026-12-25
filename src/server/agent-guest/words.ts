// What the program says in a terminal, in the language of the system.

import { agent as en, guest as enGuest } from '@shared/locales/en/share.json'
import { agent as zh, guest as zhGuest } from '@shared/locales/zh-CN/share.json'
import type { GuestProblem } from '@shared/guest'

export interface Words extends Readonly<typeof en.terminal> {
  readonly problem: Readonly<Record<GuestProblem, string>>
}

export function words(locale = systemLocale()): Words {
  return /^zh\b/i.test(locale)
    ? { ...zh.terminal, problem: zhGuest.problem }
    : { ...en.terminal, problem: enGuest.problem }
}

function systemLocale(): string {
  const { LC_ALL, LC_MESSAGES, LANG } = process.env
  const named = LC_ALL || LC_MESSAGES || LANG
  // Only POSIX systems name it there, and "C" names none.
  if (named && !/^(?:C|POSIX)\b/.test(named)) return named.replace('_', '-')
  return Intl.DateTimeFormat().resolvedOptions().locale
}

export function filled(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? '')
}
