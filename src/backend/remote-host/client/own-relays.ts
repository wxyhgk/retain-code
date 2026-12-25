// The self-hosted relays the hosts report, and the routing policy each host asks for.

import { normalizeHostRelayRoute } from '@shared/remote/hosts'
import {
  hostOwnRelays,
  type HostRelay,
  isOwnRelay,
  type OwnRelayEndpoint,
  type RelayGroup,
  type RelayPolicy,
  type RelayRegion,
  type RelayRoutingMode,
  trustedRelay,
} from '@shared/remote/relay'
import type { HostClientOptions } from './options'
import type { ClientParts } from './parts'

/** Live host-reported self-hosted relays, active cloud groups, and routing policy per host. */
interface LiveOwnRelayEntry {
  id?: string
  name?: string
  url: string
  pin?: string
  hostRtt: number | null
  connected?: boolean
}

export interface LiveHostRelayState {
  owns: LiveOwnRelayEntry[]
  groups?: RelayGroup[]
  policy?: RelayPolicy
}

export class ClientOwnRelays {
  /** Latest host-reported own relays, groups, and routing policy per paired host. */
  private readonly ownRelays = new Map<string, LiveHostRelayState>()

  constructor(
    private readonly options: Pick<HostClientOptions, 'changed' | 'hosts' | 'relay'>,
    private readonly parts: Pick<ClientParts, 'syncRelay'>,
  ) {}

  /** Records or clears live own-relay/policy metadata pushed by `relay.own` for a host. */
  setOwnRelayState(hostId: string, state: LiveHostRelayState | null): void {
    const before = this.ownRelays.get(hostId) ?? null
    if (state) {
      this.ownRelays.set(hostId, state)
      if (state.owns.length > 0) {
        void this.options.relay?.regions?.measureOwnRelays?.(
          state.owns.map((own) => ({
            id: own.id ?? 'own',
            url: own.url,
            ...(own.pin ? { pin: own.pin } : {}),
          })),
        )
      }
    } else {
      this.ownRelays.delete(hostId)
    }
    const beforeShape = before
      ? JSON.stringify({
          owns: before.owns.map((o) => [o.id ?? '', o.name ?? '', o.url, o.pin ?? '']),
          groups: before.groups ?? null,
          policy: before.policy ?? null,
        })
      : null
    const nextShape = state
      ? JSON.stringify({
          owns: state.owns.map((o) => [o.id ?? '', o.name ?? '', o.url, o.pin ?? '']),
          groups: state.groups ?? null,
          policy: state.policy ?? null,
        })
      : null
    if (beforeShape !== nextShape) {
      this.options.changed()
    }
  }

  /** What `relay.own` last said for a host, if anything. */
  liveState(hostId: string): LiveHostRelayState | undefined {
    return this.ownRelays.get(hostId)
  }

  /** Drops what `relay.own` said for a host, as when its stored relay was healed. */
  forget(hostId: string): void {
    this.ownRelays.delete(hostId)
  }

  /** Legacy single-own-relay helper kept for callers and tests. */
  setOwnRelay(
    hostId: string,
    own: { url: string; pin?: string; hostRtt: number | null } | null,
  ): void {
    this.setOwnRelayState(hostId, own ? { owns: [own] } : null)
  }

  /** Live connection status reported by `relay.own` for a host's own relay URL, if known. */
  ownRelayConnected(hostId: string, origin: string): boolean | undefined {
    const live = this.ownRelays.get(hostId)
    return live?.owns.find((entry) => entry.url === origin)?.connected
  }

  /** Deduplicated own relays known from paired hosts (stored metadata plus live `relay.own`). */
  knownOwnRelays(): (RelayRegion & { id: string; name?: string })[] {
    const main = this.options.relay?.main
    const byUrl = new Map<string, RelayRegion & { id: string; name?: string }>()
    for (const host of this.options.hosts.list()) {
      if (host.removed || this.parts.syncRelay.folded(host)) continue
      const candidates: OwnRelayEndpoint[] = []
      const live = this.ownRelays.get(host.id)
      if (live) {
        for (const entry of live.owns) {
          candidates.push({
            ...(entry.id ? { id: entry.id } : {}),
            ...(entry.name ? { name: entry.name } : {}),
            url: entry.url,
            ...(entry.pin ? { pin: entry.pin } : {}),
          })
        }
      }
      if (main && host.relay) {
        for (const stored of hostOwnRelays(host.relay, main)) {
          if (!candidates.some((item) => item.url === stored.url)) candidates.push(stored)
        }
      }
      for (const candidate of candidates) {
        const existing = byUrl.get(candidate.url)
        if (!existing || (!existing.pin && candidate.pin) || (!existing.name && candidate.name)) {
          byUrl.set(candidate.url, {
            id: candidate.id ?? existing?.id ?? 'own',
            url: candidate.url,
            ...((candidate.name ?? existing?.name)
              ? { name: candidate.name ?? existing?.name }
              : {}),
            ...((candidate.pin ?? existing?.pin) ? { pin: candidate.pin ?? existing?.pin } : {}),
          })
        }
      }
    }
    return [...byUrl.values()]
  }

  /** End-to-end RTT estimate (`hostRtt + deviceRtt`) for a host's own relay when both legs are known. */
  ownRelayTotalRtt(hostId: string | undefined, origin: string): number | null {
    const deviceRtt = this.options.relay?.regions?.ownRtt?.(origin) ?? null
    const hostRtt = hostId
      ? (this.ownRelays.get(hostId)?.owns.find((entry) => entry.url === origin)?.hostRtt ?? null)
      : null
    return deviceRtt !== null && hostRtt !== null ? deviceRtt + hostRtt : null
  }

  /** Resolves all effective self-hosted relay endpoints for `relay` / `hostId` in priority order. */
  ownRelaysFor(relay: HostRelay, hostId: string | undefined, main: string): OwnRelayEndpoint[] {
    const live = hostId ? this.ownRelays.get(hostId) : undefined
    const declared = hostOwnRelays(relay, main)
    const out: OwnRelayEndpoint[] = []
    const add = (entry: OwnRelayEndpoint): void => {
      if (out.some((existing) => existing.url === entry.url)) return
      out.push(entry)
    }
    const sync = this.parts.syncRelay.urlFor(hostId)
    if (live && live.owns.length > 0) {
      for (const entry of live.owns) {
        add({
          ...(entry.id ? { id: entry.id } : {}),
          ...(entry.name ? { name: entry.name } : {}),
          url: entry.url,
          ...(entry.pin ? { pin: entry.pin } : {}),
        })
      }
      // Keep any declared own relay if live didn't drop it via explicit policy; if live has policy, live owns list is authoritative.
      if (!live.policy) {
        for (const entry of declared) add(entry)
      }
      if (sync) add({ url: sync })
      return out
    }
    for (const entry of declared) add(entry)
    if (sync) add({ url: sync })
    return out
  }

  /**
   * Resolves the effective routing mode and slot order for a host by combining the host's
   * advertised policy (`relay.own` or `HostRelay.policy`) with any per-host `relayRoute` override.
   */
  resolveEffectivePolicy(
    relay: HostRelay | undefined,
    hostId: string | undefined,
  ): { mode: RelayRoutingMode; order: string[]; hasHostPolicy: boolean } {
    const main = this.options.relay?.main ?? ''
    const live = hostId ? this.ownRelays.get(hostId) : undefined
    const hostPolicy = live?.policy ?? relay?.policy
    const owns = relay && main ? this.ownRelaysFor(relay, hostId, main) : []
    const defaultOrder = (): string[] => {
      const slots: string[] = []
      if (hostPolicy?.order) {
        for (const slot of hostPolicy.order) {
          if (!slots.includes(slot)) slots.push(slot)
        }
      }
      for (const own of owns) {
        const slot = `own:${own.url}`
        if (slots.includes(slot)) continue
        // A host names no relay of sync's in its order; it goes ahead of the Kettu ones.
        const cloud = slots.findIndex((it) => it === 'official' || it === 'community')
        if (cloud >= 0 && this.parts.syncRelay.isRelay(own.url)) slots.splice(cloud, 0, slot)
        else slots.push(slot)
      }
      if (!slots.includes('official')) slots.push('official')
      if (!slots.includes('community')) slots.push('community')
      return slots
    }

    const rawRoute = hostId ? this.options.hosts.get(hostId)?.relayRoute : undefined
    const route = normalizeHostRelayRoute(rawRoute) ?? 'follow'

    if (route === 'auto') {
      return { mode: 'auto', order: defaultOrder(), hasHostPolicy: hostPolicy !== undefined }
    }
    if (route === 'prefer:official') {
      const rest = defaultOrder().filter((slot) => slot !== 'official')
      return { mode: 'priority', order: ['official', ...rest], hasHostPolicy: true }
    }
    if (route === 'prefer:community') {
      const rest = defaultOrder().filter((slot) => slot !== 'community')
      return { mode: 'priority', order: ['community', ...rest], hasHostPolicy: true }
    }
    if (route.startsWith('prefer:own:')) {
      const targetSlot = `own:${route.slice('prefer:own:'.length)}`
      const rest = defaultOrder().filter((slot) => slot !== targetSlot)
      return { mode: 'priority', order: [targetSlot, ...rest], hasHostPolicy: true }
    }
    if (route === 'own') {
      const ownSlots = owns.map((own) => `own:${own.url}`)
      const rest = defaultOrder().filter((slot) => !slot.startsWith('own:'))
      return { mode: 'priority', order: [...ownSlots, ...rest], hasHostPolicy: true }
    }
    if (route === 'official') {
      const cloudSlots = defaultOrder().filter(
        (slot) => slot === 'official' || slot === 'community',
      )
      const rest = defaultOrder().filter((slot) => slot !== 'official' && slot !== 'community')
      return { mode: 'priority', order: [...cloudSlots, ...rest], hasHostPolicy: true }
    }
    if (hostPolicy?.mode !== 'priority' && this.parts.syncRelay.prefersOwn(hostId)) {
      const order = [...owns.map((own) => `own:${own.url}`), 'official', 'community']
      return { mode: 'priority', order, hasHostPolicy: true }
    }
    // `follow` (default): honor host policy when declared; legacy hosts without policy default to auto.
    if (hostPolicy) {
      return { mode: hostPolicy.mode, order: defaultOrder(), hasHostPolicy: true }
    }
    return { mode: 'auto', order: defaultOrder(), hasHostPolicy: false }
  }

  /** Whether a host's relay uses ONLY the owner's own relay(s) rather than cloud relays. */
  isOwnRelay(relay: HostRelay): boolean {
    const main = this.options.relay?.main
    return main !== undefined && isOwnRelay(relay, main)
  }

  /**
   * Whether a relay origin belongs to a host's own self-hosted relay: false for any domain under
   * the Kettu relay or any verified cloud region, and true only when explicitly declared as `own`
   * / `owns` by a paired host (via stored `host.relay` or live `relay.own`).
   */
  ownRelayUrl(url: string): boolean {
    const relay = this.options.relay
    if (!relay || this.isOfficialRelayUrl(url)) return false
    if (this.parts.syncRelay.isRelay(url)) return true
    for (const state of this.ownRelays.values()) {
      if (state.owns.some((entry) => entry.url === url)) return true
    }
    for (const host of this.options.hosts.list()) {
      if (host.relay && hostOwnRelays(host.relay, relay.main).some((entry) => entry.url === url)) {
        return true
      }
    }
    return false
  }

  isOfficialRelayUrl(url: string): boolean {
    const relay = this.options.relay
    if (!relay) return false
    if (trustedRelay(url, relay.main)) return true
    const regions = relay.regions
    if (!regions) return false
    if (regions.isOfficialUrl?.(url)) return true
    if (regions.regionName?.(url) || regions.regionId?.(url)) return true
    if (regions.activeRegions?.().some((region) => region.url === url)) return true
    for (const host of this.options.hosts.list()) {
      if (regions.ranked(host.id)?.some((region) => region.url === url)) return true
      if (regions.rankedForData?.(host.id)?.regions.some((region) => region.url === url)) {
        return true
      }
    }
    return false
  }
}
