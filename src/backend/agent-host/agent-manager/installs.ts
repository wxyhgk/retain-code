// Installing and uninstalling a harness's program for the user: npm, uvx, archives and the
// reinstall of a broken adapter.

import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentInstallMethod, InstallOffer } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { type Env, findCommand, isExecutableFile } from '../../../common/node/find-command'
import { formatCommand } from '../../../common/node/quote'
import { compareVersions } from '../../../common/node/versions'
import { programFailure, removeInstall, runNpm, runProgram } from '../install/adapter-install'
import { installArchive } from '../install/archive-install'
import { installedFolder, type InstallPlan, uninstallPlan } from '../install/binary-install'
import { isDesktopAppBinary } from '../install/desktop-app-binary'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import {
  installOffer,
  type NpmConfig,
  npmConfigKeys,
  parseNpmConfig,
} from '../install/install-offer'
import { installManifestBinary, manifestUpdateCommand } from '../install/manifest-binary-update'
import { uvxFetchArgs, writeUvxVersion } from '../install/uvx-install'
import type { AgentManagerDeps } from './deps'
import { type Harness, InstallCancelled } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { HostNetwork } from '../network'
import { ProgramKeeper } from '../plugin-runtime/program-keeper'

export class AgentInstalls {
  /** npm's configuration for the install window, by the keys asked, until the next redetect. */
  private readonly npmConfigs = new Map<string, Promise<NpmConfig | null>>()

  /** The way out to the internet, also for the programs that install and update agents. */
  readonly network: HostNetwork

  /** What the agents of plugins started, each to end with its agent as a plugin's programs do. */
  readonly pluginTrees: ProgramKeeper | null

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'adaptersDir'
      | 'diagnostics'
      | 'env'
      | 'installArchive'
      | 'installManifestBinary'
      | 'network'
      | 'trees'
      | 'isDesktopApp'
      | 'platform'
      | 'runProgram'
      | 'settings'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'adapters' | 'autoUpdates' | 'detection' | 'processes' | 'status' | 'tasks' | 'versions'
    >,
  ) {
    this.pluginTrees = deps.trees
      ? new ProgramKeeper({
          platform: deps.platform,
          control: deps.trees.control,
          log: (level, message) => deps.diagnostics.log(level, message),
        })
      : null
    this.network = deps.network ?? new HostNetwork({ env: deps.env, platform: deps.platform })
  }

  /**
   * Removes what Kettu installed for the harness, and asks the harness's own installer to remove
   * the user's program when asked. Agents and their sessions are handled by the settings change
   * that follows; external configuration and user-installed programs are never deleted here.
   */
  async uninstall(
    agentId: AgentId,
    removeProgram = false,
  ): Promise<{ command: string | null; error: string | null }> {
    const { h } = this.core.slot(agentId)
    await this.parts.detection.detectAll()
    if (h.task?.state === 'running') {
      throw invalidParams(t('agent.uninstall.busy', { agent: h.def.name }))
    }
    const program = removeProgram ? this.programUninstall(h) : null
    await this.parts.autoUpdates.stopAutoUpdate(h)
    for (const slot of this.core.agentsOf(h)) await this.parts.processes.stopProcess(slot)
    await rm(path.join(this.deps.adaptersDir, h.def.id), { recursive: true, force: true })
    // What the stopped processes reported belongs to the install that is gone.
    for (const slot of this.core.agentsOf(h)) {
      slot.init = null
      slot.initRecord = null
    }
    this.deps.diagnostics.event(h.def.id, 'uninstall', 'removed what Kettu installed')
    h.latest = null
    h.skipped = null
    h.cliSkipped = null
    h.task = null
    h.detection = null
    h.installedCli = null
    h.ran = null
    h.stay = null
    h.failed = null
    h.moved = null
    if (!program) return { command: null, error: null }
    await this.deps.env.ready()
    const { platform } = this.deps
    const env = this.deps.env.agentEnv()
    const found = program.lookUp
      ? await findCommand(program.program, {
          platform,
          env,
          isExecutable: (file) => isExecutableFile(file, platform),
        })
      : null
    const run = await runProgram({
      program: found ?? program.program,
      args: program.args,
      cwd: os.homedir(),
      env,
      platform,
      timeoutMs: this.core.timings.installMs,
    })
    return {
      command: program.command,
      error: programFailure(program.command, run, this.core.timings.installMs),
    }
  }

  /** How to remove the user's own program, when its install route has a safe opposite. */
  programUninstall(
    h: Harness,
  ): { command: string; program: string; args: string[]; lookUp?: boolean } | null {
    const { installs } = h.def
    if (h.def.launch.kind === 'uvx') {
      const args = ['cache', 'clean', h.def.launch.package]
      return {
        command: formatCommand({ command: 'uv', args }, this.deps.platform),
        program: 'uv',
        args,
      }
    }
    const method = h.cliMethod
    const global = h.cliGlobal
    const npmPackage = this.parts.detection.programPackage(h)
    if (global && npmPackage && global.manager === method) {
      const plan = uninstallPlan(global.manager, npmPackage, global.dir, this.deps.platform)
      const npm = this.deps.env.nodeProbe().npmPath
      if (!plan || (plan.tool === 'npm' && !npm)) return null
      // pnpm, bun and yarn are looked up when it runs, since `pnpm.cmd` does not start by name.
      const program = plan.tool === 'npm' ? npm! : plan.tool
      return { command: plan.command, program, args: plan.args, lookUp: plan.tool !== 'npm' }
    }
    if (!installs) return null
    if (method === 'brew') {
      const caskName = h.cliBrewCask ?? installs.brewCask
      const name = caskName ?? installs.brew
      if (!name) return null
      const args = caskName ? ['uninstall', '--cask', name] : ['uninstall', name]
      return {
        command: formatCommand({ command: 'brew', args }, this.deps.platform),
        program: 'brew',
        args,
      }
    }
    if (method === 'winget' && installs.winget) {
      const args = ['uninstall', installs.winget]
      return {
        command: formatCommand({ command: 'winget', args }, this.deps.platform),
        program: 'winget',
        args,
      }
    }
    return null
  }

  /**
   * Deletes the installed adapter and installs it again, while no session uses any of the
   * harness's agents. The harness is claimed before the first await, so a start that comes
   * meanwhile waits for the result.
   */
  async reinstall(agentId: AgentId): Promise<void> {
    const { h } = this.core.slot(agentId)
    const home = this.core.home(h)
    const agents = this.core.agentsOf(h)
    const { launch } = h.def
    if (launch.kind !== 'package') {
      throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
    if (h.installing || agents.some((slot) => slot.starting)) {
      throw new HostError('busy', t('agent.busyInstalling', { agent: h.def.name }))
    }
    if (h.task?.state === 'running') {
      throw new HostError('busy', t('agent.busyTask', { agent: h.def.name }))
    }
    if (this.parts.adapters.liveSessionsOf(h) > 0) {
      throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
    }
    const stillRunning = (): HostError =>
      new HostError('busy', t('agent.stillRunning', { agent: h.def.name }))
    const givenUp = (): boolean => agents.some((slot) => this.parts.processes.givenUpRuns(slot))
    if (givenUp()) throw stillRunning()
    const run = (async () => {
      await this.parts.detection.detectAll()
      await this.parts.autoUpdates.stopAutoUpdate(h)
      await Promise.all(agents.map((slot) => this.parts.processes.stopProcess(slot)))
      // A process its stop gave up may still run from the install, which must not go under it.
      if (givenUp()) throw stillRunning()
      // The install a start runs goes, and the same version comes back.
      const detected = h.detection?.state === 'available' ? h.detection.adapter : null
      const removed = detected?.current ?? null
      if (removed) await removeInstall(removed.dir)
      h.cleanedDir = null
      for (const slot of agents) {
        slot.failures = []
        slot.state = 'available'
        slot.detail = null
      }
      await this.parts.detection.detect(h)
      if (h.detection?.state !== 'available') {
        throw new HostError(
          'agent_unavailable',
          h.detection?.detail ?? t('agent.cannotInstall', { agent: h.def.name }),
        )
      }
      try {
        await this.parts.adapters.installPackage(home, {
          version: removed?.version ?? detected?.version,
          alongside: true,
        })
        home.state = 'available'
      } catch (error) {
        if (error instanceof InstallCancelled) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          return
        }
        home.state = 'failed'
        home.detail = (error as Error).message
        throw new HostError('agent_unavailable', home.detail, { agentId, state: 'failed' })
      } finally {
        this.parts.status.emit(home)
      }
    })()
    h.installing = run
    try {
      await run
    } finally {
      h.installing = null
    }
  }

  /**
   * Installs a harness that is missing: the user's own program by one of its routes, or a package
   * harness's pinned adapter now, without starting it. A package harness's vendor route, when one
   * is picked, installs the user's own program, which then runs in place of Kettu's. Resolves when
   * done or cancelled.
   */
  async install(agentId: AgentId, method?: AgentInstallMethod['id']): Promise<void> {
    const { h } = this.core.slot(agentId)
    await this.parts.detection.detectAll()
    // The user's program an SDK runs is installed first; one found too old is updated instead.
    const cliMissing = h.detection?.state === 'not-installed' && !h.detection.cli
    if (h.def.cli && h.def.launch.kind === 'package' && cliMissing) {
      return this.installProgram(h, method)
    }
    switch (h.def.launch.kind) {
      case 'package':
        return method && h.def.installs && !h.def.cli
          ? this.installProgram(h, method)
          : this.installNow(h)
      case 'binary':
        return this.installProgram(h, method)
      case 'uvx':
        return this.installUvx(h)
      case 'node-script':
        throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
  }

  /**
   * What each way of installing the harness brings, for the install window: Kettu's own copy of
   * its npm or uvx package first, then its vendor's routes and the Registry's archive.
   */
  async installOffer(agentId: AgentId): Promise<InstallOffer> {
    const { h } = this.core.slot(agentId)
    await this.parts.detection.detectAll()
    const { def } = h
    const { launch } = def
    const { platform } = this.deps
    const node = this.deps.env.nodeProbe()
    const env = this.deps.env.agentEnv()
    // Claude Code's SDK installs on its first start, beside the user's own `claude`.
    const ownPackage = (launch.kind === 'package' && !def.cli) || launch.kind === 'uvx'
    const version = ownPackage ? (this.parts.versions.versionChoice(h)?.wanted ?? null) : null
    const copy = version ? { version, bytes: h.sizes.get(version) ?? null } : null
    const npmRoute = h.installPlans.some((plan) => plan.id === 'npm')
    const packages = [
      ...(copy && launch.kind === 'package' ? [launch.package] : []),
      ...(npmRoute && def.installs?.npm ? [def.installs.npm] : []),
    ]
    const [npm, uvx] = await Promise.all([
      packages.length > 0 ? this.npmConfig(h, node.npmPath, npmConfigKeys(packages), env) : null,
      launch.kind === 'uvx'
        ? findCommand('uvx', {
            platform,
            env,
            isExecutable: (file) => isExecutableFile(file, platform),
          })
        : null,
    ])
    let uvVersion: string | null = null
    if (uvx && def.requiresUv) {
      const asked = await this.parts.detection.askVersion(uvx, env)
      if ('version' in asked) uvVersion = asked.version
    }
    return installOffer({
      def,
      platform,
      home: os.homedir(),
      root: this.deps.adaptersDir,
      plans: h.installPlans,
      copy,
      node,
      uv: { found: !!uvx, version: uvVersion },
      npm,
    })
  }

  /** Forgets npm's configuration, which a redetect may have changed. */
  forgetNpmConfigs(): void {
    this.npmConfigs.clear()
  }

  /** `npm config get` of these keys, asked once until the next redetect; null when npm fails. */
  private npmConfig(
    h: Harness,
    npm: string | null,
    keys: string[],
    env: Env,
  ): Promise<NpmConfig | null> {
    if (!npm) return Promise.resolve(null)
    const key = `${h.def.id} ${keys.join(' ')}`
    const known = this.npmConfigs.get(key)
    if (known) return known
    const read = (async () => {
      const run = await runNpm({
        npm,
        args: ['config', 'get', ...keys],
        cwd: os.homedir(),
        env,
        platform: this.deps.platform,
        timeoutMs: this.core.timings.updateViewMs,
      })
      const failure = programFailure('npm', run, this.core.timings.updateViewMs)
      if (!failure) return parseNpmConfig(run.stdout)
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: npm's configuration was not read: ${failure}`,
      )
      this.npmConfigs.delete(key)
      return null
    })()
    this.npmConfigs.set(key, read)
    return read
  }

  /** Fetches Kettu's copy of a uvx harness into uv's cache and records its version on disk. */
  private async installUvx(h: Harness): Promise<void> {
    const { launch } = h.def
    const agent = h.def.name
    const harnessId = h.def.id
    if (launch.kind !== 'uvx') throw invalidParams(t('detect.notInstalledByKettu', { agent }))
    if (h.detection?.state === 'available') return
    const choice = this.parts.versions.versionChoice(h)
    if (!choice) {
      throw new HostError('agent_unavailable', t('detect.noVersion', { agent }), {
        agentId: harnessId,
        state: 'not-installed',
      })
    }
    const { platform, diagnostics } = this.deps
    const env = await this.network.toolEnv(harnessId)
    const uvx = await findCommand('uvx', {
      platform,
      env,
      isExecutable: (file) => isExecutableFile(file, platform),
    })
    if (!uvx) {
      throw new HostError(
        'agent_unavailable',
        t('detect.commandMissing', { command: 'uvx', hint: t(h.def.install.hint) }),
        { agentId: harnessId, state: 'not-installed' },
      )
    }
    if (h.def.requiresUv) {
      const asked = await this.parts.detection.askVersion(uvx, env)
      if ('version' in asked && compareVersions(asked.version, h.def.requiresUv) < 0) {
        throw new HostError(
          'agent_unavailable',
          t('detect.uvOutdated', {
            agent,
            required: h.def.requiresUv,
            installed: asked.version,
          }),
          { agentId: harnessId, state: 'not-installed' },
        )
      }
    }
    this.parts.adapters.assertNoInstall(h)
    const version = choice.wanted
    const args = uvxFetchArgs(launch.package, version, launch.with)
    const command = formatCommand({ command: 'uvx', args }, platform)
    const timeoutMs = this.core.timings.installMs
    await this.parts.tasks.runTask(
      h,
      'install',
      command,
      async (signal, onOutput) => {
        diagnostics.event(harnessId, 'install', command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: uvx,
          args,
          cwd: os.homedir(),
          env,
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const problem = programFailure('uvx', result, timeoutMs)
        if (problem) throw new Error(problem)
        await writeUvxVersion(this.deps.adaptersDir, harnessId, version)
        await this.parts.detection.detect(h)
        if (h.detection?.state === 'available') return
        throw new Error(h.detection?.detail ?? t('agent.cannotInstall', { agent }))
      },
      (message) => t('agent.installFailed', { agent, message }),
    )
  }

  /** Installs Kettu's copy of a package harness when the user asks, which a start waits for. */
  private async installNow(h: Harness): Promise<void> {
    const home = this.core.home(h)
    const agentId = home.id
    if (h.installing) {
      await h.installing
      return
    }
    if (!home.starting && h.detection?.state !== 'available') await this.parts.detection.detect(h)
    const detection = h.detection
    if (detection?.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.cannotInstall', { agent: h.def.name }),
        { agentId, state: detection?.state ?? 'not-installed' },
      )
    }
    if (detection.adapter?.installed) return
    // A start that installs first.
    const starting = this.core.agentsOf(h).find((slot) => slot.starting)?.starting
    if (starting) {
      await starting
      return
    }
    this.parts.adapters.assertNoInstall(h)
    const run = (async () => {
      try {
        await this.parts.adapters.installPackage(home, { fallback: false })
        home.state = 'available'
      } catch (error) {
        if (error instanceof InstallCancelled) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          return
        }
        const message = (error as Error).message
        // An older install still runs, so the agent stays usable and only this install failed.
        if (detection.adapter?.fallback) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          throw new HostError('agent_error', message, { agentId })
        }
        home.state = 'failed'
        home.detail = message
        throw new HostError('agent_unavailable', home.detail, { agentId, state: 'failed' })
      } finally {
        this.parts.status.emit(home)
      }
    })()
    h.installing = run
    try {
      await run
    } finally {
      h.installing = null
    }
  }

  /** Installs the harness's program by one of its vendor's routes, or the registry's archive. */
  private async installProgram(
    h: Harness,
    methodId: AgentInstallMethod['id'] | undefined,
  ): Promise<void> {
    const installs = h.def.installs
    const agent = h.def.name
    if (!installs) throw invalidParams(t('detect.notInstalledByKettu', { agent }))
    if (this.programRuns(h)) {
      throw invalidParams(t('agent.alreadyInstalled', { agent }))
    }
    const plan = methodId
      ? h.installPlans.find((candidate) => candidate.id === methodId)
      : h.installPlans.find((candidate) => candidate.available)
    if (!plan) {
      throw invalidParams(
        methodId
          ? t('agent.binaryInstall.methodMissing', { agent, method: methodId })
          : t('agent.binaryInstall.noMethod', { agent }),
      )
    }
    if (!plan.available) {
      throw invalidParams(t('agent.binaryInstall.unavailable', { command: plan.command }))
    }
    if (plan.id === 'archive') return this.installArchive(h, plan)
    if (plan.manifest) {
      const manifest = plan.manifest
      this.parts.adapters.assertNoInstall(h)
      const { platform, diagnostics } = this.deps
      const home = os.homedir()
      const env = await this.network.toolEnv(h.def.id)
      const configuredBinary = this.deps.settings().agents[h.def.id]?.binaryPath ?? null
      if (
        configuredBinary &&
        (await (this.deps.isDesktopApp
          ? this.deps.isDesktopApp(configuredBinary)
          : isDesktopAppBinary(configuredBinary, platform)))
      ) {
        const { launch } = h.def
        const command =
          h.def.cli?.command ??
          (launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null)
        throw invalidParams(
          command
            ? t('detect.programDesktopAppCommand', {
                agent,
                path: configuredBinary,
                command,
              })
            : t('detect.programDesktopApp', { agent, path: configuredBinary }),
        )
      }
      const targetPath = configuredBinary ?? manifest.spec.defaultTarget(env, platform, home)
      const timeoutMs = this.core.timings.installMs
      await this.parts.tasks.runTask(
        h,
        'install',
        manifestUpdateCommand(manifest.url, targetPath),
        async (signal, onOutput) => {
          diagnostics.event(h.def.id, 'install', manifestUpdateCommand(manifest.url, targetPath))
          await (this.deps.installManifestBinary ?? installManifestBinary)({
            name: agent,
            spec: manifest.spec,
            targetPath,
            platform,
            env,
            timeoutMs,
            signal,
            fetch: this.network.fetchFor(h.def.id),
            onOutput,
          })
          this.parts.detection.forgetCliVersions()
          await Promise.all(
            [...this.core.harnesses.values()].map((other) => this.parts.detection.detect(other)),
          )
          if (this.programRuns(h)) return
          const folder = await installedFolder(plan, installs, {
            platform,
            home,
            npmPrefix: () => this.npmPrefix(plan.tool),
          })
          const { launch } = h.def
          const own = launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null
          const command = h.def.cli?.command ?? own ?? agent
          throw new Error(
            folder
              ? t('agent.binaryInstall.notOnPath', { agent, command, folder })
              : t('agent.binaryInstall.notFound', { agent, command }),
          )
        },
        (message) => t('agent.installFailed', { agent, message }),
        plan.id,
      )
      return
    }
    const run = plan.run
    if (!run) {
      throw invalidParams(t('agent.binaryInstall.unavailable', { command: plan.command }))
    }
    this.parts.adapters.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const home = os.homedir()
    const timeoutMs = this.core.timings.installMs
    await this.parts.tasks.runTask(
      h,
      'install',
      plan.command,
      async (signal, onOutput) => {
        diagnostics.event(h.def.id, 'install', plan.command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: run.program,
          args: run.args,
          cwd: home,
          env: await this.network.toolEnv(h.def.id),
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const name = path.basename(run.program).replace(/\.(?:cmd|exe)$/i, '')
        const failure = programFailure(name, result, timeoutMs)
        if (failure) throw new Error(failure)
        // The script adds its folder to PATH in shell startup files, which a new login shell reads.
        await this.deps.env.reload()
        this.parts.detection.forgetCliVersions()
        await Promise.all(
          [...this.core.harnesses.values()].map((other) => this.parts.detection.detect(other)),
        )
        if (this.programRuns(h)) return
        const folder = await installedFolder(plan, installs, {
          platform,
          home,
          npmPrefix: () => this.npmPrefix(plan.tool),
        })
        const { launch } = h.def
        const own = launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null
        const command = h.def.cli?.command ?? own ?? agent
        throw new Error(
          folder
            ? t('agent.binaryInstall.notOnPath', { agent, command, folder })
            : t('agent.binaryInstall.notFound', { agent, command }),
        )
      },
      (message) => t('agent.installFailed', { agent, message }),
      plan.id,
    )
  }

  /**
   * Whether detection found the harness's program to run: for a package harness, the user's own,
   * since one without it is available only to install Kettu's.
   */
  private programRuns(h: Harness): boolean {
    const detection = h.detection
    return detection?.state === 'available' && (h.def.launch.kind !== 'package' || !!detection.cli)
  }

  /** Downloads the registry's archive for the harness, then detects again so it turns available. */
  private async installArchive(h: Harness, plan: InstallPlan): Promise<void> {
    const archive = plan.archive
    if (!archive) throw invalidParams(t('agent.binaryInstall.noArchive', { agent: h.def.name }))
    this.parts.adapters.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const agent = h.def.name
    const timeoutMs = this.core.timings.installMs
    await this.parts.tasks.runTask(
      h,
      'install',
      plan.command,
      async (signal, onOutput) => {
        diagnostics.event(h.def.id, 'install', plan.command)
        const installed = await (this.deps.installArchive ?? installArchive)({
          root: this.deps.adaptersDir,
          agentId: h.def.id,
          version: archive.version,
          url: archive.url,
          ...(archive.sha256 ? { sha256: archive.sha256 } : {}),
          cmd: archive.cmd,
          ...(archive.args ? { args: archive.args } : {}),
          ...(archive.bare ? { bare: true as const } : {}),
          platform,
          env: await this.network.toolEnv(h.def.id),
          fetch: this.network.fetchFor(h.def.id),
          timeoutMs,
          signal,
          onOutput,
        })
        // A vendor file with no hash from the registry is installed, and the measured hash logged.
        if (!archive.sha256) {
          diagnostics.log(
            'warn',
            `${archive.url} has no SHA-256 in the registry; installed the file with ${installed.sha256}.`,
          )
        }
        await this.parts.detection.detect(h)
        if (h.detection?.state === 'available') return
        throw new Error(t('agent.binaryInstall.incomplete', { agent }))
      },
      (message) => t('agent.installFailed', { agent, message }),
      plan.id,
    )
  }

  /** `npm prefix -g`, the folder global installs go to; null when npm does not say. */
  async npmPrefix(npm: string | null): Promise<string | null> {
    if (!npm) return null
    const run = await (this.deps.runProgram ?? runProgram)({
      program: npm,
      args: ['prefix', '-g'],
      cwd: os.homedir(),
      env: this.deps.env.agentEnv(),
      platform: this.deps.platform,
      timeoutMs: this.core.timings.updateViewMs,
    })
    const prefix = run.code === 0 ? run.stdout.trim() : ''
    return prefix === '' ? null : prefix
  }
}
