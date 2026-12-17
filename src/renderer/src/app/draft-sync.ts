// Unsent composer text that follows the user between devices. Each session's host keeps its text;
// what is typed here goes to it once the typing pauses, and another client's text is taken here only
// when this device has nothing newer and nobody is typing it at the moment. Attachments, comments
// and the other parts of a draft stay on this device.

import { formatStashedPromptFullText } from '@shared/prompt-stash'
import { SESSION_DRAFT_CHARS, type SessionDraft } from '@shared/session-drafts'
import { serializeComposerQuotes } from '@renderer/features/session/composer/draft-quotes'
import {
  draftedSessions,
  onDraftText,
  readDraft,
  readDraftQuotes,
  readDraftSessionMentions,
  takeDraftText,
} from '@renderer/features/session/composer/drafts'
import { errorCode, host, hostAt, sessionHost } from '@renderer/lib/host'
import { removeKey, writeRaw } from '@renderer/lib/storage'
import { useSessionsStore } from '@renderer/stores/sessions'
import { emitAppEvent } from './events'

const SEND_DELAY_MS = 800
/** How long after the last change the text here still counts as being typed. */
const TYPING_MS = 4000
const RETRY_MS = 5000

// Per session in localStorage, which this device's windows share: when its text was edited here
// while the host has not taken it, or 0 when both agree.
const MARK_PREFIX = 'draft-sync:'

/** The hosts whose drafts were read on this connection; null is this computer. */
const ready = new Set<string | null>()
/** The hosts too old to keep drafts. */
const unsupported = new Set<string | null>()
/** When each text was last changed in this window. */
const typedAt = new Map<string, number>()
/** The edits of this window its host has not taken, by when they were made. */
const unsent = new Map<string, number>()
const sendTimers = new Map<string, ReturnType<typeof setTimeout>>()
const sending = new Set<string>()
/** Other clients' texts that wait for the typing here to stop. */
const held = new Map<string, SessionDraft>()
/** The newest draft heard of from each session's host, by its clock. */
const heardAt = new Map<string, number>()
let composing = false

function readMark(sessionId: string): number | null {
  try {
    const raw = localStorage.getItem(`${MARK_PREFIX}${sessionId}`)
    const value = raw === null ? Number.NaN : Number(raw)
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  } catch {
    return null
  }
}

function markEdited(sessionId: string, at: number): void {
  writeRaw(`${MARK_PREFIX}${sessionId}`, String(at))
}

/** The host has heard of `text`, the draft here; an empty one needs no mark. */
function markAgreed(sessionId: string, text: string): void {
  if (text) writeRaw(`${MARK_PREFIX}${sessionId}`, '0')
  else removeKey(`${MARK_PREFIX}${sessionId}`)
}

function markedSessions(): string[] {
  const ids: string[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(MARK_PREFIX)) ids.push(key.slice(MARK_PREFIX.length))
    }
  } catch {
    // Without storage nothing was marked.
  }
  return ids
}

/** The draft's text as another device can read it, with its quote and session chips written out. */
function sharedText(sessionId: string): string {
  const text = serializeComposerQuotes(readDraft(sessionId), readDraftQuotes(sessionId))
  // Only spaces are no draft, for the host too, and come out as the empty text.
  return formatStashedPromptFullText({
    text,
    quotes: [],
    sessionMentions: readDraftSessionMentions(sessionId),
  })
}

function isTyping(sessionId: string): boolean {
  const at = typedAt.get(sessionId)
  return at !== undefined && (composing || Date.now() - at < TYPING_MS)
}

function schedule(sessionId: string, delay: number): void {
  clearTimeout(sendTimers.get(sessionId))
  sendTimers.set(
    sessionId,
    setTimeout(() => void send(sessionId), delay),
  )
}

async function send(sessionId: string): Promise<void> {
  clearTimeout(sendTimers.get(sessionId))
  sendTimers.delete(sessionId)
  // The mark alone is an edit of an earlier run, or one another window here could not send.
  const editedAt = unsent.get(sessionId) ?? readMark(sessionId)
  if (!editedAt) return
  markEdited(sessionId, editedAt)
  const hostId = sessionHost(sessionId)
  const text = sharedText(sessionId)
  // Sent once its host is back; a longer text stays on this device.
  if (!ready.has(hostId) || text.length > SESSION_DRAFT_CHARS) return
  sending.add(sessionId)
  try {
    const ageMs = Math.max(0, Date.now() - editedAt)
    const draft = await host('sessions.setDraft', { sessionId, text, ageMs })
    // Edited again meanwhile: that edit has its own send.
    if ((unsent.get(sessionId) ?? 0) > editedAt) return
    if (sharedText(sessionId) !== text) {
      // A chip's contents came in after the text that holds it.
      if (!sendTimers.has(sessionId)) schedule(sessionId, SEND_DELAY_MS)
      return
    }
    unsent.delete(sessionId)
    heardAt.set(sessionId, Math.max(draft.at, heardAt.get(sessionId) ?? 0))
    markAgreed(sessionId, text)
    const other = held.get(sessionId)
    held.delete(sessionId)
    const latest = other && other.at > draft.at ? other : draft
    if (latest.text !== text) take(latest)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'unknown_method') {
      ready.delete(hostId)
      unsupported.add(hostId)
    } else if (code === 'not_found' || code === 'restricted') forgetDraftSync(sessionId)
    else if (code === 'timeout' && !sendTimers.has(sessionId)) schedule(sessionId, RETRY_MS)
  } finally {
    sending.delete(sessionId)
  }
}

/** Puts another client's text in the draft, once nobody types in it here. */
function take(draft: SessionDraft): void {
  const { sessionId, text } = draft
  if (isTyping(sessionId)) {
    const waiting = held.has(sessionId)
    held.set(sessionId, draft)
    if (!waiting) setTimeout(() => takeHeld(sessionId), TYPING_MS)
    return
  }
  held.delete(sessionId)
  takeDraftText(sessionId, text)
  markAgreed(sessionId, text)
  emitAppEvent({ kind: 'draft-written', draft: sessionId })
}

function takeHeld(sessionId: string): void {
  const draft = held.get(sessionId)
  held.delete(sessionId)
  if (draft) take(draft)
}

/** A session's text as another client left it on the session's host. */
export function receiveSessionDraft(draft: SessionDraft, hostId: string | null): void {
  const { sessionId, text, at } = draft
  // A host speaks for its own sessions only.
  if (sessionHost(sessionId) !== hostId || at <= (heardAt.get(sessionId) ?? -1)) return
  heardAt.set(sessionId, at)
  if (sharedText(sessionId) === text) {
    markAgreed(sessionId, text)
    // Another window of this device wrote it, through the storage they share.
    if (!isTyping(sessionId)) emitAppEvent({ kind: 'draft-written', draft: sessionId })
  } else if (unsent.has(sessionId)) {
    // Edited here too: the host keeps the later of the two and answers with it.
    if (sending.has(sessionId)) held.set(sessionId, draft)
    else if (!sendTimers.has(sessionId)) schedule(sessionId, 0)
  } else if (!readMark(sessionId)) take(draft)
  // Marked by another window here, which sends its edit.
}

/** Brings the drafts here and on the host together, after a connection to it opened. */
export async function draftSyncHostOpened(hostId: string | null): Promise<void> {
  unsupported.delete(hostId)
  let drafts: SessionDraft[]
  try {
    drafts = (await hostAt(hostId, 'sessions.drafts', undefined)).drafts
  } catch (error) {
    // A host from before drafts were kept there has no such call; each device keeps its own.
    if (errorCode(error) === 'unknown_method') unsupported.add(hostId)
    else console.warn(`Could not read the drafts of a host: ${errorCode(error) ?? 'unknown'}`)
    return
  }
  ready.add(hostId)
  const kept = new Map(drafts.map((draft) => [draft.sessionId, draft]))
  const { byId } = useSessionsStore.getState()
  for (const sessionId of new Set([...kept.keys(), ...draftedSessions(), ...markedSessions()])) {
    if (sessionHost(sessionId) !== hostId) continue
    const theirs = kept.get(sessionId)
    const own = sharedText(sessionId)
    const mark = readMark(sessionId)
    if (theirs) heardAt.set(sessionId, theirs.at)
    if (theirs ? theirs.text === own : own === '' && mark !== null) markAgreed(sessionId, own)
    else if (mark) {
      // Of a session this client does not list, such as one of another host it was paired with.
      if (theirs || byId[sessionId]) schedule(sessionId, 0)
    } else if (theirs && (mark === 0 || own === '')) take(theirs)
    else if (!theirs && mark === null && byId[sessionId]) {
      // Written before drafts followed the user: its age is unknown, and the host has none.
      markEdited(sessionId, 1)
      schedule(sessionId, 0)
    }
  }
}

/** The connection to the host ended: what is typed from now on waits for the next one. */
export function draftSyncHostClosed(hostId: string | null): void {
  ready.delete(hostId)
}

/** The session is gone, and what is known of its draft with it. */
export function forgetDraftSync(sessionId: string): void {
  clearTimeout(sendTimers.get(sessionId))
  sendTimers.delete(sessionId)
  typedAt.delete(sessionId)
  unsent.delete(sessionId)
  held.delete(sessionId)
  heardAt.delete(sessionId)
  removeKey(`${MARK_PREFIX}${sessionId}`)
}

/** Follows what is typed here, for as long as the page lives. */
export function initDraftSync(): void {
  onDraftText((sessionId, text) => {
    if (unsupported.has(sessionHost(sessionId))) return
    // Strictly later than the last edit, so a send can tell that one came after it.
    const now = Math.max(Date.now(), (unsent.get(sessionId) ?? 0) + 1)
    typedAt.set(sessionId, now)
    unsent.set(sessionId, now)
    held.delete(sessionId)
    // Written at the first change, so an edit is never mistaken for an old text after a crash.
    if (!readMark(sessionId)) markEdited(sessionId, now)
    schedule(sessionId, text ? SEND_DELAY_MS : 0)
  })
  window.addEventListener('compositionstart', () => (composing = true), true)
  window.addEventListener('compositionend', () => (composing = false), true)
  const sendAll = (): void => {
    for (const sessionId of [...sendTimers.keys()]) void send(sessionId)
  }
  window.addEventListener('pagehide', sendAll)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') sendAll()
  })
}
