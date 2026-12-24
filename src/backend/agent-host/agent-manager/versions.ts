// Which version of each harness to run: the bundled versions, the signed harness manifest, the ACP
// Registry's listing and the update each harness has.

import type { AgentStatus, AgentUpdate, InstalledCli, VersionMoveReason } from '@shared/agent-host'
import { compareVersions } from '../../../common/node/versions'
import { decideUpdate } from '../install/agent-updates'
import type { ArchiveEntry } from '../install/binary-install'
import { binaryProgramOf, programRange } from '../catalog'
import {
  fetchManifest,
  type HarnessManifest,
  type HarnessRule,
  inNpmRange,
  isBroken,
  MANIFEST_KEYS,
  parseManifest,
  ruleFor,
  usable,
  verifyManifest,
} from '../install/harness-manifest'
import {
  acceptsVersion,
  BUNDLED,
  bundledRelease,
  type BundledVersions,
  installsOwn,
  minimumOf,
  type TargetRelease,
  targetRelease,
  type VersionChoice,
} from '../install/harness-versions'
import {
  fetchRegistry,
  followsRegistry,
  listingEntries,
  parseRegistry,
  type RegistryAgents,
} from '../install/registry'
import type { HarnessManifestFile, RegistryListingFile } from '../storage'
import type { AgentManagerDeps } from './deps'
import type { Harness, Move } from './harness'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import path from 'node:path'
import type { Platform } from '@shared/platform'

export const sameVersion = (a: string, b: string | null | undefined): boolean =>
  !!b && compareVersions(a, b) === 0

/** Whether `command` names the Node.js binary itself (bare name or full path). */
export function isNodeBinary(command: string, platform: Platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix
  const normalized = p.basename(command.trim()).toLowerCase()
  return normalized === 'node' || normalized === 'nodejs' || normalized === 'node.exe'
}

/** Whether two executable or script paths normalize to the same path on `platform`. */
export function sameCommandPath(a: string, b: string, platform: Platform): boolean {
  const trimmedA = a.trim()
  const trimmedB = b.trim()
  if (trimmedA === trimmedB) return true
  const p = platform === 'win32' ? path.win32 : path.posix
  const normA = p.isAbsolute(trimmedA) ? p.resolve(trimmedA) : p.normalize(trimmedA)
  const normB = p.isAbsolute(trimmedB) ? p.resolve(trimmedB) : p.normalize(trimmedB)
  return platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB
}

/** Whether `arg` is already a script path or inline eval flag passed to Node.js. */
export function isNodeScriptArg(arg: string, platform: Platform): boolean {
  const trimmed = arg.trim()
  if (trimmed === '-e' || trimmed === '--eval') return true
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.isAbsolute(trimmed) && /\.[cm]?js$/i.test(trimmed)
}

/** An archive the registry gives no SHA-256 for, which only the user's click installs. */
export function unhashed(target: TargetRelease): boolean {
  return target.kind === 'archive' && !target.entry.sha256
}

export class AgentVersions {
  private registryTimer: ReturnType<typeof setTimeout> | null = null
  /** The Registry's listing as last read, live or from disk; null until one is. */
  private listing: RegistryAgents | null = null
  private listingRead: Promise<string | null> | null = null
  private listingReadAt: number | null = null
  private readonly bundled: BundledVersions
  /** The manifest this build bundles, once verified; null when it bundles none. */
  private readonly bundledManifest: HarnessManifest | null
  /** The manifest as last read from the download service, live or from disk; null until one is. */
  private readManifest: HarnessManifest | null = null
  private manifestReadAt: number | null = null

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'appVersion'
      | 'bundled'
      | 'diagnostics'
      | 'fetchManifest'
      | 'fetchRegistry'
      | 'manifestKeys'
      | 'platform'
      | 'rememberManifest'
      | 'rememberRegistry'
      | 'settings'
      | 'userAgent'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<AgentParts, 'autoUpdates' | 'updateChecks'>,
  ) {
    this.bundled = deps.bundled ?? BUNDLED
    const bundledManifest = this.bundled.manifest
      ? verifyManifest(this.bundled.manifest, 0, this.manifestKeys)
      : null
    if (bundledManifest && !bundledManifest.ok) {
      deps.diagnostics.log(
        'warn',
        `The bundled harness manifest is not used: ${bundledManifest.reason}`,
      )
    }
    this.bundledManifest = bundledManifest?.ok ? bundledManifest.manifest : null
  }

  /** The keys the manifest's signature is checked against. */
  private get manifestKeys(): readonly string[] {
    return this.deps.manifestKeys ?? MANIFEST_KEYS
  }

  /**
   * The manifest in force: the newer of the one read from the download service and the bundled
   * one, or only the bundled one while the download service is not to be asked.
   */
  private manifest(): HarnessManifest | null {
    const read = this.deps.settings().downloadService ? this.readManifest : null
    const bundled = this.bundledManifest
    if (!read || !bundled) return read ?? bundled
    return read.sequence >= bundled.sequence ? read : bundled
  }

  /** The manifest's rule for the harness at this version of Kettu; null when it has none. */
  rule(h: Harness): HarnessRule | null {
    return ruleFor(this.manifest(), h.def.id, this.deps.appVersion)
  }

  /**
   * The rule for the user's own program: a harness that runs it as its program, whose versions the
   * manifest names, one whose own program runs in place of Kettu's install of it, or a harness
   * whose user CLI carries its own manifest key beside Kettu's package (such as `claude-cli`
   * beside `claude-code`'s SDK).
   */
  programRule(h: Harness): HarnessRule | null {
    const detection = h.detection
    const own = detection?.state === 'available' && !!detection.release
    if (h.def.launch.kind === 'binary') return own ? null : this.rule(h)
    if (h.def.cli?.manifestId) {
      return ruleFor(this.manifest(), h.def.cli.manifestId, this.deps.appVersion)
    }
    return this.replacesInstall(h) ? this.rule(h) : null
  }

  /** Whether the user's own program runs in place of what Kettu installs for the harness. */
  replacesInstall(h: Harness): boolean {
    const detection = h.detection
    const { kind } = h.def.launch
    return (
      (kind === 'package' || kind === 'uvx') &&
      !h.def.cli &&
      detection?.state === 'available' &&
      !!detection.cli
    )
  }

  /**
   * The versions of the user's own program the harness runs, as an npm range, which an update of
   * it stays within: a package harness's, while that program runs in place of Kettu's install.
   * Null for any version.
   */
  ownRange(h: Harness): string | null {
    const { launch } = h.def
    return launch.kind === 'package' && this.replacesInstall(h) ? programRange(launch) : null
  }

  /**
   * Whether Kettu's own install of the harness moves to a target version: it follows the Registry,
   * or the manifest recommends a version of it. The others keep their bundled version and their
   * vendor's updates.
   */
  targeted(h: Harness): boolean {
    return followsRegistry(h.def) || this.target(h) !== null
  }

  /** Whether the harness moves to its target and updates by itself, as by default. */
  automatic(h: Harness): boolean {
    return this.targeted(h) && this.deps.settings().agents[h.def.id]?.autoUpdate !== false
  }

  /** The release the harness moves to; null for one that has no target. */
  target(h: Harness): TargetRelease | null {
    const { platform } = this.deps
    return targetRelease(h.def, this.listing, this.bundled, platform, process.arch, this.rule(h))
  }

  /**
   * Whether the user's CLI runs the SDK at `version`, for a harness whose SDK pins its CLI; null
   * while that is not known, before detection or npm's answer. True for the other harnesses, for a
   * CLI the environment names, which runs whatever its version, and for a version no newer than
   * the one that ran, since an SDK's CLI grows with it.
   */
  cliFits(h: Harness, version: string): boolean | null {
    if (!h.def.cli?.pinsVersion) return true
    if (h.ran && compareVersions(version, h.ran) <= 0) return true
    if (!h.detection) return null
    const mine = h.detection.cli
    if (!mine?.version || mine.variable) return true
    const known = h.targetCli && sameVersion(h.targetCli.version, version) ? h.targetCli : null
    if (!known) return null
    return !known.cli || compareVersions(mine.version, known.cli) >= 0
  }

  /**
   * Which installed version a start runs: the target, with automatic updates on; with them off,
   * the version the user moved to or the one that ran last; for a harness without a target, the
   * bundled version and up. An SDK whose target needs a newer CLI than the user's runs as one
   * without a target, and keeps the one that ran while that is not known. Null for a harness
   * Kettu never installs.
   */
  versionChoice(h: Harness): VersionChoice | null {
    const { def } = h
    if (!installsOwn(def)) return null
    const minimum = minimumOf(def)
    const rule = this.rule(h)
    const accepted = (version: string): boolean =>
      usable(rule, version) && acceptsVersion(def, this.bundled, version)
    const known = {
      ...(minimum ? { minimum } : {}),
      ...(h.failed ? { failed: h.failed.version } : {}),
      ...(h.ran ? { ran: h.ran } : {}),
      refused: (version: string) => !accepted(version),
    }
    const bundled = bundledRelease(def, this.bundled, this.deps.platform, process.arch)
    const target = this.target(h)
    const fits = target ? this.cliFits(h, target.version) : true
    if (!this.targeted(h) || fits === false) {
      return bundled ? { wanted: bundled.version, floor: true, ...known } : null
    }
    // Until the user's CLI is known to run the target, the version that ran keeps running, unless
    // the manifest withdrew it.
    const kept = fits === null && h.ran && accepted(h.ran) ? [h.ran] : []
    const stays = this.automatic(h) ? kept : [h.stay, h.ran]
    const next = fits === true ? target?.version : undefined
    const wanted = [...stays, next, bundled?.version].find(
      (version): version is string => !!version && acceptsVersion(def, this.bundled, version),
    )
    return wanted ? { wanted, ...known } : null
  }

  /** The archive a first install of the harness takes on this platform. */
  archiveToInstall(h: Harness): { version: string; entry: ArchiveEntry } | null {
    const release =
      this.target(h) ?? bundledRelease(h.def, this.bundled, this.deps.platform, process.arch)
    return release?.kind === 'archive' ? { version: release.version, entry: release.entry } : null
  }

  /**
   * The version of Kettu's own install a start runs: a package, a release archive or a uvx
   * package; null while the user's own program runs or nothing is installed.
   */
  ownVersion(h: Harness): string | null {
    const detection = h.detection
    if (detection?.state !== 'available') return null
    const { adapter } = detection
    if (adapter) return (adapter.current ?? adapter.fallback)?.version ?? null
    return detection.release?.version ?? null
  }

  /**
   * The update to offer. A harness with a target, with automatic updates off, is offered its
   * target whenever it differs from the version a start runs, an older one too after a
   * withdrawal. A vendor's package is offered what the last check found against the install a
   * start runs, unless the manifest says it does not work, and one that runs an install below its
   * floor, because the floor could not be installed, the floor at least.
   */
  updateOf(h: Harness): AgentUpdate | null {
    if (this.targeted(h)) return this.targetUpdate(h)
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const running = adapter?.current ?? adapter?.fallback
    if (!adapter || !running) return null
    let offered = decideUpdate(h.latest, {
      version: running.version,
      cliVersion: h.installedCli,
    })
    // A version that failed to start, or that the manifest says does not work, is not offered.
    if (offered && h.failed && compareVersions(offered.adapterVersion, h.failed.version) === 0) {
      offered = null
    }
    if (offered && !usable(this.rule(h), offered.adapterVersion)) offered = null
    // Only a newer adapter is an update, and it comes without a CLI. One that needs a newer CLI
    // than the user's waits until theirs is updated, which updating the CLI does at once.
    if (offered && h.def.cli) {
      const mine = detection?.state === 'available' ? detection.cli : undefined
      const outgrown =
        h.def.cli.pinsVersion &&
        !!offered.cliVersion &&
        !!mine?.version &&
        !mine.variable &&
        compareVersions(mine.version, offered.cliVersion) < 0
      offered =
        !outgrown && compareVersions(offered.adapterVersion, running.version) > 0
          ? { adapterVersion: offered.adapterVersion, cliVersion: null }
          : null
    }
    if (adapter.current) return offered
    return offered && compareVersions(offered.adapterVersion, adapter.version) >= 0
      ? offered
      : { adapterVersion: adapter.version, cliVersion: null }
  }

  /**
   * The target on offer to a harness with a target and automatic updates off, or to one with them
   * on whose target is an archive without a SHA-256, which they do not install. A version that
   * failed to start, or an SDK that is not known to run on the user's CLI, is none.
   */
  private targetUpdate(h: Harness): AgentUpdate | null {
    const running = this.ownVersion(h)
    const target = this.target(h)
    if (!running || !target || compareVersions(target.version, running) === 0) return null
    if (this.automatic(h) && !unhashed(target)) return null
    if (h.failed && compareVersions(h.failed.version, target.version) === 0) return null
    if (this.cliFits(h, target.version) !== true) return null
    return { adapterVersion: target.version, cliVersion: null }
  }

  /**
   * The user's own program, as detection found it: the SDK's CLI or a binary harness's program.
   */
  userProgram(h: Harness): { path: string; version: string | null } | null {
    const detection = h.detection
    if (detection?.cli) return { path: detection.cli.path, version: detection.cli.version }
    if (h.def.launch.kind !== 'binary' || detection?.state !== 'available' || !detection.spec) {
      return null
    }
    const program = binaryProgramOf(h.def, detection)
    return program ? { path: program, version: h.binaryVersion } : null
  }

  /**
   * The user's own program of a binary harness that detection named no CLI for: one with an npm
   * route but no `cli` of its own, such as Kilo Code's, whose updates Kettu reads from npm, or one
   * Homebrew installed, whose updates Homebrew tells, or one with a `cli` whose program was picked
   * in Settings, which runs as it is. It shows as the harness's CLI. Null while Kettu's own install
   * runs, since that one updates through the registry, or while none was found. `reported` is the
   * version the running agent named, for when the program was not asked.
   */
  ownProgram(
    h: Harness,
    reported: string | null,
  ): { command: string; installed: InstalledCli } | null {
    const { launch, installs, cli } = h.def
    if (launch.kind !== 'binary' || this.release(h)) return null
    const checked =
      !!installs?.npm ||
      !!installs?.versionCheck ||
      this.parts.updateChecks.programSource(h) !== null
    if (cli ? h.detection?.cli : !checked) return null
    const mine = this.userProgram(h)
    if (!mine) return null
    const installed = {
      path: mine.path,
      version: mine.version ?? reported,
      variable: null,
      problem: null,
    }
    return { command: cli?.command ?? launch.command, installed }
  }

  /**
   * A newer version of the user's own program than the one it runs: from npm or Homebrew, or, for
   * one too old to run, at least the oldest that runs, which its own update brings before any
   * check. One whose install route tells no newer versions is offered none of them, whatever an
   * earlier check kept.
   */
  cliUpdateVersion(h: Harness): string | null {
    const mine = this.userProgram(h)
    const problem = h.detection?.cli?.problem
    const latest = this.parts.updateChecks.canCheckProgram(h) ? h.cliLatest : null
    // A newest version the manifest says does not work is not offered, nor one the harness would
    // not run, such as one an earlier check read before it kept to the range.
    if (latest && !usable(this.programRule(h), latest)) return null
    const range = this.ownRange(h)
    if (latest && range && !inNpmRange(latest, range)) return null
    if (problem?.kind === 'too-old') return latest ?? problem.minimum
    if (!latest || !mine?.version) return null
    return compareVersions(latest, mine.version) > 0 ? latest : null
  }

  /**
   * The user's own program, when the manifest says its version does not work; null when it works,
   * its version is not known, or Kettu's own install runs instead.
   */
  versionWarning(h: Harness): AgentStatus['versionWarning'] {
    const rule = this.programRule(h)
    const version = this.userProgram(h)?.version
    if (!rule || !version || usable(rule, version)) return null
    return {
      version,
      broken: isBroken(rule, version),
      supported: rule.supported ?? null,
      recommended: rule.recommended ?? null,
    }
  }

  /** The Registry's listing as last read, so a start offline follows it. */
  restoreRegistry(file: RegistryListingFile): void {
    if (file.agents.length === 0) return
    this.listing = parseRegistry({ agents: file.agents })
    this.listingReadAt = file.readAt
  }

  /** The manifest as last read, verified again, so a start offline follows it. */
  restoreManifest(file: HarnessManifestFile): void {
    if (!file.payload) return
    const result = verifyManifest(file, 0, this.manifestKeys)
    if (!result.ok) {
      this.deps.diagnostics.log('warn', `The kept harness manifest is not used: ${result.reason}`)
      return
    }
    this.readManifest = result.manifest
    this.manifestReadAt = file.readAt
  }

  /**
   * Kettu's own package for it, the user's program, which npm or Homebrew publishes, or Kettu's
   * install of a registry release is checked. A binary harness's archive counts only while it
   * runs, since the user's own program keeps its own updates; before detection, it may.
   */
  checksUpdates(h: Harness): boolean {
    const { launch, installs } = h.def
    if (launch.kind === 'package' || launch.kind === 'uvx') return true
    if (installs?.npm || installs?.brew || installs?.brewCask || installs?.versionCheck) return true
    return this.targeted(h) && (h.detection === null || !!this.release(h))
  }

  /** Kettu's install of the harness's target release that a start runs; null for the others. */
  release(h: Harness): { version: string; dir: string | null } | null {
    const detection = h.detection
    if (!this.targeted(h) || detection?.state !== 'available') return null
    return detection.release ?? null
  }

  /** The Registry's listing as last read, live or from disk; null until one is. */
  registryListing(): RegistryAgents | null {
    return this.listing
  }

  /** Stops the Registry's reads at quit. */
  shutdown(): void {
    if (this.registryTimer) clearTimeout(this.registryTimer)
    this.registryTimer = null
  }

  /**
   * Reads the Registry's listing a minute after start, so it stays out of startup, then every
   * 6 hours.
   */
  scheduleRegistryReads(delayMs = this.core.timings.updateDelayMs): void {
    if (this.registryTimer || this.core.stopped) return
    this.registryTimer = setTimeout(() => {
      this.registryTimer = null
      void this.readListing().then(() =>
        this.scheduleRegistryReads(this.core.timings.registryIntervalMs),
      )
    }, delayMs)
    this.registryTimer.unref?.()
  }

  private readRegistry(signal?: AbortSignal): Promise<RegistryAgents> {
    return (this.deps.fetchRegistry ?? fetchRegistry)({
      timeoutMs: this.core.timings.updateViewMs,
      fetch: this.core.net,
      ...(signal ? { signal } : {}),
    })
  }

  /**
   * Reads the Registry's listing and the manifest and keeps them, then moves each harness to its
   * target. Never rejects: resolves to why the Registry's read failed, in the user's terms, or
   * null; a failure keeps what was read last, and the manifest's only shows in the log.
   */
  readListing(signal?: AbortSignal): Promise<string | null> {
    this.listingRead ??= (async () => {
      const [failure, manifest] = await Promise.all([
        this.readRegistryListing(signal),
        this.readManifestNow(signal),
      ])
      if ((failure === null || manifest) && !this.core.stopped)
        await this.parts.autoUpdates.followTargets()
      return failure
    })().finally(() => {
      this.listingRead = null
    })
    return this.listingRead
  }

  /** Reads the Registry's listing and keeps it; resolves to why it failed, or null. */
  private async readRegistryListing(signal?: AbortSignal): Promise<string | null> {
    let agents: RegistryAgents
    try {
      agents = await this.readRegistry(signal)
    } catch (error) {
      const message = (error as Error).message
      this.deps.diagnostics.log('warn', `The ACP Registry could not be read: ${message}`)
      return message
    }
    this.listing = agents
    this.listingReadAt = Date.now()
    this.deps.rememberRegistry?.({
      version: 1,
      readAt: this.listingReadAt,
      agents: listingEntries(agents),
    })
    return null
  }

  /**
   * Reads the manifest from the download service and keeps it, unless the service is not to be
   * asked. One whose signature does not hold, or whose sequence is older than the one in force, is
   * left. Resolves to whether the manifest changed.
   */
  private async readManifestNow(signal?: AbortSignal): Promise<boolean> {
    if (!this.deps.settings().downloadService) return false
    const { diagnostics } = this.deps
    let body: string
    try {
      body = await (this.deps.fetchManifest ?? fetchManifest)({
        timeoutMs: this.core.timings.updateViewMs,
        fetch: this.core.net,
        ...(signal ? { signal } : {}),
        ...(this.deps.userAgent ? { userAgent: this.deps.userAgent } : {}),
      })
    } catch (error) {
      diagnostics.log('warn', `The harness manifest could not be read: ${(error as Error).message}`)
      return false
    }
    const before = this.readManifest
    const floor = Math.max(before?.sequence ?? 0, this.bundledManifest?.sequence ?? 0)
    const result = parseManifest(body, floor, this.manifestKeys)
    if (!result.ok) {
      diagnostics.log('warn', `The harness manifest is not used: ${result.reason}`)
      return false
    }
    this.readManifest = result.manifest
    this.manifestReadAt = Date.now()
    this.deps.rememberManifest?.({ version: 1, readAt: this.manifestReadAt, ...result.signed })
    if (before?.sequence === result.manifest.sequence) return false
    diagnostics.log('info', `Harness manifest ${result.manifest.sequence} is in force`)
    return true
  }

  /** Why moving from `from` to the harness's target was right, for its page. */
  private moveReason(h: Harness, from: string): VersionMoveReason {
    if (!usable(this.rule(h), from)) return 'broken'
    return this.target(h)?.source ?? 'bundled'
  }

  /**
   * A move automatic updates made, now; `withdrawn` when it went to an older version. One that
   * finishes a withdrawal, such as installing the target after a start ran an older install in
   * its place, is told from the version withdrawn.
   */
  movedTo(h: Harness, from: string, to: string): Move {
    const before = h.moved
    const finishes =
      !!before?.withdrawn && sameVersion(before.to, from) && compareVersions(to, before.from) < 0
    const start = finishes && before ? before.from : from
    return {
      from: start,
      to,
      at: Date.now(),
      withdrawn: compareVersions(to, start) < 0,
      reason: this.moveReason(h, start),
    }
  }

  /**
   * When the harness's versions were last checked: npm/Homebrew/HTTP check, or for one running
   * Kettu's own install with a target, the last read of the Registry's listing or the manifest;
   * null for a harness whose own installer updates it without a checkable source.
   */
  checkedAt(h: Harness): number | null {
    if (!this.checksUpdates(h)) return null
    const ownsInstall =
      h.detection === null ||
      !!this.release(h) ||
      (h.def.launch.kind === 'package' && !this.replacesInstall(h))
    const reads = [this.listingReadAt, this.manifestReadAt].filter((at) => at !== null)
    const read = ownsInstall && this.targeted(h) && reads.length > 0 ? Math.max(...reads) : null
    const programChecked =
      this.userProgram(h) !== null && !this.parts.updateChecks.canCheckProgram(h) && !ownsInstall
        ? null
        : h.checkedAt
    if (read === null || programChecked === null) return read ?? programChecked
    return Math.max(read, programChecked)
  }

  /** How Kettu's own install follows its target, for its page; null for the other harnesses. */
  automaticStatus(h: Harness): AgentStatus['automatic'] {
    // The user's own program, found in place of Kettu's install, keeps its own updates.
    const theirs =
      (h.def.launch.kind === 'binary' && h.detection?.state === 'available' && !this.release(h)) ||
      this.replacesInstall(h)
    if (!this.targeted(h) || theirs) return null
    const update = this.targetUpdate(h)
    const running = this.ownVersion(h)
    const back = !!update && !!running && compareVersions(update.adapterVersion, running) < 0
    const target = update ? this.target(h) : null
    return {
      on: this.automatic(h),
      moved: h.moved,
      back,
      ...(back && running ? { backReason: this.moveReason(h, running) } : {}),
      follows: followsRegistry(h.def) ? 'registry' : 'kettu',
      ...(target && unhashed(target) ? { noChecksum: true as const } : {}),
    }
  }
}
