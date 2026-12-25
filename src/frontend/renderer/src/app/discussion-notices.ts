// Tells of a note written beside a session that is not on screen.

import type { DiscussionNote } from '@shared/discussion'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { isOwnNote } from '@renderer/stores/discussion'
import { useSessionsStore } from '@renderer/stores/sessions'
import { layoutSessions, openSession, toggleSidePane, useViewStore } from '@renderer/stores/view'

/** A note is news once: what changes later, such as a settled comment, says nothing. */
const told = new Set<string>()

export function announceNote(note: DiscussionNote): void {
  const { id, sessionId, guest } = note
  if (isOwnNote(note) || note.settled || told.has(id)) return
  told.add(id)
  if (layoutSessions(useViewStore.getState().layout).includes(sessionId)) return
  toast(
    i18n.t('share:discussion.arrived', { name: guest?.name ?? i18n.t('share:discussion.owner') }),
    {
      label: i18n.t('share:held.open'),
      onClick: () => {
        const summary = useSessionsStore.getState().byId[sessionId]
        if (!summary) return
        openSession(sessionId, summary.projectPath)
        toggleSidePane(sessionId, 'discussion', true)
      },
    },
  )
}
