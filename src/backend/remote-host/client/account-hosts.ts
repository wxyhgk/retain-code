// The hosts the account's relays and the own relays list: what may be paired with, and healing
// the route of a known host that went offline when it shows up on another relay.

import type { DiscoveredHost, DiscoveredHosts } from '@shared/remote/discovery'
import type { KnownHost } from '@shared/remote/hosts'
import {
  decodeRelayBytes,
  hostOwnRelays,
  type HostRelay,
  HOSTS_FEATURE,
  hostsPath,
  MAX_ENABLED_OWN_RELAYS,
  type OwnRelayEndpoint,
  parseRelayHosts,
  parseRelayInfo,
  relayInfoPath,
  relayList,
  trustedRelay,
} from '@shared/remote/relay'
import type { ClientCore } from './core'
import type { HostClientOptions } from './options'
import type { ClientParts } from './parts'
import type { AccountHost, DiscoveredRelay } from './shared'

/** Minimum interval between automatic background relay-discovery heal probes for offline hosts. */
const AUTO_HEAL_COOLDOWN_MS = 60_000

export type AccountHosts =
  { state: 'ok'; hosts: AccountHost[] } | Exclude<DiscoveredHosts, { state: 'ok' }>

export class ClientAccountHosts {
  /** Discovered official relays cached for auto-healed offline hosts until they welcome again. */
  private readonly healedRelays = new Map<string, DiscoveredRelay[]>()
  private autoHealing: Promise<void> | null = null
  private pendingAutoHeal = false
  private lastAutoHealAt = -Infinity

  constructor(
    private readonly options: Pick<
      HostClientOptions,
      'autoHealMs' | 'changed' | 'hosts' | 'log' | 'now' | 'ownKey' | 'relay'
    >,
    private readonly core: ClientCore,
    private readonly parts: Pick<ClientParts, 'ownRelays' | 'syncRelay'>,
  ) {}

  /** The client stops: a heal asked for while one runs is not run after it. */
  stop(): void {
    this.pendingAutoHeal = false
  }

  /** The relays discovery found for an offline host whose route it healed, if any. */
  healedRelaysOf(hostId: string): DiscoveredRelay[] | undefined {
    return this.healedRelays.get(hostId)
  }

  /** Clears cached discovery-healed relay endpoints once a host welcomes again. */
  clearHealedRelays(hostId: string): void {
    this.healedRelays.delete(hostId)
  }

  /**
   * 汇总所有可用中继（官方中继 + 本机配置的自建中继）上的可配对在线电脑，按 `relayId` 去重合并，
   * 排除本机自身公钥与已配对电脑；官方令牌与自建中继访问密钥严格隔离，互不混发。
   */
  async accountHosts(ownKey: string | null): Promise<AccountHosts> {
    const client = this.options.relay
    const fetchJson = client?.fetchJson
    if (!client || !fetchJson) return { state: 'unavailable' }
    const configuredOwns: { url: string; pin: string | null; key: string }[] = []
    const addConfiguredOwn = (
      entry: { url: string; pin: string | null; key: string } | null | undefined,
    ): void => {
      if (!entry || configuredOwns.some((existing) => existing.url === entry.url)) return
      configuredOwns.push(entry)
    }
    if (client.ownRelays) {
      for (const entry of client.ownRelays()) addConfiguredOwn(entry)
    } else {
      addConfiguredOwn(client.ownRelay?.())
    }
    const hasOwn = configuredOwns.length > 0
    const initialToken = client.token()
    const sync = this.parts.syncRelay.relay()
    if (!initialToken && !hasOwn && !sync) return { state: 'signed_out' }

    const officialTargets: DiscoveredRelay[] = []
    let officialToken: string | null = null
    if (initialToken) {
      let regions: Parameters<typeof relayList>[1] = []
      let mainSupportsHosts = true
      try {
        const { status, body } = await fetchJson(`${client.main}${relayInfoPath()}`)
        const info = status === 200 ? parseRelayInfo(body) : null
        if (info && !info.features.includes(HOSTS_FEATURE)) mainSupportsHosts = false
        else if (info) regions = info.regions
      } catch {
        // The main relay alone is asked.
      }
      // Read the latest token so sign-out during info probe never reuses a stale credential.
      officialToken = mainSupportsHosts ? client.token() : null
      if (officialToken) {
        const targetsByUrl = new Map<string, DiscoveredRelay>()
        for (const region of client.regions?.activeRegions?.() ?? []) {
          if (!targetsByUrl.has(region.url)) {
            targetsByUrl.set(region.url, {
              url: region.url,
              ...(region.pin ? { pin: region.pin } : {}),
            })
          }
        }
        const listed = relayList(client.main, regions).map((region) => region.url)
        const allowedDomain = client.regions ? client.regions.allowed(listed) : listed
        for (const url of allowedDomain) {
          if (!targetsByUrl.has(url)) targetsByUrl.set(url, { url })
        }
        officialTargets.push(...targetsByUrl.values())
      }
    }

    // Strict key isolation: cloud targets get ONLY `officialToken`, and each own relay gets ONLY its own `key`.
    const targets: { target: DiscoveredRelay; bearer: string }[] = officialTargets.map(
      (target) => ({ target, bearer: officialToken! }),
    )
    for (const own of configuredOwns) {
      targets.push({
        target: { url: own.url, ...(own.pin ? { pin: own.pin } : {}), own: true },
        bearer: own.key,
      })
    }
    // Its account's token goes to that relay alone.
    if (sync && !configuredOwns.some((own) => own.url === sync.url)) {
      targets.push({ target: { url: sync.url, own: true, sync: true }, bearer: sync.token })
    }
    if (targets.length === 0) {
      return initialToken ? { state: 'unavailable' } : { state: 'signed_out' }
    }

    const answers = await Promise.all(
      targets.map(async ({ target, bearer }) => {
        try {
          const { status, body } = await fetchJson(
            `${target.url}${hostsPath()}`,
            bearer,
            target.pin,
            target.own && !target.sync,
          )
          if (status === 401 && target.sync) client.unauthorized?.(bearer)
          if (status === 401)
            return target.own ? ('own_unauthorized' as const) : ('unauthorized' as const)
          return status === 200 ? parseRelayHosts(body) : null
        } catch {
          return null
        }
      }),
    )
    if (!answers.some(Array.isArray)) {
      if (officialToken && answers.includes('unauthorized')) {
        client.unauthorized?.(officialToken)
        if (!hasOwn && !sync) return { state: 'signed_out' }
      }
      return { state: 'unavailable' }
    }
    const pairedByKey = new Map<string, KnownHost>()
    for (const host of this.options.hosts.list()) {
      if (!host.removed) pairedByKey.set(host.publicKey, host)
    }
    const byId = new Map<string, AccountHost>()
    const seenPairedOfficial = new Map<
      string,
      { host: KnownHost; relayId: string; relays: DiscoveredRelay[] }
    >()
    const seenPairedOwn = new Map<
      string,
      { host: KnownHost; relayId: string; relays: DiscoveredRelay[] }
    >()
    /** The paired hosts sync's relay lists, with the id they have there. */
    const listedBySync = new Map<string, string>()
    answers.forEach((answer, i) => {
      if (!Array.isArray(answer)) return
      const { target } = targets[i]!
      for (const entry of answer) {
        const publicKey = Buffer.from(decodeRelayBytes(entry.key)!).toString('base64')
        if (publicKey === ownKey) continue
        const existing = pairedByKey.get(publicKey)
        if (existing) {
          if (target.sync) {
            listedBySync.set(existing.id, entry.id)
          } else if (target.own) {
            const healedOwn = seenPairedOwn.get(existing.id)
            if (healedOwn) {
              if (!healedOwn.relays.some((item) => item.url === target.url)) {
                healedOwn.relays.push(target)
              }
            } else {
              seenPairedOwn.set(existing.id, {
                host: existing,
                relayId: entry.id,
                relays: [target],
              })
            }
          } else {
            const healed = seenPairedOfficial.get(existing.id)
            if (healed) {
              if (!healed.relays.some((item) => item.url === target.url)) healed.relays.push(target)
            } else {
              seenPairedOfficial.set(existing.id, {
                host: existing,
                relayId: entry.id,
                relays: [target],
              })
            }
          }
          continue
        }
        const kept = byId.get(entry.id)
        if (kept) {
          if (!kept.relays.some((item) => item.url === target.url)) kept.relays.push(target)
          if (!kept.clientId && entry.clientId) kept.clientId = entry.clientId
          // 若同时经官方中继发现，则保留官方优先语义，清空仅自建中继标记。
          if (!target.own && kept.ownRelay) delete kept.ownRelay
          // A self-hosted relay does not say whose a host is, and sync's, asked last, does. One
          // the Kettu relays listed is of this computer's own account and is met by that.
          if (target.sync && kept.ownRelay) kept.sync = true
          continue
        }
        byId.set(entry.id, {
          relayId: entry.id,
          publicKey,
          name: entry.name,
          platform: entry.platform as DiscoveredHost['platform'],
          ...(entry.clientId ? { clientId: entry.clientId } : {}),
          ...(target.sync ? { sync: true as const } : target.own ? { ownRelay: target.url } : {}),
          relays: [target],
        })
      }
    })
    this.healOfflineHosts(seenPairedOfficial.values(), client.main)
    this.healOfflineOwnHosts(seenPairedOwn.values(), client.main)
    if (sync) this.noteSyncRelay(listedBySync, sync.url)
    return { state: 'ok', hosts: [...byId.values()] }
  }

  /** Keeps which known hosts sync's relay lists, and tries again those that were not reached. */
  private noteSyncRelay(listed: ReadonlyMap<string, string>, url: string): void {
    let updatedAny = false
    for (const [hostId, relayId] of listed) {
      const known = this.options.hosts.get(hostId)
      if (!known || known.removed || known.ssh || known.wsl) continue
      const link = this.core.links.get(hostId)
      if (known.syncRelay !== url || !known.relay) {
        this.options.hosts.update(hostId, {
          syncRelay: url,
          ...(known.relay ? {} : { relay: { id: relayId, urls: [] } }),
        })
        updatedAny = true
        // One connected through a Kettu relay moves here, as this is the first it hears of it.
        link?.regionsChanged(false)
      }
      if (link?.connection.state === 'offline') link.retry()
    }
    if (updatedAny) this.options.changed()
  }

  /**
   * Auto-heals already-paired offline non-SSH hosts spotted on the same account's official relays:
   * refreshes stored official relay id/urls (preserving any own relay), caches verified regional
   * endpoints for fast reconnection, and wakes the link immediately.
   */
  private healOfflineHosts(
    spotted: Iterable<{ host: KnownHost; relayId: string; relays: DiscoveredRelay[] }>,
    main: string,
  ): void {
    let updatedAny = false
    for (const { host: known, relayId, relays } of spotted) {
      if (known.removed || known.ssh || known.wsl) continue
      const link = this.core.links.get(known.id)
      if (link?.connection.state === 'online') continue
      if (
        link?.connection.state === 'stopped' &&
        (link.connection.reason === 'removed' ||
          link.connection.reason === 'update_client' ||
          link.connection.reason === 'other_account')
      ) {
        continue
      }
      const domainUrls: string[] = []
      for (const entry of relays) {
        if (!entry.pin && trustedRelay(entry.url, main) && !domainUrls.includes(entry.url)) {
          domainUrls.push(entry.url)
        }
      }
      const allowMain =
        known.relay?.groups === undefined || known.relay.groups.includes('community')
      if (allowMain && !domainUrls.includes(main)) domainUrls.push(main)
      const existingOwns = known.relay ? hostOwnRelays(known.relay, main) : []
      const existingOwn = existingOwns[0] ?? null
      const nextRelay: HostRelay = {
        id: relayId,
        urls: domainUrls,
        ...(existingOwn ? { own: existingOwn } : {}),
        ...(existingOwns.length > 1 ? { owns: existingOwns } : {}),
        ...(known.relay?.groups ? { groups: known.relay.groups } : {}),
        ...(known.relay?.policy ? { policy: known.relay.policy } : {}),
      }
      const prev = known.relay
      const relayChanged =
        !prev ||
        prev.id !== nextRelay.id ||
        domainUrls.some((url) => !prev.urls.includes(url)) ||
        prev.urls.some((url) => !trustedRelay(url, main)) ||
        prev.pin !== undefined ||
        prev.own?.url !== nextRelay.own?.url ||
        prev.own?.pin !== nextRelay.own?.pin
      const prevHealed = this.healedRelays.get(known.id)
      const hasNewRegional = relays.some(
        (entry) =>
          entry.pin !== undefined &&
          !prevHealed?.some((kept) => kept.url === entry.url && kept.pin === entry.pin),
      )
      if (relayChanged || hasNewRegional) {
        this.healedRelays.set(known.id, relays)
        if (relayChanged) {
          this.options.hosts.update(known.id, { relay: nextRelay })
          updatedAny = true
        }
        this.options.log(
          'info',
          `Auto-healed relay for offline host ${known.id} from account discovery`,
        )
        if (link) void link.reconnectNow()
      } else if (link?.connection.state === 'offline') {
        link.retry()
      }
    }
    if (updatedAny) this.options.changed()
  }

  /**
   * Auto-heals already-paired offline non-SSH hosts spotted on configured self-hosted relays:
   * merges spotted own endpoints into `known.relay.owns` / `own` while strictly isolating cloud
   * `urls` and self-hosted endpoints so cloud tokens are never sent to self-hosted relays.
   */
  private healOfflineOwnHosts(
    spotted: Iterable<{ host: KnownHost; relayId: string; relays: DiscoveredRelay[] }>,
    main: string,
  ): void {
    let updatedAny = false
    for (const { host: initial, relayId, relays } of spotted) {
      // Re-read fresh record in case `healOfflineHosts` just updated cloud URLs in the same pass.
      const known = this.options.hosts.get(initial.id)
      if (!known || known.removed || known.ssh || known.wsl) continue
      const link = this.core.links.get(known.id)
      if (link?.connection.state === 'online') continue
      if (
        link?.connection.state === 'stopped' &&
        (link.connection.reason === 'removed' ||
          link.connection.reason === 'update_client' ||
          link.connection.reason === 'other_account')
      ) {
        continue
      }
      const prev = known.relay
      const live = this.parts.ownRelays.liveState(known.id)
      const existingCloudUrls = (prev?.urls ?? []).filter((url) => trustedRelay(url, main))
      const existingOwns = prev ? hostOwnRelays(prev, main) : []
      const mergedOwns: OwnRelayEndpoint[] = existingOwns.map((entry) => ({ ...entry }))
      for (const entry of relays) {
        if (!entry.own || trustedRelay(entry.url, main)) continue
        const idx = mergedOwns.findIndex((existing) => existing.url === entry.url)
        if (idx >= 0) {
          const existing = mergedOwns[idx]!
          mergedOwns[idx] = {
            ...(existing.id ? { id: existing.id } : {}),
            ...(existing.name ? { name: existing.name } : {}),
            url: entry.url,
            ...(entry.pin ? { pin: entry.pin } : {}),
          }
        } else if (mergedOwns.length < MAX_ENABLED_OWN_RELAYS) {
          mergedOwns.push({
            url: entry.url,
            ...(entry.pin ? { pin: entry.pin } : {}),
          })
        }
      }
      if (mergedOwns.length === 0) continue
      const primaryOwn = mergedOwns[0]!
      const groups = prev?.groups ?? live?.groups
      const policy = prev?.policy ?? live?.policy
      const hasCloud = existingCloudUrls.length > 0 || (groups !== undefined && groups.length > 0)
      const nextRelay: HostRelay =
        !hasCloud && mergedOwns.length === 1 && !policy && groups === undefined
          ? {
              id: relayId,
              urls: [primaryOwn.url],
              ...(primaryOwn.pin ? { pin: primaryOwn.pin } : {}),
              own: primaryOwn,
            }
          : {
              id: relayId,
              urls: existingCloudUrls,
              own: primaryOwn,
              owns: mergedOwns,
              ...(groups !== undefined ? { groups } : {}),
              ...(policy ? { policy } : {}),
            }
      const relayChanged = JSON.stringify(prev ?? null) !== JSON.stringify(nextRelay)
      if (relayChanged) {
        this.parts.ownRelays.forget(known.id)
        this.options.hosts.update(known.id, { relay: nextRelay })
        updatedAny = true
        this.options.log(
          'info',
          `Auto-healed self-hosted relay for offline host ${known.id} from own-relay discovery`,
        )
        if (link) void link.reconnectNow()
      } else if (link?.connection.state === 'offline') {
        link.retry()
      }
    }
    if (updatedAny) this.options.changed()
  }

  /** Whether any relay discovery source (cloud token or configured own relay) is available. */
  private hasDiscoverySource(): boolean {
    const relay = this.options.relay
    if (!relay?.fetchJson) return false
    if (relay.token() !== null || this.parts.syncRelay.relay()) return true
    if (relay.ownRelays) return relay.ownRelays().length > 0
    return relay.ownRelay?.() != null
  }

  /** Whether any non-SSH, non-removed, non-folded paired host is currently offline. */
  private hasOfflineNonSshHost(): boolean {
    for (const host of this.options.hosts.list()) {
      if (host.removed || host.ssh || host.wsl || this.parts.syncRelay.folded(host)) continue
      const link = this.core.links.get(host.id)
      if (link?.connection.state === 'offline') return true
    }
    return false
  }

  /**
   * Triggers a rate-limited, single-flight background `accountHosts()` probe to auto-heal offline
   * non-SSH hosts that moved onto a configured self-hosted or official relay.
   */
  maybeAutoHeal(options?: { force?: boolean }): void {
    if (this.core.stopped) return
    const cooldown =
      this.options.autoHealMs === undefined ? AUTO_HEAL_COOLDOWN_MS : this.options.autoHealMs
    if (cooldown === null) return
    if (!this.hasDiscoverySource()) return
    if (this.autoHealing) {
      if (options?.force) this.pendingAutoHeal = true
      return
    }
    const now = (this.options.now ?? Date.now)()
    if (!options?.force && now - this.lastAutoHealAt < cooldown) return
    this.lastAutoHealAt = now
    const run = (async () => {
      try {
        const ownKey = (await this.options.ownKey?.().catch(() => null)) ?? null
        if (this.core.stopped) return
        await this.accountHosts(ownKey)
      } catch {
        // Best-effort background probe; normal link retry backoff continues.
      }
    })()
    this.autoHealing = run
    void run.finally(() => {
      if (this.autoHealing === run) {
        this.autoHealing = null
        if (this.pendingAutoHeal && !this.core.stopped && this.hasOfflineNonSshHost()) {
          this.pendingAutoHeal = false
          this.maybeAutoHeal({ force: true })
        } else {
          this.pendingAutoHeal = false
        }
      }
    })
  }

  /** Local configured self-hosted relays changed: auto-heal any offline non-SSH hosts right away. */
  ownRelaysChanged(): void {
    if (this.core.stopped || !this.hasOfflineNonSshHost()) return
    this.maybeAutoHeal({ force: true })
  }

  /** The hosts of the account or own relay this computer may pair with. */
  async discover(ownKey: string | null): Promise<DiscoveredHosts> {
    const listed = await this.accountHosts(ownKey)
    if (listed.state !== 'ok') return listed
    return {
      state: 'ok',
      hosts: listed.hosts.map(
        ({ relayId, publicKey, name, platform, clientId, ownRelay, sync, relays }) => ({
          relayId,
          publicKey,
          name,
          platform,
          ...(clientId ? { clientId } : {}),
          ...(ownRelay || sync ? { ownRelay: ownRelay ?? relays[0]!.url } : {}),
        }),
      ),
    }
  }
}
