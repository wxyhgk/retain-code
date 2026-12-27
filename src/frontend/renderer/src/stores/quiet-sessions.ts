// Which sessions the sidebar leaves to the Sessions page: those without activity for the days the
// user chose, unless something about them still wants the user.

import type { SessionSummary } from '@shared/agent-host'
import { isGuest } from '@renderer/lib/guest'
import { useClock } from '@renderer/lib/use-now'
import { listedOrigin } from './sessions'
import { useSettingsStore } from './settings'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/**
 * The time before which a session counts as quiet, to the hour, or null while none does. A guest
 * always sees what was shared, however old.
 */
export function useQuietCutoff(): number | null {
  const days = useSettingsStore((s) => s.settings.appearance.sidebarQuietDays)
  const hour = useClock((now) => Math.floor(now / HOUR_MS))
  return days === null || isGuest() ? null : hour * HOUR_MS - days * DAY_MS
}

/** A Bot's work never counts: the Sessions page does not list it. */
export function isQuiet(summary: SessionSummary, cutoff: number | null): boolean {
  return (
    cutoff !== null &&
    summary.updatedAt < cutoff &&
    (summary.status === 'ready' || summary.status === 'closed') &&
    summary.attention === 'none' &&
    summary.pinnedAt === null &&
    !summary.folderAsk &&
    !summary.stillRunning &&
    !summary.workPending &&
    listedOrigin(summary)
  )
}
