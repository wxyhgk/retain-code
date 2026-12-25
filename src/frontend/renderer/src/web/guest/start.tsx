// The page an invitation's link opens: another person's shared session or project, for someone
// with no account and nothing paired. It is apart from the client of one's own computers: it reads
// nothing those keep in this browser, and asks the host only what `@shared/guest` lists.

import { createRoot } from 'react-dom/client'
import { channelUrl, dialWebSocket } from '@shared/remote/link'
import { dialRelay } from '@shared/remote/relay-device'
import { decodeShare, guestPass, type SharePayload } from '@shared/remote/share'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { i18n, loadLanguage } from '@renderer/lib/i18n'
import { initSettings } from '@renderer/stores/settings'
import type { Locale } from '@shared/locale'
import { GuestClient } from './client'
import { GuestPage } from './page'

const RELAY_TIMEOUT_MS = 15_000

/**
 * How this page reaches the host: on the host's own address directly, and on a relay's through the
 * relay it came from, which its policy keeps it to.
 */
function dialOf({ inviteId, host }: SharePayload): () => Promise<Transport> {
  const { relay } = host
  if (!relay) return dialWebSocket(channelUrl(location))
  return async () => {
    const result = await dialRelay({
      relays: [location.origin],
      id: relay.id,
      token: null,
      guest: guestPass(inviteId, host.secret),
      openSocket: (url) => new WebSocket(url),
      timeoutMs: RELAY_TIMEOUT_MS,
    })
    if (result.kind !== 'joined') throw new Error(`The relay did not reach it: ${result.kind}`)
    return webSocketTransport(result.socket, true)
  }
}

export async function startGuestPage(root: HTMLElement, locale: Locale): Promise<void> {
  await Promise.all([initSettings(), loadLanguage(locale)])
  document.title = i18n.t('share:guest.title')
  const payload = decodeShare(location.hash.slice(1))
  const client = payload && new GuestClient(payload, dialOf(payload))
  // Another link opened in this tab changes the fragment alone.
  window.addEventListener('hashchange', () => location.reload())
  await client?.resume()
  createRoot(root).render(<GuestPage client={client} />)
}
