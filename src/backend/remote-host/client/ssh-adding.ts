// Adding a machine over SSH: setting up its daemon, then pairing with it through the tunnel.

import type { DaemonDelegationMode } from '@shared/account-api'
import { PRODUCT_NAME } from '@shared/product'
import { deviceId, isDeviceModel, normalizeDeviceName } from '@shared/remote/device'
import { startDeviceChannel } from '@shared/remote/device-channel'
import {
  type HostPairingFailure,
  type HostPairingState,
  sameSshAddress,
  type SshAddress,
} from '@shared/remote/hosts'
import type { Welcome } from '@shared/remote/protocol'
import { compareVersions } from '../../../common/node/versions'
import type { HostClient } from '../client'
import { publicKeyBytes } from '../devices'
import { dial } from '../dial'
import {
  INSTALL_TIMEOUT_MS,
  isRemoteDownloadFailure,
  lastLines,
  parseSetupReport,
  runSsh,
  SETUP_TIMEOUT_MS,
  setupScript,
  SSH_LOOPBACK,
  type SshDevice,
  SshForward,
  type SshHostInfo,
  type SshRun,
  type SshSetupReport,
  unsupportedSystem,
} from '../ssh'
import { HostSession, IGNORED } from './session'
import {
  CLEANUP_REMOVE_TIMEOUT_MS,
  NOT_RUNNING,
  SSH_FAILURES,
  WELCOME_TIMEOUT_MS,
  welcomeIdentity,
} from './shared'

/**
 * Adding a machine over SSH: the daemon is installed when missing and updated when older than
 * this app, never moved back from a newer one; this computer's key is recorded on it, which the
 * login proves the user may do, and the channel opens through ssh. The host is kept once it
 * welcomes this computer.
 */
export class SshAdding {
  private readonly aborting = new AbortController()
  private session: HostSession | null = null
  private done = false

  constructor(
    private readonly client: HostClient,
    readonly pairId: number,
  ) {}

  async run(address: SshAddress, model: string): Promise<void> {
    const { options } = this.client
    const wanted = options.client.version
    const device: SshDevice = {
      publicKey: Buffer.from(options.key.publicKey).toString('base64'),
      name: normalizeDeviceName(options.name()) ?? PRODUCT_NAME,
      kind: options.client.kind,
      platform: options.client.platform,
      model: isDeviceModel(model) ? model : '',
    }
    this.say({ state: 'ssh', step: 'connecting' })
    let setup = await this.setup(address, device)
    if (!setup) return
    const unsupported = unsupportedSystem(setup.report.system)
    if (unsupported) return this.fail('ssh_unsupported', unsupported)
    const installed = setup.report.version
    const running = setup.report.host?.version ?? null
    const older =
      installed === null ||
      compareVersions(installed, wanted) < 0 ||
      (running !== null && compareVersions(running, wanted) < 0)
    // A daemon running in the foreground cannot be restarted over SSH, so connect to it as it is.
    if (older && !(setup.report.service === false && setup.report.host !== null)) {
      this.say(
        installed === null
          ? { state: 'ssh', step: 'installing', version: wanted }
          : { state: 'ssh', step: 'updating', from: running ?? installed, to: wanted },
      )
      let plan: { script: string; checksums?: string }
      try {
        plan = await this.client.installPlan(wanted, this.aborting.signal)
      } catch (error) {
        if (this.done) return
        return this.fail('ssh_install', lastLines((error as Error).message))
      }
      let install = await this.ssh(address, plan.script, INSTALL_TIMEOUT_MS)
      if (!install) return
      if (install.code !== 0 && isRemoteDownloadFailure(install)) {
        this.client.options.log(
          'info',
          `Remote daemon download failed on ${address.target}; retrying via local download and SSH pipe transfer`,
        )
        const relayed = await this.client.relayInstall({
          address,
          version: wanted,
          system: setup.report.system,
          checksums: plan.checksums,
          signal: this.aborting.signal,
        })
        if (!relayed || this.done) return
        if (relayed.problem) {
          return this.fail(SSH_FAILURES[relayed.problem], lastLines(relayed.stderr))
        }
        if (relayed.code === 255 || relayed.code === null) {
          return this.fail('ssh_failed', lastLines(relayed.stderr))
        }
        install = relayed
      }
      if (install.code !== 0) {
        return this.fail('ssh_install', lastLines(`${install.stdout}\n${install.stderr}`))
      }
      this.say({ state: 'ssh', step: 'adding' })
      setup = await this.setup(address, device)
      if (!setup) return
    } else {
      // The login's run already recorded this computer, or found the daemon down.
      this.say({ state: 'ssh', step: 'adding' })
    }
    const info = setup.report.host
    const hostKey = info ? publicKeyBytes(info.publicKey) : null
    if (!info || !hostKey) {
      if (setup.report.failed === NOT_RUNNING) return this.fail('ssh_not_running')
      return this.fail('ssh_failed', lastLines(setup.run.stderr))
    }
    this.say({ state: 'ssh', step: 'opening' })
    const forward = new SshForward(this.client.ssh, address)
    const result = await dial({
      addresses: [{ host: SSH_LOOPBACK, port: info.port }],
      connect: forward.connect,
      start: (transport) =>
        startDeviceChannel({ transport, hostKey, key: options.key, hello: null }),
      hello: this.client.hello(),
      timeoutMs: this.client.sshTimeoutMs,
      signal: this.aborting.signal,
    })
    if (result.kind === 'aborted') return
    if (this.done) {
      if (result.kind === 'open') result.channel.close()
      return
    }
    if (result.kind !== 'open') {
      const problem = forward.problem()
      return this.fail(problem ? SSH_FAILURES[problem] : 'ssh_failed', forward.detail())
    }
    const session = new HostSession(result.channel, result.via, options.log, options.keepalive)
    this.session = session
    session.start(
      {
        welcomed: (welcome) => void this.added(session, address, info, welcome),
        addresses: () => {},
        renamed: () => {},
        hostRenamed: () => {},
        ended: ({ reason }) =>
          reason === 'update_client' || reason === 'update_host'
            ? this.fail(reason)
            : this.fail('ssh_failed', forward.detail()),
      },
      WELCOME_TIMEOUT_MS,
    )
  }

  /** Add host closed: what runs over ssh stops, and a host not welcomed yet is not kept. */
  close(): void {
    if (this.done) return
    this.done = true
    this.aborting.abort()
    if (!this.session?.welcome) this.session?.close()
    this.client.ended(this)
  }

  /** The setup script's run and report, or null once adding failed or ended. */
  private async setup(
    address: SshAddress,
    device: SshDevice,
  ): Promise<{ run: SshRun; report: SshSetupReport } | null> {
    const run = await this.ssh(address, setupScript(device), SETUP_TIMEOUT_MS)
    if (!run) return null
    const report = parseSetupReport(run.stdout)
    // No POSIX shell answered, as on Windows.
    if (!report.system) {
      this.fail('ssh_unsupported')
      return null
    }
    return { run, report }
  }

  /** A script's run once ssh got through, or null once adding failed for ssh or ended. */
  private async ssh(
    address: SshAddress,
    script: string,
    timeoutMs: number,
  ): Promise<SshRun | null> {
    const run = await runSsh(this.client.ssh, address, script, {
      timeoutMs,
      signal: this.aborting.signal,
    })
    if (!run || this.done) return null
    if (run.problem) this.fail(SSH_FAILURES[run.problem], lastLines(run.stderr))
    else if (run.code === 255 || run.code === null) this.fail('ssh_failed', lastLines(run.stderr))
    else return run
    return null
  }

  private async added(
    session: HostSession,
    address: SshAddress,
    info: SshHostInfo,
    welcome: Welcome,
  ): Promise<void> {
    session.handOver(IGNORED)
    let effectiveWelcome = welcome
    const key = publicKeyBytes(info.publicKey)
    const hostId = key ? await deviceId(key) : null
    const existingById = hostId ? this.client.options.hosts.get(hostId) : null
    const previousSameSsh = this.client.options.hosts
      .list()
      .find((kept) => kept.ssh && sameSshAddress(kept.ssh, address))
    const isExisting = Boolean(
      (existingById && !existingById.removed) || (previousSameSsh && !previousSameSsh.removed),
    )
    if (this.client.needsDaemonAttach(welcome)) {
      const mode: DaemonDelegationMode = isExisting ? 'existing' : 'new'
      const outcome = await this.client.attachDaemonOnSession(session, welcome, mode)
      if (outcome.kind === 'attached' || outcome.kind === 'already_signed_in') {
        effectiveWelcome = {
          ...welcome,
          account: outcome.account,
          ...(outcome.clientId ? { clientId: outcome.clientId } : {}),
        }
        session.welcome = effectiveWelcome
      } else if (outcome.kind === 'device_limit') {
        if (!isExisting) {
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
        if (!isExisting) {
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
        return this.fail('ssh_failed')
      }
    }
    // The key the handshake was made to, as the daemon printed it over the login.
    const identity = welcomeIdentity(effectiveWelcome)
    const inheritedDisplayName =
      previousSameSsh?.displayName && previousSameSsh.displayName !== effectiveWelcome.host.name
        ? previousSameSsh.displayName
        : undefined
    const host = await this.client.options.hosts.add({
      publicKey: info.publicKey,
      name: effectiveWelcome.host.name,
      ...(effectiveWelcome.host.systemName ? { systemName: effectiveWelcome.host.systemName } : {}),
      ...(effectiveWelcome.host.deviceId ? { deviceId: effectiveWelcome.host.deviceId } : {}),
      ...(inheritedDisplayName ? { displayName: inheritedDisplayName } : {}),
      platform: effectiveWelcome.host.platform,
      version: effectiveWelcome.host.version,
      addresses: [],
      deviceName: effectiveWelcome.device.name,
      ssh: { ...address, port: info.port },
      ...(identity.account !== null ? { account: identity.account } : {}),
      ...(identity.clientId ? { clientId: identity.clientId } : {}),
      ...(identity.aliases ? { aliases: identity.aliases } : {}),
    })
    if (!host) {
      this.client.options.log('warn', 'A host added over SSH could not be kept')
      session.close()
      return this.fail('ssh_failed')
    }
    // The login reaches one daemon, so a host kept at this address is it before it reset its key.
    for (const kept of this.client.options.hosts.list()) {
      if (kept.id !== host.id && kept.ssh && sameSshAddress(kept.ssh, address)) {
        await this.client.remove(kept.id)
      }
    }
    const status = this.client.adopt(host, session)
    if (this.done) return
    this.done = true
    this.client.ended(this)
    this.say({ state: 'added', host: status })
  }

  private fail(reason: HostPairingFailure, detail?: string): void {
    if (this.done) return
    this.done = true
    this.aborting.abort()
    this.session?.close()
    this.client.ended(this)
    this.say({ state: 'failed', reason, ...(detail ? { detail } : {}) })
  }

  private say(state: HostPairingState): void {
    this.client.options.pairing(this.pairId, state)
  }
}
