// The state every part of the host client shares: the client itself, how it reaches hosts, the
// links to the known hosts, and whether it stopped.

import { PAIR_HOST_TIMEOUT_MS, type SshAddress } from '@shared/remote/hosts'
import { updaterUserAgent } from '../../main/update-sources'
import { RELEASES_ENV } from '../../../server/daemon/update'
import type { HostClient } from '../client'
import type { Connect } from '../dial'
import { connectTransport } from '../direct'
import {
  ownInstallPlan,
  relayInstallOverSsh,
  type SshProgram,
  type SshRun,
  type SshSetupReport,
  SYSTEM_SSH,
  verifiedInstallPlan,
} from '../ssh'
import type { HostLink } from './host-link'
import type { HostClientOptions } from './options'
import { retryDelay } from './shared'

/** How long a try through SSH has, which may log in through jump hosts first. */
const SSH_TIMEOUT_MS = 45_000

export class ClientCore {
  readonly connect: Connect
  readonly timeoutMs: number
  readonly sshTimeoutMs: number
  readonly ssh: SshProgram
  readonly installScript: (version: string, signal: AbortSignal) => Promise<string>
  readonly installPlan: (
    version: string,
    signal: AbortSignal,
  ) => Promise<{ script: string; checksums?: string }>
  readonly relayInstall: (params: {
    address: SshAddress
    version: string
    system: SshSetupReport['system']
    checksums?: string
    signal: AbortSignal
  }) => Promise<SshRun | null>
  readonly retryDelay: (failures: number) => number
  readonly links = new Map<string, HostLink>()
  stopped = false

  constructor(
    readonly client: HostClient,
    options: Pick<
      HostClientOptions,
      | 'client'
      | 'connect'
      | 'installScript'
      | 'log'
      | 'relayInstall'
      | 'retryDelay'
      | 'ssh'
      | 'sshTimeoutMs'
      | 'timeoutMs'
    >,
  ) {
    this.connect = options.connect ?? connectTransport
    this.timeoutMs = options.timeoutMs ?? PAIR_HOST_TIMEOUT_MS
    this.sshTimeoutMs = options.sshTimeoutMs ?? SSH_TIMEOUT_MS
    this.ssh = options.ssh ?? SYSTEM_SSH
    const signedRequests = (signal: AbortSignal) => ({
      fetch,
      userAgent: updaterUserAgent(options.client.version, options.client.platform, process.arch),
      signal,
    })
    // Kettu's releases are only for an owner who names the place to take them from.
    const own = !process.env[RELEASES_ENV]?.trim()
    this.installPlan = options.installScript
      ? async (version, signal) => ({ script: await options.installScript!(version, signal) })
      : (version, signal) =>
          (own ? ownInstallPlan : verifiedInstallPlan)(version, signedRequests(signal))
    this.installScript =
      options.installScript ??
      (async (version, signal) => (await this.installPlan(version, signal)).script)
    this.relayInstall =
      options.relayInstall ??
      (({ address, version, system, checksums, signal }) =>
        relayInstallOverSsh({
          program: this.ssh,
          address,
          version,
          system,
          requests: signedRequests(signal),
          own,
          ...(checksums ? { checksums } : {}),
          signal,
          log: (level, message) => options.log(level, message),
        }))
    this.retryDelay = options.retryDelay ?? retryDelay
  }
}
