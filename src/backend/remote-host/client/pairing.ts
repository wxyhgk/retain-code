// Pairing with the host of a pasted link, and keeping a host a pairing welcomed.

import type { DaemonDelegationMode } from '@shared/account-api'
import { deviceId } from '@shared/remote/device'
import { startDeviceChannel } from '@shared/remote/device-channel'
import type {
  HostPairingFailure,
  HostPairingState,
  HostStatus,
  KnownHost,
  RelayProblem,
} from '@shared/remote/hosts'
import { pairingCode, type PairingPayload } from '@shared/remote/pairing'
import type { ClosingReason, DirectAddress, Welcome } from '@shared/remote/protocol'
import type { HostRelay } from '@shared/remote/relay'
import type { HostClient } from '../client'
import { publicKeyBytes } from '../devices'
import { dial, type RelayRoute } from '../dial'
import { HostSession, IGNORED } from './session'
import { CLEANUP_REMOVE_TIMEOUT_MS, merged, WELCOME_TIMEOUT_MS, welcomeIdentity } from './shared'

/** Pairing with the host of a pasted link, until it is added or the pairing ends. */
export class Pairing {
  private readonly aborting = new AbortController()
  private session: HostSession | null = null
  private done = false

  constructor(
    private readonly client: HostClient,
    readonly pairId: number,
  ) {}

  async run(payload: PairingPayload, model: string, expectedHostId?: string): Promise<void> {
    const { options } = this.client
    const publicKey = Buffer.from(payload.hostKey).toString('base64')
    const hostId = await deviceId(payload.hostKey)
    if (this.done) return
    const existing = options.hosts.get(hostId)
    if (
      expectedHostId !== undefined &&
      (hostId !== expectedHostId || !existing || existing.publicKey !== publicKey)
    ) {
      return this.fail('other_host')
    }
    this.say({ state: 'connecting' })
    const relay = this.client.relayRoute(payload.relay, null, undefined, undefined, {
      includeFastRegions: true,
    })
    // For an already-paired host, try the known-device Noise IK handshake over the link's relay
    // and addresses first so the host welcomes immediately without needing owner re-approval.
    const known =
      existing !== null && !existing.removed && !existing.ssh && existing.publicKey === publicKey
    if (known) {
      const outcome = await this.tryKnown(payload, publicKey, relay)
      if (outcome === 'done' || this.done) return
    }
    const result = await dial({
      addresses: payload.addresses,
      connect: this.client.connect,
      relay: typeof relay === 'function' ? relay : null,
      start: (transport) =>
        startDeviceChannel({
          transport,
          hostKey: payload.hostKey,
          key: options.key,
          psk: payload.secret,
          hello: null,
        }),
      hello: this.client.hello(model),
      timeoutMs: this.client.timeoutMs,
      signal: this.aborting.signal,
    })
    if (result.kind === 'aborted') return
    if (this.done) {
      if (result.kind === 'open') result.channel.close()
      return
    }
    if (result.kind === 'dropped') return this.fail('void')
    if (result.kind === 'unreachable') {
      const problem = result.relay ?? (typeof relay === 'string' ? relay : null)
      if (problem === 'wrong_account' || problem === 'signed_out') return this.fail(problem)
      return this.fail('unreachable')
    }
    const code = await pairingCode(result.channel.handshakeHash)
    if (this.done) {
      result.channel.close()
      return
    }
    this.say({ state: 'confirm', code })
    const session = new HostSession(result.channel, result.via, options.log, options.keepalive)
    this.session = session
    session.start(
      {
        welcomed: (welcome) => void this.added(session, publicKey, payload, welcome),
        addresses: () => {},
        renamed: () => {},
        hostRenamed: () => {},
        ended: ({ reason }) =>
          this.fail(
            reason === 'rejected' ||
              reason === 'update_client' ||
              reason === 'update_host' ||
              reason === 'other_account'
              ? reason
              : 'void',
          ),
      },
      null,
    )
  }

  /**
   * Verifies an already-paired host over the link's relay/addresses with a known-device Noise IK
   * handshake. Returns `'done'` once updated, aborted or failed on a non-auth error; `'fallback'`
   * when the host no longer knows this device and the pairing PSK handshake should run instead.
   */
  private async tryKnown(
    payload: PairingPayload,
    publicKey: string,
    relay: RelayRoute | RelayProblem | null,
  ): Promise<'done' | 'fallback'> {
    const { options } = this.client
    const result = await dial({
      addresses: payload.addresses,
      connect: this.client.connect,
      relay: typeof relay === 'function' ? relay : null,
      start: (transport) =>
        startDeviceChannel({
          transport,
          hostKey: payload.hostKey,
          key: options.key,
          hello: null,
        }),
      hello: this.client.hello(),
      timeoutMs: this.client.timeoutMs,
      signal: this.aborting.signal,
    })
    if (result.kind === 'aborted') return 'done'
    if (this.done) {
      if (result.kind === 'open') result.channel.close()
      return 'done'
    }
    // The host dropped the IK handshake because it no longer holds this device's key.
    if (result.kind === 'dropped') return 'fallback'
    if (result.kind === 'unreachable') {
      const problem = result.relay ?? (typeof relay === 'string' ? relay : null)
      if (problem === 'wrong_account' || problem === 'signed_out') this.fail(problem)
      else this.fail('unreachable')
      return 'done'
    }
    const session = new HostSession(result.channel, result.via, options.log, options.keepalive)
    this.session = session
    const answer = await new Promise<
      { kind: 'welcomed'; welcome: Welcome } | { kind: 'ended'; reason: ClosingReason | null }
    >((resolve) => {
      session.start(
        {
          welcomed: (welcome) => resolve({ kind: 'welcomed', welcome }),
          addresses: () => {},
          renamed: () => {},
          hostRenamed: () => {},
          ended: ({ reason }) => resolve({ kind: 'ended', reason }),
        },
        WELCOME_TIMEOUT_MS,
      )
    })
    if (answer.kind === 'welcomed') {
      await this.added(session, publicKey, payload, answer.welcome)
      return 'done'
    }
    if (this.session === session) this.session = null
    if (this.done) return 'done'
    if (answer.reason === 'removed') return 'fallback'
    if (
      answer.reason === 'update_client' ||
      answer.reason === 'update_host' ||
      answer.reason === 'other_account'
    ) {
      this.fail(answer.reason)
      return 'done'
    }
    this.fail('unreachable')
    return 'done'
  }

  /** Add host closed: a pairing the host has not added ends, and the host frees its code. */
  close(): void {
    if (this.done) return
    this.done = true
    this.aborting.abort()
    if (!this.session?.welcome) this.session?.close()
    this.client.ended(this)
  }

  /** The host added this computer: it is kept, even when Add host closed meanwhile. */
  private async added(
    session: HostSession,
    publicKey: string,
    payload: PairingPayload,
    welcome: Welcome,
  ): Promise<void> {
    // 收到 welcome 后先接管会话事件，避免清理临时配对调用 remote.removeDevice 触发服务端断连时被旧 ended 回调误报 void。
    session.handOver(IGNORED)
    let effectiveWelcome = welcome
    const key = publicKeyBytes(publicKey)
    const id = key ? await deviceId(key) : null
    const existing = id ? this.client.options.hosts.get(id) : null
    const updating =
      existing !== null && !existing.removed && !existing.ssh && existing.publicKey === publicKey
    if (this.client.needsDaemonAttach(welcome)) {
      const mode: DaemonDelegationMode = updating ? 'existing' : 'new'
      const outcome = await this.client.attachDaemonOnSession(session, welcome, mode)
      if (outcome.kind === 'attached' || outcome.kind === 'already_signed_in') {
        effectiveWelcome = {
          ...welcome,
          account: outcome.account,
          ...(outcome.clientId ? { clientId: outcome.clientId } : {}),
        }
        session.welcome = effectiveWelcome
      } else if (outcome.kind === 'device_limit') {
        if (!updating) {
          await session
            .callBeforeAdopt(
              'remote.removeDevice',
              { id: welcome.device.id },
              CLEANUP_REMOVE_TIMEOUT_MS,
            )
            .catch(() => undefined)
        }
        return this.fail('device_limit', outcome.detail)
      } else if (outcome.kind === 'other_account') {
        if (!updating) {
          await session
            .callBeforeAdopt(
              'remote.removeDevice',
              { id: welcome.device.id },
              CLEANUP_REMOVE_TIMEOUT_MS,
            )
            .catch(() => undefined)
        }
        return this.fail('other_account')
      } else if (outcome.kind === 'failed' && mode === 'new') {
        await session
          .callBeforeAdopt(
            'remote.removeDevice',
            { id: welcome.device.id },
            CLEANUP_REMOVE_TIMEOUT_MS,
          )
          .catch(() => undefined)
        return this.fail('unreachable')
      }
    }
    const kept = await keepHost(this.client, session, effectiveWelcome, publicKey, {
      addresses: payload.addresses,
      relay: payload.relay,
    })
    if (!kept) return this.fail('void')
    if (this.done) return
    this.done = true
    this.client.ended(this)
    this.say({
      state: 'added',
      host: kept.status,
      ...(kept.updated ? { updated: true as const } : {}),
    })
  }

  private fail(reason: HostPairingFailure, detail?: string): void {
    if (this.done) return
    this.done = true
    this.session?.close()
    this.client.ended(this)
    this.say({ state: 'failed', reason, ...(detail ? { detail } : {}) })
  }

  private say(state: HostPairingState): void {
    this.client.options.pairing(this.pairId, state)
  }
}

/**
 * Keeps a host that welcomed this computer after a pairing, as its link's connection; null when
 * it could not be kept. `paired`: the addresses and relay the pairing knew it by. When the key
 * matches an already-paired non-SSH host (not removed), updates its relay and addresses in place
 * while preserving `addedAt`.
 */
export async function keepHost(
  client: HostClient,
  session: HostSession,
  welcome: Welcome,
  publicKey: string,
  paired: { addresses: DirectAddress[]; relay: HostRelay | undefined },
): Promise<{ status: HostStatus; updated: boolean } | null> {
  // Its end until the link takes it is the link's to handle, as it reconnects.
  session.handOver(IGNORED)
  const key = publicKeyBytes(publicKey)
  const id = key ? await deviceId(key) : null
  const existing = id ? client.options.hosts.get(id) : null
  const updating =
    existing !== null && !existing.removed && !existing.ssh && existing.publicKey === publicKey
  const relay = welcome.relay ?? ('relay' in session.via ? paired.relay : undefined)
  const addresses = merged(session.via, welcome.addresses, paired.addresses)
  let host: KnownHost | null
  if (updating) {
    const identity = welcomeIdentity(welcome, existing)
    const systemName = welcome.host.systemName ?? existing.systemName
    const clearDisplayName =
      existing.displayName !== undefined &&
      (welcome.host.name !== existing.name || welcome.host.name === existing.displayName)
    host = client.options.hosts.update(existing.id, {
      name: welcome.host.name,
      ...(systemName !== undefined ? { systemName } : {}),
      ...(welcome.host.deviceId ? { deviceId: welcome.host.deviceId } : {}),
      ...(clearDisplayName ? { displayName: undefined } : {}),
      platform: welcome.host.platform,
      version: welcome.host.version,
      addresses,
      deviceName: welcome.device.name,
      relay,
      lastOnlineAt: (client.options.now ?? Date.now)(),
      removed: false,
      account: identity.account,
      clientId: identity.clientId,
      aliases: identity.aliases,
      otherAccount: undefined,
    })
    if (host) await client.options.hosts.flush()
  } else {
    const identity = welcomeIdentity(welcome)
    host = await client.options.hosts.add({
      publicKey,
      name: welcome.host.name,
      ...(welcome.host.systemName ? { systemName: welcome.host.systemName } : {}),
      ...(welcome.host.deviceId ? { deviceId: welcome.host.deviceId } : {}),
      platform: welcome.host.platform,
      version: welcome.host.version,
      addresses,
      deviceName: welcome.device.name,
      ...(relay ? { relay } : {}),
      account: identity.account,
      ...(identity.clientId ? { clientId: identity.clientId } : {}),
      ...(identity.aliases ? { aliases: identity.aliases } : {}),
    })
  }
  if (!host) {
    client.options.log('warn', 'A host that welcomed this computer could not be kept')
    session.close()
    return null
  }
  return { status: client.adopt(host, session), updated: updating }
}
