// The page an invitation's link opens: another person's shared session or project, for someone
// with no account and nothing paired. It asks for a name and the password, then shows the owner's
// app over the guest's link. It reads nothing this browser keeps of its own hosts.

import { createRoot } from 'react-dom/client'
import { channelUrl, dialWebSocket } from '@shared/remote/link'
import { dialRelay } from '@shared/remote/relay-device'
import { decodeShare, guestPass, type SharePayload } from '@shared/remote/share'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { i18n, loadLanguage } from '@renderer/lib/i18n'
import { initSettings } from '@renderer/stores/settings'
import type { Locale } from '@shared/locale'
import { GuestClient, type JoinResult } from './client'
import { JoinPage } from './join-page'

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
  const payload = decodeShare(location.hash.slice(1))
  const client = payload && new GuestClient(payload, dialOf(payload))
  // Another link opened in this tab changes the fragment alone.
  window.addEventListener('hashchange', () => location.reload())
  const show = async (
    { welcome, link }: Extract<JoinResult, { link: unknown }>,
    ready?: () => void,
  ): Promise<void> => {
    const { launchGuest } = await import('./launch')
    await launchGuest(client!, link, welcome, root, ready)
  }
  const back = await client?.resume()
  if (back && 'link' in back) return show(back)

  await Promise.all([initSettings(), loadLanguage(locale)])
  document.title = i18n.t('share:guest.title')
  const page = createRoot(root)
  page.render(
    <JoinPage
      whole={client !== null}
      name={client?.name ?? ''}
      problem={back?.problem ?? null}
      join={async (name, password) => {
        const result = await client!.join(name, password)
        if ('problem' in result) return result.problem
        // The page stays, its button busy, until the app takes its place.
        await show(result, () => page.unmount())
        return null
      }}
    />,
  )
}
