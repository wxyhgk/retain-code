// Detection: whether each harness is installed, where and at which version, and what a change of
// the settings or the environment means for it.

import { readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentStatus, ProgramMethod } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import {
  type EffectiveAgentProxy,
  type HostSettings,
  resolveEffectiveAgentProxy,
} from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { type Env, getEnv, isExecutableFile } from '../../../common/node/find-command'
import { readCliVersion } from '../agent-config/agent-details'
import {
  type GlobalInstall,
  installMethodOf,
  type InstallPlan,
  installPlans,
  shellShimTarget,
} from '../install/binary-install'
import { binaryProgramOf, detectAgent, type Detection } from '../catalog'
import { t } from '../i18n'
import { type CliVersion, CliVersions, shimTarget as cmdShimTarget } from '../install/installed-cli'
import { registeredByDefault } from './core'
import type { AgentManagerDeps } from './deps'
import type { Harness } from './harness'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import type { CliProbeOptions } from '../install/installed-cli'
import { isAppManagedBinaryPath, packageGlobalInstallOf } from '../install/binary-install'
import { brewCaskOf } from '../install/binary-install'

/** Whether two effective per-agent proxy decisions produce the same runtime proxy env. */
function sameEffectiveAgentProxy(a: EffectiveAgentProxy, b: EffectiveAgentProxy): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'custom' && b.kind === 'custom') {
    return a.url.trim() === b.url.trim() && a.noProxy.trim() === b.noProxy.trim()
  }
  return true
}

// npm's and pnpm's shims are under 1 KB; a larger file is not one of them.
const SHIM_LIMIT = 64 * 1024

/**
 * The package file a shim at `file` starts: a shell script off Windows, a `.cmd` on it. Null for
 * any other file.
 */
async function shimTarget(file: string, platform: Platform): Promise<string | null> {
  if (platform === 'win32' && !/\.(?:cmd|bat)$/i.test(file)) return null
  const info = await stat(file).catch(() => null)
  if (!info?.isFile() || info.size > SHIM_LIMIT) return null
  const text = await readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  return platform === 'win32' ? cmdShimTarget(text, file) : shellShimTarget(text, file)
}

/**
 * Whether `file` sits directly inside a legacy local npm wrapper folder (such as Claude Code's
 * `~/.claude/local/claude` alongside `package.json` or `node_modules/@anthropic-ai/claude-code`),
 * so version checks follow the npm channel instead of the standalone native binary channel.
 */
async function isLocalNpmWrapper(
  file: string,
  npmPackage: string,
  platform: Platform,
): Promise<boolean> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const dir = p.dirname(file)
  const pkgJsonPath = p.join(dir, 'node_modules', ...npmPackage.split('/'), 'package.json')
  const pkgStat = await stat(pkgJsonPath).catch(() => null)
  if (pkgStat?.isFile()) return true
  const parentPkg = await readFile(p.join(dir, 'package.json'), 'utf8').catch(() => null)
  if (!parentPkg) return false
  try {
    const parsed = JSON.parse(parentPkg) as {
      dependencies?: Record<string, unknown>
      optionalDependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    return Boolean(
      parsed.dependencies?.[npmPackage] ??
      parsed.optionalDependencies?.[npmPackage] ??
      parsed.devDependencies?.[npmPackage],
    )
  } catch {
    return false
  }
}

export class AgentDetection {
  private detected: Promise<void> | null = null
  private readonly cliVersions: CliVersions

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'adaptersDir'
      | 'cliVersions'
      | 'detect'
      | 'diagnostics'
      | 'env'
      | 'isDesktopApp'
      | 'nodeRuntime'
      | 'platform'
      | 'probeCli'
      | 'removed'
      | 'sessionRouterPath'
      | 'settings'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'antigravity'
      | 'apiKeys'
      | 'autoUpdates'
      | 'externalConfig'
      | 'idle'
      | 'installs'
      | 'options'
      | 'processes'
      | 'roster'
      | 'status'
      | 'updateChecks'
      | 'versions'
    >,
  ) {
    this.cliVersions =
      deps.cliVersions ??
      new CliVersions({
        platform: deps.platform,
        ...(deps.isDesktopApp ? { isDesktopApp: deps.isDesktopApp } : {}),
      })
  }

  /** The first detection pass, after the environment resolves; agents.list waits for it. */
  detectAll(): Promise<void> {
    this.detected ??= (async () => {
      await this.deps.env.ready()
      await Promise.all([...this.core.harnesses.values()].map((h) => this.detect(h)))
      this.parts.autoUpdates.noteStartMoves()
    })()
    return this.detected
  }

  detect(h: Harness): Promise<void> {
    const run = this.runDetect(h).finally(() => {
      if (h.detecting === run) h.detecting = null
    })
    h.detecting = run
    return run
  }

  private async runDetect(h: Harness): Promise<void> {
    const platform = this.deps.platform
    const harnessSettings = this.deps.settings().agents[h.def.id]
    const configuredBinaryPath = harnessSettings?.binaryPath ?? null
    const env = this.deps.env.agentEnv()
    const node = this.deps.env.nodeProbe()
    const isExecutable = (file: string): Promise<boolean> => isExecutableFile(file, platform)
    const uninstalled = harnessSettings?.uninstalled === true
    let effective: Detection
    let installedCli: string | null = null
    let plans: InstallPlan[]
    let route: {
      method: ProgramMethod | null
      global: GlobalInstall | null
      brewCask: string | null
      externallyManaged: boolean
    } = {
      method: null,
      global: null,
      brewCask: null,
      externallyManaged: false,
    }
    if (uninstalled) {
      // Never probe or execute binaries for an uninstalled harness, even if a stale binaryPath
      // remains in settings.json; only compute filesystem-only install plans.
      // 展示层与状态详情统一按普通“未安装”表述，不区分曾经是否卸载过。
      effective = {
        state: 'not-installed',
        detail: t('agent.notInstalled', { agent: h.def.name }),
        reason: { kind: 'not-installed' },
      }
      plans = h.def.installs
        ? await installPlans(h.def.installs, {
            platform,
            archive: this.parts.versions.archiveToInstall(h),
            env,
            npm: node.npmPath,
            root: this.deps.adaptersDir,
            agentId: h.def.id,
            isExecutable,
          })
        : []
    } else {
      const detection = await (this.deps.detect ?? detectAgent)(h.def, {
        platform,
        env,
        nodeRuntime: this.deps.nodeRuntime,
        binaryOverride: harnessSettings?.binaryPath ?? null,
        node,
        adaptersDir: this.deps.adaptersDir,
        sessionRouterPath: this.deps.sessionRouterPath ?? null,
        versions: this.parts.versions.versionChoice(h),
        manifestRule: this.parts.versions.rule(h),
        isExecutable,
        ...(this.deps.isDesktopApp ? { isDesktopApp: this.deps.isDesktopApp } : {}),
        probeCli: (program, cliEnv, words, options) =>
          this.askVersion(program, cliEnv, words, options),
      })
      const adapter = detection.state === 'available' ? detection.adapter : null
      const running = adapter?.current ?? adapter?.fallback
      const log = (level: 'info' | 'warn' | 'error', message: string): void =>
        this.deps.diagnostics.log(level, message)
      ;[installedCli, plans, route] = await Promise.all([
        running ? readCliVersion(h.def.id, running.dir, log) : null,
        h.def.installs
          ? installPlans(h.def.installs, {
              platform,
              archive: this.parts.versions.archiveToInstall(h),
              env,
              npm: node.npmPath,
              root: this.deps.adaptersDir,
              agentId: h.def.id,
              isExecutable,
            })
          : [],
        this.cliMethod(h, detection, env),
      ])
      effective = detection
    }
    h.detection = effective
    h.detectedBinaryPath = configuredBinaryPath
    h.installedCli = installedCli
    h.installPlans = plans
    h.cliMethod = route.method
    h.cliGlobal = route.global
    h.cliBrewCask = route.brewCask
    h.cliExternallyManaged = route.externallyManaged
    // A binary agent's own version is asked in the background, so detection never waits for it.
    // A routed program's launch command is the runtime the router runs on, not the program.
    const program =
      h.def.launch.kind === 'binary' && effective.state === 'available'
        ? binaryProgramOf(h.def, effective)
        : null
    if (program !== h.binaryProgram) {
      h.binaryProgram = program
      h.binaryVersion = null
      h.binaryVersionFailure = null
      h.binaryVersionAsked = null
    }
    const alreadyProbedVersion =
      !!program && effective.cli?.path === program && !!effective.cli.version
    if (alreadyProbedVersion) {
      h.binaryVersion = effective.cli!.version
      h.binaryVersionFailure = null
      h.binaryVersionAsked = null
    }
    for (const slot of this.core.agentsOf(h)) {
      // A running, installing, failed or recovering agent keeps its lifecycle state.
      const idle = !slot.launched && !slot.starting && !h.installing && slot.state !== 'failed'
      if (idle) {
        slot.state = effective.state
        slot.detail = effective.state === 'available' ? null : effective.detail
      }
    }
    if (!uninstalled && h.def.id === 'glm') {
      for (const slot of this.core.agentsOf(h)) {
        if (this.core.has(slot.id)) await this.parts.apiKeys.readGlmSignIn(slot)
      }
    }
    if (!uninstalled && h.def.id === 'zcode') {
      for (const slot of this.core.agentsOf(h)) {
        if (this.core.has(slot.id)) await this.parts.apiKeys.readZCodeSignIn(slot)
      }
    }
    if (!uninstalled && h.def.id === 'antigravity') {
      for (const slot of this.core.agentsOf(h)) {
        if (this.core.has(slot.id)) await this.parts.antigravity.readSignInMethod(slot)
      }
    }
    if (!uninstalled && h.def.id === 'claude-code' && effective.state === 'available') {
      for (const slot of this.core.agentsOf(h)) {
        if (this.core.has(slot.id)) await this.parts.accounts.syncClaudeConfiguredAccount(slot)
      }
    }
    if (!uninstalled && h.def.id === 'codex' && effective.state === 'available') {
      for (const slot of this.core.agentsOf(h)) {
        if (this.core.has(slot.id)) await this.parts.accounts.syncCodexConfiguredAccount(slot)
      }
    }
    this.parts.status.emit(this.core.home(h))
    if (program && !alreadyProbedVersion) {
      h.binaryVersionAsked = this.askBinaryVersion(h, program, env)
    }
  }

  /**
   * How the user's own CLI, or a binary harness's program, was installed, and the package
   * manager's global install it lies in, if any.
   */
  private async cliMethod(
    h: Harness,
    detection: Detection,
    env: Env,
  ): Promise<{
    method: ProgramMethod | null
    global: GlobalInstall | null
    brewCask: string | null
    externallyManaged: boolean
  }> {
    const none = { method: null, global: null, brewCask: null, externallyManaged: false }
    if (detection.cliCustomLauncher) return none
    const { platform } = this.deps
    const installs = { ...h.def.installs }
    installs.npm ??= this.programPackage(h) ?? undefined
    const found =
      detection.cli?.path ??
      (h.def.launch.kind === 'binary' && detection.state === 'available'
        ? (binaryProgramOf(h.def, detection) ?? undefined)
        : undefined)
    if (!found) return none
    const xdgDataHome = getEnv(env, 'XDG_DATA_HOME', platform)?.trim() || undefined
    const routeOf = (file: string) => {
      const method = installMethodOf(installs, file, {
        platform,
        home: os.homedir(),
        ...(xdgDataHome ? { xdgDataHome } : {}),
      })
      if (!method) return null
      const global = packageGlobalInstallOf(installs, file, platform)
      const brewCask = method === 'brew' ? brewCaskOf(installs, file, platform) : null
      return {
        method,
        global: global?.manager === method ? global : null,
        brewCask,
        externallyManaged: false,
      }
    }
    // Check package-manager shims first so a pnpm/Windows shim living under ~/.local/bin keeps its
    // package-manager method instead of falling into a script fallback folder.
    const target = await shimTarget(found, platform)
    if (target) {
      const fromShim = routeOf(target) ?? routeOf(await realpath(target).catch(() => target))
      if (fromShim) return fromShim
    }
    const real = await realpath(found).catch(() => found)
    const direct = routeOf(real)
    if (direct) return direct
    const managedRoot =
      detection.state === 'available'
        ? detection.spec?.env?.CODEX_MANAGED_PACKAGE_ROOT?.trim() || null
        : null
    if (managedRoot) {
      const p = platform === 'win32' ? path.win32 : path.posix
      const fromRoot = routeOf(p.join(managedRoot, 'package.json'))
      if (fromRoot) return fromRoot
    }
    if (installs.npm && (await isLocalNpmWrapper(real, installs.npm, platform))) {
      return { method: 'npm', global: null, brewCask: null, externallyManaged: false }
    }
    const externallyManaged =
      isAppManagedBinaryPath(found, platform) || isAppManagedBinaryPath(real, platform)
    return { method: null, global: null, brewCask: null, externallyManaged }
  }

  /**
   * The npm package of the harness's own program, which npm, pnpm, bun or yarn may have installed
   * globally: its vendor's npm route, or a package harness's own package.
   */
  programPackage(h: Harness): string | null {
    const { installs, launch } = h.def
    return installs?.npm ?? (launch.kind === 'package' ? launch.package : null)
  }

  /** Forgets the programs' versions, which an install or a moved program changed. */
  forgetCliVersions(): void {
    this.cliVersions.clear()
  }

  /** A program's `--version` answer: the test's probe, or the cache the CLIs are asked through. */
  askVersion(
    program: string,
    env: Env,
    words?: readonly string[],
    options?: CliProbeOptions,
  ): Promise<CliVersion> {
    return this.deps.probeCli
      ? this.deps.probeCli(program, env, words, options)
      : this.cliVersions.probe(program, env, words, options)
  }

  /**
   * A binary agent's version from `--version`, asked in the background as detection finds the
   * program: Settings shows it before the agent starts, and `initialize` reports its own after.
   */
  private async askBinaryVersion(h: Harness, program: string, env: Env): Promise<void> {
    let answer: CliVersion
    try {
      answer = await this.askVersion(program, env)
    } catch (error) {
      answer = { error: (error as Error).message }
    }
    // A detection that moved on to another program has asked its own version.
    if (h.binaryProgram !== program) return
    if ('error' in answer) {
      h.binaryVersion = null
      // The same failure is logged once, however often detection asks again.
      if (h.binaryVersionFailure !== answer.error) {
        h.binaryVersionFailure = answer.error
        this.deps.diagnostics.log(
          'warn',
          `${h.def.name}: could not read its version: ${answer.error}`,
        )
      }
    } else {
      const prevVersion = h.binaryVersion
      h.binaryVersion = answer.version
      h.binaryVersionFailure = null
      if (prevVersion !== answer.version) {
        const hasCached = this.core
          .agentsOf(h)
          .some((slot) => this.core.has(slot.id) && this.core.hooks.optionsKnown(slot.id))
        if (hasCached) void this.parts.options.refreshStaleConfigOptions()
      }
    }
    this.parts.status.emit(this.core.home(h))
  }

  /**
   * Detects `harnesses` again and waits for each binary program's `--version` answer, so callers
   * that report versions or compare them against updates see what is on disk now.
   */
  async refreshHarnesses(harnesses: readonly Harness[], clearCache: boolean): Promise<void> {
    if (clearCache) this.cliVersions.clear()
    await Promise.all(harnesses.map((h) => this.detect(h)))
    await Promise.all(harnesses.map((h) => h.binaryVersionAsked))
  }

  async check(agentId?: AgentId): Promise<AgentStatus[]> {
    await this.detectAll()
    const harnesses = agentId ? [this.core.slot(agentId).h] : [...this.core.harnesses.values()]
    await this.refreshHarnesses(harnesses, true)
    return this.parts.status.statuses()
  }

  async reloadEnvironment(): Promise<AgentStatus[]> {
    await this.deps.env.reload()
    return this.redetect()
  }

  /** Detects every harness again in the environment as it is now. */
  async redetect(): Promise<AgentStatus[]> {
    this.parts.installs.forgetNpmConfigs()
    await this.refreshHarnesses([...this.core.harnesses.values()], true)
    // A recovered login shell or reloaded environment may reveal checkable harnesses that were
    // absent at startup, so re-evaluate the update check timer when background checks are active.
    this.parts.updateChecks.rescheduleUpdateChecks()
    this.parts.externalConfig.resyncOpenCodeWatchers()
    return this.parts.status.statuses()
  }

  /**
   * Agents were added, renamed or removed, or a program was picked: sync the slots and detect the
   * affected harnesses again. The environment already carries each agent's folder. Returns the
   * agents removed.
   */
  async settingsChanged(previous: HostSettings, next: HostSettings): Promise<AgentId[]> {
    const previousSlots = new Map(this.core.slots)
    const removed = this.parts.roster.syncAgents(next.addedAgents, next.agents)
    for (const h of this.core.harnesses.values()) {
      const before = registeredByDefault(h.def.id, previous.agents)
      const after = registeredByDefault(h.def.id, next.agents)
      if (before && !after) removed.push(h.def.id)
      // A newly added default instance shows at once; its slot already exists for the harness.
      else if (!before && after) {
        const home = this.core.home(h)
        if (h.def.id === 'glm') await this.parts.apiKeys.readGlmSignIn(home)
        if (h.def.id === 'zcode') await this.parts.apiKeys.readZCodeSignIn(home)
        if (h.def.id === 'claude-code') await this.parts.accounts.syncClaudeConfiguredAccount(home)
        if (h.def.id === 'codex') await this.parts.accounts.syncCodexConfiguredAccount(home)
        this.parts.status.emit(home)
      }
    }
    await Promise.all(
      removed.map(async (agentId) => {
        this.parts.antigravity.cancelAntigravityLogin(agentId)
        const slot = previousSlots.get(agentId)
        if (slot) await this.parts.processes.stopProcess(slot)
      }),
    )
    for (const agentId of removed) this.deps.removed?.(agentId)
    // Refresh file-backed token state for newly added or reconfigured accounts.
    for (const added of next.addedAgents) {
      const slot = this.core.slots.get(added.id)
      if (!slot) continue
      const prev = previous.addedAgents.find((item) => item.id === added.id)
      if (
        slot.def.id === 'antigravity' &&
        (!prev || prev.configDir !== added.configDir || prev.sharedConfig !== added.sharedConfig)
      ) {
        void this.parts.antigravity.readSignInMethod(slot)
        this.parts.status.emit(slot)
      } else if (
        (slot.def.id === 'claude-code' || slot.def.id === 'codex') &&
        prev?.configDir === added.configDir &&
        prev.sharedConfig !== added.sharedConfig
      ) {
        this.parts.status.emit(slot)
      } else if (slot.def.id === 'claude-code' && (!prev || prev.configDir !== added.configDir)) {
        await this.parts.accounts.syncClaudeConfiguredAccount(slot)
      } else if (slot.def.id === 'codex' && (!prev || prev.configDir !== added.configDir)) {
        await this.parts.accounts.syncCodexConfiguredAccount(slot)
      } else if (slot.def.id === 'zcode' && (!prev || prev.configDir !== added.configDir)) {
        slot.zcodeConfigFingerprint = null
        await this.parts.apiKeys.readZCodeSignIn(slot)
      }
    }
    // Turning an agent off stops its process and deletes nothing.
    const turnedOff = next.disabledAgents.filter((id) => !previous.disabledAgents.includes(id))
    await Promise.all(
      turnedOff.map(async (agentId) => {
        const slot = this.core.slots.get(agentId)
        if (slot) await this.parts.processes.stopProcess(slot)
      }),
    )
    // Recycle idle processes (and defer busy ones) whose effective proxy, or whether they may push,
    // changed so the next start picks up the new environment without interrupting running turns.
    const removedOrOff = new Set<AgentId>([...removed, ...turnedOff])
    const envChangedSlots = [...this.core.slots.values()].filter((slot) => {
      if (removedOrOff.has(slot.id) || this.core.isDisabled(slot.id)) return false
      if ((previous.blockAgentPush ?? false) !== (next.blockAgentPush ?? false)) return true
      const beforeProxy = resolveEffectiveAgentProxy(
        previous.proxy,
        previous.agentProxies?.[slot.id],
      )
      const afterProxy = resolveEffectiveAgentProxy(next.proxy, next.agentProxies?.[slot.id])
      return !sameEffectiveAgentProxy(beforeProxy, afterProxy)
    })
    await Promise.all(envChangedSlots.map((slot) => this.parts.idle.reconcileProxyRuntime(slot)))
    // A default agent's folder from before agents could be added can only be cleared, which
    // gives its account, limits and prepared session back to the harness's default folder.
    for (const h of this.core.harnesses.values()) {
      if (!h.def.configVariable) continue
      if (previous.agents[h.def.id]?.configDir === next.agents[h.def.id]?.configDir) continue
      const slot = this.core.home(h)
      slot.account = null
      slot.limits.clear()
      this.core.hooks.configChanged(slot.id)
    }
    // Turned on again, automatic updates take the target from the version the user moved to.
    const automatic = [...this.core.harnesses.values()].filter(
      (h) =>
        previous.agents[h.def.id]?.autoUpdate === false &&
        next.agents[h.def.id]?.autoUpdate !== false,
    )
    for (const h of automatic) h.stay = null
    // Detecting again rewrites each idle agent's guidance in the new language.
    const changed = [...this.core.harnesses.values()].filter(
      (h) =>
        previous.locale !== next.locale ||
        previous.agents[h.def.id]?.binaryPath !== next.agents[h.def.id]?.binaryPath ||
        previous.agents[h.def.id]?.configDir !== next.agents[h.def.id]?.configDir ||
        previous.agents[h.def.id]?.uninstalled !== next.agents[h.def.id]?.uninstalled ||
        previous.agents[h.def.id]?.autoUpdate !== next.agents[h.def.id]?.autoUpdate,
    )
    await Promise.all(changed.map((h) => this.detect(h)))
    for (const h of automatic) void this.parts.autoUpdates.autoUpdate(h)
    // The manifest in force changes with whether the download service may be asked.
    if (previous.downloadService !== next.downloadService) {
      if (next.downloadService) void this.parts.versions.readListing()
      else void this.parts.autoUpdates.followTargets()
    }
    // A rename or a switch for Kettu's server shows in the status; the switch changes what a
    // start gets, and waits for the next one.
    for (const slot of this.core.slots.values()) this.parts.status.emit(slot)
    this.parts.externalConfig.resyncOpenCodeWatchers()
    return removed
  }
}
