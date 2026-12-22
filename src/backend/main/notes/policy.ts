// What RetainNote's page may do in its view.

import { isNotesPage } from '@shared/notes'

export type NotesNavigation = 'allow' | 'outside' | 'refuse'

/** Its own pages open in the view, other web pages in the system's browser, the rest nowhere. */
export function notesNavigation(url: string, page: string | null): NotesNavigation {
  if (page !== null && isNotesPage(url) && new URL(url).origin === new URL(page).origin) {
    return 'allow'
  }
  const protocol = URL.parse(url)?.protocol
  return protocol === 'http:' || protocol === 'https:' ? 'outside' : 'refuse'
}

/** Copying, pasting and a video's full screen, as in RetainNote's own app. */
const PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
])

/** Whether the page's own frame gets a web permission; a page embedded in a note gets none. */
export function notesPermission(
  permission: string,
  asked: { url: string | undefined; isMainFrame: boolean },
): boolean {
  return (
    asked.isMainFrame &&
    asked.url !== undefined &&
    isNotesPage(asked.url) &&
    PERMISSIONS.has(permission)
  )
}

const NO_DEVICES = 'camera=(), microphone=(), display-capture=(), geolocation=()'

/** A page's headers, with the policy that keeps it and its frames from the user's devices. */
export function withoutDevices(
  headers: Record<string, string[]> | undefined,
): Record<string, string[]> {
  const others = Object.entries(headers ?? {}).filter(
    ([name]) => name.toLowerCase() !== 'permissions-policy',
  )
  return { ...Object.fromEntries(others), 'Permissions-Policy': [NO_DEVICES] }
}
