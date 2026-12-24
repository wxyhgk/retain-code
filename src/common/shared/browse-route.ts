// Which addresses a page of another host's session reaches through that host: its loopback, its
// private LAN addresses and names only a local network resolves. The rest leave from this
// computer, as every other page's requests do.

import { classifyHost, normalizeHostName } from './network-host'

/** What a request to a host name goes to: the session's host, this computer, or neither. */
export type BrowseRoute = { via: 'host'; host: string } | { via: 'here' } | { via: 'none' }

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
    case 'private-hostname':
      return { via: 'host', host: normalizeHostName(raw) }
    case 'hostname':
    case 'public':
    case 'special':
    case 'cgnat':
      return { via: 'here' }
    default:
      return { via: 'none' }
  }
}
