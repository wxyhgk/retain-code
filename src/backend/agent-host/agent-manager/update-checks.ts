// The update checks: when they run, and what each harness's program and npm say is the latest.

import os from 'node:os'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId, HarnessId } from '@shared/thread'
import { findCommand, isExecutableFile } from '../../../common/node/find-command'
import { CLI_VERSION_SOURCES } from '../agent-config/agent-details'
import { fetchBrewLatest, fetchLatest, fetchProgramLatest } from '../install/agent-updates'
import { type ClaudeUpdateChannel, claudeUpdateChannel } from '../agents/claude-code'
import type { ProgramVersionCheck } from '../install/binary-install'
import { HostError } from '../errors'
import { t } from '../i18n'
import { QUIT_REASON } from '../system/process-tree'
import type { AgentUpdatesFile } from '../storage'
import type { AgentManagerDeps } from './deps'
import type { Harness } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { updateJson, type UpdateCheck } from './slot'

export class UpdateChecks {
  updateCheck: Promise<UpdateCheck> | null = null
  updateCheckAll = false
  updateAbort: AbortController | null = null
  updateTimer: ReturnType<typeof setTimeout> | null = null
  updateChecksScheduled = false

  registryReadsScheduled = false

  /** The Registry read the timer started, which turning the checks off stops. */
  scheduledRead: AbortController | null = null

  /** The user checked by hand since the checks were turned off, so what that found shows. */
  checkedByHand = false

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'diagnostics' | 'env' | 'fetchLatest' | 'fetchProgramLatest' | 'platform' | 'runProgram'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'accounts' | 'detection' | 'installs' | 'launch' | 'status' | 'versions'
    >,
  ) {}

  /**
   * What an earlier run's update check found, so an update shows without the network, and which
   * version of Kettu's own install runs.
   */
  restoreUpdates(file: AgentUpdatesFile): void {
    for (const [harnessId, entry] of Object.entries(file.agents) as [
      AgentId,
      AgentUpdatesFile['agents'][AgentId],
    ][]) {
      const h = this.core.harnesses.get(harnessId as HarnessId)
      if (!h || !entry) continue
      h.ran = entry.ran ?? null
      h.stay = entry.stay ?? null
      h.failed = entry.failed ?? null
      h.moved = entry.moved ?? null
      if (this.parts.versions.checksUpdates(h)) {
        // A harness with a target is offered it, never what npm named before.
        h.latest = this.parts.versions.targeted(h) ? null : entry.latest
        h.cliLatest = entry.cli ?? null
        h.checkedAt = entry.checkedAt
        h.attemptedAt = entry.attemptedAt
        h.skipped = entry.skipped ?? null
        h.cliSkipped = entry.skippedCli ?? null
      }
      h.rememberedUpdate = updateJson(h)
      this.parts.status.emit(this.core.home(h))
    }
  }

  /** Arms the background checks' timer again, if they run, for what a redetect found. */
  rescheduleUpdateChecks(): void {
    if (this.updateChecksScheduled && !this.core.stopped) {
      if (this.updateTimer) clearTimeout(this.updateTimer)
      this.updateTimer = null
      this.scheduleUpdateChecks()
    }
  }

  /** Stops the checks at quit, and gives the one that runs, which the quit waits for. */
  shutdown(): Promise<UpdateCheck> | null {
    this.updateChecksScheduled = false
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = null
    this.updateAbort?.abort(QUIT_REASON)
    return this.updateCheck
  }

  /**
   * Checks each harness npm publishes once its last check, found or failed, is a day old, but no
   * sooner than a minute after start. Called once the first detection is done, and again after
   * each check.
   */
  scheduleUpdateChecks(): void {
    if (this.core.stopped) return
    this.updateChecksScheduled = true
    if (this.updateTimer || !this.parts.versions.updateChecksOn()) return
    const harnesses = this.checkable()
    if (harnesses.length === 0) return
    const next = Math.min(...harnesses.map((h) => this.checkDue(h)))
    const delayMs = Math.max(this.core.timings.updateDelayMs, next - Date.now())
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null
      void this.runUpdateCheck(false).then(() => this.scheduleUpdateChecks())
    }, delayMs)
    this.updateTimer.unref?.()
  }

  /**
   * The harnesses the daily check asks about: a vendor's own package of Kettu's without a target
   * whose npm was found, and those whose user's program is installed in a way that tells its newer
   * versions. The others Kettu installs follow their target.
   */
  private checkable(): Harness[] {
    return [...this.core.harnesses.values()].filter((h) => {
      const detection = h.detection
      const own = h.def.launch.kind === 'package' && !this.parts.versions.targeted(h)
      if (own && detection?.state === 'available' && detection.adapter?.npm) return true
      return this.canCheckProgram(h)
    })
  }

  /** Whether this host has both a version source and the local tool needed to check `h`'s program. */
  canCheckProgram(h: Harness): boolean {
    const source = this.programSource(h)
    if (!source) return false
    if (source.kind === 'npm') return !!this.deps.env.nodeProbe().npmPath
    return true
  }

  /**
   * Where the user's own program's newer versions are read, by how it was installed: Homebrew for
   * a formula or cask; the vendor's official HTTP release endpoint for standalone/script installs
   * that publish one; npm for a global install of npm, pnpm, bun or yarn, and for any other
   * program its vendor also publishes on npm, at the vendor's dist-tag when its install names one.
   * Null for one whose install route tells none, such as WinGet's, which gets new versions after
   * npm does.
   */
  async readClaudeUpdateChannel(h: Harness): Promise<ClaudeUpdateChannel | undefined> {
    if (h.def.id !== 'claude-code') return undefined
    const slot = this.core.home(h)
    const env = this.parts.launch.startEnv(slot)
    const settings = await this.parts.accounts.readClaudeUserSettings(slot, env)
    return claudeUpdateChannel(settings)
  }

  programSource(
    h: Harness,
    channel?: string,
  ):
    | { kind: 'npm'; package: string; tag?: string }
    | { kind: 'brew'; name: string; cask: boolean }
    | { kind: 'http'; check: ProgramVersionCheck; urls: readonly string[] }
    | null {
    if (!this.parts.versions.userProgram(h)) return null
    const installs = h.def.installs
    const resolvedChannel = channel ?? h.cliChannel ?? undefined
    if (h.cliMethod === 'brew') {
      const caskName = h.cliBrewCask ?? installs?.brewCask
      const name = caskName ?? installs?.brew
      return name ? { kind: 'brew', name, cask: !!caskName } : null
    }
    // WinGet gets new versions after npm does, so npm's would offer an upgrade it cannot make.
    if (h.cliMethod === 'winget') return null
    // Binaries bundled inside a store/desktop app package (such as WindowsApps or macOS `.app`)
    // are updated by that app rather than through Kettu or standalone self-update.
    if (h.cliExternallyManaged) return null
    const httpUrls =
      installs?.versionCheck?.urls(this.deps.platform, process.arch, resolvedChannel) ?? []
    const httpSource =
      installs?.versionCheck && httpUrls.length > 0
        ? ({ kind: 'http', check: installs.versionCheck, urls: httpUrls } as const)
        : null
    if (h.cliMethod === 'script' && httpSource) return httpSource
    const npmPackage = h.cliGlobal
      ? this.parts.detection.programPackage(h)
      : (installs?.npm ?? null)
    const npmTag =
      resolvedChannel && resolvedChannel !== 'latest'
        ? resolvedChannel
        : installs?.npm === npmPackage && installs.npmTag
          ? installs.npmTag
          : undefined
    // Package-manager installs (including legacy local npm wrappers like ~/.claude/local) must
    // follow npm rather than falling back to a standalone native binary release endpoint.
    if (
      h.cliMethod === 'npm' ||
      h.cliMethod === 'pnpm' ||
      h.cliMethod === 'bun' ||
      h.cliMethod === 'yarn'
    ) {
      return npmPackage
        ? {
            kind: 'npm',
            package: npmPackage,
            ...(npmTag ? { tag: npmTag } : {}),
          }
        : null
    }
    const hasNpm = !!this.deps.env.nodeProbe().npmPath
    if (npmPackage && (h.cliGlobal || hasNpm || !httpSource)) {
      return {
        kind: 'npm',
        package: npmPackage,
        ...(npmTag ? { tag: npmTag } : {}),
      }
    }
    return httpSource
  }

  private checkDue(h: Harness): number {
    return (h.attemptedAt ?? 0) + this.core.timings.updateIntervalMs
  }

  /**
   * The user's check (`all`) reads the Registry's listing and asks npm about every harness; the
   * daily one only asks about those due, so one whose check keeps failing waits a day like the
   * others. Never rejects, and a failure keeps the last result. A user's check during a daily one
   * runs after it.
   */
  private runUpdateCheck(all: boolean): Promise<UpdateCheck> {
    if (this.updateCheck && (this.updateCheckAll || !all)) return this.updateCheck
    const before = this.updateCheck
    const run: Promise<UpdateCheck> = (async () => {
      await before
      await this.parts.detection.detectAll()
      if (this.core.stopped) return { checked: 0, failures: [] }
      const now = Date.now()
      // Re-detect local CLIs before fetching remote versions so upgrades done outside Kettu are
      // reflected instead of comparing against the startup cache.
      if (all) {
        await this.parts.detection.refreshHarnesses([...this.core.harnesses.values()], true)
      } else {
        const due = this.checkable().filter((h) => this.checkDue(h) <= now)
        if (due.length > 0) await this.parts.detection.refreshHarnesses(due, true)
      }
      if (this.core.stopped || (!all && !this.parts.versions.updateChecksOn()))
        return { checked: 0, failures: [] }
      const abort = new AbortController()
      this.updateAbort = abort
      const harnesses = this.checkable().filter((h) => all || this.checkDue(h) <= now)
      const [listing, ...results] = await Promise.all([
        all ? this.parts.versions.readListing(abort.signal) : null,
        ...harnesses.map((h) => this.checkHarness(h, abort.signal)),
      ])
      const failures = [...results, ...(all ? [listing] : [])].filter((r) => r !== null)
      return { checked: harnesses.length + (all ? 1 : 0), failures }
    })().finally(() => {
      if (this.updateCheck !== run) return
      this.updateCheck = null
      this.updateCheckAll = false
      this.updateAbort = null
    })
    this.updateCheck = run
    this.updateCheckAll = all
    return run
  }

  private async checkHarness(h: Harness, signal: AbortSignal): Promise<string | null> {
    const { launch } = h.def
    const { platform } = this.deps
    const detection = h.detection
    const npm =
      (detection?.state === 'available' ? detection.adapter?.npm : null) ??
      this.deps.env.nodeProbe().npmPath
    const env = await this.parts.installs.network.toolEnv(h.def.id)
    const channel = await this.readClaudeUpdateChannel(h)
    h.cliChannel = channel ?? null
    const source = this.programSource(h, channel)
    const brew =
      source?.kind === 'brew'
        ? await findCommand('brew', {
            platform,
            env,
            isExecutable: (file) => isExecutableFile(file, platform),
          })
        : null
    const ownPackage = launch.kind === 'package' && !this.parts.versions.targeted(h) && !!npm
    if (!ownPackage && !(source?.kind === 'npm' && npm) && !brew && source?.kind !== 'http') {
      return null
    }
    const shared = {
      env,
      platform,
      cwd: os.homedir(),
      timeoutMs: this.core.timings.updateViewMs,
      signal,
    }
    const fetch = this.deps.fetchLatest ?? fetchLatest
    const range = this.parts.versions.ownRange(h)
    const readCli = async (): Promise<string | null> => {
      if (source?.kind === 'npm' && npm) {
        const words = {
          npm,
          package: source.package,
          ...(range ? { range } : {}),
          ...(source.tag ? { tag: source.tag } : {}),
          cli: null,
        }
        return (await fetch({ ...shared, ...words })).adapterVersion
      }
      if (source?.kind === 'brew' && brew) {
        return fetchBrewLatest({
          ...shared,
          brew,
          name: source.name,
          cask: source.cask,
          ...(this.deps.runProgram ? { run: this.deps.runProgram } : {}),
        })
      }
      if (source?.kind === 'http') {
        return (this.deps.fetchProgramLatest ?? fetchProgramLatest)({
          name: h.def.name,
          urls: source.urls,
          parse: source.check.parse,
          timeoutMs: this.core.timings.updateViewMs,
          signal,
          fetch: this.parts.installs.network.fetchFor(h.def.id),
        })
      }
      return null
    }
    try {
      const [latest, cli] = await Promise.all([
        launch.kind === 'package' && !this.parts.versions.targeted(h) && npm
          ? fetch({
              ...shared,
              npm,
              package: launch.package,
              ...(launch.updates ? { range: launch.updates } : {}),
              cli: CLI_VERSION_SOURCES[h.def.id] ?? null,
            })
          : null,
        readCli(),
      ])
      if (latest) {
        const { unpackedSize, ...update } = latest
        h.latest = update
        if (unpackedSize) h.sizes.set(update.adapterVersion, unpackedSize)
      }
      if (cli) h.cliLatest = cli
      h.checkedAt = Date.now()
      h.attemptedAt = h.checkedAt
      const found = [
        latest
          ? `${latest.adapterVersion}${latest.cliVersion ? `, CLI ${latest.cliVersion}` : ''}`
          : '',
        cli && source
          ? `${source.kind === 'brew' ? source.name : source.kind === 'npm' ? source.package : h.def.id} ${cli}`
          : '',
      ]
      this.deps.diagnostics.event(h.def.id, 'update check', found.filter(Boolean).join('; '))
      this.parts.status.emit(this.core.home(h))
      return null
    } catch (error) {
      const message = (error as Error).message
      if (signal.aborted) return message
      this.deps.diagnostics.log('warn', `${h.def.name}: the update check failed: ${message}`)
      h.attemptedAt = Date.now()
      this.parts.status.emit(this.core.home(h))
      return message
    }
  }

  /** The user's check: resolves with the statuses, or rejects when no harness could be checked. */
  async checkUpdates(): Promise<AgentStatus[]> {
    const { checked, failures } = await this.runUpdateCheck(true)
    if (!this.checkedByHand && !this.parts.versions.updateChecksOn()) {
      this.checkedByHand = true
      for (const slot of this.core.slots.values()) this.parts.status.emit(slot)
    }
    if (checked === 0) throw new HostError('agent_unavailable', t('agent.update.noNpm'))
    if (failures.length === checked) {
      throw new HostError('agent_error', t('agent.update.checkFailed', { reason: failures[0] }))
    }
    return this.parts.status.statuses()
  }
}
