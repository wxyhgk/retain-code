// The adapters Kettu installs into its data folder for the harnesses that need one, and the old
// versions it cleans up.

import { installAdapter, removeStaleInstalls } from '../install/adapter-install'
import { listArchiveInstalls, removeStaleArchives } from '../install/archive-install'
import type { LaunchSpec } from '../catalog'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { AgentManagerDeps } from './deps'
import { type Harness, InstallCancelled } from './slot'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

export class AdapterInstalls {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'adaptersDir' | 'diagnostics' | 'install' | 'platform'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'detection' | 'installs' | 'launch' | 'processes' | 'status'
    >,
  ) {}

  /**
   * Installs the pinned adapter, or the version asked for, and returns how to run the install a
   * start now picks. When the pinned one fails and an older version is installed, returns that one
   * instead and says so in the status. Another agent of the harness that starts meanwhile waits
   * for this install rather than run its own.
   */
  async installPackage(
    slot: Slot,
    request: { version?: string; alongside?: boolean; fallback?: boolean } = {},
  ): Promise<LaunchSpec> {
    const { h } = slot
    if (h.packageInstall && request.version === undefined) {
      await h.packageInstall.catch(() => {})
      const spec = h.detection?.state === 'available' ? h.detection.spec : null
      if (spec) return spec
    }
    const run = this.installPackageNow(slot, request)
    h.packageInstall = run
    try {
      return await run
    } finally {
      if (h.packageInstall === run) h.packageInstall = null
    }
  }

  private async installPackageNow(
    slot: Slot,
    request: { version?: string; alongside?: boolean; fallback?: boolean },
  ): Promise<LaunchSpec> {
    const { h } = slot
    if (this.core.stopped) {
      throw new InstallCancelled(t('agent.notInstalledStopping', { agent: h.def.name }))
    }
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    if (!detection || detection.state !== 'available' || !adapter) {
      throw new Error(t('agent.noAdapter', { agent: h.def.name }))
    }
    const { diagnostics, platform } = this.deps
    const harnessId = h.def.id
    const version = request.version ?? adapter.version
    // The SDK never brings the CLI of its own: only the user's runs.
    const withoutCli = !!h.def.cli
    slot.state = 'installing'
    slot.detail = null
    slot.progress.clear()
    this.parts.status.emit(slot)
    const abort = new AbortController()
    h.installAbort = abort
    const started = Date.now()
    diagnostics.event(slot.id, 'install', `${adapter.package}@${version}`)
    try {
      if (!adapter.npm) throw new Error(t('agent.noNpm'))
      await (this.deps.install ?? installAdapter)({
        root: this.deps.adaptersDir,
        agentId: harnessId,
        package: adapter.package,
        version,
        npm: adapter.npm,
        nodeVersion: adapter.nodeVersion,
        platform,
        env: await this.parts.installs.network.toolEnv(harnessId),
        timeoutMs: this.core.timings.installMs,
        signal: abort.signal,
        onOutput: (text) => this.parts.launch.onProgress(slot, text),
        ...(request.alongside ? { alongside: true } : {}),
        ...(withoutCli ? { withoutCli: true } : {}),
      })
      diagnostics.event(slot.id, 'installed', `${version} in ${Date.now() - started} ms`)
      h.adapterNote = null
      await this.parts.detection.detect(h)
      const detected = h.detection?.state === 'available' ? h.detection : null
      const spec = detected?.spec ?? null
      // The SDK just installed may need a newer CLI than the user's, which detection now says.
      if (!spec) {
        throw new Error(
          h.detection?.state === 'available'
            ? t('agent.incompleteInstall', { name: `${adapter.package} ${version}` })
            : h.detection?.detail,
        )
      }
      return spec
    } catch (error) {
      const message = (error as Error).message
      diagnostics.event(slot.id, 'install failed', message)
      const text = withoutCli
        ? t('agent.sdkInstallFailed', { agent: h.def.name, command: h.def.cli?.command, message })
        : t('agent.installFailed', { agent: h.def.name, message })
      if (abort.signal.aborted) throw new InstallCancelled(text, { cause: error })
      if (adapter.fallback && request.fallback !== false) {
        h.adapterNote = t('agent.runningFallback', {
          fallback: adapter.fallback.version,
          version,
          message,
        })
        return adapter.fallback.spec
      }
      throw new Error(text, { cause: error })
    } finally {
      h.installAbort = null
    }
  }

  /**
   * Once the install a start picks runs, the installs before it go, but the latest of another
   * version, which a failed start falls back to. One installed after it, such as an update that
   * finished meanwhile, stays. While a process its stop gave up still runs, possibly from an older
   * install, nothing goes until the last one exits.
   */
  cleanUpVersions(slot: Slot): void {
    const { h } = slot
    const detection = h.detection
    const { launch } = h.def
    if (detection?.state !== 'available') return
    if (detection.release?.dir) {
      this.cleanUpArchives(slot, detection.release.dir)
      return
    }
    if (launch.kind !== 'package') return
    const current = detection.adapter?.current
    if (!current || !detection.spec || slot.launchSpec !== detection.spec) return
    if (h.cleanedDir === current.dir) return
    if (this.core.agentsOf(h).some((agent) => this.parts.processes.givenUpRuns(agent))) return
    h.cleanedDir = current.dir
    const harnessId = h.def.id
    removeStaleInstalls(this.deps.adaptersDir, harnessId, launch.package, current).then(
      (removed) => {
        if (removed.length > 0) {
          this.deps.diagnostics.event(slot.id, 'removed', removed.join(', '))
        }
      },
      (error: unknown) =>
        this.deps.diagnostics.log(
          'warn',
          `${h.def.name}: could not remove older versions: ${(error as Error).message}`,
        ),
    )
  }

  /**
   * Once the archive install a start picks runs, the installs before it go, but the latest of
   * another version. A native program may still read files of its folder while it runs, so they
   * stay while another agent of the harness runs another program, and are removed at a later start.
   */
  private cleanUpArchives(slot: Slot, dir: string): void {
    const { h } = slot
    const detection = h.detection
    if (detection?.state !== 'available' || !detection.spec) return
    if (slot.launchSpec !== detection.spec || h.cleanedDir === dir) return
    const command = detection.spec.command
    const others = this.core
      .agentsOf(h)
      .some((agent) => agent.launched && agent.launchSpec?.command !== command)
    if (others || this.core.agentsOf(h).some((agent) => this.parts.processes.givenUpRuns(agent)))
      return
    h.cleanedDir = dir
    void (async () => {
      const keep = (await listArchiveInstalls(this.deps.adaptersDir, h.def.id)).find(
        (install) => install.dir === dir,
      )
      if (!keep) return
      const removed = await removeStaleArchives(this.deps.adaptersDir, h.def.id, keep)
      if (removed.length > 0) this.deps.diagnostics.event(slot.id, 'removed', removed.join(', '))
    })().catch((error: unknown) =>
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: could not remove older versions: ${(error as Error).message}`,
      ),
    )
  }

  /** Refuses a second install or update while one runs. */
  assertNoInstall(h: Harness): void {
    const installing = this.core.agentsOf(h).some((slot) => slot.state === 'installing')
    if (h.task?.state === 'running' || h.installing || installing) {
      throw new HostError('busy', t('agent.busyTask', { agent: h.def.name }))
    }
  }

  /** The sessions open with any of the harness's agents. */
  liveSessionsOf(h: Harness): number {
    return this.core
      .agentsOf(h)
      .reduce((sum, slot) => sum + this.core.hooks.liveSessions(slot.id), 0)
  }
}
