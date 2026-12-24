import { HostSession, IGNORED } from './session'
import {
  WslKeepalive,
  isWslDownloadFailure,
  isWslUnsupportedInstallOutput,
  runWsl,
  startSystemdServiceScript,
  WslForward,
  type WslRun,
  type WslSetupReport,
  wslSetupScript,
  parseWslSetupReport,
} from '../wsl'
import type { HostClient } from '../client'
import {
  type WslStartupMode,
  type HostPairingFailure,
  sameWslDistro,
  type HostPairingState,
} from '@shared/remote/hosts'
import {
  type SshDevice,
  unsupportedSystem,
  lastLines,
  INSTALL_TIMEOUT_MS,
  SETUP_TIMEOUT_MS,
  SSH_LOOPBACK,
  type SshHostInfo,
} from '../ssh'
import { normalizeDeviceName, isDeviceModel, deviceId } from '@shared/remote/device'
import { PRODUCT_NAME } from '@shared/product'
import { compareVersions } from '../../../common/node/versions'
import { WSL_FAILURES, wslRunFailure } from './wsl-managing'
import { publicKeyBytes } from '../devices'
import {
  NOT_RUNNING,
  WELCOME_TIMEOUT_MS,
  CLEANUP_REMOVE_TIMEOUT_MS,
  welcomeIdentity,
  sleep,
} from './shared'
import { dial } from '../dial'
import { startDeviceChannel } from '@shared/remote/device-channel'
import type { Welcome } from '@shared/remote/protocol'
import type { DaemonDelegationMode } from '@shared/account-api'
// Adding a local WSL 2 distribution on Windows: setting up its daemon, then pairing with it.

/**
 * Adds or links a local WSL 2 distribution on Windows: wakes the distribution, probes systemd and
 * installed daemon version, installs/upgrades if needed (with local-download relay fallback),
 * starts the daemon (via systemd or a managed `kettu run`), registers this computer's device
 * key, opens the `WslForward` E2EE channel, and links in-place to any already-paired host sharing
 * the same public key.
 */
export class WslAdding {
  private readonly aborting = new AbortController()
  private session: HostSession | null = null
  private keepalive: WslKeepalive | null = null
  private done = false

  constructor(
    private readonly client: HostClient,
    readonly pairId: number,
  ) {}

  async run(distro: string, startup: WslStartupMode, model: string): Promise<void> {
    const { options } = this.client
    const wanted = options.client.version
    const device: SshDevice = {
      publicKey: Buffer.from(options.key.publicKey).toString('base64'),
      name: normalizeDeviceName(options.name()) ?? PRODUCT_NAME,
      kind: options.client.kind,
      platform: options.client.platform,
      model: isDeviceModel(model) ? model : '',
    }

    this.say({ state: 'wsl', step: 'waking' })
    this.say({ state: 'wsl', step: 'connecting' })
    let setup = await this.setup(distro, device)
    if (!setup) return
    const unsupported = unsupportedSystem(setup.report.system)
    if (unsupported) return this.fail('wsl_unsupported', unsupported)

    const systemd = setup.report.systemd !== false
    const managedRun = !systemd
    const installed = setup.report.version
    const running = setup.report.host?.version ?? null
    const older =
      installed === null ||
      compareVersions(installed, wanted) < 0 ||
      (running !== null && compareVersions(running, wanted) < 0)

    if (older && !(setup.report.service === false && setup.report.host !== null && !managedRun)) {
      this.say(
        installed === null
          ? { state: 'wsl', step: 'installing', version: wanted }
          : { state: 'wsl', step: 'updating', from: running ?? installed, to: wanted },
      )
      let plan: { script: string; checksums?: string }
      try {
        plan = await this.client.installPlan(wanted, this.aborting.signal, {
          noService: managedRun,
        })
      } catch (error) {
        if (this.done) return
        return this.fail('wsl_install', lastLines((error as Error).message))
      }
      let install = await this.wsl(distro, plan.script, INSTALL_TIMEOUT_MS)
      if (!install) return
      if (install.code !== 0 && isWslDownloadFailure(install)) {
        this.client.options.log(
          'info',
          `WSL daemon download failed in ${distro}; retrying via local download and stdin transfer`,
        )
        const relayed = await this.client.relayWslInstall({
          distro,
          version: wanted,
          system: setup.report.system,
          noService: managedRun,
          checksums: plan.checksums,
          signal: this.aborting.signal,
        })
        if (!relayed || this.done) return
        if (relayed.problem) {
          return this.fail(WSL_FAILURES[relayed.problem], lastLines(relayed.stderr))
        }
        if (relayed.code === null) {
          return this.fail('wsl_failed', lastLines(relayed.stderr))
        }
        install = relayed
      }
      if (install.code !== 0) {
        const output = `${install.stdout}\n${install.stderr}`
        return this.fail(
          isWslUnsupportedInstallOutput(output) ? 'wsl_unsupported' : 'wsl_install',
          lastLines(output),
        )
      }
      this.say({ state: 'wsl', step: 'adding' })
      setup = await this.setup(distro, device)
      if (!setup) return
    } else {
      this.say({ state: 'wsl', step: 'adding' })
    }

    // Ensure daemon is running inside WSL (start systemd service or launch a managed `kettu run`).
    if (!setup.report.host) {
      if (systemd) {
        await runWsl(this.client.wsl, distro, startSystemdServiceScript(), {
          timeoutMs: SETUP_TIMEOUT_MS,
          signal: this.aborting.signal,
        })
        if (this.done) return
        for (let attempt = 0; attempt < 4 && !setup.report.host && !this.done; attempt++) {
          if (attempt > 0) await sleep(1_000, this.aborting.signal)
          if (this.done) return
          const next = await this.setup(distro, device)
          if (!next) return
          setup = next
        }
      } else {
        this.keepalive = new WslKeepalive({
          program: this.client.wsl,
          distro,
          managedRun: true,
          onPid: this.client.options.onWslPid,
          now: this.client.options.now,
        })
        this.keepalive.ensure()
        for (let attempt = 0; attempt < 10 && !setup.report.host && !this.done; attempt++) {
          await sleep(1_000, this.aborting.signal)
          if (this.done) return
          const next = await this.setup(distro, device)
          if (!next) return
          setup = next
        }
      }
    }

    const info = setup.report.host
    const hostKey = info ? publicKeyBytes(info.publicKey) : null
    if (!info || !hostKey) {
      if (setup.report.failed === NOT_RUNNING) return this.fail('wsl_not_running')
      return this.fail('wsl_failed', lastLines(`${setup.run.stdout}\n${setup.run.stderr}`))
    }

    this.say({ state: 'wsl', step: 'opening' })
    const forward = new WslForward(this.client.wsl, distro, this.client.options.onWslPid)
    const result = await dial({
      addresses: [{ host: SSH_LOOPBACK, port: info.port }],
      connect: forward.connect,
      start: (transport) =>
        startDeviceChannel({ transport, hostKey, key: options.key, hello: null }),
      hello: this.client.hello(),
      timeoutMs: this.client.wslTimeoutMs,
      signal: this.aborting.signal,
    })
    if (result.kind === 'aborted') return
    if (this.done) {
      if (result.kind === 'open') result.channel.close()
      return
    }
    if (result.kind !== 'open') {
      const problem = forward.problem()
      return this.fail(problem ? WSL_FAILURES[problem] : 'wsl_failed', forward.detail())
    }
    const session = new HostSession(result.channel, result.via, options.log, options.keepalive)
    this.session = session
    session.start(
      {
        welcomed: (welcome) => void this.added(session, distro, startup, managedRun, info, welcome),
        addresses: () => {},
        renamed: () => {},
        hostRenamed: () => {},
        ended: ({ reason }) =>
          reason === 'update_client' || reason === 'update_host'
            ? this.fail(reason)
            : this.fail('wsl_failed', forward.detail()),
      },
      WELCOME_TIMEOUT_MS,
    )
  }

  close(): void {
    if (this.done) return
    this.done = true
    this.aborting.abort()
    if (!this.session?.welcome) {
      this.session?.close()
      this.keepalive?.stop()
      this.keepalive = null
    }
    this.client.ended(this)
  }

  private async setup(
    distro: string,
    device: SshDevice,
  ): Promise<{ run: WslRun; report: WslSetupReport } | null> {
    const run = await this.wsl(distro, wslSetupScript(device), SETUP_TIMEOUT_MS)
    if (!run) return null
    const report = parseWslSetupReport(run.stdout)
    if (!report.system) {
      const detail = lastLines(`${run.stdout}\n${run.stderr}`)
      const problem = wslRunFailure(run)
      if (problem && !problem.ok) this.fail(problem.reason as HostPairingFailure, problem.detail)
      else this.fail('wsl_unsupported', detail)
      return null
    }
    return { run, report }
  }

  private async wsl(distro: string, script: string, timeoutMs: number): Promise<WslRun | null> {
    const run = await runWsl(this.client.wsl, distro, script, {
      timeoutMs,
      signal: this.aborting.signal,
    })
    if (!run || this.done) return null
    if (run.problem) {
      this.fail(WSL_FAILURES[run.problem], lastLines(`${run.stdout}\n${run.stderr}`))
      return null
    }
    if (run.code === null) {
      this.fail('wsl_failed', lastLines(run.stderr))
      return null
    }
    return run
  }

  private async added(
    session: HostSession,
    distro: string,
    startup: WslStartupMode,
    managedRun: boolean,
    info: SshHostInfo,
    welcome: Welcome,
  ): Promise<void> {
    session.handOver(IGNORED)
    let effectiveWelcome = welcome
    const key = publicKeyBytes(info.publicKey)
    const hostId = key ? await deviceId(key) : null
    const existingById = hostId ? this.client.options.hosts.get(hostId) : null
    const previousSameDistro = this.client.options.hosts
      .list()
      .find((kept) => kept.wsl && sameWslDistro(kept.wsl, { distro }))
    const isExisting = Boolean(
      (existingById && !existingById.removed) ||
      (previousSameDistro && !previousSameDistro.removed),
    )
    const linkedExistingPaired = Boolean(existingById && !existingById.removed && !existingById.wsl)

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
        return this.fail('wsl_failed')
      }
    }

    const identity = welcomeIdentity(effectiveWelcome, existingById ?? previousSameDistro ?? null)
    const inheritedSource = existingById ?? previousSameDistro
    const inheritedDisplayName =
      inheritedSource?.displayName && inheritedSource.displayName !== effectiveWelcome.host.name
        ? inheritedSource.displayName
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
      wsl: {
        distro,
        port: info.port,
        startup,
        ...(managedRun ? { managedRun: true } : {}),
      },
      ...(identity.account !== null ? { account: identity.account } : {}),
      ...(identity.clientId ? { clientId: identity.clientId } : {}),
      ...(identity.aliases ? { aliases: identity.aliases } : {}),
    })
    if (!host) {
      this.client.options.log('warn', 'A host added via WSL could not be kept')
      session.close()
      return this.fail('wsl_failed')
    }
    // Replace any stale host entry that targeted this exact WSL distro before a key reset.
    for (const kept of this.client.options.hosts.list()) {
      if (kept.id !== host.id && kept.wsl && sameWslDistro(kept.wsl, { distro })) {
        await this.client.remove(kept.id)
      }
    }
    const adoptedKeepalive = this.keepalive
    this.keepalive = null
    const status = this.client.adopt(host, session, adoptedKeepalive)
    if (this.done) return
    this.done = true
    this.client.ended(this)
    this.say({
      state: 'added',
      host: status,
      ...(linkedExistingPaired ? { updated: true as const } : {}),
    })
  }

  private fail(reason: HostPairingFailure, detail?: string): void {
    if (this.done) return
    this.done = true
    this.aborting.abort()
    this.session?.close()
    this.keepalive?.stop()
    this.keepalive = null
    this.client.ended(this)
    this.say({ state: 'failed', reason, ...(detail ? { detail } : {}) })
  }

  private say(state: HostPairingState): void {
    this.client.options.pairing(this.pairId, state)
  }
}
