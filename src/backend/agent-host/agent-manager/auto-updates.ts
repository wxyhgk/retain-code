// The harnesses Kettu keeps at the version it targets: the moves it makes on its own when a
// target changes.

import os from 'node:os'
import { isExecutableFile } from '../../../common/node/find-command'
import { formatCommand } from '../../../common/node/quote'
import { compareVersions } from '../../../common/node/versions'
import {
  installAdapter,
  listInstalled,
  programFailure,
  removeTree,
  runProgram,
} from '../install/adapter-install'
import { CLI_VERSION_SOURCES } from '../agent-config/agent-details'
import { fetchLatest } from '../install/agent-updates'
import { installArchive, listArchiveInstalls, programPath } from '../install/archive-install'
import { HostError, invalidParams } from '../errors'
import { installsOwn, listedRelease, type TargetRelease } from '../install/harness-versions'
import { t } from '../i18n'
import { QUIT_REASON } from '../system/process-tree'
import { followsRegistry } from '../install/registry'
import { readUvxVersion, uvxFetchArgs, writeUvxVersion } from '../install/uvx-install'
import type { AgentManagerDeps } from './deps'
import type { Harness } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { sameVersion } from './slot'
import { unhashed } from './program'

export class AutoUpdates {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'adaptersDir'
      | 'diagnostics'
      | 'env'
      | 'fetchLatest'
      | 'install'
      | 'installArchive'
      | 'platform'
      | 'runProgram'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'detection' | 'installs' | 'status' | 'updateChecks' | 'versions'
    >,
  ) {}

  /**
   * Notes the move the first detection made from the version that ran last, such as one a new
   * release's bundled version or the kept manifest withdrew, so its page says why it changed.
   */
  noteStartMoves(): void {
    for (const h of this.core.harnesses.values()) {
      const ran = h.ran
      const now = this.parts.versions.ownVersion(h)
      if (!ran || !now || sameVersion(now, ran) || !this.parts.versions.automatic(h)) continue
      if (h.moved && sameVersion(h.moved.from, ran) && sameVersion(h.moved.to, now)) continue
      h.moved = this.parts.versions.movedTo(h, ran, now)
      this.parts.status.emit(this.core.home(h))
    }
  }

  /**
   * Asks npm which CLI the target's SDK runs, for a harness whose SDK pins its CLI, once per
   * target version; a failure is tried again at the next read.
   */
  private async learnTargetCli(h: Harness, signal?: AbortSignal): Promise<void> {
    const { launch } = h.def
    const source = CLI_VERSION_SOURCES[h.def.id]
    const target = this.parts.versions.target(h)
    if (!h.def.cli?.pinsVersion || !source || launch.kind !== 'package') return
    if (target?.kind !== 'package') return
    if (h.targetCli && sameVersion(h.targetCli.version, target.version)) return
    const detection = h.detection
    const npm =
      (detection?.state === 'available' ? detection.adapter?.npm : null) ??
      this.deps.env.nodeProbe().npmPath
    if (!npm) return
    try {
      const found = await (this.deps.fetchLatest ?? fetchLatest)({
        npm,
        env: await this.parts.installs.network.toolEnv(h.def.id),
        platform: this.deps.platform,
        cwd: os.homedir(),
        timeoutMs: this.core.timings.updateViewMs,
        ...(signal ? { signal } : {}),
        package: launch.package,
        range: target.version,
        cli: source,
      })
      h.targetCli = { version: target.version, cli: found.cliVersion }
      if (found.unpackedSize) h.sizes.set(found.adapterVersion, found.unpackedSize)
    } catch (error) {
      const message = (error as Error).message
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: the CLI ${target.version} needs was not found: ${message}`,
      )
    }
  }

  /**
   * Moves each harness Kettu installs to its target from its next start: at once when that version
   * is installed, as the one before it is after a withdrawal, else once its automatic update has
   * installed it. A version that failed to start is tried again only once the target moved on
   * from it. The others show what the manifest says of the user's own program.
   */
  async followTargets(): Promise<void> {
    const { diagnostics, platform } = this.deps
    const following = [...this.core.harnesses.values()].filter((h) => installsOwn(h.def))
    await Promise.all(
      following.map(async (h) => {
        const target = this.parts.versions.target(h)
        if (h.failed && (!target || compareVersions(h.failed.version, target.version) !== 0)) {
          h.failed = null
        }
        const before = this.parts.versions.ownVersion(h)
        const listing = this.parts.versions.registryListing()
        if (before && listing && followsRegistry(h.def)) {
          const listed = listedRelease(h.def, listing, platform, process.arch)
          if ('reason' in listed) {
            diagnostics.log(
              'info',
              `${h.def.name}: the registry's version is not used: ${listed.reason}`,
            )
          }
        }
        if (this.parts.versions.updateChecksOn() || this.parts.updateChecks.updateCheckAll)
          await this.learnTargetCli(h)
        await this.parts.detection.detect(h)
        const after = this.parts.versions.ownVersion(h)
        if (before && after && before !== after && this.parts.versions.automatic(h)) {
          h.moved = this.parts.versions.movedTo(h, before, after)
          this.parts.status.emit(this.core.home(h))
        }
        // An install takes minutes, which a check waiting on this read does not wait for.
        void this.autoUpdate(h)
      }),
    )
    for (const slot of this.core.slots.values()) this.parts.status.emit(slot)
  }

  /**
   * Installs the target beside the install a start runs, in the background, for a harness with a
   * target, automatic updates on and at least one agent; the next start runs it, and running
   * sessions keep theirs. An SDK waits until the user's CLI runs it. A failure leaves the current
   * install as it was, to try again at the next read.
   */
  async autoUpdate(h: Harness): Promise<void> {
    if (this.core.stopped || h.autoRun || !this.parts.versions.automatic(h)) return
    if (!this.core.agentsOf(h).some((slot) => this.core.has(slot.id))) return
    const running = this.parts.versions.ownVersion(h)
    const target = this.parts.versions.target(h)
    if (!running || !target || compareVersions(target.version, running) === 0) return
    if (h.failed && compareVersions(h.failed.version, target.version) === 0) return
    if (this.parts.versions.cliFits(h, target.version) !== true) return
    const { diagnostics } = this.deps
    const note = (message: string): void => {
      if (h.autoNote === message) return
      h.autoNote = message
      diagnostics.log('info', `${h.def.name}: ${message}`)
    }
    // An update is checked against the hash the registry gives, which a first install may lack.
    if (unhashed(target)) {
      note(`${target.version} is not installed by itself: the registry gives no SHA-256 for it`)
      return
    }
    const installing = this.core.agentsOf(h).some((slot) => slot.state === 'installing')
    if (h.task?.state === 'running' || h.installing || h.packageInstall || installing) return
    // Installed but not run, such as one the user's CLI cannot run: installing it again would not.
    if (await this.hasInstall(h, target.version)) return
    const abort = new AbortController()
    h.autoAbort = abort
    const run = (async () => {
      diagnostics.event(h.def.id, 'auto update', `${running} to ${target.version}`)
      try {
        await this.installTarget(h, target, abort.signal, (text) =>
          diagnostics.stderr(h.def.id, text),
        )
        h.moved = this.parts.versions.movedTo(h, running, target.version)
        h.autoNote = null
        await this.parts.detection.detect(h)
      } catch (error) {
        if (abort.signal.aborted) return
        note(`the automatic update to ${target.version} failed: ${(error as Error).message}`)
      }
    })()
    h.autoRun = run
    try {
      await run
    } finally {
      h.autoRun = null
      h.autoAbort = null
      this.parts.status.emit(this.core.home(h))
    }
  }

  /** Stops every harness's automatic update at quit, and gives what the quit waits for. */
  shutdown(): Promise<void>[] {
    return [...this.core.harnesses.values()].map((h) => this.stopAutoUpdate(h, QUIT_REASON))
  }

  /** Stops an automatic update that runs, before something else changes the harness's installs. */
  async stopAutoUpdate(h: Harness, reason?: unknown): Promise<void> {
    h.autoAbort?.abort(reason)
    await h.autoRun
  }

  /** Whether Kettu's own install of `version` is on disk already, such as the one kept before. */
  async hasInstall(h: Harness, version: string): Promise<boolean> {
    const { launch, id } = h.def
    const root = this.deps.adaptersDir
    const versions =
      launch.kind === 'package'
        ? (await listInstalled(root, id, launch.package)).map((install) => install.version)
        : launch.kind === 'uvx'
          ? [h.ran, await readUvxVersion(root, id)]
          : (await listArchiveInstalls(root, id)).map((install) => install.version)
    return versions.some((found) => !!found && compareVersions(found, version) === 0)
  }

  /**
   * Installs a target beside the install a start runs, by the harness's own route: npm for a
   * package, the archive checked by the hash the registry gives, or uv's cache for a uvx package,
   * which is recorded only once uv has fetched it. The caller detects again so a start runs it.
   */
  async installTarget(
    h: Harness,
    target: TargetRelease,
    signal: AbortSignal,
    onOutput: (text: string) => void,
  ): Promise<void> {
    const { platform, diagnostics } = this.deps
    const { launch } = h.def
    const agent = h.def.name
    const harnessId = h.def.id
    const started = Date.now()
    const timeoutMs = this.core.timings.installMs
    switch (target.kind) {
      case 'package': {
        const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
        if (launch.kind !== 'package' || !adapter?.npm) {
          throw new HostError(
            'agent_unavailable',
            t('detect.npmMissing', { agent, hint: t(h.def.install.hint) }),
          )
        }
        diagnostics.event(harnessId, 'update', `${launch.package}@${target.version}`)
        await (this.deps.install ?? installAdapter)({
          root: this.deps.adaptersDir,
          agentId: harnessId,
          package: launch.package,
          version: target.version,
          npm: adapter.npm,
          nodeVersion: adapter.nodeVersion,
          platform,
          env: await this.parts.installs.network.toolEnv(harnessId),
          timeoutMs,
          signal,
          onOutput,
          alongside: true,
          ...(h.def.cli ? { withoutCli: true } : {}),
        })
        break
      }
      case 'archive': {
        const { entry } = target
        diagnostics.event(harnessId, 'update', `${target.version} from ${entry.url}`)
        const installed = await (this.deps.installArchive ?? installArchive)({
          root: this.deps.adaptersDir,
          agentId: harnessId,
          version: target.version,
          url: entry.url,
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
          cmd: entry.cmd,
          ...(entry.args ? { args: entry.args } : {}),
          ...(entry.bare ? { bare: true as const } : {}),
          platform,
          env: await this.parts.installs.network.toolEnv(harnessId),
          fetch: this.parts.installs.network.fetchFor(harnessId),
          timeoutMs,
          signal,
          onOutput,
        })
        // One whose program cannot run goes, and the version before it runs on.
        const program = programPath(installed.dir, installed.cmd, platform)
        if (!(await isExecutableFile(program, platform))) {
          await removeTree(installed.dir)
          throw new Error(t('agent.binaryInstall.incomplete', { agent }))
        }
        // As on a first install, a file the registry gives no hash for keeps the one measured.
        if (!entry.sha256) {
          diagnostics.log(
            'warn',
            `${entry.url} has no SHA-256 in the registry; installed the file with ${installed.sha256}.`,
          )
        }
        break
      }
      case 'uvx': {
        const uvx = h.detection?.state === 'available' ? h.detection.spec?.command : null
        if (!uvx || launch.kind !== 'uvx') throw invalidParams(t('agent.update.none', { agent }))
        const args = uvxFetchArgs(launch.package, target.version, launch.with)
        diagnostics.event(harnessId, 'update', formatCommand({ command: 'uvx', args }, platform))
        const result = await (this.deps.runProgram ?? runProgram)({
          program: uvx,
          args,
          cwd: os.homedir(),
          env: await this.parts.installs.network.toolEnv(harnessId),
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const problem = programFailure('uvx', result, timeoutMs)
        if (problem) throw new Error(problem)
        await writeUvxVersion(this.deps.adaptersDir, harnessId, target.version)
        break
      }
    }
    diagnostics.event(harnessId, 'updated', `${target.version} in ${Date.now() - started} ms`)
  }
}
