// How the program reaches the host an invitation names: on the host's own port directly, or
// through the relay that serves the invitation's page, as the page itself does.

import WebSocket from 'ws'
import { channelUrl } from '@shared/remote/link'
import { dialRelay } from '@shared/remote/relay-device'
import { guestPass } from '@shared/remote/share'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import type { Invitation } from './record'

const TIMEOUT_MS = 15_000

/** Node.js has a WebSocket of its own only from version 22. */
function openSocket(url: string): globalThis.WebSocket {
  const socket = new WebSocket(url, { handshakeTimeout: TIMEOUT_MS })
  // Its close follows, which is what the transport hears; unheard, the error ends the process.
  socket.on('error', () => {})
  return socket as unknown as globalThis.WebSocket
}

export function dialOf({ origin, payload }: Invitation): () => Promise<Transport> {
  const { inviteId, host } = payload
  const { relay } = host
  if (!relay) return () => webSocketTransport(openSocket(channelUrl(new URL(origin))))
  return async () => {
    const result = await dialRelay({
      relays: [origin],
      id: relay.id,
      token: null,
      guest: guestPass(inviteId, host.secret),
      openSocket,
      timeoutMs: TIMEOUT_MS,
    })
    if (result.kind !== 'joined') throw new Error(`The relay did not reach it: ${result.kind}`)
    return webSocketTransport(result.socket, true)
  }
}
