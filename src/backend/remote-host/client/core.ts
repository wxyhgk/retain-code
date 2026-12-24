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
import {
  type WslProgram,
  type WslRun,
  WSL_KEEPALIVE_STOP_TIMEOUT_MS,
  defaultWslProgram,
  relayInstallOverWsl,
} from '../wsl'

/** How long a try through SSH has, which may log in through jump hosts first. */
const SSH_TIMEOUT_MS = 45_000

/** Interval (ms) between WSL cold-start port probes while a freshly launched daemon boots. */
const WSL_COLD_START_PROBE_INTERVAL_MS = 500

/** Maximum additional WSL cold-start port probes on initial boot/restart before backing off. */
const WSL_COLD_START_PROBES = 10

export class ClientCore {
  readonly connect: Connect
  readonly timeoutMs: number
  readonly sshTimeoutMs: number

  readonly wslTimeoutMs: number

  readonly wslKeepaliveStopTimeoutMs: number

  readonly wslProbeIntervalMs: number

  readonly wslColdStartProbes: number
  readonly ssh: SshProgram

  readonly wsl: WslProgram
  readonly installScript: (version: string, signal: AbortSignal) => Promise<string>
  readonly installPlan: (
    version: string,
    signal: AbortSignal,
    options?: { noService?: boolean },
  ) => Promise<{ script: string; checksums?: string }>
  readonly relayInstall: (params: {
    address: SshAddress
    version: string
    system: SshSetupReport['system']
    checksums?: string
    signal: AbortSignal
  }) => Promise<SshRun | null>

  readonly relayWslInstall: (params: {
    distro: string
    version: string
    system: SshSetupReport['system']
    noService?: boolean
    checksums?: string
    signal: AbortSignal
  }) => Promise<WslRun | null>
  readonly retryDelay: (failures: number) => number
  readonly links = new Map<string, HostLink>()
  stopped = false

  constructor(
    readonly client: HostClient,
    options: Pick<
      HostClientOptions,
      | 'client'
      | 'connect'
      | 'fetch'
      | 'installScript'
      | 'log'
      | 'relayInstall'
      | 'relayWslInstall'
      | 'retryDelay'
      | 'ssh'
      | 'sshTimeoutMs'
      | 'timeoutMs'
      | 'wsl'
      | 'wslColdStartProbes'
      | 'wslKeepaliveStopTimeoutMs'
      | 'wslProbeIntervalMs'
      | 'wslTimeoutMs'
    >,
  ) {
    this.connect = options.connect ?? connectTransport
    this.timeoutMs = options.timeoutMs ?? PAIR_HOST_TIMEOUT_MS
    this.sshTimeoutMs = options.sshTimeoutMs ?? SSH_TIMEOUT_MS
    this.wslTimeoutMs = options.wslTimeoutMs ?? SSH_TIMEOUT_MS
    this.wslKeepaliveStopTimeoutMs =
      options.wslKeepaliveStopTimeoutMs ?? WSL_KEEPALIVE_STOP_TIMEOUT_MS
    this.wslProbeIntervalMs = options.wslProbeIntervalMs ?? WSL_COLD_START_PROBE_INTERVAL_MS
    this.wslColdStartProbes = options.wslColdStartProbes ?? WSL_COLD_START_PROBES
    this.ssh = options.ssh ?? SYSTEM_SSH
    this.wsl = options.wsl ?? defaultWslProgram()
    const signedRequests = (signal: AbortSignal) => ({
      // eslint-disable-next-line kettu/one-way-out -- only tests leave the fetch out.
      fetch: options.fetch ?? fetch,
      userAgent: updaterUserAgent(options.client.version, options.client.platform, process.arch),
      signal,
    })
    // Kettu's releases are only for an owner who names the place to take them from.
    const own = !process.env[RELEASES_ENV]?.trim()
    this.installPlan = options.installScript
      ? async (version, signal) => ({ script: await options.installScript!(version, signal) })
      : (version, signal, planOpts) =>
          own
            ? ownInstallPlan(version, signedRequests(signal), planOpts)
            : verifiedInstallPlan(version, signedRequests(signal), process.env, planOpts)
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
    this.relayWslInstall =
      options.relayWslInstall ??
      (({ distro, version, system, noService, checksums, signal }) =>
        relayInstallOverWsl({
          program: this.wsl,
          distro,
          version,
          system,
          noService,
          requests: signedRequests(signal),
          own,
          ...(checksums ? { checksums } : {}),
          signal,
          log: (level, message) => options.log(level, message),
        }))
    this.retryDelay = options.retryDelay ?? retryDelay
  }
}
