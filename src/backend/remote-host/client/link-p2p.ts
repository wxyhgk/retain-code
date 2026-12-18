// The WebRTC peer-to-peer data transports of a link, signaled over its session, with backoff after
// failed punches.

import {
  P2P_DATA_FEATURE,
  P2P_DATA_LABEL,
  P2P_FEATURE,
  P2pBackoff,
  type P2pFailureReason,
  type P2pMessage,
  P2pPunchError,
  PeerOffer,
} from '@shared/remote/p2p'
import type { Transport } from '@shared/remote/transport'
import type { HostLink } from './host-link'

export class LinkP2p {
  /** Active P2P offers awaiting answers/candidates on this Control Lane session, keyed by offer id. */
  private readonly p2pOffers = new Map<string, PeerOffer>()
  /** Reusable established RTCPeerConnection for dual-channel (`kettu` / `kettu-data`) sharing. */
  private activePeer: PeerOffer | null = null
  /** Exponential backoff after failed P2P punches (reset on network wake or explicit retry). */
  private readonly p2pBackoff: P2pBackoff

  constructor(private readonly link: HostLink) {
    this.p2pBackoff = new P2pBackoff(undefined, undefined, link.client.options.now ?? Date.now)
  }

  /**
   * Opens a WebRTC `kettu-data` DataChannel transport to this host using encrypted signaling over
   * the active Control Lane session. Reuses an established `RTCPeerConnection` when available
   * (single-PC dual-channel) and enforces client backoff unless `bypassBackoff` is set.
   */
  async openP2pDataTransport(
    signal: AbortSignal,
    options?: { bypassBackoff?: boolean },
  ): Promise<{ transport: Transport; retryAfterMs?: number }> {
    const session = this.link.session
    if (this.link.closed || !session?.open || !session.welcome) {
      throw new P2pPunchError('closed', 'Host Control Lane session is offline')
    }
    const features = session.welcome.features
    if (!features.includes(P2P_DATA_FEATURE) && !features.includes(P2P_FEATURE)) {
      throw new P2pPunchError('unsupported', 'Host does not support WebRTC P2P')
    }
    const system = this.link.client.options.peers?.() ?? null
    if (!system) {
      throw new P2pPunchError('unsupported', 'Local WebRTC backend is unavailable')
    }
    if (signal.aborted) {
      const error = new Error('P2P dial aborted')
      error.name = 'AbortError'
      throw error
    }

    // Single RTCPeerConnection dual-channel fast path: reuse open PC with 0 extra ICE!
    if (this.activePeer?.isReusable) {
      try {
        const transport = await this.activePeer.openChannel(P2P_DATA_LABEL)
        if (signal.aborted) {
          transport.close()
          const error = new Error('P2P dial aborted')
          error.name = 'AbortError'
          throw error
        }
        this.p2pBackoff.recordSuccess()
        this.link.client.options.punched?.(true)
        return { transport }
      } catch {
        this.activePeer = null
      }
    }

    if (options?.bypassBackoff) {
      this.p2pBackoff.reset()
    } else if (!this.p2pBackoff.canAttempt()) {
      const waitMs = this.p2pBackoff.retryAfterMs()
      const err = new P2pPunchError('rate_limited', `P2P punch cooling down (${waitMs}ms)`)
      throw Object.assign(err, { retryAfterMs: waitMs })
    }

    const offer = new PeerOffer({
      system,
      label: P2P_DATA_LABEL,
      send: (message) => {
        if (this.link.session === session && session.open) {
          session.send(message)
        }
      },
    })
    this.p2pOffers.set(offer.id, offer)
    const onAbort = (): void => {
      offer.close()
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const transport = await offer.opened
      if (signal.aborted) {
        transport.close()
        const error = new Error('P2P dial aborted')
        error.name = 'AbortError'
        throw error
      }
      this.activePeer = offer
      this.p2pBackoff.recordSuccess()
      this.link.client.options.punched?.(true)
      return { transport }
    } catch (error) {
      if (signal.aborted) {
        const abortErr = new Error('P2P dial aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      const reason: P2pFailureReason = error instanceof P2pPunchError ? error.reason : 'ice_failed'
      this.p2pBackoff.recordFailure(reason)
      this.link.client.options.punched?.(false, reason)
      throw error instanceof P2pPunchError ? error : new P2pPunchError(reason)
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.p2pOffers.delete(offer.id)
    }
  }

  /** Hands the host's answer or candidate to the offer it is for, if that is still waiting. */
  signal(signal: P2pMessage): void {
    this.p2pOffers.get(signal.id)?.signal(signal)
  }

  /** The network may have changed: the next punch is tried at once. */
  resetBackoff(): void {
    this.p2pBackoff.reset()
  }

  closeP2pOffers(): void {
    for (const offer of [...this.p2pOffers.values()]) offer.close()
    this.p2pOffers.clear()
    this.activePeer = null
  }
}
