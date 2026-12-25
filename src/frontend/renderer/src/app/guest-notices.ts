// Tells the owner that a guest's message waits for them, when its session is not on screen.

import type { HeldGuestMessage } from '@shared/agent-host'
import { toast } from '@renderer/components/ui/toast'
import { isGuest } from '@renderer/lib/guest'
import { i18n } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import { layoutSessions, openSession, useViewStore } from '@renderer/stores/view'

export function announceGuestMessages(arrived: readonly HeldGuestMessage[]): void {
  // A guest hears of their own messages too, which wait for somebody else.
  if (isGuest()) return
  const shown = new Set(layoutSessions(useViewStore.getState().layout))
  for (const { sessionId, guestName } of arrived) {
    if (shown.has(sessionId)) continue
    toast(i18n.t('share:held.arrived', { name: guestName }), {
      label: i18n.t('share:held.open'),
      onClick: () => {
        const summary = useSessionsStore.getState().byId[sessionId]
        if (summary) openSession(sessionId, summary.projectPath)
      },
    })
  }
}
