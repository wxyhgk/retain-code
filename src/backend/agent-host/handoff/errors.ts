// What can be wrong with a handoff file, told apart so the user learns what to do about it.

import { HostError } from '../errors'
import { t } from '../i18n'

export type HandoffFault =
  'not_handoff' | 'newer' | 'truncated' | 'damaged' | 'password' | 'too_big' | 'unsafe'

export class HandoffError extends Error {
  constructor(
    readonly fault: HandoffFault,
    /** What exactly, for the log. */
    detail = '',
  ) {
    super(detail === '' ? fault : `${fault}: ${detail}`)
    this.name = 'HandoffError'
  }
}

export class HandoffCancelled extends Error {
  constructor() {
    super('The handoff was cancelled')
    this.name = 'HandoffCancelled'
  }
}

export function stopIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new HandoffCancelled()
}

/** The same error in the user's words. */
export function handoffHostError(error: unknown): unknown {
  if (error instanceof HandoffError) {
    return new HostError('invalid_params', t(`handoff.fault.${error.fault}`), {
      fault: error.fault,
    })
  }
  if (error instanceof HandoffCancelled) {
    return new HostError('busy', t('handoff.cancelled'), { cancelled: true })
  }
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC') return new HostError('internal', t('handoff.noSpace'))
  return error
}
