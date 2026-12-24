// Starting an agent: the lazy start, the fallback to another program when the preferred one
// fails, the process and its connection, and what its exit means.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { HarnessReason } from '@shared/agent-host'
import { signsInWithKeyOnly } from '@shared/agents'
import { ensureSharedAgyConfig } from '@shared/antigravity-config-link'
import type { Platform } from '@shared/platform'
import { piPermissionModesEnabled } from '@shared/settings'
import { type AgentId, harnessOf } from '@shared/thread'
import { deleteEnv, type Env, getEnv, isExecutableFile } from '../../../common/node/find-command'
import { formatCommand } from '../../../common/node/quote'
import { canShareHome, ensureSharedHome } from '../../../common/node/shared-agent-home'
import { compareVersions } from '../../../common/node/versions'
import { isAgyPoisonedModelError } from '../acp/agy-model'
import {
  GEMINI_UNVERIFIED_OAUTH_INITIALIZE_MS,
  geminiOAuthAuthError,
  inspectGeminiSavedAuth,
  isGeminiOAuthPromptStderr,
} from '../acp/gemini-auth'
import type { AgentRun, ExitInfo } from '../system/agent-process'
import {
  AGY_ISOLATION_MIN_VERSION,
  sanitizeAgyIsolatedEnv,
  stripAgyFileTokenEnv,
  supportsAgyIsolation,
} from '../antigravity/antigravity-token'
import { EXTENSIONS_FOLDER, type LaunchSpec } from '../catalog'
import { fingerprintClaudeUserConfig } from '../claude/config-fingerprint'
import { fingerprintCodexCatalog, withCodexOriginator } from '../codex/originator'
import { type AgentConnection, type AgentInit, AgentRequestError } from '../connection'
import type { AgentDriver } from '../driver'
import { driverOf, preferredProtocol, protocolFor } from '../drivers'
import { HostError } from '../errors'
import { HostedRun } from '../lifecycle/hosted-run'
import { t } from '../i18n'
import { installsOnStart } from '../install/install-offer'
import { fingerprintOpenCodeUserConfig } from '../opencode/config-fingerprint'
import { applyZCodeEnvCompat, ZCODE_HTTP_PROXY_VAR, ZCODE_NO_PROXY_VAR } from '../zcode/credentials'
import { agentError } from './agent-error'
import type { AgentManagerDeps, AgentRuntime } from './deps'
import { type Harness, InstallCancelled } from './harness'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import type { Detection } from '../catalog'
import { sameStringList, sameStringRecord } from './agent-error'
import { versionAtLeast } from '../../../common/node/versions'

// For diagnostics, which stay in English.
export function describeExit(info: ExitInfo): string {
  if (info.error) return info.error
  if (info.signal) return `was stopped by ${info.signal}`
  return `exited with code ${info.code}`
}

function exitText(agent: string, info: ExitInfo): string {
  if (info.closed) return t('agent.exit.closed', { agent })
  if (info.error) return t('agent.exit.error', { agent, error: info.error })
  if (info.signal) return t('agent.exit.signal', { agent, signal: info.signal })
  return t('agent.exit.code', { agent, code: String(info.code) })
}

/** Removes inherited ZCode-specific proxy variables before applying an explicit per-agent override. */
function stripZCodeProxyEnv(env: Env, platform: Platform): Env {
  const out: Env = { ...env }
  deleteEnv(out, ZCODE_HTTP_PROXY_VAR, platform)
  deleteEnv(out, ZCODE_NO_PROXY_VAR, platform)
  if (platform !== 'win32') {
    deleteEnv(out, ZCODE_HTTP_PROXY_VAR.toLowerCase(), platform)
    deleteEnv(out, ZCODE_NO_PROXY_VAR.toLowerCase(), platform)
  }
  return out
}

/**
 * The version that runs: the handshake's, else the program's, else the user's own CLI's or the
 * installed package's, since Grok names none in its handshake.
 */
export function runningVersion(slot: Slot): string | null {
  const detection = slot.h.detection
  const available = detection?.state === 'available' ? detection : null
  const adapter = available?.adapter ?? null
  return (
    slot.init?.version ??
    slot.h.binaryVersion ??
    available?.cli?.version ??
    (adapter?.current ?? adapter?.fallback)?.version ??
    null
  )
}

export class AgentLaunch {
  constructor(
    private readonly deps: AgentManagerDeps,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'adapters'
      | 'antigravity'
      | 'apiKeys'
      | 'detection'
      | 'externalConfig'
      | 'grok'
      | 'idle'
      | 'options'
      | 'processes'
      | 'roster'
      | 'signIn'
      | 'status'
      | 'versions'
    >,
  ) {}

  /** Starts the agent if needed; rejects with `agent_unavailable` when it cannot run. */
  async ensureReady(agentId: AgentId): Promise<AgentRuntime> {
    // A session keeps its agent, which may have been removed since.
    const slot = this.core.registeredSlot(agentId)
    this.core.assertEnabled(agentId)
    const { h } = slot
    await this.parts.detection.detectAll()
    if (slot.stopping) await slot.stopping
    if (h.installing) await h.installing.catch(() => {})
    this.core.registeredSlot(agentId)
    this.core.assertEnabled(agentId)
    if (slot.runtime) return slot.runtime
    if (slot.starting) return slot.starting
    if (slot.state === 'failed') {
      throw new HostError(
        'agent_unavailable',
        slot.detail ?? t('agent.failedToStart', { agent: slot.name }),
        { agentId, state: 'failed' },
      )
    }
    if (h.detection?.state !== 'available') await this.parts.detection.detect(h)
    const detection = h.detection
    if (detection?.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.notAvailable', { agent: slot.name }),
        {
          agentId,
          state: detection?.state ?? 'not-installed',
          reason: detection?.reason ?? { kind: 'not-installed' },
        },
      )
    }
    if (!detection.spec && !installsOnStart(h.def, detection.adapter)) {
      // Kettu's own copy is gone, and a start no longer installs it unasked.
      throw new HostError('agent_unavailable', t('agent.notInstalled', { agent: slot.name }), {
        agentId,
        state: 'not-installed',
        reason: { kind: 'not-installed' } satisfies HarnessReason,
      })
    }
    return this.start(slot, detection.spec)
  }

  /**
   * Launches `spec`, or installs the adapter first when it is null. A new version that does not
   * start gives way to the install that ran before it.
   */
  private async start(slot: Slot, spec: LaunchSpec | null): Promise<AgentRuntime> {
    const run = (async () => {
      const chosen = spec ?? (await this.parts.adapters.installPackage(slot))
      slot.protocol = preferredProtocol(
        slot.def,
        this.programVersion(slot.h, chosen),
        this.parts.versions.programRule(slot.h),
        slot.preferredFailed,
      )
      try {
        return await this.launch(slot, chosen)
      } catch (error) {
        if (this.leavePreferred(slot, error, chosen)) return this.launch(slot, chosen)
        const previous = await this.fallBack(slot, chosen, error)
        if (!previous) throw error
        return this.launch(slot, previous)
      }
    })()
    slot.starting = run
    try {
      const runtime = await run
      this.ranVersion(slot)
      this.parts.adapters.cleanUpVersions(slot)
      this.parts.idle.sessionsChanged(slot.id)
      return runtime
    } catch (error) {
      const message = (error as Error).message
      // A start the quit stopped did not fail either.
      if (error instanceof InstallCancelled || this.core.stopped || !this.core.has(slot.id)) {
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = null
        this.parts.status.emit(slot)
        throw new HostError('agent_unavailable', message, {
          agentId: slot.id,
          state: slot.state,
        })
      }
      // The SDK it just installed needs a newer CLI than the user's: that is not a failure.
      const detection = slot.h.detection
      if (detection && detection.state !== 'available') {
        slot.state = detection.state
        slot.detail = detection.detail
        this.parts.status.emit(slot)
        throw new HostError('agent_unavailable', detection.detail, {
          agentId: slot.id,
          state: slot.state,
        })
      }
      this.recordFailure(slot)
      slot.state = 'failed'
      slot.detail = message
      this.parts.status.emit(slot)
      throw new HostError('agent_unavailable', slot.detail ?? message, {
        agentId: slot.id,
        state: slot.state,
      })
    } finally {
      slot.starting = null
    }
  }

  /**
   * The version of the program a start runs: as detection read it from the user's program, or of
   * Kettu's own install of a package, which the `spec` it launches names. Null while unknown.
   */
  programVersion(h: Harness, spec: LaunchSpec | null = null): string | null {
    const detection = h.detection
    if (detection?.state !== 'available') return null
    const installed = h.def.launch.kind === 'package' ? (spec?.version ?? null) : null
    return detection.cli?.version ?? h.binaryVersion ?? installed
  }

  /**
   * When a start over the harness's preferred interface fails, the agent starts over its
   * definition's protocol instead, and keeps to it while its program stays that version. False
   * when the start that failed already ran on the definition's protocol.
   */
  private leavePreferred(slot: Slot, error: unknown, spec: LaunchSpec): boolean {
    if (slot.protocol === null) return false
    if (error instanceof InstallCancelled || this.core.stopped || !this.core.has(slot.id))
      return false
    slot.preferredFailed = this.programVersion(slot.h, spec)
    slot.protocol = null
    this.deps.diagnostics.event(
      slot.id,
      'fall back',
      `its own interface did not start: ${(error as Error).message}`,
    )
    return true
  }

  /**
   * When a version of Kettu's own install that never ran fails to start, the install a start runs
   * without it runs instead, and that version is not taken again until the target moves on. Null
   * when no other install is there, so the start fails as any other.
   */
  private async fallBack(slot: Slot, spec: LaunchSpec, error: unknown): Promise<LaunchSpec | null> {
    const { h } = slot
    const { version } = spec
    if (error instanceof InstallCancelled || this.core.stopped || !this.core.has(slot.id))
      return null
    if (!version || (h.ran !== null && compareVersions(version, h.ran) === 0)) return null
    const before = h.failed
    h.failed = { version, reason: (error as Error).message }
    await this.parts.detection.detect(h)
    const detection = h.detection
    const next = detection?.state === 'available' ? detection.spec : null
    if (!next?.version || compareVersions(next.version, version) === 0) {
      h.failed = before
      await this.parts.detection.detect(h)
      return null
    }
    this.deps.diagnostics.event(
      slot.id,
      'fall back',
      `${version} did not start; ${next.version} runs`,
    )
    return next
  }

  /**
   * Notes the version of Kettu's own install a start ran, once it answered. A version that failed
   * before is forgiven once it or a newer one runs.
   */
  private ranVersion(slot: Slot): void {
    const { h } = slot
    const version = slot.launchSpec?.version
    if (!version || version === h.ran) return
    h.ran = version
    if (h.failed && compareVersions(version, h.failed.version) >= 0) h.failed = null
    this.parts.status.emit(slot)
  }

  /** The environment the agent's process starts in. */
  startEnv(slot: Slot): Env {
    // Tells the bridge of an entry Kettu wrote into the agent's own file that this is one of
    // Kettu's sessions, which hands the server itself.
    const base = { ...this.deps.env.agentEnv(slot.id), KETTU_MCP_SESSION: '1' }
    const launchEnv = this.deps.launchEnv?.(slot.id, base) ?? base
    if (slot.def.id === 'antigravity') {
      if (slot.added) {
        const keep = new Set<string>(Object.keys(slot.def.addedEnv ?? {}))
        const keyVar = slot.def.keySignIn?.variable
        if (keyVar && this.deps.envKeyIsSet?.(slot.id, keyVar) === true) {
          keep.add(keyVar)
        }
        return sanitizeAgyIsolatedEnv(launchEnv, this.deps.platform, keep)
      }
      return stripAgyFileTokenEnv(launchEnv, this.deps.platform)
    }
    if (slot.def.id === 'zcode') {
      // Map standard proxy vars to ZCODE_HTTP_PROXY / ZCODE_NO_PROXY; clear inherited ZCODE_*
      // proxy vars first when the user set an explicit per-agent proxy override.
      const override = this.deps.settings().agentProxies?.[slot.id]
      const zcodeEnv =
        override && override.mode !== 'follow'
          ? stripZCodeProxyEnv(launchEnv, this.deps.platform)
          : launchEnv
      return applyZCodeEnvCompat(zcodeEnv, this.deps.platform)
    }
    return slot.added && slot.def.addedEnv ? { ...launchEnv, ...slot.def.addedEnv } : launchEnv
  }

  private async launch(slot: Slot, spec: LaunchSpec): Promise<AgentRuntime> {
    const { diagnostics } = this.deps
    const agentId = slot.id
    // A program picked in Settings is asked its version in the background, and a driver that
    // goes by the version would take one not answered yet for the oldest.
    if (
      (this.driver(slot).kind === 'hosted' && !slot.h.detection?.cli) ||
      (slot.def.id === 'antigravity' && slot.added)
    ) {
      await slot.h.binaryVersionAsked
    }
    if (slot.def.id === 'antigravity' && slot.added) {
      const knownVersion = this.programVersion(slot.h, spec)
      if (knownVersion && !supportsAgyIsolation(knownVersion)) {
        throw new HostError(
          'agent_unavailable',
          t('agent.agyIsolationTooOld', {
            version: knownVersion,
            minVersion: AGY_ISOLATION_MIN_VERSION,
          }),
        )
      }
      const p = this.deps.platform === 'win32' ? path.win32 : path.posix
      await mkdir(p.join(slot.added.configDir, '.gemini', 'antigravity-cli'), {
        recursive: true,
        mode: 0o700,
      })
      if (slot.added.sharedConfig) {
        await ensureSharedAgyConfig(slot.added.configDir, { platform: this.deps.platform })
      }
    }
    if (slot.added?.sharedConfig && canShareHome(slot.def.id)) {
      // Folders the default account gained since the last start are linked before this one.
      await ensureSharedHome(slot.def.id, slot.added.configDir, {
        platform: this.deps.platform,
      }).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not share ${slot.def.id}'s folder with ${agentId}: ${(error as Error).message}`,
        )
      })
    }
    const baseEnv = this.startEnv(slot)
    const env =
      protocolFor(slot.def, this.deps, slot.protocol) === 'codex-app-server'
        ? await withCodexOriginator(baseEnv, {
            platform: this.deps.platform,
            specEnv: spec.env,
          })
        : baseEnv
    this.core.registeredSlot(agentId)
    this.core.assertEnabled(agentId)
    if (this.core.stopped) throw new Error(t('agent.hostStopping', { agent: slot.name }))
    const mergedStartEnv = spec.env ? { ...env, ...spec.env } : env
    const geminiSavedAuth =
      slot.def.id === 'gemini'
        ? await inspectGeminiSavedAuth({
            env: mergedStartEnv,
            home: this.core.ownHome(slot),
            platform: this.deps.platform,
          })
        : null
    if (geminiSavedAuth && !geminiSavedAuth.ok) {
      this.parts.signIn.authRequired(slot.id, {
        credentialExpired: geminiSavedAuth.reason === 'expired',
      })
      throw agentError(geminiOAuthAuthError(geminiSavedAuth.reason))
    }
    slot.state = 'starting'
    slot.detail = null
    slot.progress.clear()
    slot.runStderr.clear()
    slot.lastExit = null
    slot.lastChildExit = null
    slot.intentionalStop = false
    slot.launchSpec = spec
    slot.launchConfig = this.parts.roster.configIn(slot, env)
    this.parts.status.emit(slot)
    diagnostics.event(agentId, 'start', formatCommand(spec.display, this.deps.platform))
    const folderConfigOff = await this.folderConfigOff(slot, env)
    const folderConfigOffArgs = this.folderConfigOffArgs(slot, spec)
    const openCodeStartEnv = mergedStartEnv
    const openCodeStartSnapshot =
      slot.def.id === 'opencode'
        ? await fingerprintOpenCodeUserConfig({
            getEnv: (name) => getEnv(openCodeStartEnv, name, this.deps.platform),
            home: this.parts.externalConfig.openCodeHome(openCodeStartEnv),
            platform: this.deps.platform,
          })
        : null
    const codexStartSnapshot =
      slot.def.id === 'codex'
        ? await fingerprintCodexCatalog(env, {
            platform: this.deps.platform,
            home: this.parts.externalConfig.openCodeHome(openCodeStartEnv),
            specEnv: spec.env,
          })
        : null
    const claudeStartSnapshot =
      slot.def.id === 'claude-code'
        ? await fingerprintClaudeUserConfig({
            getEnv: (name) => getEnv(openCodeStartEnv, name, this.deps.platform),
            home: this.parts.externalConfig.openCodeHome(openCodeStartEnv),
            platform: this.deps.platform,
            chosen: this.core.chosenFolder(slot),
          })
        : null
    const { launched, connection } = this.connect(
      slot,
      spec,
      env,
      folderConfigOff,
      folderConfigOffArgs,
    )
    void launched.exited.then((info) => this.onExit(slot, launched, connection, info))

    const abort = new AbortController()
    const geminiUnverifiedOAuth =
      geminiSavedAuth?.ok === true && geminiSavedAuth.localOAuthUnverified === true
    const timeoutMs = geminiUnverifiedOAuth
      ? Math.min(this.core.timings.initializeMs, GEMINI_UNVERIFIED_OAUTH_INITIALIZE_MS)
      : this.core.timings.initializeMs
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const init = await Promise.race([
        connection.initialize(this.deps.appVersion, abort.signal),
        new Promise<never>((_, reject) => {
          if (slot.def.id === 'gemini') {
            slot.onStartAuthPrompt = () => {
              abort.abort()
              reject(geminiOAuthAuthError('missing'))
            }
          }
          timer = setTimeout(() => {
            abort.abort()
            reject(
              geminiUnverifiedOAuth
                ? geminiOAuthAuthError('missing')
                : new Error(
                    t('agent.initializeTimeout', {
                      agent: slot.name,
                      seconds: String(timeoutMs / 1000),
                    }),
                  ),
            )
          }, timeoutMs)
        }),
        launched.exited.then((info): never => {
          const tail = slot.progress.lastLines(3).join(' ')
          const exit = exitText(slot.name, info)
          throw new Error(`${t('agent.exitedBeforeReady', { exit })}${tail ? ` ${tail}` : ''}`)
        }),
      ])
      this.core.registeredSlot(agentId)
      if (
        slot.def.id === 'antigravity' &&
        slot.added &&
        init.version &&
        !supportsAgyIsolation(init.version)
      ) {
        throw new HostError(
          'agent_unavailable',
          t('agent.agyIsolationTooOld', {
            version: init.version,
            minVersion: AGY_ISOLATION_MIN_VERSION,
          }),
        )
      }
      const runtime: AgentRuntime = {
        agentId,
        connection,
        init,
        kettu: this.parts.roster.kettuOn(agentId),
      }
      slot.init = init
      // The state file keeps booleans; how an agent titles its sessions comes with `initialize`.
      const remembered: Partial<AgentInit['capabilities']> = { ...init.capabilities }
      delete remembered.ownTitles
      // 握手本身不返回 version 时回退到已探测到的运行版本，避免重启后丢失能力缓存。
      const rememberedVersion = init.version ?? runningVersion(slot)
      slot.initRecord = rememberedVersion
        ? { version: rememberedVersion, capabilities: remembered }
        : null
      slot.runtime = runtime
      slot.proxyRestartPending = false
      slot.unhealthyRestartPending = false
      if (openCodeStartSnapshot) {
        slot.openCodeRuntimeFingerprint = openCodeStartSnapshot.fingerprint
        slot.openCodeRuntimeProjectFingerprints.clear()
        slot.openCodeRestartPending = false
        slot.openCodeProbedFingerprint = null
      }
      if (codexStartSnapshot) {
        slot.codexRuntimeFingerprint = codexStartSnapshot.fingerprint
        slot.codexRestartPending = false
        slot.codexProbedFingerprint = null
      }
      if (claudeStartSnapshot) {
        slot.claudeRuntimeFingerprint = claudeStartSnapshot.fingerprint
        slot.claudeRuntimeConfigDir = claudeStartSnapshot.configDir
        slot.claudeRuntimeProjectFingerprints.clear()
        slot.claudeRefreshPending = false
        slot.claudeRestartPending = false
        slot.claudeProbedFingerprint = null
      }
      slot.state = 'ready'
      slot.detail = null
      if (init.capabilities.authStatus && connection.readAuthStatus) {
        try {
          await connection.readAuthStatus()
        } catch (error) {
          diagnostics.log('warn', `${slot.name}: auth/status failed: ${(error as Error).message}`)
        }
      }
      if (slot.def.id === 'grok') {
        await this.parts.grok
          .readGrokSignIn(slot, connection, init, false)
          .catch((error: unknown) => {
            diagnostics.log(
              'warn',
              `${slot.name}: its sign-in read failed: ${(error as Error).message}`,
            )
          })
      }
      if (slot.def.id === 'codebuddy' && !signsInWithKeyOnly(agentId)) {
        await this.parts.signIn.readCodebuddySignIn(slot, connection).catch((error: unknown) => {
          diagnostics.log(
            'warn',
            `${slot.name}: its user info read failed: ${(error as Error).message}`,
          )
        })
      }
      if (slot.def.id === 'glm') {
        await this.parts.apiKeys.readGlmSignIn(slot)
      }
      if (slot.def.id === 'zcode') {
        await this.parts.apiKeys.readZCodeSignIn(slot)
      }
      await this.parts.apiKeys.signInWithKey(slot, connection, init, env)
      void this.parts.antigravity.readSignInMethod(slot)
      diagnostics.event(agentId, 'ready', init.version ?? undefined)
      this.parts.status.emit(slot)
      if (slot.optionsRefreshPending) {
        slot.optionsRefreshPending = false
        this.parts.options.scheduleOptionsRefresh(slot)
      }
      return runtime
    } catch (error) {
      slot.intentionalStop = true
      connection.close()
      const info = await launched.stop(this.parts.processes.tools())
      if (!launched.hasExited) this.parts.processes.letGo(slot, launched, info)
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        this.parts.signIn.authRequired(slot.id, {
          credentialExpired: /\bexpired\b/i.test(error.message),
        })
        throw agentError(error)
      }
      throw error instanceof AgentRequestError
        ? new Error(t('agent.initializeFailed', { agent: slot.name, reason: error.message }))
        : error
    } finally {
      slot.onStartAuthPrompt = null
      if (timer) clearTimeout(timer)
    }
  }

  driver(slot: Slot): AgentDriver {
    return driverOf(slot.def, this.deps, slot.protocol)
  }

  /**
   * Resolves the CLI executable from a harness detection when compatible with the running spec:
   * - package/library harnesses (e.g. Claude Code) require the same loaded SDK entry (`spec.command`)
   * - binary harnesses (e.g. Pi, ZCode) require matching launch args and env so swapping the
   *   executable path alone stays valid without a full agent restart.
   */
  private detectedCli(
    slot: Slot,
    spec: LaunchSpec,
    detection: Detection | null,
  ):
    | { ok: true; path: string }
    | {
        ok: false
        needsRestart: boolean
        keepStarted?: boolean
        found: string | null
        reason: string
      } {
    const { h } = slot
    if (detection?.state !== 'available') {
      return {
        ok: false,
        needsRestart: false,
        found: null,
        reason: detection?.detail ?? t('agent.notAvailable', { agent: slot.name }),
      }
    }
    const detectedSpec = detection.spec ?? detection.adapter?.fallback?.spec ?? null
    if (slot.def.launch.kind === 'binary') {
      const found = detectedSpec?.command?.trim() || null
      if (
        found &&
        detectedSpec &&
        sameStringList(detectedSpec.args, spec.args) &&
        sameStringRecord(detectedSpec.env, spec.env)
      ) {
        return { ok: true, path: found }
      }
      return {
        ok: false,
        needsRestart: found !== null,
        found,
        reason: found
          ? t('agent.cliRestart', { agent: h.def.name, path: found })
          : t('agent.notAvailable', { agent: slot.name }),
      }
    }
    const found =
      detectedSpec?.cli?.trim() ||
      detection.cli?.path?.trim() ||
      (h.def.cli?.variable && detectedSpec?.env
        ? getEnv(detectedSpec.env, h.def.cli.variable, this.deps.platform)?.trim() || null
        : null)
    // A CLI that needs another install of the SDK than the running one cannot be swapped in.
    if (found && detectedSpec?.command === spec.command) {
      return { ok: true, path: found }
    }
    // An available package detection with no separate CLI path (e.g. bundled/env-injected CLI)
    // stays on the started executable while it remains on disk.
    if (!found && detectedSpec?.command === spec.command) {
      return {
        ok: false,
        needsRestart: false,
        keepStarted: true,
        found: null,
        reason: t('agent.notAvailable', { agent: slot.name }),
      }
    }
    return {
      ok: false,
      needsRestart: found !== null,
      found,
      reason: found
        ? t('agent.cliRestart', { agent: h.def.name, path: found })
        : t('agent.notAvailable', { agent: slot.name }),
    }
  }

  /**
   * A hosted agent's user CLI to start a process with: follows the harness's latest detected
   * program (so changing `binaryPath` in Settings takes effect on new sessions without restarting
   * running ones), or re-detects if the target disappeared or settings changed. Concurrent starts
   * share one detection.
   */
  private currentCli(slot: Slot, spec: LaunchSpec): (started: string) => Promise<string> {
    let finding: Promise<string> | null = null
    return async (started) => {
      const { h } = slot
      if (h.detecting) await h.detecting
      const configuredBinary = this.deps.settings().agents[h.def.id]?.binaryPath ?? null
      const detectionStale =
        h.detection !== null &&
        h.detectedBinaryPath !== undefined &&
        h.detectedBinaryPath !== configuredBinary
      if (!detectionStale && h.detection !== null) {
        const resolved = this.detectedCli(slot, spec, h.detection)
        if (resolved.ok && (await isExecutableFile(resolved.path, this.deps.platform))) {
          if (resolved.path !== started) {
            this.deps.diagnostics.event(slot.id, 'cli changed', `${started} -> ${resolved.path}`)
          }
          return resolved.path
        }
        // Keep running on the loaded SDK when only the SDK package updated in the background and
        // the CLI path itself did not change, or when the detection carries no external CLI path.
        if (
          !resolved.ok &&
          slot.def.launch.kind === 'package' &&
          ((resolved.needsRestart && resolved.found === started) || resolved.keepStarted) &&
          (await isExecutableFile(started, this.deps.platform))
        ) {
          return started
        }
      } else if (!detectionStale && h.detection === null && !configuredBinary) {
        if (await isExecutableFile(started, this.deps.platform)) return started
      }
      finding ??= this.findCliAgain(slot, spec, started).finally(() => (finding = null))
      return finding
    }
  }

  private async findCliAgain(slot: Slot, spec: LaunchSpec, previous: string): Promise<string> {
    const { h } = slot
    this.parts.detection.forgetCliVersions()
    await this.parts.detection.detect(h)
    const resolved = this.detectedCli(slot, spec, h.detection)
    if (resolved.ok) {
      if (resolved.path !== previous) {
        const stillThere = await isExecutableFile(previous, this.deps.platform)
        this.deps.diagnostics.event(
          slot.id,
          stillThere ? 'cli changed' : 'cli moved',
          stillThere
            ? `${previous} -> ${resolved.path}`
            : `${previous} is gone; ${resolved.path} runs`,
        )
      }
      return resolved.path
    }
    if (
      slot.def.launch.kind === 'package' &&
      ((resolved.needsRestart && resolved.found === previous) || resolved.keepStarted) &&
      (await isExecutableFile(previous, this.deps.platform))
    ) {
      return previous
    }
    const stillThere = await isExecutableFile(previous, this.deps.platform)
    throw new AgentRequestError(
      'agent_error',
      stillThere
        ? resolved.reason
        : t('agent.cliGone', { agent: h.def.name, path: previous, reason: resolved.reason }),
    )
  }

  /**
   * Starts the agent through its protocol's driver: over the stdio of the process the launcher
   * spawns, or as a run in the host whose processes are recorded and stopped as the agent's own.
   */
  /** What turns the folder's own config off for an `acp-folders` agent, its files written first. */
  private async folderConfigOff(slot: Slot, env: Env): Promise<Record<string, string> | null> {
    const off = slot.def.folderConfigOff
    if (!off) return null
    if (typeof off !== 'function') return { ...off }
    const dir = path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id)
    return off(dir, env, this.deps.platform)
  }

  /**
   * The launch arguments that turn the folder's own config off, unless the program is known to be
   * older than the version that takes them, which would refuse to start with them.
   */
  private folderConfigOffArgs(slot: Slot, spec: LaunchSpec): string[] | null {
    const off = slot.def.folderConfigOffArgs
    if (!off) return null
    const version = spec.version ?? slot.h.detection?.cli?.version ?? slot.h.binaryVersion
    return version && !versionAtLeast(version, off.since) ? null : [...off.args]
  }

  private connect(
    slot: Slot,
    spec: LaunchSpec,
    env: Env,
    folderConfigOff: Record<string, string> | null = null,
    folderConfigOffArgs: string[] | null = null,
  ): { launched: AgentRun; connection: AgentConnection } {
    const driver = this.driver(slot)
    const home = this.core.ownHome(slot)
    const context = {
      def: slot.def,
      hooks: this.parts.accounts.connectionHooks(slot),
      spec,
      env,
      platform: this.deps.platform,
      ...(home ? { home } : {}),
    }
    if (driver.kind === 'process') {
      const folder = this.parts.roster.folderArgs(slot)
      const run = folder.length > 0 ? { ...spec, args: [...spec.args, ...folder] } : spec
      const launched = this.deps.launcher.launch(slot.def, run, env, {
        stderr: (text) => this.onStderr(slot, text),
        event: (event, detail) => this.deps.diagnostics.event(slot.id, event, detail),
      })
      slot.launched = launched
      if (launched.pid !== null) {
        this.deps.trees?.launched({ pid: launched.pid, startedAt: launched.startedAt })
      }
      this.parts.processes.emitProcesses()
      return {
        launched,
        connection: driver.connect(launched.transport, {
          ...context,
          ...(launched.pid !== null
            ? { process: { pid: launched.pid, startedAt: launched.startedAt } }
            : {}),
        }),
      }
    }
    const run = new HostedRun(this.deps.platform, this.parts.processes.hostedHooks(slot))
    slot.launched = run
    let connection: AgentConnection
    try {
      connection = driver.connect({
        ...context,
        spec,
        env,
        platform: this.deps.platform,
        spawn: run.spawn,
        currentCli: this.currentCli(slot, spec),
        cliVersion: slot.h.detection?.cli?.version ?? slot.h.binaryVersion,
        kettuDir: path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id),
        nodeRuntime: this.deps.nodeRuntime,
        clineHostPath: this.deps.clineHostPath ?? null,
        ...(this.deps.claudeSettingsDir ? { claudeSettingsDir: this.deps.claudeSettingsDir } : {}),
        ...(folderConfigOff ? { folderConfigOff } : {}),
        ...(folderConfigOffArgs ? { folderConfigOffArgs } : {}),
        piPermissionModes: () => piPermissionModesEnabled(this.deps.settings()),
      })
    } catch (error) {
      slot.launched = null
      throw error
    }
    run.attach(connection)
    return { launched: run, connection }
  }

  private onExit(
    slot: Slot,
    launched: AgentRun,
    connection: AgentConnection,
    info: ExitInfo,
  ): void {
    const agentId = slot.id
    this.deps.diagnostics.event(agentId, 'exit', describeExit(info))
    void this.parts.processes.reapTree(slot, launched)
    connection.close()
    if (this.parts.processes.forgetGivenUp(launched)) {
      // Only while the agent runs, since launchSpec also matches a start that failed initialize.
      if (!this.core.stopped && !this.parts.processes.givenUpRuns(slot) && slot.runtime)
        this.parts.adapters.cleanUpVersions(slot)
    }
    if (slot.launched !== launched) return
    slot.launched = null
    slot.runtime = null
    this.parts.externalConfig.clearOpenCodeRuntimeState(slot)
    this.parts.externalConfig.clearCodexRuntimeState(slot)
    this.parts.externalConfig.clearClaudeRuntimeState(slot)
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    if (!slot.starting) {
      slot.optionsRefreshPending = false
      slot.agyOptionsRefreshPending = false
    }
    this.parts.processes.emitProcesses()
    if (slot.intentionalStop || slot.starting) {
      // A stop we asked for, or a start that failed and reports itself.
      if (!slot.starting) {
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = null
        this.parts.status.emit(slot)
      }
      return
    }
    // Nothing restarts it: its sessions go back to closed, and the next one used starts it.
    slot.lastExit = { at: Date.now(), info }
    this.core.hooks.agentExited(agentId, info)
    if (this.recordFailure(slot)) {
      slot.state = 'failed'
      slot.detail = t('agent.stoppedTooOften', {
        detail: t('agent.exited', { exit: exitText(slot.name, info) }),
        count: this.core.timings.maxFailures,
      })
    } else {
      slot.state = slot.h.detection?.state ?? 'available'
      slot.detail = null
    }
    this.parts.status.emit(slot)
  }

  private recordFailure(slot: Slot): boolean {
    const now = Date.now()
    slot.failures = slot.failures.filter((at) => now - at < this.core.timings.failureWindowMs)
    slot.failures.push(now)
    return slot.failures.length >= this.core.timings.maxFailures
  }

  /** Clears `failed` and starts the agent again when live sessions need it. */
  async retry(agentId: AgentId): Promise<void> {
    const slot = this.core.registeredSlot(agentId)
    if (slot.state === 'failed') {
      slot.failures = []
      slot.state = 'available'
      slot.detail = null
      slot.preferredFailed = null
      await this.parts.detection.detect(slot.h)
    }
    if (this.core.hooks.liveSessions(agentId) > 0 && !slot.runtime) await this.ensureReady(agentId)
  }

  onStderr(slot: Slot, text: string): void {
    this.deps.diagnostics.stderr(slot.id, text)
    slot.runStderr.push(text)
    if (
      harnessOf(slot.id) === 'antigravity' &&
      slot.runtime &&
      !this.core.stopped &&
      isAgyPoisonedModelError(text)
    ) {
      this.deps.diagnostics.event(slot.id, 'agy model table error', text.trim().slice(0, 200))
      if (
        !slot.runtime.init.capabilities.closeSession ||
        this.core.hooks.liveSessions(slot.id) === 0
      ) {
        slot.unhealthyRestartPending = true
        if (this.core.hooks.liveSessions(slot.id) === 0) {
          this.parts.idle.scheduleUnhealthyPendingFlush(slot)
        }
      }
    }
    if (slot.state === 'starting') {
      if (slot.def.id === 'gemini' && slot.onStartAuthPrompt && isGeminiOAuthPromptStderr(text)) {
        const trigger = slot.onStartAuthPrompt
        slot.onStartAuthPrompt = null
        trigger()
      }
      this.onProgress(slot, text)
    }
  }

  /** npm's output while installing, or the agent's stderr while starting. */
  onProgress(slot: Slot, text: string): void {
    if (slot.state === 'installing') this.deps.diagnostics.stderr(slot.id, text)
    slot.progress.push(text)
    // Progress lines arrive fast while npm downloads; a few status events a second is enough.
    slot.progressTimer ??= setTimeout(() => {
      slot.progressTimer = null
      this.parts.status.emit(slot)
    }, this.core.timings.progressMs)
  }
}
