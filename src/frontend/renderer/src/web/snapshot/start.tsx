// The page a snapshot's link opens, for anybody. It fetches the encrypted snapshot from the service
// that served the page, opens it with the key in the link, which stays in this browser, and shows it
// in a frame that reaches nothing. It reads nothing this browser keeps, and no host has to be on.

import { createRoot } from 'react-dom/client'
import type { Locale } from '@shared/locale'
import {
  MAX_SNAPSHOT_BYTES,
  openSnapshot,
  parseSnapshotFragment,
  SNAPSHOT_API,
  snapshotNeeds,
} from '@shared/snapshot-link'
import { gunzip } from '@renderer/lib/gzip'
import { i18n, loadLanguage } from '@renderer/lib/i18n'
import { initSettings } from '@renderer/stores/settings'
import { SnapshotPage, type SnapshotFound } from './snapshot-page'

/** Far more than a snapshot of that size unpacks to, and little enough for a phone. */
const MAX_HTML_BYTES = 64 * 1024 * 1024

async function find(): Promise<SnapshotFound> {
  const secret = parseSnapshotFragment(location.hash.slice(1))
  if (!secret) return { state: 'bad-link' }
  let sealed: Uint8Array
  try {
    const answer = await fetch(SNAPSHOT_API + secret.id, { credentials: 'omit', cache: 'no-store' })
    if (answer.status === 404) return { state: 'gone' }
    if (!answer.ok) return { state: 'offline' }
    sealed = new Uint8Array(await answer.arrayBuffer())
  } catch {
    return { state: 'offline' }
  }
  const needs = sealed.length <= MAX_SNAPSHOT_BYTES ? snapshotNeeds(sealed) : null
  const open = async (password: string | null): Promise<string | null> => {
    const packed = await openSnapshot(sealed, secret, password)
    return packed ? gunzip(packed, MAX_HTML_BYTES).catch(() => null) : null
  }
  if (needs === 'password') return { state: 'locked', open }
  const html = needs === 'link' ? await open(null) : null
  return html === null ? { state: 'bad-link' } : { state: 'open', html }
}

export async function startSnapshotPage(root: HTMLElement, locale: Locale): Promise<void> {
  // Another link opened in this tab changes the fragment alone.
  window.addEventListener('hashchange', () => location.reload())
  const [found] = await Promise.all([find(), initSettings(), loadLanguage(locale)])
  document.title = i18n.t('share:snapshot.view.title')
  createRoot(root).render(<SnapshotPage found={found} retry={() => location.reload()} />)
}
