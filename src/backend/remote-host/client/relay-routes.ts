// Which relays a host is reached through and in what order: the relay preference, per-host
// routes, priority tiers, and the routes for links and data lanes.

import {
  type HostRelayRoute,
  normalizeHostRelayRoute,
  type RelayProblem,
} from '@shared/remote/hosts'
import { effectiveRtt, failurePenalty, type PathTimes } from '@shared/remote/paths'
import {
  type HostRelay,
  MAX_REGIONS,
  type RelayGroup,
  relayOrigin,
  type RelayRoutingMode,
  trustedRelay,
} from '@shared/remote/relay'
import { dialRelay, type RelayEndpoint } from '@shared/remote/relay-device'
import {
  parseRelayPreference,
  type RankedRegion,
  type RelayPreference,
  serializeRelayPreference,
} from '@shared/remote/relay-regions'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import type { DataLaneRelayPolicy } from '../data-lane'
import { pathKey, RelayMissed, type RelayRoute } from '../dial'
import type { ClientCore } from './core'
import type { HostClientOptions, RegionDrained } from './options'
import type { ClientParts } from './parts'
import type { DiscoveredRelay } from './shared'

/** The most fastest active community regions included in a cold-start or pairing dial race. */
const PAIRING_FAST_REGIONS = 3

export class ClientRelayRoutes {
  private relayPreference: RelayPreference

  constructor(
    private readonly options: Pick<
      HostClientOptions,
      'changed' | 'hosts' | 'relay' | 'relayPreference'
    >,
    private readonly core: ClientCore,
    private readonly parts: Pick<ClientParts, 'accountHosts' | 'ownRelays' | 'syncRelay'>,
  ) {
    this.relayPreference =
      this.options.relayPreference !== undefined
        ? typeof this.options.relayPreference === 'string'
          ? parseRelayPreference(this.options.relayPreference)
          : this.options.relayPreference
        : (this.options.relay?.regions?.getPreference?.() ?? { kind: 'automatic' })
    if (this.options.relayPreference !== undefined) {
      this.options.relay?.regions?.setPreference?.(this.relayPreference)
    }
  }

  /** Current client-side relay preference. */
  getRelayPreference(): RelayPreference {
    return this.relayPreference
  }

  /**
   * Updates the client-side relay preference, syncs `DeviceRegions`, notifies online hosts via
   * `relay.prefer`, and triggers immediate route re-evaluation across links.
   */
  setRelayPreference(next: RelayPreference | string): void {
    const parsed = typeof next === 'string' ? parseRelayPreference(next) : next
    const same = serializeRelayPreference(parsed) === serializeRelayPreference(this.relayPreference)
    this.relayPreference = parsed
    this.options.relay?.regions?.setPreference?.(parsed)
    if (same) return
    for (const link of this.core.links.values()) {
      link.sendPreference()
      link.preferenceChanged()
    }
    this.options.changed()
  }

  /** Authoritative cloud relay group for `url`: `'main'`, `'official'`, or `'community'`. */
  cloudRelayGroup(url: string, hostId?: string): RelayGroup | 'main' {
    if (this.isMainOfficialRelay(url)) return 'main'
    const regions = this.options.relay?.regions
    const direct = regions?.regionGroup?.(url)
    if (direct) return direct
    if (hostId) {
      const fromRanked = this.relayRegions(hostId)?.find((r) => r.url === url)?.group
      if (fromRanked) return fromRanked
    }
    const fromActive = regions?.activeRegions?.().find((r) => r.url === url)?.group
    if (fromActive) return fromActive
    const fromNodes = regions?.officialNodes?.().find((n) => n.url === url)?.group
    if (fromNodes) return fromNodes
    return 'community'
  }

  /**
   * Computes the 0-based priority tier index of `url` under the host's effective policy, or null
   * when the effective routing mode is `'auto'`.
   */
  relayTierFor(
    relay: HostRelay | undefined,
    hostId: string | undefined,
    url: string,
  ): number | null {
    const effective = this.parts.ownRelays.resolveEffectivePolicy(relay, hostId)
    if (effective.mode !== 'priority') return null
    const isOwn = this.parts.ownRelays.ownRelayUrl(url)
    return this.slotTierIndex(url, isOwn, hostId, effective.order)
  }

  private slotTierIndex(
    url: string,
    isOwn: boolean,
    hostId: string | undefined,
    order: readonly string[],
  ): number {
    if (isOwn) {
      const idx = order.indexOf(`own:${url}`)
      return idx >= 0 ? idx : order.length
    }
    const group = this.cloudRelayGroup(url, hostId)
    if (group === 'official') {
      const idx = order.indexOf('official')
      return idx >= 0 ? idx : order.length
    }
    const idx = order.indexOf('community')
    return idx >= 0 ? idx : order.length
  }

  /** Resolves the URL of an official region id from ranked entries, signed list, or main origin. */
  private officialUrlForId(
    id: string,
    ranked: readonly RankedRegion[],
    main: string,
  ): string | null {
    const inRanked = ranked.find((region) => region.id === id)
    if (inRanked) return inRanked.url
    if (id === 'main') return main
    const listed = this.options.relay?.regions?.officialNodes?.().find((node) => node.id === id)
    return listed?.url ?? null
  }

  /** Sets the per-host relay route override (`'follow'`, `'auto'`, `'prefer:*'`, or legacy `'own'`/`'official'`). */
  setHostRelayRoute(id: string, route: HostRelayRoute): boolean {
    const host = this.options.hosts.get(id)
    if (!host) return false
    const next = route === 'follow' ? undefined : route
    if (next === host.relayRoute) return true
    if (!this.options.hosts.update(id, { relayRoute: next })) return false
    this.core.links.get(id)?.preferenceChanged()
    this.options.changed()
    return true
  }

  private hostRelayRoutePreference(hostId: string | undefined): HostRelayRoute {
    if (!hostId) return 'follow'
    return normalizeHostRelayRoute(this.options.hosts.get(hostId)?.relayRoute) ?? 'follow'
  }

  /**
   * 为发现结果构建已校验的拨号端点列表：
   * - 官方中继端点仅在具备账号令牌时携带 `token`（保留已验签的区域 IP 节点指纹）；
   * - 自建中继端点严格使用 `token: null` 并保留自身证书指纹，绝不向自建中继发送账号令牌。
   */
  discoveryRelayEndpoints(
    discovered: readonly DiscoveredRelay[],
    token: string | null,
  ): RelayEndpoint[] {
    const client = this.options.relay
    if (!client) return []
    const activeByUrl = new Map(
      (client.regions?.activeRegions?.() ?? []).map((region) => [region.url, region]),
    )
    const hasOfficial = discovered.some((entry) => !entry.own)
    const domainCandidates = [
      ...discovered.filter((entry) => !entry.own && !entry.pin).map((entry) => entry.url),
      ...(hasOfficial ? [client.main] : []),
    ].filter((url) => trustedRelay(url, client.main))
    const allowedDomain = new Set(
      client.regions ? client.regions.allowed(domainCandidates) : domainCandidates,
    )
    const endpoints: RelayEndpoint[] = []
    const seen = new Set<string>()
    for (const entry of discovered) {
      if (seen.has(entry.url)) continue
      if (entry.own) {
        seen.add(entry.url)
        endpoints.push({
          url: entry.url,
          ...(entry.pin ? { pin: entry.pin } : {}),
          token: null,
        })
        continue
      }
      if (!token) continue
      if (entry.pin) {
        const verified = activeByUrl.get(entry.url)
        if (verified?.pin === entry.pin) {
          seen.add(entry.url)
          endpoints.push({ url: entry.url, pin: entry.pin, token })
        }
      } else if (allowedDomain.has(entry.url)) {
        seen.add(entry.url)
        endpoints.push({ url: entry.url, token })
      }
    }
    if (token && hasOfficial && !seen.has(client.main) && allowedDomain.has(client.main)) {
      endpoints.push({ url: client.main, token })
    }
    return endpoints
  }

  /**
   * Target relay URL when a per-host route override or global manual relay preference locks onto
   * a specific available route on `relay`, or null in automatic / host-priority mode.
   */
  preferredRelayUrl(relay: HostRelay | undefined, hostId: string): string | null {
    const client = this.options.relay
    if (!relay || !client) return null
    const hostRoute = this.hostRelayRoutePreference(hostId)
    const pref = this.relayPreference
    const owns = this.parts.ownRelays.ownRelaysFor(relay, hostId, client.main)
    if (hostRoute === 'own') {
      return owns[0]?.url ?? null
    }
    if (hostRoute.startsWith('prefer:own:')) {
      const targetOrigin = hostRoute.slice('prefer:own:'.length)
      return owns.find((entry) => entry.url === targetOrigin)?.url ?? null
    }
    const effective = this.parts.ownRelays.resolveEffectivePolicy(relay, hostId)
    // When host has an explicit priority policy and client is following it, use tiered priority
    // failover & 60s failback instead of hard-locking a single global URL.
    if (hostRoute === 'follow' && effective.hasHostPolicy && effective.mode === 'priority') {
      return null
    }
    const useGlobalPref = hostRoute === 'follow' || hostRoute === 'auto'
    if (useGlobalPref && pref.kind === 'automatic') return null
    if (useGlobalPref && pref.kind === 'own') {
      return owns.find((entry) => entry.url === pref.origin)?.url ?? null
    }
    if (!client.token()) return null
    const live = this.parts.ownRelays.liveState(hostId)
    const activeGroups = live?.groups ?? relay.groups
    // A host of sync's account alone is on no Kettu relay, whatever it calls its own.
    const cloudAllowedByGroups =
      !this.parts.syncRelay.ownsId(hostId) &&
      (activeGroups === undefined || activeGroups.length > 0)
    const hasCloud =
      cloudAllowedByGroups &&
      (relay.urls.some((url) => trustedRelay(url, client.main)) ||
        (activeGroups !== undefined && activeGroups.length > 0))
    if (!hasCloud) return null
    const ranked = this.relayRegions(hostId) ?? []
    const named = [
      ...new Set([
        ...relay.urls,
        ...(activeGroups === undefined || activeGroups.includes('community') ? [client.main] : []),
      ]),
    ].filter((url) => trustedRelay(url, client.main))
    const allowed = client.regions ? client.regions.allowed(named) : named
    const active = ranked.length === 0 ? (client.regions?.activeRegions?.() ?? []) : []
    if (hostRoute === 'prefer:official') {
      const official =
        ranked.find((r) => this.cloudRelayGroup(r.url, hostId) === 'official') ??
        active.find((r) => this.cloudRelayGroup(r.url, hostId) === 'official')
      return (
        official?.url ?? allowed.find((u) => this.cloudRelayGroup(u, hostId) === 'official') ?? null
      )
    }
    if (hostRoute === 'prefer:community') {
      const community =
        ranked.find((r) => this.cloudRelayGroup(r.url, hostId) !== 'official') ??
        active.find((r) => this.cloudRelayGroup(r.url, hostId) === 'community')
      return (
        community?.url ??
        allowed.find((u) => this.cloudRelayGroup(u, hostId) !== 'official') ??
        null
      )
    }
    if (pref.kind === 'official') {
      const targetUrl = this.officialUrlForId(pref.id, ranked, client.main)
      if (
        targetUrl &&
        (ranked.some((region) => region.url === targetUrl) || allowed.includes(targetUrl))
      ) {
        return targetUrl
      }
      if (useGlobalPref) return null
    }
    if (hostRoute === 'official') {
      return ranked[0]?.url ?? allowed[0] ?? null
    }
    return null
  }

  /**
   * Orders relay candidates by effective routing policy (`'priority'` slot tiers or `'auto'`
   * composite stability score) while honoring draining/cooldown penalties and manual preferences.
   */
  private orderRelayEntries<
    T extends { url: string; rtt: number | null; penaltyMs: number; own: boolean },
  >(
    officialEntries: readonly T[],
    ownEntries: readonly T[],
    relay: HostRelay,
    hostId: string | undefined,
    last: string | null,
    ranked: readonly RankedRegion[],
    times?: PathTimes,
  ): { entry: T; tier: number; coolingDown: boolean }[] {
    const client = this.options.relay!
    const enrich = (entry: T, order: number) => {
      const key = pathKey({ relay: entry.url })
      const drained = !entry.own && client.regions?.isDrained?.(entry.url) === true
      const failures = times ? times.recentFailureCount(key) : 0
      const coolingDown =
        (times ? times.isCoolingDown(key) : false) ||
        (!entry.own && client.regions?.isCoolingDown?.(entry.url) === true)
      const healthTier = drained ? 2 : coolingDown ? 1 : 0
      const failPen = failurePenalty(failures)
      const score = entry.rtt !== null ? effectiveRtt(entry.rtt) + entry.penaltyMs + failPen : null
      return {
        entry,
        order,
        healthTier,
        coolingDown: coolingDown || drained,
        score,
        unknownPenalty: entry.penaltyMs + failPen,
      }
    }
    const compareHealthScore = (
      a: ReturnType<typeof enrich>,
      b: ReturnType<typeof enrich>,
    ): number => {
      if (a.healthTier !== b.healthTier) return a.healthTier - b.healthTier
      if (a.score !== null && b.score !== null && a.score !== b.score) return a.score - b.score
      if (a.score === null && b.score !== null) return 1
      if (a.score !== null && b.score === null) return -1
      if (a.unknownPenalty !== b.unknownPenalty) return a.unknownPenalty - b.unknownPenalty
      if (last && a.healthTier === 0 && a.score === null && b.score === null) {
        if (a.entry.url === last && b.entry.url !== last) return -1
        if (b.entry.url === last && a.entry.url !== last) return 1
      }
      return a.order - b.order
    }

    const effective = this.parts.ownRelays.resolveEffectivePolicy(relay, hostId)
    const hostRoute = this.hostRelayRoutePreference(hostId)
    const pref = this.relayPreference

    // Priority mode (from host policy or explicit per-host override): assign slot tiers strictly.
    if (effective.mode === 'priority') {
      const all = [
        ...officialEntries.map((entry, idx) => ({
          ...enrich(entry, idx),
          slotTier: this.slotTierIndex(entry.url, false, hostId, effective.order),
          isMain: this.isMainOfficialRelay(entry.url),
        })),
        ...ownEntries.map((entry, idx) => ({
          ...enrich(entry, officialEntries.length + idx),
          slotTier: this.slotTierIndex(entry.url, true, hostId, effective.order),
          isMain: false,
        })),
      ]
      // Legacy global official node preference promotes that node within its cloud tier.
      const preferredOfficialUrl =
        pref.kind === 'official' ? this.officialUrlForId(pref.id, ranked, client.main) : null
      all.sort((a, b) => {
        // Healthy tiers always come before cooling-down/drained endpoints so failover is 0ms.
        if (a.healthTier !== b.healthTier) return a.healthTier - b.healthTier
        if (a.slotTier !== b.slotTier) return a.slotTier - b.slotTier
        if (preferredOfficialUrl && !a.entry.own && !b.entry.own) {
          if (a.entry.url === preferredOfficialUrl && b.entry.url !== preferredOfficialUrl)
            return -1
          if (b.entry.url === preferredOfficialUrl && a.entry.url !== preferredOfficialUrl) return 1
        }
        // Within the community tier, try regional community nodes before fallback main.
        if (!a.entry.own && !b.entry.own && a.isMain !== b.isMain) {
          return a.isMain ? 1 : -1
        }
        return compareHealthScore(a, b)
      })
      return all.map((item) => ({
        entry: item.entry,
        tier: item.slotTier,
        coolingDown: item.coolingDown,
      }))
    }

    // Auto mode: composite RTT + stability score across all cloud and own relays,
    // still honoring explicit global `relayPreference` when healthy.
    const sortedOfficial = officialEntries
      .map((entry, order) => enrich(entry, order))
      .sort(compareHealthScore)
    if (pref.kind === 'official') {
      const targetUrl = this.officialUrlForId(pref.id, ranked, client.main)
      if (targetUrl) {
        const index = sortedOfficial.findIndex(
          (item) => item.entry.url === targetUrl && item.healthTier === 0,
        )
        if (index > 0) {
          const chosen = sortedOfficial[index]!
          sortedOfficial.splice(index, 1)
          sortedOfficial.unshift(chosen)
        }
      }
    }
    const sortedOwns = ownEntries
      .map((entry, idx) => enrich(entry, officialEntries.length + idx))
      .sort(compareHealthScore)
    if ((hostRoute === 'follow' || hostRoute === 'auto') && pref.kind === 'official') {
      return [...sortedOfficial, ...sortedOwns].map((item, idx) => ({
        entry: item.entry,
        tier: idx,
        coolingDown: item.coolingDown,
      }))
    }
    if (pref.kind === 'own') {
      const matchIndex = sortedOwns.findIndex((item) => item.entry.url === pref.origin)
      if (matchIndex >= 0) {
        const chosen = sortedOwns[matchIndex]!
        const otherOwns = sortedOwns.filter((_, i) => i !== matchIndex)
        const others = [...sortedOfficial, ...otherOwns].sort(compareHealthScore)
        if (chosen.healthTier === 0) {
          return [chosen, ...others].map((item, idx) => ({
            entry: item.entry,
            tier: idx,
            coolingDown: item.coolingDown,
          }))
        }
        const healthyOthers = others.filter((item) => item.healthTier === 0)
        const restOthers = others.filter((item) => item.healthTier > 0)
        return [...healthyOthers, chosen, ...restOthers].map((item, idx) => ({
          entry: item.entry,
          tier: idx,
          coolingDown: item.coolingDown,
        }))
      }
    }
    const combined = [...sortedOfficial, ...sortedOwns].sort(compareHealthScore)
    return combined.map((item, idx) => ({
      entry: item.entry,
      tier: idx,
      coolingDown: item.coolingDown,
    }))
  }

  /**
   * Verified active cloud regions for cold-start connections when in-memory `DeviceRegions.ranked`
   * is empty: up to `MAX_REGIONS` permitted `'official'` nodes (since official relays have no
   * `main` fallback) plus up to `PAIRING_FAST_REGIONS` fastest permitted `'community'` nodes.
   */
  private coldStartActiveRegions(
    hostId: string | undefined,
    groupPermitted: (url: string) => boolean,
  ): RankedRegion[] {
    const active = (this.options.relay?.regions?.activeRegions?.() ?? []).filter((region) =>
      groupPermitted(region.url),
    )
    const picked: RankedRegion[] = []
    const seen = new Set<string>()
    let officialCount = 0
    let communityCount = 0
    for (const region of active) {
      if (seen.has(region.url)) continue
      const group = this.cloudRelayGroup(region.url, hostId)
      if (group === 'official') {
        if (officialCount >= MAX_REGIONS) continue
        officialCount++
      } else if (group === 'community') {
        if (communityCount >= PAIRING_FAST_REGIONS) continue
        communityCount++
      } else {
        continue
      }
      seen.add(region.url)
      picked.push(region)
    }
    return picked
  }

  /**
   * How to reach a host through its relays (official, community, and/or multiple self-hosted):
   * honors host policy + per-host `relayRoute` + global `relayPreference`, dials tier-by-tier in
   * `'priority'` mode or composite score in `'auto'` mode, enforces zero token leakage for own
   * relays (`own: true, token: null`), and returns `signed_out` when only cloud relays exist
   * while signed out.
   */
  relayRoute(
    relay: HostRelay | undefined,
    last: string | null,
    hostId?: string,
    drained?: RegionDrained,
    options?: {
      includeFastRegions?: boolean
      times?: PathTimes
      onUnreachable?: (url: string) => void
    },
  ): RelayRoute | RelayProblem | null {
    const client = this.options.relay
    if (!relay || !client) return null
    const owns = this.parts.ownRelays.ownRelaysFor(relay, hostId, client.main)
    const token = client.token()
    const live = hostId ? this.parts.ownRelays.liveState(hostId) : undefined
    const activeGroups = live?.groups ?? relay.groups
    // A host of sync's account alone is on no Kettu relay, whatever it calls its own.
    const cloudAllowedByGroups =
      !this.parts.syncRelay.ownsId(hostId) &&
      (activeGroups === undefined || activeGroups.length > 0)
    const hasOfficial =
      cloudAllowedByGroups &&
      (relay.urls.some((url) => trustedRelay(url, client.main)) ||
        (activeGroups !== undefined && activeGroups.length > 0))
    const ranked = token && hasOfficial && hostId ? (this.relayRegions(hostId) ?? []) : []
    const officialEndpoints: {
      url: string
      endpoint: RelayEndpoint
      rtt: number | null
      penaltyMs: number
      own: boolean
    }[] = []
    const groupPermitted = (url: string): boolean => {
      if (!activeGroups) return true
      const group = this.cloudRelayGroup(url, hostId)
      if (group === 'official') return activeGroups.includes('official')
      return activeGroups.includes('community')
    }
    if (token && hasOfficial) {
      // The account's token goes ONLY to verified Kettu cloud relays, never to own relays.
      const named = [
        ...new Set([
          ...relay.urls,
          ...(activeGroups === undefined || activeGroups.includes('community')
            ? [client.main]
            : []),
        ]),
      ].filter((url) => trustedRelay(url, client.main))
      const urls = (client.regions ? client.regions.allowed(named) : named).filter(groupPermitted)
      for (const region of ranked) {
        if (!groupPermitted(region.url)) continue
        officialEndpoints.push({
          url: region.url,
          endpoint: region.pin
            ? { url: region.url, pin: region.pin, token, own: false }
            : { url: region.url, token, own: false },
          rtt: region.rtt,
          penaltyMs: region.penaltyMs ?? client.regions?.regionPenalty?.(region.url) ?? 0,
          own: false,
        })
      }
      if (ranked.length === 0) {
        const coldActive = this.coldStartActiveRegions(hostId, groupPermitted)
        const activeByUrl = new Map(coldActive.map((region) => [region.url, region]))
        if (hostId) {
          const healed = this.parts.accountHosts.healedRelaysOf(hostId)
          if (healed && healed.length > 0) {
            for (const endpoint of this.discoveryRelayEndpoints(healed, token)) {
              if (!groupPermitted(endpoint.url)) continue
              if (officialEndpoints.some((entry) => entry.url === endpoint.url)) continue
              const matched = activeByUrl.get(endpoint.url)
              officialEndpoints.push({
                url: endpoint.url,
                endpoint: { ...endpoint, own: false },
                rtt: matched?.rtt ?? null,
                penaltyMs: matched?.penaltyMs ?? client.regions?.regionPenalty?.(endpoint.url) ?? 0,
                own: false,
              })
            }
          }
        }
        for (const region of coldActive) {
          if (officialEndpoints.some((entry) => entry.url === region.url)) continue
          officialEndpoints.push({
            url: region.url,
            endpoint: region.pin
              ? { url: region.url, pin: region.pin, token, own: false }
              : { url: region.url, token, own: false },
            rtt: region.rtt,
            penaltyMs: region.penaltyMs ?? client.regions?.regionPenalty?.(region.url) ?? 0,
            own: false,
          })
        }
      }
      for (const url of urls) {
        if (officialEndpoints.some((entry) => entry.url === url)) continue
        officialEndpoints.push({
          url,
          endpoint: { url, token, own: false },
          rtt: null,
          penaltyMs: client.regions?.regionPenalty?.(url) ?? 0,
          own: false,
        })
      }
    }
    // Own relays NEVER receive Kettu account or relay tokens (`own: true, token: null`).
    const ownEntries = owns.map((own) => ({
      url: own.url,
      endpoint: {
        url: own.url,
        ...(own.pin ? { pin: own.pin } : {}),
        token: null,
        own: true,
      } satisfies RelayEndpoint,
      rtt: this.parts.ownRelays.ownRelayTotalRtt(hostId, own.url),
      penaltyMs: 0,
      own: true,
    }))
    if (ownEntries.length === 0 && officialEndpoints.length === 0) {
      return !token && hasOfficial ? 'signed_out' : null
    }
    const effective = this.parts.ownRelays.resolveEffectivePolicy(relay, hostId)
    const ordered = this.orderRelayEntries(
      officialEndpoints,
      ownEntries,
      relay,
      hostId,
      last,
      ranked,
      options?.times,
    )
    return this.relayVia(
      relay.id,
      token,
      ordered.map(({ entry, tier, coolingDown }) => ({
        ...entry.endpoint,
        tier,
        ...(coolingDown ? { coolingDown: true } : {}),
      })),
      drained,
      options?.onUnreachable,
      {
        mode: effective.mode,
        ...(options?.times
          ? {
              isCoolingDown: (url: string) => options.times!.isCoolingDown(pathKey({ relay: url })),
            }
          : {}),
      },
    )
  }

  /**
   * A route through each of a host's ranked cloud regions plus all enabled self-hosted relays,
   * ordered by effective policy, failure cooldown, and composite stability score, for background
   * path comparison and anti-flap failback.
   */
  regionRoutes(
    relay: HostRelay | undefined,
    hostId: string,
    drained?: RegionDrained,
    times?: PathTimes,
  ): { url: string; rtt: number | null; penaltyMs: number; own: boolean; route: RelayRoute }[] {
    const client = this.options.relay
    if (!relay || !client) return []
    const token = client.token()
    const live = this.parts.ownRelays.liveState(hostId)
    const activeGroups = live?.groups ?? relay.groups
    // A host of sync's account alone is on no Kettu relay, whatever it calls its own.
    const cloudAllowedByGroups =
      !this.parts.syncRelay.ownsId(hostId) &&
      (activeGroups === undefined || activeGroups.length > 0)
    const hasOfficial =
      cloudAllowedByGroups &&
      (relay.urls.some((url) => trustedRelay(url, client.main)) ||
        (activeGroups !== undefined && activeGroups.length > 0))
    const groupPermitted = (url: string): boolean => {
      if (!activeGroups) return true
      const group = this.cloudRelayGroup(url, hostId)
      if (group === 'official') return activeGroups.includes('official')
      return activeGroups.includes('community')
    }
    const ranked = token && hasOfficial ? (this.relayRegions(hostId) ?? []) : []
    const officialEntries: {
      url: string
      rtt: number | null
      penaltyMs: number
      own: boolean
      route: RelayRoute
    }[] = ranked
      .filter((region) => groupPermitted(region.url))
      .map((region) => ({
        url: region.url,
        rtt: region.rtt,
        penaltyMs: region.penaltyMs ?? client.regions?.regionPenalty?.(region.url) ?? 0,
        own: false,
        route: this.relayVia(
          relay.id,
          token,
          [
            region.pin
              ? { url: region.url, pin: region.pin, token, own: false }
              : { url: region.url, token, own: false },
          ],
          drained,
        ),
      }))
    if (token && hasOfficial) {
      if (ranked.length === 0) {
        const coldActive = this.coldStartActiveRegions(hostId, groupPermitted)
        const activeByUrl = new Map(coldActive.map((region) => [region.url, region]))
        const healed = this.parts.accountHosts.healedRelaysOf(hostId)
        if (healed && healed.length > 0) {
          for (const endpoint of this.discoveryRelayEndpoints(healed, token)) {
            if (!groupPermitted(endpoint.url)) continue
            if (officialEntries.some((entry) => entry.url === endpoint.url)) continue
            const matched = activeByUrl.get(endpoint.url)
            officialEntries.push({
              url: endpoint.url,
              rtt: matched?.rtt ?? null,
              penaltyMs: matched?.penaltyMs ?? client.regions?.regionPenalty?.(endpoint.url) ?? 0,
              own: false,
              route: this.relayVia(relay.id, token, [{ ...endpoint, own: false }], drained),
            })
          }
        }
        for (const region of coldActive) {
          if (officialEntries.some((entry) => entry.url === region.url)) continue
          officialEntries.push({
            url: region.url,
            rtt: region.rtt,
            penaltyMs: region.penaltyMs ?? client.regions?.regionPenalty?.(region.url) ?? 0,
            own: false,
            route: this.relayVia(
              relay.id,
              token,
              [
                region.pin
                  ? { url: region.url, pin: region.pin, token, own: false }
                  : { url: region.url, token, own: false },
              ],
              drained,
            ),
          })
        }
      }
      const named = [
        ...new Set([
          ...relay.urls,
          ...(activeGroups === undefined || activeGroups.includes('community')
            ? [client.main]
            : []),
        ]),
      ].filter((url) => trustedRelay(url, client.main))
      const allowed = (client.regions ? client.regions.allowed(named) : named).filter(
        groupPermitted,
      )
      for (const url of allowed) {
        if (officialEntries.some((entry) => entry.url === url)) continue
        officialEntries.push({
          url,
          rtt: null,
          penaltyMs: client.regions?.regionPenalty?.(url) ?? 0,
          own: false,
          route: this.relayVia(relay.id, token, [{ url, token, own: false }], drained),
        })
      }
    }
    const owns = this.parts.ownRelays.ownRelaysFor(relay, hostId, client.main)
    const ownEntries = owns
      .filter((own) => !officialEntries.some((entry) => entry.url === own.url))
      .map((own) => ({
        url: own.url,
        rtt: this.parts.ownRelays.ownRelayTotalRtt(hostId, own.url),
        penaltyMs: 0,
        own: true,
        route: this.relayVia(
          relay.id,
          null,
          [{ url: own.url, ...(own.pin ? { pin: own.pin } : {}), token: null, own: true }],
          drained,
        ),
      }))

    return this.orderRelayEntries(
      officialEntries,
      ownEntries,
      relay,
      hostId,
      null,
      ranked,
      times,
    ).map(({ entry: { url, rtt, penaltyMs, own, route } }) => ({
      url,
      rtt,
      penaltyMs,
      own,
      route,
    }))
  }

  /**
   * A host's relay regions in the order to try them, each with the whole path's round trip when
   * known; null before the host said which it is signed in to, or where the relays take the
   * access token and so only those of `GET /v1` are used.
   */
  relayRegions(hostId: string): RankedRegion[] | null {
    return this.options.relay?.regions?.ranked(hostId) ?? null
  }

  /**
   * Joins the host with relay id `id` through the first of `relays` that can. A region that
   * drains is left by closing the connection, unless `drained` decides when.
   */
  relayVia(
    id: string,
    token: string | null,
    relays: RelayEndpoint[],
    drained: RegionDrained = (_url, leave) => leave(),
    onUnreachable?: (url: string) => void,
    dialOptions?: { mode?: RelayRoutingMode; isCoolingDown?: (url: string) => boolean },
  ): RelayRoute {
    const client = this.options.relay!
    const regions = client.regions
    const isOwnEndpoint = (endpoint: RelayEndpoint): boolean =>
      endpoint.own === true || (endpoint.token !== undefined ? endpoint.token : token) === null
    const isOwnUrl = (url: string): boolean => {
      const matched = relays.find((endpoint) => endpoint.url === url)
      return matched ? isOwnEndpoint(matched) : this.parts.ownRelays.ownRelayUrl(url)
    }
    const sync = this.parts.syncRelay.relay()
    // Enforce zero token leakage: sanitize every endpoint before dialing.
    const safeRelays: RelayEndpoint[] = relays.map((endpoint) => {
      // The relay of sync's account takes that account's token, which no other relay gets. A pin
      // comes from the host, whose word does not change how the user's own server is checked.
      if (sync && endpoint.url === sync.url) {
        return { ...endpoint, pin: undefined, own: false, token: sync.token }
      }
      const own = isOwnEndpoint(endpoint) || !this.parts.ownRelays.isOfficialRelayUrl(endpoint.url)
      return own ? { ...endpoint, own: true, token: null } : { ...endpoint, own: false }
    })
    return async (signal) => {
      let joined: { close(): void } | null = null
      const result = await dialRelay({
        relays: safeRelays,
        id,
        token,
        openSocket: client.openSocket,
        timeoutMs: this.core.timeoutMs,
        ...(dialOptions?.mode ? { mode: dialOptions.mode } : {}),
        ...(dialOptions?.isCoolingDown ? { isCoolingDown: dialOptions.isCoolingDown } : {}),
        signal,
        attempted: (url, outcome) => {
          if (outcome === 'unreachable') onUnreachable?.(url)
          if (!isOwnUrl(url)) regions?.dialed(url, outcome)
        },
        drained: (url) => {
          if (!isOwnUrl(url)) regions?.drained(url)
          drained(url, () => joined?.close())
        },
      })
      switch (result.kind) {
        case 'joined': {
          const transport = await webSocketTransport(result.socket, true)
          joined = transport
          return { transport, relay: result.relay, own: isOwnUrl(result.relay) }
        }
        case 'offline':
          throw new RelayMissed('host_offline')
        case 'forbidden':
          throw new RelayMissed('wrong_account')
        case 'aborted':
          throw new Error('Dialing is over')
        default:
          if (
            result.kind === 'refused' &&
            result.reason === 'unauthorized' &&
            token !== null &&
            safeRelays.some(
              (endpoint) =>
                (endpoint.token !== undefined ? endpoint.token : token) === token &&
                !isOwnEndpoint(endpoint),
            )
          ) {
            client.unauthorized?.(token)
          }
          if (
            sync &&
            result.kind === 'refused' &&
            result.reason === 'unauthorized' &&
            safeRelays.some((endpoint) => endpoint.url === sync.url)
          ) {
            client.unauthorized?.(sync.token)
          }
          throw new RelayMissed('unreachable')
      }
    }
  }

  /**
   * Builds a Data Lane relay route honoring `relayPolicy` (`'any'`, `'no-main'`, `'no-community'`,
   * `'no-official'`), host effective priority/auto policy, multi-own relays (with `token: null`),
   * and bulk-node preference for non-RD transfers.
   */
  dataRelayRoute(
    relay: HostRelay | undefined,
    hostId: string,
    drained: RegionDrained,
    options?: { relayPolicy?: DataLaneRelayPolicy },
  ): RelayRoute | RelayProblem | 'main_relay_restricted' | 'official_relay_restricted' | null {
    const client = this.options.relay
    if (!relay || !client) return null
    const relayPolicy = options?.relayPolicy ?? 'any'
    const allowOfficialGroup = relayPolicy !== 'no-official'
    const allowCommunityGroup = relayPolicy === 'any' || relayPolicy === 'no-main'
    const allowMainRelay = relayPolicy === 'any'
    const owns = this.parts.ownRelays.ownRelaysFor(relay, hostId, client.main)
    const token = client.token()
    const live = this.parts.ownRelays.liveState(hostId)
    const activeGroups = live?.groups ?? relay.groups
    // A host of sync's account alone is on no Kettu relay, whatever it calls its own.
    const cloudAllowedByGroups =
      !this.parts.syncRelay.ownsId(hostId) &&
      (activeGroups === undefined || activeGroups.length > 0)
    const hasOfficial =
      cloudAllowedByGroups &&
      (relay.urls.some((url) => trustedRelay(url, client.main)) ||
        (activeGroups !== undefined && activeGroups.length > 0))
    const officialEndpoints: {
      url: string
      endpoint: RelayEndpoint
      rtt: number | null
      penaltyMs: number
      bulk: boolean
      own: boolean
    }[] = []
    let excludedMainRelay = false
    let excludedBlockedRelay = false

    const groupPermittedByHost = (url: string): boolean => {
      if (!activeGroups) return true
      const group = this.cloudRelayGroup(url, hostId)
      if (group === 'official') return activeGroups.includes('official')
      return activeGroups.includes('community')
    }

    if (hasOfficial && !allowOfficialGroup) {
      excludedBlockedRelay = true
    } else if (token && hasOfficial) {
      const seen = new Set<string>()
      const addCloud = (region: {
        url: string
        pin?: string
        rtt?: number | null
        bulk?: boolean
      }): void => {
        if (!groupPermittedByHost(region.url)) return
        const group = this.cloudRelayGroup(region.url, hostId)
        if (group === 'main') {
          if (!allowMainRelay) {
            excludedMainRelay = true
            if (relayPolicy === 'no-community') excludedBlockedRelay = true
            return
          }
        } else if (group === 'community') {
          if (!allowCommunityGroup) {
            excludedBlockedRelay = true
            return
          }
        } else if (group === 'official') {
          if (!allowOfficialGroup) {
            excludedBlockedRelay = true
            return
          }
        }
        if (seen.has(region.url)) return
        seen.add(region.url)
        officialEndpoints.push({
          url: region.url,
          endpoint: region.pin
            ? { url: region.url, pin: region.pin, token, own: false }
            : { url: region.url, token, own: false },
          rtt: region.rtt ?? null,
          penaltyMs: client.regions?.regionPenalty?.(region.url) ?? 0,
          bulk: region.bulk === true || client.regions?.regionBulk?.(region.url) === true,
          own: false,
        })
      }

      const forData = client.regions?.rankedForData?.(hostId)
      if (forData) {
        for (const region of forData.regions) addCloud(region)
      }
      const ranked = this.relayRegions(hostId) ?? []
      const rankedBulk = ranked.filter((region) => region.bulk === true)
      const rankedRegular = ranked.filter((region) => region.bulk !== true)
      for (const region of rankedBulk) addCloud(region)
      for (const region of rankedRegular) addCloud(region)
      if ((!forData || forData.regions.length === 0) && ranked.length === 0) {
        const coldActive = this.coldStartActiveRegions(hostId, groupPermittedByHost)
        const coldBulk = coldActive.filter((region) => region.bulk === true)
        const coldRegular = coldActive.filter((region) => region.bulk !== true)
        for (const region of coldBulk) addCloud(region)
        for (const region of coldRegular) addCloud(region)
      }

      const named = [
        ...new Set([
          ...relay.urls,
          ...(activeGroups === undefined || activeGroups.includes('community')
            ? [client.main]
            : []),
        ]),
      ].filter((url) => trustedRelay(url, client.main))
      const allowed = client.regions ? client.regions.allowed(named) : named
      for (const url of allowed) {
        addCloud({ url })
      }
    }

    const ownEntries = owns.map((own) => ({
      url: own.url,
      endpoint: {
        url: own.url,
        ...(own.pin ? { pin: own.pin } : {}),
        token: null,
        own: true,
      } satisfies RelayEndpoint,
      rtt: this.parts.ownRelays.ownRelayTotalRtt(hostId, own.url),
      penaltyMs: 0,
      bulk: true,
      own: true,
    }))

    if (ownEntries.length === 0 && officialEndpoints.length === 0) {
      if (excludedBlockedRelay) return 'official_relay_restricted'
      if (!token && hasOfficial) return 'signed_out'
      if (!allowMainRelay && excludedMainRelay) return 'main_relay_restricted'
      return null
    }

    const effective = this.parts.ownRelays.resolveEffectivePolicy(relay, hostId)
    const ranked = this.relayRegions(hostId) ?? []
    if (
      effective.mode === 'priority' ||
      relayPolicy === 'no-community' ||
      relayPolicy === 'no-official'
    ) {
      const ordered = this.orderRelayEntries(
        officialEndpoints,
        ownEntries,
        relay,
        hostId,
        null,
        ranked,
      )
      return this.relayVia(
        relay.id,
        token,
        ordered.map(({ entry, tier, coolingDown }) => ({
          ...entry.endpoint,
          tier,
          ...(coolingDown ? { coolingDown: true } : {}),
        })),
        drained,
        undefined,
        { mode: effective.mode },
      )
    }

    const hostRoute = this.hostRelayRoutePreference(hostId)
    const pref = this.relayPreference
    const bulkOfficial = officialEndpoints.filter((entry) => entry.bulk).map((e) => e.endpoint)
    const regularOfficial = officialEndpoints.filter((entry) => !entry.bulk).map((e) => e.endpoint)
    const officialList = [...bulkOfficial, ...regularOfficial]
    const ownList = ownEntries.map((entry) => entry.endpoint)

    let endpoints: RelayEndpoint[]
    if (hostRoute === 'own' && ownList.length > 0) {
      endpoints = [...ownList, ...officialList]
    } else if (hostRoute === 'official') {
      endpoints = ownList.length > 0 ? [...officialList, ...ownList] : officialList
    } else if (pref.kind === 'own' && ownList.some((entry) => entry.url === pref.origin)) {
      const preferredOwn = ownList.filter((entry) => entry.url === pref.origin)
      const restOwn = ownList.filter((entry) => entry.url !== pref.origin)
      endpoints = [...preferredOwn, ...restOwn, ...officialList]
    } else if (ownList.length > 0 && bulkOfficial.length === 0) {
      endpoints = [...ownList, ...regularOfficial]
    } else if (ownList.length > 0) {
      endpoints = [...bulkOfficial, ...ownList, ...regularOfficial]
    } else {
      endpoints = officialList
    }

    return this.relayVia(relay.id, token, endpoints, drained)
  }

  /** 判断中继 URL 是否指向官方保底主中继（`relay.main`）。 */
  private isMainOfficialRelay(url: string): boolean {
    const main = this.options.relay?.main
    if (!main) return false
    const mainOrigin = relayOrigin(main)
    return mainOrigin !== null && relayOrigin(url) === mainOrigin
  }
}
