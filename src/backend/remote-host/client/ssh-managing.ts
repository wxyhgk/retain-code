// The actions of the page of a host added over SSH.

import {
  type KnownHost,
  sameSshAddress,
  type SshAddress,
  type SshManageAction,
  type SshManageFailure,
  type SshManageResult,
  type SshRoute,
} from '@shared/remote/hosts'
import { compareVersions } from '../../../common/node/versions'
import type { HostClient } from '../client'
import {
  INSTALL_TIMEOUT_MS,
  isRemoteDownloadFailure,
  lastLines,
  parseUninstallReport,
  runSsh,
  SETUP_TIMEOUT_MS,
  type SshRun,
  type SshSetupReport,
  uninstallRun,
  unsupportedSystem,
} from '../ssh'
import { NOT_RUNNING, SSH_FAILURES } from './shared'

export const failure = (reason: SshManageFailure, detail?: string): SshManageResult => ({
  ok: false,
  reason,
  ...(detail ? { detail } : {}),
})

/** What an action ends with once the client stopped under it. */
const STOPPED = failure('ssh_failed')

/** Why a script's run failed for ssh itself, or null when ssh got through. */
function sshFailure(run: SshRun): SshManageResult | null {
  if (run.problem) return failure(SSH_FAILURES[run.problem], lastLines(run.stderr))
  if (run.code === 255 || run.code === null) return failure('ssh_failed', lastLines(run.stderr))
  return null
}

/**
 * What the page of a host added over SSH does to it there: updating it to this computer's version
 * as adding does, moving it to another address of the same machine, uninstalling it, and trying
 * it now. Where the daemon there says its key, it must be the host's, so another machine at the
 * address is never changed.
 */
export class SshManaging {
  constructor(
    private readonly client: HostClient,
    private readonly host: KnownHost,
    private readonly route: SshRoute,
    private readonly signal: AbortSignal,
  ) {}

  run(action: SshManageAction): Promise<SshManageResult> {
    switch (action.kind) {
      case 'update':
        return this.update()
      case 'address':
        return this.move(action.address)
      case 'uninstall':
        return this.uninstall(action.data)
      case 'reconnect':
        return this.client.reconnect(this.host.id).then(() => ({ ok: true }))
    }
  }

  private async update(): Promise<SshManageResult> {
    const wanted = this.client.options.client.version
    const setup = await this.setup(this.route)
    if ('failed' in setup) return setup.failed
    const { report } = setup
    const unsupported = unsupportedSystem(report.system)
    if (unsupported) return failure('ssh_unsupported', unsupported)
    if (report.host && report.host.publicKey !== this.host.publicKey) return failure('other_host')
    const installed = report.version
    const running = report.host?.version ?? null
    const needsInstall =
      installed === null ||
      compareVersions(installed, wanted) < 0 ||
      (running !== null && compareVersions(running, wanted) < 0)
    if (needsInstall) {
      // Aligned with DaemonUpdater: a foreground daemon without a service cannot be restarted over SSH.
      if (report.service === false) return failure('update_foreground')
      let plan: { script: string; checksums?: string }
      try {
        plan = await this.client.installPlan(wanted, this.signal)
      } catch (error) {
        return this.signal.aborted
          ? STOPPED
          : failure('ssh_install', lastLines((error as Error).message))
      }
      let install = await runSsh(this.client.ssh, this.route, plan.script, {
        timeoutMs: INSTALL_TIMEOUT_MS,
        signal: this.signal,
      })
      if (!install) return STOPPED
      const failed = sshFailure(install)
      if (failed) return failed
      if (install.code !== 0 && isRemoteDownloadFailure(install)) {
        this.client.options.log(
          'info',
          `Remote daemon download failed on ${this.route.target}; retrying via local download and SSH pipe transfer`,
        )
        const relayed = await this.client.relayInstall({
          address: this.route,
          version: wanted,
          system: report.system,
          checksums: plan.checksums,
          signal: this.signal,
        })
        if (!relayed) return STOPPED
        const relayFailed = sshFailure(relayed)
        if (relayFailed) return relayFailed
        install = relayed
      }
      if (install.code !== 0) {
        return failure('ssh_install', lastLines(`${install.stdout}\n${install.stderr}`))
      }
    }
    // The install restarted the daemon, whose session ends; a try failing meanwhile waits no more.
    void this.client.reconnect(this.host.id)
    return { ok: true }
  }

  private async move(address: SshAddress): Promise<SshManageResult> {
    if (sameSshAddress(address, this.route) && address.identityFile === this.route.identityFile) {
      return { ok: true }
    }
    const setup = await this.setup(address)
    if ('failed' in setup) return setup.failed
    const { report, run } = setup
    const info = report.host
    if (!info) {
      // No Kettu at all there, so not this host's daemon.
      if (report.version === null) return failure('other_host')
      if (report.failed === NOT_RUNNING) return failure('ssh_not_running')
      return failure('ssh_failed', lastLines(run.stderr))
    }
    if (info.publicKey !== this.host.publicKey) return failure('other_host')
    const { hosts, changed } = this.client.options
    if (!hosts.update(this.host.id, { ssh: { ...address, port: info.port } })) {
      return failure('unknown_host')
    }
    changed()
    // A session open on the old address reaches the same daemon and stays.
    void this.client.reconnect(this.host.id)
    return { ok: true }
  }

  private async uninstall(data: boolean): Promise<SshManageResult> {
    // An open session proves the daemon at the address has the host's key.
    if (!this.client.online(this.host.id)) {
      const setup = await this.setup(this.route)
      if ('failed' in setup) return setup.failed
      const info = setup.report.host
      if (info && info.publicKey !== this.host.publicKey) return failure('other_host')
    }
    const run = await runSsh(this.client.ssh, this.route, uninstallRun(data), {
      timeoutMs: SETUP_TIMEOUT_MS,
      signal: this.signal,
    })
    if (!run) return STOPPED
    const failed = sshFailure(run)
    if (failed) return failed
    const report = parseUninstallReport(run.stdout)
    if (run.code === 0 && report.done) {
      await this.client.remove(this.host.id)
      return { ok: true }
    }
    if (report.foreign) return failure('uninstall_foreign', report.foreign)
    if (report.running) return failure('uninstall_running')
    return failure('uninstall_failed', lastLines(`${run.stdout}\n${run.stderr}`))
  }

  /** The setup script's run at `address` without recording a device, once ssh got through. */
  private async setup(
    address: SshAddress,
  ): Promise<{ failed: SshManageResult } | { run: SshRun; report: SshSetupReport }> {
    const setup = await this.client.sshSetup(address, null, this.signal)
    if (!setup) return { failed: STOPPED }
    const failed = sshFailure(setup.run)
    if (failed) return { failed }
    // No POSIX shell answered, as on Windows.
    if (!setup.report.system) return { failed: failure('ssh_unsupported') }
    return setup
  }
}
