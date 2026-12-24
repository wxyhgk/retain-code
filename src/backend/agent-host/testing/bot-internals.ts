// The private members of a Bot manager, for tests that have to reach one.

import type { BotManager } from '../bots/manager'
import { internalsOf } from './internals'

export function botInternals<T extends object>(manager: BotManager): T {
  return internalsOf<T>(manager)
}
