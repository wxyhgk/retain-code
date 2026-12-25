// The page an invitation's link opens: another person's shared session or project, for someone
// with no account and nothing paired. It is apart from the client of one's own computers: it reads
// nothing those keep in this browser, and asks the host only what `@shared/guest` lists.

import { createRoot } from 'react-dom/client'
import { channelUrl, dialWebSocket } from '@shared/remote/link'
import { decodeShare } from '@shared/remote/share'
import { i18n, loadLanguage } from '@renderer/lib/i18n'
import { initSettings } from '@renderer/stores/settings'
import type { Locale } from '@shared/locale'
import { GuestClient } from './client'
import { GuestPage } from './page'

export async function startGuestPage(root: HTMLElement, locale: Locale): Promise<void> {
  await Promise.all([initSettings(), loadLanguage(locale)])
  document.title = i18n.t('share:guest.title')
  const payload = decodeShare(location.hash.slice(1))
  const client = payload && new GuestClient(payload, dialWebSocket(channelUrl(location)))
  // Another link opened in this tab changes the fragment alone.
  window.addEventListener('hashchange', () => location.reload())
  await client?.resume()
  createRoot(root).render(<GuestPage client={client} />)
}
