// Which addresses a page of another host's session reaches through that host: its loopback, its
// private LAN addresses and names only a local network resolves. The rest leave from this
// computer, as every other page's requests do.

import { classifyHost, normalizeHostName } from './network-host'

/** Name suffixes that only a local network resolves (RFC 6762, RFC 8375 and common router DNS). */
const LOCAL_SUFFIXES = [
  '.local',
  '.lan',
  '.home',
  '.home.arpa',
  '.internal',
  '.intranet',
  '.localdomain',
  '.private',
] as const

/** What a request to a host name goes to: the session's host, this computer, or neither. */
export type BrowseRoute = { via: 'host'; host: string } | { via: 'here' } | { via: 'none' }

/** Whether `name`, already lowercase without a trailing dot, is one only a local network resolves. */
function isLocalName(name: string): boolean {
  if (!name.includes('.')) return true
  return LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))
}

/**
 * Where a request for `raw`, a host as a page's URL or a SOCKS request names it, goes. A host
 * route names the address the host's port tunnel takes: loopback names become `127.0.0.1`, IP
 * literals their canonical form. Unspecified, malformed and zoned addresses go nowhere.
 */
export function browseRoute(raw: string): BrowseRoute {
  const classified = classifyHost(raw)
  if (classified.hasZone || classified.nonStandardIpv4Embedding) return { via: 'none' }
  switch (classified.kind) {
    case 'loopback':
      return { via: 'host', host: classified.family === 6 ? '::1' : '127.0.0.1' }
    case 'private-lan':
      return classified.canonicalIp
        ? { via: 'host', host: classified.canonicalIp }
        : { via: 'none' }
    case 'hostname': {
      const name = normalizeHostName(raw)
      return isLocalName(name) ? { via: 'host', host: name } : { via: 'here' }
    }
    case 'public':
    case 'special':
    case 'cgnat':
      return { via: 'here' }
    default:
      return { via: 'none' }
  }
}
