// Antigravity's account: its sign-in, its plan, the reads of its limits that wait until it is idle,
// and its own sign-in window.

import type { PlanLimit } from '@shared/agent-host'
import { mkdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentStatus, AgyFolderProbe } from '@shared/agent-host'
import { ensureSharedAgyConfig } from '@shared/antigravity-config-link'
import type { AgentId } from '@shared/thread'
import { getEnv } from '../../../common/node/find-command'
import { pathKey } from '../../../common/node/paths'
import { versionAtLeast } from '../../../common/node/versions'
import { AntigravityLoginManager } from '../antigravity/antigravity-login'
import {
  AGY_ISOLATION_MIN_VERSION,
  antigravityUsageProbeHome,
  isAgyTransientNetworkError,
  probeAntigravityFolder,
  readAgyLogIdentity,
  readDefaultAgyObservedIdentity,
  supportsAgyIsolation,
} from '../antigravity/antigravity-token'
import {
  antigravityAuthFailureKind,
  antigravityLimitsErrorAction,
  readAntigravityUsage,
} from '../antigravity/antigravity-usage'
import { AgentRequestError } from '../connection'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { withHome } from '../system/shell-env'
import {
  ANTIGRAVITY_ACP_USAGE_VERSION,
  ANTIGRAVITY_USAGE_VERSION,
  antigravityAuthStateFile,
  antigravityLimitsRead,
  antigravitySignInMethod,
} from '../vendor-usage/antigravity'
import type { VendorUsage } from '../vendor-usage/common'
import { accountIdentityChanged, accountSnapshot } from './account-changes'
import { agentError } from './agent-error'
import type { AgentManagerDeps } from './deps'
import { EXPIRED_LIMITS_DEBOUNCE_MS, throughGateway } from './limits'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import {
  antigravityLimitsExpectMultipleModels,
  antigravityQuotaSignature,
  antigravityQuotaGroupsChanged,
  antigravityQuotaGroupsShrank,
} from '../vendor-usage/antigravity'
import { validAgyModelChoices } from '../acp/agy-model'
import type { AgyObservedIdentity } from '../antigravity/antigravity-token'
import { readAgyHomeTokenSummary } from '../antigravity/antigravity-token'
import { antigravityTierMultiple } from '../vendor-usage/antigravity'

/** Rate limit for repeated diagnostic events while Antigravity plan limit reads remain deferred. */
const DEFERRED_LIMITS_LOG_INTERVAL_MS = 15 * 60_000

export class AntigravityAccounts {
  /** 待在微任务中补刷配额的 Antigravity 目录映射，记录是否需在空闲后主动跟进刷新。 */
  private readonly deferredLimitsHomes = new Map<
    string,
    { triggerFresh: boolean; becameIdle: boolean }
  >()
  private readonly agyLogin = new AntigravityLoginManager()

  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'adaptersDir'
      | 'diagnostics'
      | 'env'
      | 'envKeyIsSet'
      | 'platform'
      | 'reportsDir'
      | 'runProgram'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'detection'
      | 'idle'
      | 'launch'
      | 'limits'
      | 'options'
      | 'processes'
      | 'roster'
      | 'signIn'
      | 'status'
    >,
  ) {}

  /**
   * Removes the registry's ACP server Kettu once downloaded to read Google Antigravity's plan
   * limits, with its session's record, from Kettu's own folder.
   */
  async removeAntigravityUsageServer(): Promise<void> {
    const folder = path.join(this.deps.adaptersDir, 'antigravity')
    await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
      const message = (error as Error).message
      this.deps.diagnostics.log('warn', `could not remove ${folder}: ${message}`)
    })
  }

  /**
   * Google Antigravity's quota groups, read via `agy usage --json` (1.5.22+) with automatic
   * fallback to `agy -p "/usage" --output-format json` on older CLI versions.
   * Respects version gates, busy-session deferral, and full multi-account file isolation:
   * - Added isolated accounts run with `sanitizeAgyIsolatedEnv`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`,
   *   and `HOME`/`USERPROFILE` pointing at their own folder, and never spawn `agy` when no local
   *   token file is present or when `agy < 1.5.16`.
   * - The default account strips `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` so it continues reading the
   *   system keyring, and probes sign-in via a hidden ACP session first when unknown so signed-out
   *   accounts never trigger a browser window on older `agy` versions.
   * - Non-forced reads stay deferred while sessions sharing the same account home are busy,
   *   because `agy usage --json` still starts the embedded language server and runs startup
   *   interrupted-conversation recovery (`antigravity-cli#1884`, verified on `agy 1.5.23`).
   */
  async readAntigravityLimits(slot: Slot, force = false, probePlan = false): Promise<void> {
    await slot.h.binaryVersionAsked
    const { ownHome, home } = this.antigravityHome(slot)
    const detection = slot.h.detection
    const version =
      slot.init?.version ??
      this.parts.launch.programVersion(
        slot.h,
        detection?.state === 'available' ? detection.spec : null,
      )
    if (ownHome && version && !supportsAgyIsolation(version)) {
      throw new HostError(
        'agent_unavailable',
        t('agent.agyIsolationTooOld', {
          version,
          minVersion: AGY_ISOLATION_MIN_VERSION,
        }),
      )
    }
    if (!versionAtLeast(version, ANTIGRAVITY_USAGE_VERSION)) return

    const beforeSync = await this.syncAntigravityIdentity(slot)
    let method = beforeSync.method
    if (beforeSync.accountSwitched || slot.agyPlanNeedsRefresh) {
      await this.releaseAfterAntigravitySwitch(slot)
    }
    // Isolated probe accounts (added accounts and file-backed default accounts) run `agy usage --json`
    // in a probe home without `conversations/`, avoiding races with active ACP sessions. Keyring-backed
    // default accounts prefer in-process ACP `/usage` on agy 1.5.31+ while busy, or defer.
    if (this.antigravityUsageBusy(slot)) {
      if (antigravityLimitsRead(method) === 'none') return
      if (!force && this.antigravityHasNoPlan(slot, method)) return
      let triedAcp = false
      if ((!force || !probePlan) && this.canReadAntigravityOverAcp(slot)) {
        triedAcp = true
        const liveLimits = await slot.runtime!.connection.readLiveLimits!([...slot.limits.values()])
        if (liveLimits) {
          if (liveLimits.length > 0) {
            this.parts.limits.applyVendorUsage(
              slot,
              { limits: liveLimits, balances: slot.balances },
              Date.now(),
            )
            return
          }
          if (!force) {
            this.noteAntigravityEmptyLiveLimits(slot)
            return
          }
        }
      }
      if (!force) {
        this.deferAntigravityLimits(slot, triedAcp)
        return
      }
    }
    let signInProbed = false
    if (ownHome) {
      if (antigravityLimitsRead(method) === 'none') return
      if (!slot.agyTokenPresent) {
        this.parts.signIn.authRequired(slot.id)
        throw new HostError('auth_required', t('agent.antigravitySignedOut', { agent: slot.name }))
      }
    } else {
      if ((method === null && !slot.signInAnswered) || slot.signIn === 'required') {
        method = await this.askAntigravitySignIn(slot)
        signInProbed = true
      }
      const read = antigravityLimitsRead(method)
      if (read === 'none') return
      if (read === 'unknown') {
        if (!force) return
        throw new HostError('agent_error', t('agent.antigravityNoPlan', { agent: slot.name }))
      }
    }

    const command = this.parts.roster.display(slot)
    const program = this.parts.roster.binaryProgram(slot)
    const args: string[] = []
    for (let i = 0; i < command.args.length; i++) {
      const arg = command.args[i]!
      if (arg === 'acp') continue
      if (arg === '--gemini-dir' || arg === '--gemini_dir' || arg === '--app-data-dir') {
        i++
        continue
      }
      args.push(arg)
    }
    const baseEnv = { ...this.parts.launch.startEnv(slot), ...command.env }
    const env = ownHome ? withHome(baseEnv, ownHome, this.deps.platform) : baseEnv
    await mkdir(this.deps.reportsDir, { recursive: true })
    let isolatedTokenHome: string | null = ownHome
    if (!ownHome && this.antigravityUsesIsolatedProbe(slot)) {
      const tokenSummary = await readAgyHomeTokenSummary(home, this.deps.platform)
      if (tokenSummary.usable) {
        isolatedTokenHome = home
      } else {
        slot.agyUsesFileStorage = false
      }
    }
    // Re-check busy status right before spawning `agy usage --json` (including if a default-account
    // file token became unavailable above and fell back to the shared home).
    if (!force && this.antigravityUsageBusy(slot)) {
      let triedAcp = false
      if (this.canReadAntigravityOverAcp(slot)) {
        triedAcp = true
        const liveLimits = await slot.runtime!.connection.readLiveLimits!([...slot.limits.values()])
        if (liveLimits) {
          if (liveLimits.length > 0) {
            this.parts.limits.applyVendorUsage(
              slot,
              { limits: liveLimits, balances: slot.balances },
              Date.now(),
            )
            return
          }
          this.noteAntigravityEmptyLiveLimits(slot)
          return
        }
      }
      this.deferAntigravityLimits(slot, triedAcp)
      return
    }
    const now = Date.now()
    let usage: VendorUsage
    try {
      usage = await readAntigravityUsage(
        {
          name: slot.name,
          program,
          args,
          env,
          cwd: this.deps.reportsDir,
          platform: this.deps.platform,
          timeoutMs: 30_000,
          version,
          isolatedTokenHome,
          ...(this.deps.runProgram ? { run: this.deps.runProgram } : {}),
        },
        now,
      )
    } catch (error) {
      throw await this.antigravityLimitsError(slot, error, { force, ownHome })
    }
    // `agy -p "/usage"` authenticates with the active keyring/file token and writes the observed
    // email into a fresh CLI log; sync identity before merging limits so an external account switch
    // clears stale limits and plan labels immediately.
    const afterSync = await this.syncAntigravityIdentity(slot)
    if (afterSync.accountSwitched) {
      await this.releaseAfterAntigravitySwitch(slot)
    }
    const beforeLimits = [...slot.limits.values()]
    // 拿到最新配额后先立即推送给前端，避免被后续的套餐探测或空闲进程重启阻塞展示。
    this.parts.limits.applyVendorUsage(slot, usage, now, { skipOptionsRefresh: true })
    const afterLimits = [...slot.limits.values()]
    const quotaChanged = antigravityQuotaGroupsChanged(beforeLimits, afterLimits)
    const quotaShrank = antigravityQuotaGroupsShrank(beforeLimits, afterLimits)
    const catalogStale = force
      ? this.isAntigravityCatalogStaleForLimits(slot)
      : this.shouldAutoReprobeStaleAntigravityCatalog(slot)
    const shouldProbePlan =
      afterSync.accountSwitched ||
      slot.agyPlanNeedsRefresh ||
      (probePlan && !signInProbed) ||
      quotaChanged ||
      catalogStale
    if (shouldProbePlan) {
      if (catalogStale) {
        slot.agyStaleCatalogProbedSignature = antigravityQuotaSignature(afterLimits)
      }
      const epochBeforeProbe = slot.agyStateEpoch
      const probed = await this.probeAntigravityPlan(slot, {
        restartIdle: probePlan && !afterSync.accountSwitched,
        allowShrink: afterSync.accountSwitched || quotaShrank,
        limitsSnapshot: afterLimits,
        limitsAuthoritative: true,
      })
      if (!probed && slot.runtime?.init.capabilities.authStatus && (quotaChanged || catalogStale)) {
        if (afterSync.accountSwitched || quotaShrank) slot.agyOptionsAllowShrink = true
        this.parts.options.scheduleOptionsRefresh(slot)
      }
      // Restore freshly read limits or balances if a plan change cleared them during the probe.
      if (
        (usage.limits.length > 0 || usage.balances.length > 0) &&
        slot.signIn !== 'required' &&
        !throughGateway(slot) &&
        (slot.agyStateEpoch !== epochBeforeProbe ||
          (slot.limits.size === 0 && slot.balances.length === 0))
      ) {
        this.parts.limits.applyVendorUsage(slot, usage, now, { skipOptionsRefresh: true })
      }
    }
  }

  /**
   * Asks agy how it is signed in without opening a browser: a hidden ACP session names the Google
   * plan when signed in, and refuses the session when signed out.
   */
  private async askAntigravitySignIn(slot: Slot): Promise<string | null> {
    const runtime = await this.parts.launch.ensureReady(slot.id)
    if (!runtime.connection.unpromptedSessions) return slot.signInMethod
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    try {
      if (
        await this.parts.options.readInHiddenSession(slot, runtime, log, undefined, {
          retryDegradedAgy: true,
        })
      ) {
        this.parts.signIn.signedIn(slot.id)
        await this.syncAntigravityIdentity(slot)
      }
    } catch (error) {
      if (
        error instanceof AgentRequestError &&
        error.kind === 'auth_required' &&
        isAgyTransientNetworkError(error.message)
      ) {
        throw new HostError('agent_error', error.message)
      }
      throw this.parts.limits.limitsError(slot, error)
    }
    if (slot.signIn === 'required') {
      throw new HostError('auth_required', t('agent.antigravitySignedOut', { agent: slot.name }))
    }
    return slot.signInMethod
  }

  /**
   * 分类处理 Antigravity 限额读取失败：
   * - 明确凭据失效（`invalid_grant`/`unauthorized_client`/401/403/缺本地 Token 文件）才翻转 `signIn = 'required'`；
   * - 瞬态网络故障或后台轮询遇到无明确 OAuth 拒绝的裸登录提示时，保留既有登录态与账号信息，仅记录 `limitsError` 并退避重试。
   */
  private async antigravityLimitsError(
    slot: Slot,
    error: unknown,
    options: { force: boolean; ownHome: string | null },
  ): Promise<HostError> {
    if (!(error instanceof AgentRequestError) || error.kind !== 'auth_required') {
      const action = antigravityLimitsErrorAction(error)
      if (action) {
        return new HostError('agent_error', agentError(error).message, {
          limitsErrorAction: action,
        })
      }
      return agentError(error)
    }
    const kind = antigravityAuthFailureKind(error)
    if (kind === 'confirmed') {
      this.parts.signIn.authRequired(slot.id)
      return agentError(error)
    }
    if (kind === 'prompt') {
      if (options.ownHome) {
        const summary = await readAgyHomeTokenSummary(options.ownHome, this.deps.platform)
        if (!summary.usable) {
          slot.agyTokenPresent = false
          this.parts.signIn.authRequired(slot.id)
          return agentError(error)
        }
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: agy usage printed a sign-in prompt while local token is still usable; keeping signed-in state for retry`,
        )
        return new HostError('agent_error', error.message)
      }
      const hadSignedIn =
        slot.signIn === 'signed-in' ||
        slot.account?.kind === 'account' ||
        antigravityLimitsRead(slot.signInMethod) === 'read'
      if (!options.force && hadSignedIn) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: background agy usage printed a sign-in prompt without explicit credential rejection; keeping signed-in state for retry`,
        )
        return new HostError('agent_error', error.message)
      }
      this.parts.signIn.authRequired(slot.id)
      return agentError(error)
    }
    if (isAgyTransientNetworkError(error.message)) {
      return new HostError('agent_error', error.message)
    }
    this.parts.signIn.authRequired(slot.id)
    return agentError(error)
  }

  private antigravityHome(slot: Slot): { ownHome: string | null; home: string } {
    const ownHome = this.core.ownHome(slot)
    const defaultHome =
      getEnv(
        this.deps.env.agentEnv(slot.id),
        this.deps.platform === 'win32' ? 'USERPROFILE' : 'HOME',
        this.deps.platform,
      ) || os.homedir()
    return { ownHome, home: ownHome ?? defaultHome }
  }

  /**
   * Whether `slot` executes `agy usage --json` inside an isolated probe home
   * (`<home>/.kettu-usage-probe`, without `conversations/`), avoiding upstream
   * `antigravity-cli#1884` races with active ACP sessions.
   */
  private antigravityUsesIsolatedProbe(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.core.ownHome(slot) !== null) return true
    if (!slot.agyUsesFileStorage) return false
    const detection = slot.h.detection
    const version =
      slot.init?.version ??
      this.parts.launch.programVersion(
        slot.h,
        detection?.state === 'available' ? detection.spec : null,
      )
    return version === null || supportsAgyIsolation(version)
  }

  /**
   * Whether any Antigravity slot sharing `slot`'s home directory currently has active ACP
   * conversation or turn activity that could race with `agy` CLI startup recovery.
   */
  antigravityBusy(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const busyCount = this.core.hooks.activeTurnSessions ?? this.core.hooks.busySessions
    if (!busyCount) return false
    if (busyCount(slot.id) > 0) return true
    const targetHome = pathKey(this.antigravityHome(slot).home, this.deps.platform)
    for (const peer of this.core.slots.values()) {
      if (peer === slot || peer.def.id !== 'antigravity') continue
      if (pathKey(this.antigravityHome(peer).home, this.deps.platform) !== targetHome) continue
      if (busyCount(peer.id) > 0) return true
    }
    return false
  }

  /**
   * Whether reading `agy usage --json` for `slot` must defer due to active sessions:
   * - Isolated probe accounts (added `antigravity~*` accounts and file-backed default accounts)
   *   run inside `<home>/.kettu-usage-probe` without `conversations/`, so they never trigger
   *   upstream `antigravity-cli#1884` and never defer for busy sessions (per-slot `limitsRun`,
   *   `limitsMs` cooldown, and `afterOpenings()` prevent overlap).
   * - Keyring-backed default accounts share the user's home directory, so they defer while
   *   active ACP turns/activity are running on that home.
   */
  antigravityUsageBusy(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.antigravityUsesIsolatedProbe(slot)) return false
    return this.antigravityBusy(slot)
  }

  /** 判断该 Antigravity 槽位是否已满足后台静默读取配额的条件（不弹窗、不拉起常驻进程）。 */
  canReadAntigravityInBackground(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.core.isDisabled(slot.id) || slot.signIn === 'required') return false
    if (!slot.runtime && slot.h.detection && slot.h.detection.state !== 'available') return false
    const ownHome = this.core.ownHome(slot)
    if (ownHome) {
      // 独立账号在重启恢复后可能尚未同步 agyTokenPresent；只要已有本地 Token 或恢复自已登录快照，即可由 readAntigravityLimits 先验文件再静默读取。
      return (
        slot.agyTokenPresent ||
        slot.limits.size > 0 ||
        slot.balances.length > 0 ||
        slot.account?.kind === 'account' ||
        antigravityLimitsRead(slot.signInMethod) === 'read'
      )
    }
    return antigravityLimitsRead(slot.signInMethod) === 'read'
  }

  /**
   * Whether `slot` can read refreshed plan limits in-process via `agy acp` 1.5.31+'s `/usage`
   * slash command on an already-running session child without spawning a second `agy` process.
   */
  private canReadAntigravityOverAcp(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const runtime = slot.runtime
    if (!runtime || runtime.connection.isClosed || !runtime.connection.readLiveLimits) return false
    if (this.core.hooks.liveSessions(slot.id) <= 0) return false
    const version =
      runtime.init.version ??
      slot.init?.version ??
      this.parts.launch.programVersion(
        slot.h,
        slot.h.detection?.state === 'available' ? slot.h.detection.spec : null,
      )
    return versionAtLeast(version, ANTIGRAVITY_ACP_USAGE_VERSION)
  }

  /**
   * Whether an Antigravity slot is already known to have no Google subscription plan (for example
   * a gateway, API key, cloud project, or a default account whose ACP session answer named no
   * tier).
   */
  antigravityHasNoPlan(slot: Slot, method: string | null = slot.signInMethod): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (throughGateway(slot)) return true
    const read = antigravityLimitsRead(method)
    if (read === 'none') return true
    if (read === 'read') return false
    return !this.core.ownHome(slot) && slot.signInAnswered && slot.signIn !== 'required'
  }

  /**
   * Records an in-process ACP `/usage` response that succeeded without a quota section (such as a
   * third-party gateway) so cooldown applies instead of deferring into a skip-cooldown retry loop.
   */
  private noteAntigravityEmptyLiveLimits(slot: Slot): void {
    slot.limitsReadAt = Date.now()
    this.clearAntigravityLimitsDeferred(slot)
    if (
      slot.signInAnswered &&
      slot.answeredSignIn === null &&
      slot.limits.size === 0 &&
      slot.balances.length === 0 &&
      slot.account?.kind !== 'account'
    ) {
      slot.limitsUnsupported = true
    }
  }

  /**
   * Whether reading Antigravity limits right now must stay deferred due to busy sessions:
   * either ACP `/usage` is unavailable, or an earlier busy-period ACP `/usage` read already
   * returned no usable limits and deferred until sessions become idle.
   */
  shouldDeferAntigravityUsage(slot: Slot): boolean {
    if (!this.antigravityUsageBusy(slot)) return false
    return !this.canReadAntigravityOverAcp(slot) || slot.limitsDeferredAfterAcp
  }

  /** Ends the sign-in windows and forgets the reads that waited for an idle agent, at quit. */
  shutdown(): void {
    this.agyLogin.dispose()
    this.deferredLimitsHomes.clear()
    for (const slot of this.core.slots.values()) this.clearAntigravityLimitsDeferred(slot)
  }

  clearAntigravityLimitsDeferred(slot: Slot): void {
    slot.limitsDeferred = false
    slot.limitsDeferredAfterAcp = false
    slot.limitsDeferredLoggedAt = 0
  }

  deferAntigravityLimits(slot: Slot, afterAcp = false): void {
    slot.agyWasBusy = true
    if (afterAcp) slot.limitsDeferredAfterAcp = true
    const now = Date.now()
    if (!slot.limitsDeferred) {
      slot.limitsDeferred = true
      slot.limitsDeferredLoggedAt = now
      this.deps.diagnostics.event(slot.id, 'limits read deferred', 'busy sessions')
      return
    }
    if (now - slot.limitsDeferredLoggedAt >= DEFERRED_LIMITS_LOG_INTERVAL_MS) {
      slot.limitsDeferredLoggedAt = now
      const detail =
        slot.limitsReadAt > 0
          ? `busy sessions (last read ${Math.max(0, Math.round((now - slot.limitsReadAt) / 60_000))}m ago)`
          : 'busy sessions'
      this.deps.diagnostics.event(slot.id, 'limits read still deferred', detail)
    }
  }

  /**
   * 在微任务中补刷 Antigravity 配额，确保连续 turn 切换稳定后再触发：
   * - `triggerFresh = false`：仅补刷之前因忙碌被延后的读取；
   * - `triggerFresh = true`（会话活动状态变化时）：账号进入空闲瞬间，若此前被延后、刚从忙碌转空闲，或已有窗口过期/超冷却，立即跟进刷新。
   */
  scheduleDeferredLimitsFlush(slot: Slot, triggerFresh = false, becameIdle = false): void {
    if (this.core.stopped || slot.def.id !== 'antigravity') return
    const targetHome = pathKey(this.antigravityHome(slot).home, this.deps.platform)
    let hasCandidate = triggerFresh || becameIdle
    if (!hasCandidate) {
      for (const peer of this.core.slots.values()) {
        if (peer.def.id !== 'antigravity' || !peer.limitsDeferred) continue
        if (pathKey(this.antigravityHome(peer).home, this.deps.platform) === targetHome) {
          hasCandidate = true
          break
        }
      }
    }
    if (!hasCandidate) return
    const existing = this.deferredLimitsHomes.get(targetHome)
    if (existing !== undefined) {
      if (triggerFresh) existing.triggerFresh = true
      if (becameIdle) existing.becameIdle = true
      return
    }
    this.deferredLimitsHomes.set(targetHome, { triggerFresh, becameIdle })
    queueMicrotask(() => {
      const pending = this.deferredLimitsHomes.get(targetHome)
      this.deferredLimitsHomes.delete(targetHome)
      if (this.core.stopped || !pending) return
      const now = Date.now()
      for (const peer of this.core.slots.values()) {
        if (peer.def.id !== 'antigravity') continue
        if (pathKey(this.antigravityHome(peer).home, this.deps.platform) !== targetHome) continue
        if (this.core.isDisabled(peer.id) || peer.limitsRun) continue
        if (this.shouldDeferAntigravityUsage(peer)) continue
        const expired = this.parts.limits.hasExpiredLimits(peer, now)
        if (
          throughGateway(peer) ||
          this.antigravityHasNoPlan(peer) ||
          peer.limitsUnsupported ||
          peer.signIn === 'required' ||
          this.parts.limits.isLimitsInBackoff(peer, now, expired)
        ) {
          this.clearAntigravityLimitsDeferred(peer)
          continue
        }
        const shortDebounceMs = Math.min(this.core.timings.limitsMs, EXPIRED_LIMITS_DEBOUNCE_MS)
        const skipCooldown =
          (peer.limitsDeferred && !this.antigravityUsageBusy(peer)) ||
          (pending.becameIdle &&
            this.canReadAntigravityInBackground(peer) &&
            now - peer.limitsReadAt >= shortDebounceMs)
        const freshDue =
          pending.triggerFresh &&
          this.canReadAntigravityInBackground(peer) &&
          ((expired && now - peer.limitsReadAt >= shortDebounceMs) ||
            now - peer.limitsReadAt >= this.core.timings.limitsMs)
        if (!skipCooldown && !freshDue) continue
        this.parts.limits
          .refreshLimits(peer.id, skipCooldown ? { skipCooldown: true } : undefined)
          .catch((error: unknown) => {
            const message = (error as Error).message
            this.deps.diagnostics.log(
              'warn',
              `${peer.name}: the deferred plan limits read failed: ${message}`,
            )
          })
      }
    })
  }

  async captureAgyIdentityKey(slot: Slot): Promise<string | null> {
    if (slot.def.id !== 'antigravity' || this.core.ownHome(slot)) return null
    const { home } = this.antigravityHome(slot)
    const observed = await readDefaultAgyObservedIdentity(home, this.deps.platform).catch(() => ({
      email: null,
      usesFileStorage: null,
      sourceKey: null,
    }))
    return observed.sourceKey
  }

  /**
   * Releases idle sessions and stops a stale idle Antigravity control process after an account
   * switch so the next plan probe spawns a fresh process with the new credentials.
   */
  async releaseAfterAntigravitySwitch(slot: Slot): Promise<void> {
    await this.core.hooks.accountChanged(slot.id)
    if (slot.runtime && this.core.hooks.liveSessions(slot.id) === 0) {
      await this.parts.processes.stopProcess(slot)
    }
  }

  /**
   * Returns true when Antigravity's cached model catalog has at most one model (e.g. a pre-upgrade
   * or degraded Hydrogen-only snapshot) while its observed quota groups already prove multi-model access.
   */
  isAntigravityCatalogStaleForLimits(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const cachedConfig = this.core.hooks.optionsMeta?.(slot.id)?.config
    if (!cachedConfig) return false
    const limits = [...slot.limits.values()]
    return (
      antigravityLimitsExpectMultipleModels(limits) &&
      validAgyModelChoices(cachedConfig).length <= 1
    )
  }

  /**
   * Returns true when an automatic (non-forced) refresh should re-probe a stale Antigravity model
   * catalog, throttled to once per observed quota signature to avoid retry loops on persistent flakes.
   */
  shouldAutoReprobeStaleAntigravityCatalog(slot: Slot): boolean {
    if (!this.isAntigravityCatalogStaleForLimits(slot)) return false
    const signature = antigravityQuotaSignature([...slot.limits.values()])
    return slot.agyStaleCatalogProbedSignature !== signature
  }

  /**
   * Opens a short-lived hidden ACP session to refresh Google Antigravity's plan tier (`label` /
   * `tier`), available model catalog, and observed email. Never interrupts live sessions (restarts
   * only an idle runtime with zero live sessions, and defers while active turns run) and never
   * throws so callers keep any email and limits already read.
   */
  async probeAntigravityPlan(
    slot: Slot,
    options?: {
      restartIdle?: boolean
      allowShrink?: boolean
      limitsSnapshot?: readonly PlanLimit[]
      limitsAuthoritative?: boolean
    },
  ): Promise<boolean> {
    if (slot.def.id !== 'antigravity' || this.core.isDisabled(slot.id)) return false
    if (slot.runtime?.init.capabilities.authStatus) return false
    await this.parts.detection.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) {
      return false
    }
    const ownHome = this.core.ownHome(slot)
    if (ownHome && !slot.agyTokenPresent) return false
    if (antigravityLimitsRead(slot.signInMethod) === 'none') return false
    if (this.antigravityBusy(slot)) {
      slot.agyOptionsRefreshPending = true
      if (options?.allowShrink) slot.agyOptionsAllowShrink = true
      return false
    }
    if (slot.runtime && !slot.runtime.connection.unpromptedSessions) return false
    const wasRunning = Boolean(slot.runtime)
    if (options?.restartIdle && slot.runtime && this.core.hooks.liveSessions(slot.id) === 0) {
      // A long-lived idle `agy acp` process keeps pre-upgrade tier metadata cached; restart it
      // only when no live sessions are attached so existing sessions are never interrupted.
      await this.parts.processes.stopProcess(slot)
      if (this.antigravityBusy(slot)) {
        slot.agyOptionsRefreshPending = true
        if (options?.allowShrink) slot.agyOptionsAllowShrink = true
        return false
      }
    }
    slot.agyPlanNeedsRefresh = false
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    const prevState = slot.state
    const prevDetail = slot.detail
    const prevFailures = [...slot.failures]
    try {
      const runtime = await this.parts.launch.ensureReady(slot.id)
      if (!runtime.connection.unpromptedSessions) return false
      const read = await this.parts.options.readInHiddenSession(slot, runtime, log, undefined, {
        allowAgyShrink: options?.allowShrink === true,
        retryDegradedAgy: true,
        limitsSnapshot: options?.limitsSnapshot,
        limitsAuthoritative: options?.limitsAuthoritative === true,
      })
      if (read === null) return false
      await this.syncAntigravityIdentity(slot)
      return true
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        if (!isAgyTransientNetworkError(error.message)) {
          this.parts.signIn.authRequired(slot.id)
        }
        return false
      }
      // A failed best-effort plan probe must not leave the agent wedged in `failed` when cached
      // account metadata and `/usage` readings should stay usable.
      if (!slot.runtime && prevState !== 'failed' && slot.state === 'failed') {
        slot.failures = prevFailures
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = prevDetail
        this.parts.status.emit(slot)
      }
      log(`could not refresh its plan tier: ${agentError(error).message}`)
      return false
    } finally {
      if (
        !wasRunning &&
        slot.runtime &&
        this.core.hooks.liveSessions(slot.id) === 0 &&
        !slot.idleTimer
      ) {
        this.parts.idle.sessionsChanged(slot.id)
      }
    }
  }

  /**
   * The method a `sharesSignIn` agent is signed in with, its own files read again; it may have
   * changed outside Kettu, in its terminal sign-in or its app.
   */
  async readSignInMethod(slot: Slot): Promise<string | null> {
    return (await this.syncAntigravityIdentity(slot)).method
  }

  async syncAntigravityIdentity(
    slot: Slot,
  ): Promise<{ method: string | null; accountSwitched: boolean }> {
    if (slot.def.id !== 'antigravity') return { method: null, accountSwitched: false }
    const epoch = slot.agyStateEpoch
    const { ownHome, home } = this.antigravityHome(slot)
    const text = await readFile(antigravityAuthStateFile(home), 'utf8').catch(() => '')
    if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
    slot.signInFile = antigravitySignInMethod(text)
    let method = this.parts.signIn.decideSignIn(slot)
    const beforeSnapshot = accountSnapshot(slot)
    const beforeEmail =
      slot.account?.kind === 'account' ? (slot.account.email ?? slot.agyEmail) : slot.agyEmail
    let changed = false
    let accountSwitched = false

    const tokenTier = (meta: {
      tierDisplayName?: string
      userTier?: string
    }): string | undefined => {
      if (!meta.tierDisplayName && !meta.userTier) return undefined
      return (
        antigravityTierMultiple({
          antigravity: {
            tier: {
              ...(meta.userTier ? { id: meta.userTier } : {}),
              ...(meta.tierDisplayName ? { name: meta.tierDisplayName } : {}),
            },
          },
        }) ?? undefined
      )
    }

    if (ownHome) {
      const summary = await readAgyHomeTokenSummary(ownHome, this.deps.platform)
      let email = summary.email
      if (!email) {
        const logInfo = await readAgyLogIdentity(ownHome, this.deps.platform).catch(() => ({
          email: null,
          usesFileStorage: null,
        }))
        email = logInfo.email
      }
      // 独立账号的 `agy usage --json` 跑在隔离探针目录内，若 Token 与主目录日志均未记录邮箱，则补充检查探针目录日志。
      if (!email) {
        const probeHome = antigravityUsageProbeHome(ownHome, this.deps.platform)
        const probeLog = await readAgyLogIdentity(probeHome, this.deps.platform).catch(() => ({
          email: null,
          usesFileStorage: null,
        }))
        email = probeLog.email
      }
      if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
      if (slot.agyTokenPresent !== summary.usable) {
        slot.agyTokenPresent = summary.usable
        changed = true
      }
      if (slot.agyEmail !== email) {
        slot.agyEmail = email
        changed = true
      }
      const hasExplicitApiKey =
        !!slot.def.keySignIn &&
        this.deps.envKeyIsSet?.(slot.id, slot.def.keySignIn.variable) === true
      if (slot.runtime?.init.capabilities.authStatus) {
        // Live `auth/status` is authoritative when the process supports it; avoid clearing its
        // account or toggling sign-in state based on absent local token files.
      } else if (summary.usable) {
        const label = summary.tierDisplayName ?? ''
        const tier = tokenTier(summary)
        if (slot.signIn !== 'signed-in') {
          slot.signIn = 'signed-in'
          changed = true
        }
        const switched = Boolean(beforeEmail && email && beforeEmail !== email)
        if (switched && email) {
          accountSwitched = true
          slot.account = { kind: 'account', label, email, ...(tier ? { tier } : {}) }
          slot.limits.clear()
          slot.limitsReadAt = 0
          this.parts.limits.clearLimitsError(slot)
          this.parts.limits.resetLimitsBackoff(slot)
          slot.answeredSignIn = null
          slot.signInAnswered = false
          slot.agyPlanNeedsRefresh = true
          slot.agyStaleCatalogProbedSignature = null
          method = this.parts.signIn.decideSignIn(slot)
          changed = true
        } else if (slot.account) {
          const nextEmail = email && slot.account.email !== email ? email : slot.account.email
          const fillLabel = slot.account.kind === 'account' && !slot.account.label && Boolean(label)
          const nextLabel = fillLabel ? label : slot.account.label
          const nextTier = fillLabel && !slot.account.tier && tier ? tier : slot.account.tier
          if (
            nextEmail !== slot.account.email ||
            nextLabel !== slot.account.label ||
            nextTier !== slot.account.tier
          ) {
            slot.account = {
              ...slot.account,
              email: nextEmail,
              label: nextLabel,
              ...(nextTier ? { tier: nextTier } : {}),
            }
            changed = true
          }
        } else if (!hasExplicitApiKey) {
          slot.account = { kind: 'account', label, email, ...(tier ? { tier } : {}) }
          changed = true
        }
      } else if (!hasExplicitApiKey) {
        if (slot.signIn !== 'required') {
          slot.signIn = 'required'
          changed = true
        }
        if (slot.account && slot.account.kind !== 'api_key') {
          slot.account = null
          changed = true
        }
      }
    } else {
      // Default Antigravity agent: read-only local log/file lookup so external `agy` switches
      // refresh cached identity (and detect file-backed token storage) without triggering OS
      // keychain prompts or overriding live `auth/status` identity.
      const observed = await readDefaultAgyObservedIdentity(home, this.deps.platform).catch(
        (): AgyObservedIdentity => ({
          email: null,
          usesFileStorage: null,
          sourceKey: null,
          tokenUsable: false,
        }),
      )
      if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
      slot.agyUsesFileStorage = observed.usesFileStorage === true && observed.tokenUsable === true
      if (!slot.runtime?.init.capabilities.authStatus) {
        const stalePreLogout =
          observed.sourceKey !== null && observed.sourceKey === slot.agyClearedIdentityKey
        if (!stalePreLogout && observed.email) {
          slot.agyClearedIdentityKey = null
          slot.agyIdentityKey = observed.sourceKey
          if (slot.agyEmail !== observed.email) {
            slot.agyEmail = observed.email
            changed = true
          }
          const isApiKey = slot.account?.kind === 'api_key' || method === 'gemini-api-key'
          if (slot.signIn !== 'required' && !isApiKey) {
            const label = observed.tierDisplayName ?? ''
            const tier = tokenTier(observed)
            const switched = Boolean(beforeEmail && beforeEmail !== observed.email)
            if (switched) {
              accountSwitched = true
              slot.account = {
                kind: 'account',
                label,
                email: observed.email,
                ...(tier ? { tier } : {}),
              }
              slot.limits.clear()
              slot.limitsReadAt = 0
              this.parts.limits.clearLimitsError(slot)
              this.parts.limits.resetLimitsBackoff(slot)
              slot.answeredSignIn = null
              slot.signInAnswered = false
              slot.agyPlanNeedsRefresh = true
              slot.agyStaleCatalogProbedSignature = null
              method = this.parts.signIn.decideSignIn(slot)
              changed = true
            } else if (slot.account?.kind === 'account') {
              const nextEmail =
                slot.account.email !== observed.email ? observed.email : slot.account.email
              const fillLabel = !slot.account.label && Boolean(label)
              const nextLabel = fillLabel ? label : slot.account.label
              const nextTier = fillLabel && !slot.account.tier && tier ? tier : slot.account.tier
              if (
                nextEmail !== slot.account.email ||
                nextLabel !== slot.account.label ||
                nextTier !== slot.account.tier
              ) {
                slot.account = {
                  ...slot.account,
                  email: nextEmail,
                  label: nextLabel,
                  ...(nextTier ? { tier: nextTier } : {}),
                }
                changed = true
              }
            } else if (!slot.account && slot.signIn === 'signed-in') {
              slot.account = {
                kind: 'account',
                label,
                email: observed.email,
                ...(tier ? { tier } : {}),
              }
              changed = true
            }
          }
        }
      }
    }

    if (changed) this.parts.status.emit(slot)
    if (accountSwitched || accountIdentityChanged(beforeSnapshot, accountSnapshot(slot))) {
      void this.core.hooks.accountChanged(slot.id)
    }
    return { method, accountSwitched }
  }

  flushPendingAntigravityOptions(slot: Slot): void {
    if (this.core.stopped || slot.def.id !== 'antigravity') return
    const targetHome = pathKey(this.antigravityHome(slot).home, this.deps.platform)
    for (const candidate of this.core.slots.values()) {
      if (candidate.def.id !== 'antigravity' || !candidate.agyOptionsRefreshPending) continue
      if (pathKey(this.antigravityHome(candidate).home, this.deps.platform) !== targetHome) continue
      if (this.antigravityBusy(candidate)) continue
      candidate.agyOptionsRefreshPending = false
      this.parts.options.scheduleOptionsRefresh(candidate)
    }
  }

  /** Starts an in-app `agy acp --login` flow for an Antigravity agent and returns its Google OAuth URL. */
  async startAntigravityLogin(agentId: AgentId): Promise<{ url: string }> {
    const slot = this.core.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    await this.parts.detection.detectAll()
    await slot.h.binaryVersionAsked
    const detection = slot.h.detection
    if (!detection || detection.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.notInstalled', { agent: slot.name }),
      )
    }
    const ownHome = this.core.ownHome(slot)
    const version = this.parts.launch.programVersion(slot.h, detection.spec)
    if (ownHome && version && !supportsAgyIsolation(version)) {
      throw new HostError(
        'agent_unavailable',
        t('agent.agyIsolationTooOld', {
          version,
          minVersion: AGY_ISOLATION_MIN_VERSION,
        }),
      )
    }
    if (ownHome && slot.added?.sharedConfig) {
      await ensureSharedAgyConfig(ownHome, { platform: this.deps.platform })
    }
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    const program = this.parts.roster.binaryProgram(slot)
    const geminiDir = ownHome ? p.join(ownHome, '.gemini') : null
    return await this.agyLogin.start({
      agentId,
      program,
      geminiDir,
      env: this.parts.launch.startEnv(slot),
      platform: this.deps.platform,
    })
  }

  /** Completes an in-app `agy acp --login` flow by delivering the authorization code or callback URL. */
  async finishAntigravityLogin(agentId: AgentId, code: string): Promise<{ email: string | null }> {
    const slot = this.core.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    const ownHome = this.core.ownHome(slot)
    const prevClearedKey = slot.agyClearedIdentityKey
    if (!ownHome && !slot.agyClearedIdentityKey) {
      slot.agyClearedIdentityKey = await this.captureAgyIdentityKey(slot)
    }
    try {
      await this.agyLogin.finish(agentId, code)
    } catch (error) {
      slot.agyClearedIdentityKey = prevClearedKey
      throw error
    }
    if (ownHome) {
      const p = this.deps.platform === 'win32' ? path.win32 : path.posix
      await rm(p.join(ownHome, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json'), {
        force: true,
      }).catch(() => {})
    }
    await this.releaseAfterAntigravitySwitch(slot)
    this.resetAntigravityAccountCache(slot, 'signed-in')
    await this.syncAntigravityIdentity(slot)
    if (slot.agyPlanNeedsRefresh || !slot.account?.label || !slot.account?.email) {
      await this.probeAntigravityPlan(slot, { allowShrink: true })
    }
    this.parts.status.emit(slot)
    this.core.hooks.signedIn(agentId)
    if (this.parts.limits.hasLimits(agentId)) {
      this.parts.limits
        .refreshLimits(agentId, { force: true, probePlan: false })
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
          )
        })
    }
    return { email: slot.account?.email ?? slot.agyEmail }
  }

  /** Clears cached Antigravity account/plan/limits fields before re-reading fresh sign-in state. */
  private resetAntigravityAccountCache(slot: Slot, signIn?: AgentStatus['signIn']): void {
    slot.accountRefused = false
    slot.credentialExpired = false
    if (signIn !== undefined) slot.signIn = signIn
    slot.agyStateEpoch++
    slot.agyUsesFileStorage = false
    slot.account = null
    slot.agyEmail = null
    slot.answeredSignIn = null
    slot.signInAnswered = false
    slot.agyPlanNeedsRefresh = true
    slot.agyOptionsAllowShrink = false
    slot.agyStaleCatalogProbedSignature = null
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.clearAntigravityLimitsDeferred(slot)
    this.parts.limits.clearLimitsError(slot)
    this.parts.limits.resetLimitsBackoff(slot)
  }

  /** Cancels an active in-app `agy acp --login` process for `agentId`. */
  cancelAntigravityLogin(agentId: AgentId): void {
    this.agyLogin.cancel(agentId)
  }

  /** Probes an existing folder for Antigravity OAuth tokens, config and sessions. */
  async probeAntigravityFolder(folder: string): Promise<AgyFolderProbe> {
    return await probeAntigravityFolder(folder, this.deps.platform)
  }
}
