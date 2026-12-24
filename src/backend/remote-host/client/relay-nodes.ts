// The relays as Settings shows them: the nodes in use and their round trips, and telling the
// links that the regions changed.

import type {
  ClientRelayNodes,
  ClientRelayOfficialNode,
  ClientRelayOwnNode,
} from '@shared/remote/hosts'
import { serializeRelayPreference, sortOfficialRelayNodes } from '@shared/remote/relay-regions'
import type { ClientCore } from './core'
import type { HostClientOptions } from './options'
import type { ClientParts } from './parts'

export class ClientRelayView {
  constructor(
    private readonly options: Pick<HostClientOptions, 'changed' | 'regionsChanged' | 'relay'>,
    private readonly core: ClientCore,
    private readonly parts: Pick<ClientParts, 'ownRelays' | 'routes'>,
  ) {}

  /** Client-side relay selection snapshot for Settings › Hosts. */
  relayNodes(): ClientRelayNodes {
    const activeUrls = new Set<string>()
    for (const link of this.core.links.values()) {
      if (link.connection.state === 'online' && 'relay' in link.connection) {
        activeUrls.add(link.connection.relay)
      }
    }
    const client = this.options.relay
    const listed = client?.regions?.officialNodes?.(activeUrls) ?? []
    const official: ClientRelayOfficialNode[] = listed.map((node) => ({
      ...node,
      inUse: activeUrls.has(node.url),
    }))
    if (official.length === 0 && client && client.token() !== null) {
      official.push({
        id: 'main',
        url: client.main,
        rtt: null,
        inUse: activeUrls.has(client.main),
      })
    }
    for (const link of this.core.links.values()) {
      if (
        link.connection.state !== 'online' ||
        !('relay' in link.connection) ||
        link.connection.own
      ) {
        continue
      }
      const url = link.connection.relay
      if (official.some((node) => node.url === url)) continue
      const id = client?.regions?.regionId?.(url) ?? (url === client?.main ? 'main' : null)
      if (!id) continue
      const directGroup = client?.regions?.regionGroup?.(url)
      const explicitGroup =
        (directGroup === 'official' || directGroup === 'community' ? directGroup : undefined) ??
        this.parts.routes.relayRegions(link.id)?.find((r) => r.url === url)?.group ??
        client?.regions?.activeRegions?.().find((r) => r.url === url)?.group
      official.push({
        id,
        url,
        ...(link.connection.region !== undefined ? { name: link.connection.region } : {}),
        ...(link.connection.regionNames ? { names: link.connection.regionNames } : {}),
        ...(explicitGroup ? { group: explicitGroup } : {}),
        rtt: client?.regions?.regionRtt?.(url) ?? null,
        inUse: true,
      })
    }
    const own: ClientRelayOwnNode[] = this.parts.ownRelays.knownOwnRelays().map((relay) => ({
      ...(relay.id !== 'own' ? { id: relay.id } : {}),
      ...(relay.name ? { name: relay.name } : {}),
      origin: relay.url,
      rtt: client?.regions?.ownRtt?.(relay.url) ?? null,
      inUse: activeUrls.has(relay.url),
    }))
    return {
      preference: serializeRelayPreference(this.parts.routes.getRelayPreference()),
      official: sortOfficialRelayNodes(official),
      own,
    }
  }

  /** Re-probes all official regions and known hosts' own relays, then notifies listeners. */
  async measureRelays(): Promise<void> {
    const ownRelays = this.parts.ownRelays.knownOwnRelays()
    if (this.options.relay?.regions?.measureClientRelays) {
      await this.options.relay.regions.measureClientRelays(ownRelays)
    } else if (ownRelays.length > 0) {
      await this.options.relay?.regions?.measureOwnRelays?.(ownRelays, true)
    }
    this.options.changed()
  }

  /** Re-emits the host and relay-node snapshot after shared official relay RTTs update. */
  relayNodesChanged(): void {
    this.options.changed()
  }

  /** Re-evaluates relay metadata on every online host link; returns true if any changed. */
  refreshOnlineRelayMetadata(): boolean {
    let changed = false
    for (const link of this.core.links.values()) {
      if (link.refreshConnectionMetadata()) changed = true
    }
    return changed
  }

  /**
   * This computer's signed region list or RTTs changed: refreshes online relay metadata, pushes
   * updated preferences when `prefer` is set, and asks relay sessions to compare paths.
   */
  regionsChanged(prefer: boolean): void {
    for (const link of this.core.links.values()) {
      if (prefer) link.sendPreference()
      link.regionsChanged(false)
      this.options.regionsChanged?.(link.id)
    }
    this.options.changed()
  }
}
