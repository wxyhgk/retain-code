// What keeps a provider from working, in two words, and what to do about it. The provider list, the
// agents' pages and the model menu say it alike.

import { providerKeyMissing, type ModelProvider } from '@shared/providers'
import { providerErrorKindOf } from './helpers'

export type ProviderFix = 'setKey' | 'changeKey' | 'confirmKey' | 'topUp' | 'retry'

export interface ProviderProblem {
  kind:
    | 'keyMissing'
    | 'keyUnconfirmed'
    | 'keyInvalid'
    | 'outOfBalance'
    | 'rateLimited'
    | 'notRunning'
    | 'unreachable'
    | 'failed'
  fix: ProviderFix
}

export function providerProblemOf(
  provider: Pick<ModelProvider, 'status' | 'isLocal' | 'authKind' | 'key'>,
): ProviderProblem | null {
  if (provider.key.unconfirmed) return { kind: 'keyUnconfirmed', fix: 'confirmKey' }
  if (providerKeyMissing(provider)) return { kind: 'keyMissing', fix: 'setKey' }
  const error = providerErrorKindOf(provider)
  switch (error) {
    case null:
      return null
    case 'auth_invalid':
    case 'auth_forbidden':
      return { kind: 'keyInvalid', fix: 'changeKey' }
    case 'insufficient_balance':
      return { kind: 'outOfBalance', fix: 'topUp' }
    case 'rate_limited':
      return { kind: 'rateLimited', fix: 'retry' }
    case 'not_running':
      return { kind: 'notRunning', fix: 'retry' }
    case 'timeout':
      return { kind: 'unreachable', fix: 'retry' }
    default:
      return provider.status.state === 'unreachable'
        ? { kind: 'unreachable', fix: 'retry' }
        : { kind: 'failed', fix: 'retry' }
  }
}
