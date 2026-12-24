// The updates the user asks for, of an adapter or of a harness's own program, and the ones they
// skip.

import os from 'node:os'
import path from 'node:path'
import type { AgentUpdate } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { isExecutableFile } from '../../../common/node/find-command'
import { formatCommand } from '../../../common/node/quote'
import { compareVersions } from '../../../common/node/versions'
import {
  installAdapter,
  NPM_INSTALL_ARGS,
  OMIT_CLI_ARG,
  programFailure,
  runProgram,
} from '../install/adapter-install'
import {
  selfUpdatePlan,
  type UpdatePlan,
  updatePlan,
  printedFailure,
} from '../install/binary-install'
import { HostError, invalidParams } from '../errors'
import type { TargetRelease } from '../install/harness-versions'
import { t } from '../i18n'
import { installManifestBinary, manifestUpdateCommand } from '../install/manifest-binary-update'
import { uvxFetchArgs } from '../install/uvx-install'
import type { AgentManagerDeps } from './deps'
import type { Harness } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import type { Slot } from './slot'
import { programBroken, isLegacyClaudeLocalPath } from './program'

export class AgentUpdates {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'adaptersDir'
      | 'diagnostics'
      | 'env'
      | 'install'
      | 'installManifestBinary'
      | 'platform'
      | 'runProgram'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'adapters'
      | 'autoUpdates'
      | 'detection'
      | 'installs'
      | 'processes'
      | 'scriptRegions'
      | 'status'
      | 'tasks'
      | 'updateChecks'
      | 'versions'
    >,
  ) {}

  /**
   * Installs the update on offer beside the install that runs now, which keeps running; a start
   * after it runs the new one. Resolves when done or cancelled; a failure leaves the old install
   * as it was.
   */
  async update(agentId: AgentId): Promise<void> {
    const { h } = this.core.slot(agentId)
    const { launch } = h.def
    await this.parts.detection.detectAll()
    if (this.parts.versions.targeted(h)) return this.updateToTarget(h)
    if (launch.kind !== 'package') {
      throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
    const update = this.parts.versions.updateOf(h)
    if (!update) throw invalidParams(t('agent.update.none', { agent: h.def.name }))
    this.parts.adapters.assertNoInstall(h)
    const command = this.packageUpdateCommand(h, update)
    await this.parts.tasks.runTask(
      h,
      'update',
      command,
      (signal, onOutput) => this.installUpdate(h, update, signal, onOutput),
      (message) => t('agent.updateFailed', { agent: h.def.name, message }),
    )
  }

  /**
   * Moves a harness that follows the Registry, with automatic updates off, to its target: installs
   * it beside the install that runs, or takes the one already there, as the version before is
   * after a withdrawal. A start after it runs the target; a failure leaves the current one.
   */
  private async updateToTarget(h: Harness): Promise<void> {
    const agent = h.def.name
    const target = this.parts.versions.target(h)
    if (!target || !this.parts.versions.updateOf(h))
      throw invalidParams(t('agent.update.none', { agent }))
    this.parts.adapters.assertNoInstall(h)
    const chosen = async (): Promise<void> => {
      h.stay = target.version
      h.skipped = null
      await this.parts.detection.detect(h)
    }
    if (await this.parts.autoUpdates.hasInstall(h, target.version)) return chosen()
    await this.parts.tasks.runTask(
      h,
      'update',
      this.targetCommand(h, target),
      async (signal, onOutput) => {
        await this.parts.autoUpdates.installTarget(h, target, signal, onOutput)
        await chosen()
      },
      (message) => t('agent.updateFailed', { agent, message }),
    )
  }

  /** What installing a target runs, as the page shows it. */
  private targetCommand(h: Harness, target: TargetRelease): string {
    switch (target.kind) {
      case 'package':
        return this.packageUpdateCommand(h, { adapterVersion: target.version, cliVersion: null })
      case 'archive':
        return target.entry.url
      case 'uvx': {
        const { launch } = h.def
        if (launch.kind !== 'uvx') return ''
        const args = uvxFetchArgs(launch.package, target.version, launch.with)
        return formatCommand({ command: 'uvx', args }, this.deps.platform)
      }
    }
  }

  private packageUpdateCommand(h: Harness, update: AgentUpdate): string {
    const { launch } = h.def
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    if (launch.kind !== 'package' || !adapter?.npm) return ''
    const [, ...flags] = h.def.cli ? [...NPM_INSTALL_ARGS, OMIT_CLI_ARG] : NPM_INSTALL_ARGS
    return formatCommand(
      {
        command: adapter.npm,
        args: ['install', `${launch.package}@${update.adapterVersion}`, ...flags],
      },
      this.deps.platform,
    )
  }

  /** Installs a vendor package's update beside the running install. */
  private async installUpdate(
    h: Harness,
    update: AgentUpdate,
    signal: AbortSignal,
    onOutput: (text: string) => void,
  ): Promise<void> {
    const { launch } = h.def
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    const npm = adapter?.npm
    if (launch.kind !== 'package' || !adapter || !npm) {
      throw new HostError(
        'agent_unavailable',
        t('detect.npmMissing', { agent: h.def.name, hint: t(h.def.install.hint) }),
      )
    }
    const { platform, diagnostics } = this.deps
    const harnessId = h.def.id
    const version = update.adapterVersion
    const started = Date.now()
    diagnostics.event(harnessId, 'update', `${launch.package}@${version}`)
    const installed = await (this.deps.install ?? installAdapter)({
      root: this.deps.adaptersDir,
      agentId: harnessId,
      package: launch.package,
      version,
      npm,
      nodeVersion: adapter.nodeVersion,
      platform,
      env: await this.parts.installs.network.toolEnv(harnessId),
      timeoutMs: this.core.timings.installMs,
      signal,
      onOutput,
      alongside: true,
      ...(h.def.cli ? { withoutCli: true } : {}),
    })
    diagnostics.event(harnessId, 'updated', `${installed.version} in ${Date.now() - started} ms`)
    await this.parts.detection.detect(h)
    h.skipped = null
    // A fresh install can take another CLI than the check foresaw; what it took is the latest.
    if (this.parts.versions.updateOf(h)) {
      h.latest = { adapterVersion: installed.version, cliVersion: h.installedCli }
    }
  }

  /**
   * Updates the user's own program the way it was installed: its own update command or the
   * install script again, `brew upgrade`, `winget upgrade` or `npm install -g`. For Claude Code the
   * SDK then moves to the version that matches, when one is on offer.
   */
  async updateCli(agentId: AgentId): Promise<void> {
    const { h } = this.core.slot(agentId)
    await this.parts.detection.detectAll()
    const plan = await this.cliUpdatePlan(h)
    if (!plan || (!plan.run && !plan.manifest)) {
      throw invalidParams(
        plan
          ? t('agent.binaryInstall.unavailable', { command: plan.command })
          : t('agent.update.none', { agent: h.def.name }),
      )
    }
    this.parts.adapters.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const timeoutMs = this.core.timings.installMs
    const wasAvailable = h.detection?.state === 'available'
    const reinstall = programBroken(h)
    const versionBefore = this.parts.versions.userProgram(h)?.version ?? null
    const verifyAfterUpdate = (): void => {
      if ((wasAvailable || reinstall) && h.detection?.state !== 'available') {
        throw new Error(
          h.detection?.detail ?? t('agent.binaryInstall.incomplete', { agent: h.def.name }),
        )
      }
    }
    const settleCliUpdate = (): void => {
      const versionAfter = this.parts.versions.userProgram(h)?.version ?? null
      const remaining = this.parts.versions.cliUpdateVersion(h)
      // When the update command succeeds (exit 0) but the detected CLI version did not advance
      // (for example, the CLI's own update channel is already up to date behind a newer dist-tag),
      // skip this offered version so the update banner converges instead of looping endlessly.
      if (
        remaining &&
        versionBefore &&
        versionAfter &&
        compareVersions(versionAfter, versionBefore) <= 0
      ) {
        h.cliSkipped = remaining
        diagnostics.event(
          h.def.id,
          'update unchanged',
          `${versionAfter} (skipping offered ${remaining})`,
        )
        return
      }
      h.cliSkipped = null
    }
    if (plan.manifest) {
      const { spec, targetPath } = plan.manifest
      await this.parts.tasks.runTask(
        h,
        'update',
        plan.command,
        async (signal, onOutput) => {
          if (platform === 'win32') {
            await this.stopRunningForWindowsCliUpdate(h)
            if (signal.aborted) return
          }
          diagnostics.event(h.def.id, 'update', plan.command)
          await (this.deps.installManifestBinary ?? installManifestBinary)({
            name: h.def.name,
            spec,
            targetPath,
            platform,
            env: await this.parts.installs.network.toolEnv(h.def.id),
            timeoutMs,
            signal,
            fetch: this.parts.installs.network.fetchFor(h.def.id),
            onOutput,
          })
          await this.parts.detection.refreshHarnesses([h], true)
          verifyAfterUpdate()
          settleCliUpdate()
        },
        (message) => t('agent.updateFailed', { agent: h.def.name, message }),
        h.cliMethod,
      )
      return
    }
    const run = plan.run!
    await this.parts.tasks.runTask(
      h,
      'update',
      plan.command,
      async (signal, onOutput) => {
        if (platform === 'win32') {
          await this.stopRunningForWindowsCliUpdate(h)
          if (signal.aborted) return
        }
        diagnostics.event(h.def.id, 'update', plan.command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: run.program,
          args: run.args,
          cwd: os.homedir(),
          env: { ...(await this.parts.installs.network.toolEnv(h.def.id)), ...run.env },
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const name = path.basename(run.program).replace(/\.(?:cmd|exe)$/i, '')
        const failure =
          programFailure(name, result, timeoutMs) ?? printedFailure(plan, result.output.toString())
        if (failure) throw new Error(failure)
        await this.parts.detection.refreshHarnesses([h], true)
        verifyAfterUpdate()
        settleCliUpdate()
        const update = this.parts.versions.updateOf(h)
        if (update && h.def.cli && !this.core.stopped && !this.parts.versions.targeted(h)) {
          await this.installUpdate(h, update, signal, onOutput)
        }
      },
      (message) => t('agent.updateFailed', { agent: h.def.name, message }),
      h.cliMethod,
    )
    // An SDK target that waited for a newer CLI may run on this one.
    if (this.parts.versions.targeted(h)) void this.parts.autoUpdates.autoUpdate(h)
  }

  /**
   * Windows locks running `.exe` images and loaded DLLs, so updating a CLI in place (especially
   * via `npm install -g`, which deletes unlocked sibling binaries and silently drops locked
   * optional platform packages) while Kettu holds its process open corrupts the install. Release
   * idle/prepared sessions and stop any running processes for `h` first; refuse while active
   * sessions still hold the process.
   */
  private async stopRunningForWindowsCliUpdate(h: Harness): Promise<void> {
    const agents = this.core.agentsOf(h)
    const hasRunning = agents.some((slot) =>
      Boolean(slot.launched || slot.starting || this.parts.processes.givenUpRuns(slot)),
    )
    if (!hasRunning) return
    const busyCountOf = (slot: Slot): number =>
      (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id)
    if (agents.some((slot) => busyCountOf(slot) > 0)) {
      throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
    }
    for (const slot of agents) {
      if (this.core.hooks.liveSessions(slot.id) > 0) {
        await this.core.hooks.accountChanged(slot.id)
      }
      if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
        await this.core.hooks.dropPrepared(slot.id)
      }
    }
    if (this.parts.adapters.liveSessionsOf(h) > 0) {
      throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
    }
    await this.parts.autoUpdates.stopAutoUpdate(h)
    await Promise.all(agents.map((slot) => this.parts.processes.stopProcess(slot)))
    if (agents.some((slot) => this.parts.processes.givenUpRuns(slot))) {
      throw new HostError('busy', t('agent.stillRunning', { agent: h.def.name }))
    }
  }

  /** The update the user's program takes, the way it was installed; null when that is unknown. */
  async cliUpdatePlan(h: Harness): Promise<UpdatePlan | null> {
    // Custom launchers/wrappers and store/desktop-app-bundled CLIs must never run CLI self-updates.
    // The updater of a program another manager installed would put a second copy beside it.
    if (h.detection?.cliCustomLauncher || h.cliExternallyManaged || h.cliOtherManager) return null
    const mine = this.parts.versions.userProgram(h)
    const reinstall = programBroken(h)
    // Without a version there is none to keep to a range the harness needs.
    if (!mine || (reinstall && this.parts.versions.ownRange(h))) return null
    const installs = { ...h.def.installs }
    installs.npm ??= this.parts.detection.programPackage(h) ?? undefined
    const channel = await this.parts.updateChecks.readClaudeUpdateChannel(h)
    h.cliChannel = channel ?? null
    if (channel && channel !== 'latest' && installs.npm === h.def.installs?.npm) {
      installs.npmTag = channel
    }
    const platform = this.deps.platform
    const method = h.cliMethod
    if (
      h.cliLatest !== null &&
      mine.version &&
      h.detection?.cli?.problem?.kind !== 'too-old' &&
      compareVersions(h.cliLatest, mine.version) <= 0
    ) {
      return null
    }
    const targetVersion = this.parts.versions.cliUpdateVersion(h)
    // Pin only a remotely confirmed target version strictly newer than the installed binary so
    // native self-updates never downgrade or pin a too-old minimum floor.
    const pinnedVersion =
      targetVersion &&
      h.cliLatest !== null &&
      targetVersion === h.cliLatest &&
      (!mine.version || compareVersions(targetVersion, mine.version) > 0)
        ? targetVersion
        : null
    if (method) {
      const global = h.cliGlobal
      // A copy npm installed outside a global prefix, such as into a project, is not what
      // `npm install -g` updates. Claude Code's legacy `~/.claude/local` wrapper updates itself
      // via `claude update`.
      if (method === 'npm' && !global?.dir) {
        if (
          h.def.id === 'claude-code' &&
          platform !== 'win32' &&
          isLegacyClaudeLocalPath(mine.path, os.homedir(), platform)
        ) {
          return selfUpdatePlan(installs, mine.path, platform, false)
        }
        return null
      }
      // pnpm's own store alone does not say which global dir runs it.
      if (method === 'pnpm' && !global?.dir) return null
      // Within a range, or for a native CLI with version-pinned self-update, pass the exact target
      // version so execution aligns with detection.
      const version = this.parts.versions.ownRange(h)
        ? targetVersion
        : method === 'script' && installs.selfUpdateVersion
          ? pinnedVersion
          : null
      const env = this.deps.env.agentEnv()
      const scripted =
        method === 'script'
          ? await this.parts.scriptRegions.installsFor(installs, mine.path, {
              platform,
              env,
              home: os.homedir(),
              fetch: this.parts.installs.network.fetchFor(h.def.id),
            })
          : installs
      const plan = await updatePlan(scripted, method, {
        platform,
        env,
        reinstall,
        npm: this.deps.env.nodeProbe().npmPath,
        isExecutable: (file) => isExecutableFile(file, platform),
        program: mine.path,
        npmPrefix: method === 'npm' ? (global?.dir ?? null) : null,
        globalDir: method === 'npm' ? null : (global?.dir ?? null),
        brewCask: method === 'brew' ? h.cliBrewCask : null,
        ...(version ? { version } : {}),
      })
      if (plan) return plan
    }
    if (reinstall) return null
    if (method === null) {
      // Standalone CLIs (like `agy`, `codex`, `claude`, `pi`) that live outside a package manager
      // store can self-update in place from custom paths.
      const selfPlan = selfUpdatePlan(installs, mine.path, platform, true, pinnedVersion)
      if (selfPlan) return selfPlan
    }
    const manifestSpec = installs.manifestUpdate
    if (manifestSpec && (method === null || method === 'script')) {
      const selfPlan = selfUpdatePlan(installs, mine.path, platform, method === null, pinnedVersion)
      if (selfPlan) return selfPlan
      const manifestUrl = manifestSpec.urls(platform, process.arch)[0]
      if (manifestUrl) {
        return {
          command: manifestUpdateCommand(manifestUrl, mine.path),
          run: null,
          manifest: { spec: manifestSpec, targetPath: mine.path },
        }
      }
    }
    return null
  }

  /**
   * Skips the harness's current update in the sidebar's notice, until a newer adapter or CLI is
   * found. Installing an update clears the skip.
   */
  async skipUpdate(agentId: AgentId): Promise<void> {
    const { h } = this.core.slot(agentId)
    const update = this.parts.versions.updateOf(h)
    const cli = this.parts.versions.cliUpdateVersion(h)
    // The update can be gone by the time the click arrives, as when it installed meanwhile.
    if (!update && !cli) return
    if (update) h.skipped = update
    if (cli) h.cliSkipped = cli
    this.parts.status.emit(this.core.home(h))
  }

  /** Offers the harness's skipped update again, as Undo in the sidebar's list does. */
  async unskipUpdate(agentId: AgentId): Promise<void> {
    const { h } = this.core.slot(agentId)
    if (!h.skipped && !h.cliSkipped) return
    h.skipped = null
    h.cliSkipped = null
    this.parts.status.emit(this.core.home(h))
  }
}
