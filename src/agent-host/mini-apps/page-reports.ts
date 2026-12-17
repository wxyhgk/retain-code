// The errors the pages of each app reported since they last loaded, for `apps.logs`. A page
// decides what it reports, so only a few are kept, and no more than some a second are taken.

import { parsePageError } from '@shared/artifact-runtime/page-messages'
import type { AppError } from '@shared/mini-apps'

export const ERRORS_KEPT = 50
export const ERRORS_PER_SECOND = 10

/** Where a failed build is said to come from. */
const BUILD = 'build'

interface Reports {
  errors: AppError[]
  second: number
  taken: number
}

export class PageReports {
  private readonly apps = new Map<string, Reports>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Takes a page's message when it is an error report; false when it is something else. */
  take(id: string, message: unknown): boolean {
    if ((message as { kind?: unknown } | null)?.kind !== 'page-error') return false
    const report = parsePageError(message)
    if (!report) return true
    const at = this.now()
    const second = Math.floor(at / 1000)
    const was = this.apps.get(id)
    const taken = was?.second === second ? was.taken + 1 : 1
    if (was && taken > ERRORS_PER_SECOND) {
      was.taken = taken
      return true
    }
    const { line, column, source, message: text } = report.error
    const where = source || report.path
    const error: AppError = {
      at,
      message: text,
      source: line === null ? where : `${where}:${line}${column === null ? '' : `:${column}`}`,
    }
    const errors = (was?.errors ?? []).filter(
      (one) => one.message !== error.message || one.source !== error.source,
    )
    this.apps.set(id, { errors: [...errors, error].slice(-ERRORS_KEPT), second, taken })
    return true
  }

  /** The app's build failed, which its page that is still shown cannot say; the last one counts. */
  buildFailed(id: string, message: string): void {
    const was = this.apps.get(id) ?? { errors: [], second: 0, taken: 0 }
    const errors = was.errors.filter((one) => one.source !== BUILD)
    this.apps.set(id, {
      ...was,
      errors: [...errors, { at: this.now(), message, source: BUILD }].slice(-ERRORS_KEPT),
    })
  }

  of(id: string): AppError[] {
    return this.apps.get(id)?.errors ?? []
  }

  clear(id: string): boolean {
    const had = this.of(id).length > 0
    this.apps.delete(id)
    return had
  }
}
