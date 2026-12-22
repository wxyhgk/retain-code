// RetainNote inside the app: the user's own notes program, whose server the agent host finds or
// starts and whose page main draws over the Notes page.

import type { BrowserBounds } from './browser'

/** Where RetainNote's page lies on its server. */
const PAGE = '/retainnote'

/** Why the Notes page shows no notes. */
export type NotesFailure =
  | 'no_folder' // none was chosen
  | 'not_retainnote' // the folder is gone or holds something else
  | 'failed' // its server did not start; `message` says why
  | 'unavailable' // the agent host is not running

export type NotesOpened = { url: string } | { failure: NotesFailure; message?: string }

export type NotesFolderChoice = { folder: string } | { failure: 'cancelled' | 'not_retainnote' }

/** What the page main draws is doing. */
export type NotesPageState = 'loading' | 'ready' | 'failed'

export type NotesBounds = BrowserBounds

/** Whether `url` is RetainNote's own page: on this computer, over http, at its own path. */
export function isNotesPage(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return (
    parsed.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) &&
    parsed.port !== '' &&
    parsed.username === '' &&
    parsed.password === '' &&
    (parsed.pathname === PAGE || parsed.pathname.startsWith(`${PAGE}/`))
  )
}

/** The page of a server at `base`, or null when it is not one on this computer. */
export function notesPageOf(base: string): string | null {
  const url = URL.canParse(PAGE, base) ? new URL(PAGE, base).href : null
  return url !== null && isNotesPage(url) ? url : null
}
