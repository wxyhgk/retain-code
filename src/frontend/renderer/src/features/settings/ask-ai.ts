// Handing a wish about the settings to an agent: it goes into a new session's composer for the user
// to send, as a small app's description does. Agents find and change settings with Kettu's own tools.

import { emitAppEvent } from '@renderer/app/events'
import {
  flushDraft,
  newSessionDraftId,
  readDraft,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { i18n } from '@renderer/lib/i18n'
import { openNewSession } from '@renderer/stores/view'

/** Closes Settings and opens New session on `hostId`, whose settings the agent will change. */
export function askAgent(wish: string, hostId: string | null): void {
  const text = i18n.t('settings:ask.prompt', {
    wish: wish.trim(),
    interpolation: { escapeValue: false },
  })
  openNewSession(null, null, true, hostId)
  const draft = newSessionDraftId({ noProject: true, hostId, projectPath: null })
  const held = readDraft(draft)
  if (!held.includes(text)) writeDraft(draft, held.trim() ? `${held}\n\n${text}` : text)
  flushDraft(draft)
  emitAppEvent({ kind: 'draft-written', draft, focus: true })
}
