// The private members of a session manager, for tests that have to reach one.

import type { SessionManager } from '../sessions'
import { internalsOf } from './internals'

export function sessionInternals<T extends object>(sessions: SessionManager): T {
  return internalsOf<T>(sessions)
}
