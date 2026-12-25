// The timings, limits and types the parts of the host client share.

import type { DiscoveredHost } from '@shared/remote/discovery'
import { type KnownHost, mergeHostAliases, type SshAddFailure } from '@shared/remote/hosts'
import type { DirectAddress, Welcome } from '@shared/remote/protocol'
import type { Via } from '../dial'
import type { SshProblem } from '../ssh'

/** How long a known host has from the handshake to its welcome. */
export const WELCOME_TIMEOUT_MS = 15_000

/** The longest wait between tries, which a host that needs an update also waits. */
export const MAX_RETRY_MS = 60_000

/** 新增设备满额/拒绝后尽力在 daemon 侧清理本机临时配对记录的超时时间。 */
export const CLEANUP_REMOVE_TIMEOUT_MS = 5_000

/** Messages kept while a new pairing's session has no link yet; more are dropped. */
export const MAX_QUEUED = 1000

/** How `kettu ssh-setup` exits when the daemon is not running, as `kettu status` does. */
export const NOT_RUNNING = 3

/** About 1 s after the first failure, doubling to a minute, give or take a fifth. */
export function retryDelay(failures: number): number {
  const base = Math.min(MAX_RETRY_MS, 1000 * 2 ** Math.max(0, failures - 1))
  return Math.round(base * (0.8 + Math.random() * 0.4))
}

/** 经 `GET /v1/hosts` 列出主机的中继端点；`own: true` 表示来自自建中继。 */
export type DiscoveredRelay = { url: string; pin?: string; own?: true; sync?: true }

/** A host of the account that may be paired with, and the relays that listed it. */
export type AccountHost = DiscoveredHost & {
  relays: DiscoveredRelay[]
  /** Sync's relay listed it and no Kettu relay did, so it is met by sync's account. */
  sync?: true
}

/**
 * The answering address first, then the host's own list, or what was kept while it sends none;
 * a session through the relay answered at no address.
 */
export function merged(
  answered: Via,
  told: DirectAddress[],
  kept: DirectAddress[],
): DirectAddress[] {
  const rest = told.length > 0 ? told : kept
  return 'address' in answered ? [answered.address, ...rest] : rest
}

/** Account client id and prior-name aliases derived from a host's welcome and previous record. */
export function welcomeIdentity(
  welcome: Welcome,
  previous?: Pick<KnownHost, 'name' | 'displayName' | 'account' | 'clientId' | 'aliases'> | null,
): { account: string | null; clientId: string | undefined; aliases: string[] | undefined } {
  const account = welcome.account ?? null
  const sameAccount = account !== null && previous?.account === account
  const clientId =
    account === null
      ? undefined
      : (welcome.clientId ?? (sameAccount ? previous?.clientId : undefined))
  const aliases = mergeHostAliases(welcome.host.name, previous?.aliases, [
    welcome.host.systemName,
    previous?.name,
    welcome.host.name !== previous?.name ? previous?.displayName : undefined,
  ])
  return { account, clientId, aliases }
}

/** What a failed ssh means for adding a machine. */
export const SSH_FAILURES: Record<SshProblem, SshAddFailure> = {
  missing: 'ssh_missing',
  unreachable: 'ssh_unreachable',
  auth: 'ssh_auth',
  host_unknown: 'ssh_host_unknown',
  host_changed: 'ssh_host_changed',
  forwarding: 'ssh_forwarding',
  // The forward reached nothing, after the daemon said where it listens.
  refused: 'ssh_not_running',
}

/** Waits `ms`, or until `signal` ends the wait. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
