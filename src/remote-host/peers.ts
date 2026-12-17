// Node.js WebRTC backend via `node-datachannel/polyfill` for the remote-host / daemon process.
// Lazily loaded once; if the native addon is unavailable (e.g. Linux glibc < 2.30), logs once and
// cleanly disables P2P without crashing the host or blocking other paths.

import type { RtcConfig, RtcFactory, RtcPeerConnection } from '@shared/remote/p2p'
import type { LogFn } from '../agent-host/storage'

interface PolyfillModule {
  RTCPeerConnection?: new (config?: RtcConfig) => RtcPeerConnection
  default?: {
    RTCPeerConnection?: new (config?: RtcConfig) => RtcPeerConnection
  }
}

let loaded: Promise<RtcFactory | null> | null = null
let warned = false

async function endThreads(log: LogFn): Promise<void> {
  try {
    const { cleanup } = await import('node-datachannel')
    cleanup()
  } catch (error) {
    log('warn', `Could not end WebRTC's idle threads: ${(error as Error).message}`)
  }
}

/**
 * Loads `node-datachannel/polyfill` once and returns an `RtcFactory`, or `null` when unavailable.
 * Logs a single warning on load failure so older Linux hosts degrade gracefully.
 */
export function loadPeers(log: LogFn): Promise<RtcFactory | null> {
  if (loaded) return loaded
  loaded = (async (): Promise<RtcFactory | null> => {
    try {
      const mod = (await import('node-datachannel/polyfill')) as unknown as PolyfillModule
      const Ctor = mod.RTCPeerConnection ?? mod.default?.RTCPeerConnection
      if (typeof Ctor !== 'function') {
        if (!warned) {
          warned = true
          log(
            'warn',
            'Peer-to-peer WebRTC disabled: node-datachannel polyfill exported no RTCPeerConnection',
          )
        }
        return null
      }
      // Smoke-test instantiation once so missing native shared libraries (e.g. older glibc) are
      // caught cleanly at startup instead of throwing per punch attempt.
      const probe = new Ctor({ iceServers: [] })
      probe.close()
      // The first connection starts the library's threads, one of which wakes a hundred times a
      // second for as long as the process runs. Most hosts never need another connection, so they
      // end here; the next one starts them again.
      await endThreads(log)
      return (config: RtcConfig) => new Ctor(config)
    } catch (error) {
      if (!warned) {
        warned = true
        const detail = error instanceof Error ? error.message : String(error)
        log('warn', `Peer-to-peer WebRTC disabled: ${detail}`)
      }
      return null
    }
  })()
  return loaded
}
