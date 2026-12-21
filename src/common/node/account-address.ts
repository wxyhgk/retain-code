// The address of a self-hosted account service, as a user types it.

import { isIP } from 'node:net'
import { isLocalHost } from '@shared/remote/address'

function isOwnNetwork(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '')
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    (isIP(host) === 4 && host.startsWith('127.')) ||
    isLocalHost(host)
  )
}

/**
 * The origin of the service an address names, or null when it is not one to send a sign-in to:
 * over plain http only on this computer or a network of one's own. `https` goes without saying.
 */
export function parseAccountServer(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  const text = value.trim()
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  if (!url?.hostname || url.username || url.password || url.search || url.hash) return null
  if (url.pathname !== '/') return null
  if (url.protocol === 'https:') return url.origin
  return url.protocol === 'http:' && isOwnNetwork(url.hostname) ? url.origin : null
}
