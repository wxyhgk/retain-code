// What the user does with a message another session sent and that still waits to run.

import { emitAppEvent } from '@renderer/app/events'
import { host } from '@renderer/lib/host'
import { flushDraft, readDraft, writeDraft } from './composer/drafts'
import { settleQueuedRequest } from './queue-request'
import { runQueuedSendNow } from './queue-send'

/** Sends it into the running turn, or stops that turn and sends it next. */
export async function sendInterSessionNow(sessionId: string, itemId: string): Promise<void> {
  await runQueuedSendNow(sessionId, itemId, () =>
    settleQueuedRequest(
      sessionId,
      itemId,
      host('sessions.interSessionSendNow', { sessionId, itemId }),
    ),
  )
}

/** Takes it out of the queue; its text, or null when it had already gone. */
export async function takeInterSession(sessionId: string, itemId: string): Promise<string | null> {
  let text: string | null = null
  const taken = await settleQueuedRequest(
    sessionId,
    itemId,
    host('sessions.interSessionTake', { sessionId, itemId }).then((answer) => {
      text = answer.text
    }),
  )
  return taken ? text : null
}

/** Moves it into the composer, after what is written there, where it becomes the user's own. */
export async function editInterSession(sessionId: string, itemId: string): Promise<void> {
  const text = await takeInterSession(sessionId, itemId)
  if (text === null) return
  const written = readDraft(sessionId).replace(/\s+$/, '')
  writeDraft(sessionId, written ? `${written}\n\n${text}` : text)
  flushDraft(sessionId)
  emitAppEvent({ kind: 'draft-written', draft: sessionId, focus: true })
}
