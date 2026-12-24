// The port error a failed request to an agent maps to.

import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { hasQuotaOrRateLimitJsonError, matchesQuotaOrRateLimitErrorData } from '../errors'

export function agentError(error: unknown): HostError {
  if (error instanceof HostError) return error
  if (error instanceof AgentRequestError) {
    switch (error.kind) {
      case 'auth_required':
        if (
          hasQuotaOrRateLimitJsonError(error.message) ||
          matchesQuotaOrRateLimitErrorData(error.data)
        ) {
          return new HostError('agent_error', error.message, {
            code: error.code,
            ...(error.data !== undefined ? { data: error.data } : {}),
          })
        }
        return new HostError('auth_required', error.message, { code: error.code })
      case 'closed':
        return new HostError('agent_unavailable', t('agent.stoppedBeforeAnswer'))
      default:
        return new HostError('agent_error', error.message, {
          code: error.code,
          ...(error.data !== undefined ? { data: error.data } : {}),
        })
    }
  }
  return new HostError('internal', (error as Error)?.message ?? String(error))
}

export function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export function sameStringRecord(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) if (a[key] !== b[key]) return false
  return true
}
