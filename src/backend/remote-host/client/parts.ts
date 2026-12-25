// The parts the host client is made of, each owning the state of one topic. A part names the
// others it uses in its constructor and reaches what they all share through `ClientCore`.

import type { HostClient } from '../client'
import { ClientAccount } from './account'
import { ClientAccountHosts } from './account-hosts'
import { ClientCore } from './core'
import { ClientDataLanes } from './data-lanes'
import { ClientHosts } from './hosts'
import { ClientLifecycle } from './lifecycle'
import type { HostClientOptions } from './options'
import { ClientOwnRelays } from './own-relays'
import { ClientPairings } from './pairings'
import { ClientRelayView } from './relay-nodes'
import { ClientRelayRoutes } from './relay-routes'
import { ClientSyncRelay } from './sync-relay'

export interface ClientParts {
  readonly account: ClientAccount
  readonly accountHosts: ClientAccountHosts
  readonly dataLanes: ClientDataLanes
  readonly hosts: ClientHosts
  readonly lifecycle: ClientLifecycle
  readonly nodes: ClientRelayView
  readonly ownRelays: ClientOwnRelays
  readonly pairings: ClientPairings
  readonly routes: ClientRelayRoutes
  readonly syncRelay: ClientSyncRelay
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createClientParts(
  client: HostClient,
  options: HostClientOptions,
): { core: ClientCore; parts: ClientParts } {
  const parts = {} as ClientParts
  const core = new ClientCore(client, options)
  const built: ClientParts = {
    account: new ClientAccount(options, core, parts),
    accountHosts: new ClientAccountHosts(options, core, parts),
    dataLanes: new ClientDataLanes(options, core, parts),
    hosts: new ClientHosts(options, core, parts),
    lifecycle: new ClientLifecycle(options, core, parts),
    nodes: new ClientRelayView(options, core, parts),
    ownRelays: new ClientOwnRelays(options, parts),
    pairings: new ClientPairings(options, core, parts),
    routes: new ClientRelayRoutes(options, core, parts),
    syncRelay: new ClientSyncRelay(options, parts),
  }
  Object.assign(parts, built)
  return { core, parts }
}
