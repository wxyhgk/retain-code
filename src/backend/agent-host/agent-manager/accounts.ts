// Which account an agent is signed in with: what its connection reports, and what Claude Code's and
// Codex's own configuration say.

import os from 'node:os'
import path from 'node:path'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { type Env, getEnv } from '../../../common/node/find-command'
import { runProgram } from '../install/adapter-install'
import { configLocations } from '../agent-config/agent-details'
import {
  configuredClaudeAccount,
  hasClaudeAuthToken,
  hasCustomClaudeBaseUrl,
  mapAuthStatus,
  mergeClaudeSettings,
  OAUTH_ACCOUNT_LABEL,
  hasClaudeOAuthToken,
  isOAuthTokenAuthStatus,
} from '../claude/reports'
import { configuredCodexAccount } from '../codex/account'
import { readCodexConfig, resolveCodexHome } from '../codex/originator'
import type { ConnectionHooks } from '../connection'
import { protocolFor } from '../drivers'
import { claudeJsonPath, readClaudeProfile } from '../agent-config/plan-tier'
import { readSettings } from '../agent-config/settings-file'
import { antigravityLimitsRead } from '../vendor-usage/antigravity'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import {
  accountIdentityChanged,
  accountModelsMayHaveChanged,
  accountSnapshot,
  claudeWithoutSubscription,
  codexWithoutChatGptAuth,
  throughGateway,
} from './account-values'
import { runsOnOldAccount, settleLimitsOwner, processMoved } from './limits-owner'
import { mergeObserved } from './observed-limits'
import { endExtraUsage } from '../session-updates'
import { CLAUDE_AUTH_STATUS_MS } from './timings'
import { isTransientOrProxyNetworkError } from '../proxy-health'

export class AgentAccounts {
  constructor(
    private readonly deps: AgentManagerDeps,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'configWatch'
      | 'harnessSettings'
      | 'idle'
      | 'installs'
      | 'launch'
      | 'limits'
      | 'options'
      | 'processes'
      | 'providers'
      | 'roster'
      | 'status'
      | 'usageLimits'
    >,
  ) {}

  // Sign-in, account and limits.

  connectionHooks(slot: Slot, generation: number): ConnectionHooks {
    const { diagnostics, acpMessages } = this.deps
    const agentId = slot.id
    const protocol = protocolFor(slot.def, this.deps, slot.protocol)
    const acp = protocol === 'acp' || protocol === 'acp-folders' || protocol === 'acp-providers'
    return {
      traffic: (direction, message) => {
        if (direction === 'in' && slot.runGeneration === generation) slot.heard++
        diagnostics.traffic(agentId, direction, message)
        if (acp) acpMessages?.add(agentId, direction, message)
        for (const run of this.parts.processes.processesOf(slot)) {
          if (run.pid != null) this.deps.trees?.active({ pid: run.pid, startedAt: run.startedAt })
        }
      },
      account: (account) => this.setAccount(slot, account),
      balances: (balances) => {
        if (
          throughGateway(slot) ||
          codexWithoutChatGptAuth(slot) ||
          runsOnOldAccount(slot) ||
          this.parts.limits.isOfficialDisabled(agentId)
        ) {
          return
        }
        if (JSON.stringify(slot.balances) === JSON.stringify(balances)) return
        slot.balances = balances
        this.parts.status.emit(slot)
      },
      codexCredits: (state, observedAt) => {
        if (
          slot.def.id !== 'codex' ||
          throughGateway(slot) ||
          codexWithoutChatGptAuth(slot) ||
          this.parts.limits.isOfficialDisabled(agentId)
        ) {
          return
        }
        slot.codexCreditsState = state
        slot.codexCreditsObservedAt = observedAt
        if (state === 'unavailable') {
          this.parts.limits.revokeCodexExtraUsage(slot, observedAt)
        }
      },
      modelProviders: (providers) => {
        if (JSON.stringify(providers) === JSON.stringify(slot.modelProviders)) return
        slot.modelProviders = providers
        this.parts.status.emit(slot)
      },
      signInShown: (method) => {
        slot.answeredSignIn = method
        slot.signInAnswered = true
        const decided = this.parts.usageLimits.decideSignIn(slot)
        if (antigravityLimitsRead(decided) === 'read') {
          if (slot.limitsUnsupported && slot.agyLimitsReason === null) {
            slot.limitsUnsupported = false
            slot.limitsReadAt = 0
          }
        } else if (this.parts.usageLimits.antigravityHasNoPlan(slot, decided)) {
          this.parts.usageLimits.clearAntigravityLimitsDeferred(slot)
        }
        // No ACP session reports Google Antigravity's limits, so read them once a Google plan
        // sign-in is observed.
        if (
          !this.parts.usageLimits.hasLimits(slot.id) ||
          antigravityLimitsRead(decided) !== 'read' ||
          slot.agyLimitsReason !== null ||
          slot.limits.size > 0 ||
          slot.balances.length > 0
        ) {
          return
        }
        this.parts.usageLimits.refreshLimits(slot.id).catch((error: unknown) => {
          const message = (error as Error).message
          this.deps.diagnostics.log('warn', `${slot.name}: the plan limits read failed: ${message}`)
        })
      },
      authState: (state) => {
        if (state === 'authenticated' || state === 'not_required') {
          slot.proxyAuthGuardSeq++
          slot.proxySuppressedAuth = false
          const before = accountSnapshot(slot)
          slot.signIn = 'signed-in'
          slot.credentialExpired = false
          this.parts.status.emit(slot)
          if (accountIdentityChanged(before, accountSnapshot(slot))) {
            this.parts.usageLimits.resetLimitsBackoff(slot)
            void this.core.hooks.accountChanged(slot.id)
          }
          return
        }
        if (state === 'unauthenticated') {
          this.parts.providers.guardAuthFlip(slot, () => {
            const before = accountSnapshot(slot)
            slot.signIn = 'required'
            slot.account = null
            this.parts.status.emit(slot)
            if (accountIdentityChanged(before, accountSnapshot(slot))) {
              this.parts.usageLimits.resetLimitsBackoff(slot)
              void this.core.hooks.accountChanged(slot.id)
            }
          })
        }
      },
      ignored: (sessionId, what) => diagnostics.ignored(agentId, sessionId, what),
      unresponsive: (reason) => {
        if (slot.runGeneration !== generation || this.core.stopped || slot.intentionalStop)
          return false
        const launched = slot.launched
        if (!launched || !slot.runtime) return false
        return this.parts.idle.terminateUnresponsive(slot, launched, reason) !== null
      },
      log: (level, message, data) => diagnostics.log(level, `${slot.name}: ${message}`, data),
      accountRefused: () => {
        if (slot.accountRefused) return
        slot.accountRefused = true
        this.parts.status.emit(slot)
      },
      ...(slot.def.id === 'antigravity'
        ? {
            fetch: this.parts.installs.network.fetchFor(agentId),
            isBusy: () => this.parts.usageLimits.antigravityBusy(slot),
            limitsObserved: (limits: PlanLimit[], now: number) => {
              if (limits.length === 0 || runsOnOldAccount(slot)) return
              if (throughGateway(slot) || this.parts.limits.isOfficialDisabled(agentId)) return
              this.parts.usageLimits.applyVendorUsage(
                slot,
                { limits: mergeObserved(limits, slot.limits, now), balances: slot.balances },
                now,
              )
              this.parts.usageLimits.resetLimitsBackoff(slot)
              this.parts.usageLimits.limitsReadEnded(slot, null)
            },
            limitsAdminManaged: (now: number) => {
              if (throughGateway(slot) || runsOnOldAccount(slot)) return
              if (this.parts.limits.isOfficialDisabled(agentId)) return
              slot.limitsFailures = 0
              slot.limitsNextReadAt = 0
              slot.limitsFailedAt = 0
              slot.agyLimitsReason = 'administrator-managed'
              slot.limitsUnsupported = true
              this.parts.usageLimits.applyVendorUsage(slot, { limits: [], balances: [] }, now, {
                skipOptionsRefresh: true,
                dropLimits: true,
              })
            },
          }
        : {}),
    }
  }

  setAccount(slot: Slot, account: AgentAccount, options?: { skipClaudeProfile?: boolean }): void {
    if (account.kind === 'none') {
      this.parts.providers.guardAuthFlip(slot, () => this.applyAccount(slot, account, options))
      return
    }
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    this.applyAccount(slot, account, options)
  }

  private applyAccount(
    slot: Slot,
    account: AgentAccount,
    options?: { skipClaudeProfile?: boolean },
  ): void {
    const beforeSnapshot = accountSnapshot(slot)
    const wasRequired = slot.signIn === 'required'
    const before = slot.account
    const agyWithoutAuthStatus =
      slot.def.id === 'antigravity' && !account.email && !slot.runtime?.init.capabilities.authStatus
    // When `readPlan()` reports a different Google plan tier than the cached one, drop the old
    // email and limits rather than attaching the previous account's email to the new plan.
    const agyPlanChanged =
      agyWithoutAuthStatus &&
      before?.kind === 'account' &&
      account.kind === 'account' &&
      Boolean(before.label) &&
      Boolean(account.label) &&
      before.label !== account.label
    if (agyPlanChanged) {
      slot.agyStateEpoch++
      slot.agyEmail = null
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.parts.usageLimits.clearAntigravityLimitsDeferred(slot)
    }
    const knownAgyEmail =
      slot.agyEmail ??
      (!agyPlanChanged && before?.kind === 'account' && account.kind === 'account'
        ? before.email
        : null)
    const enriched =
      agyWithoutAuthStatus && knownAgyEmail ? { ...account, email: knownAgyEmail } : account
    // Grok's sign-in names no plan: the one its billing gave the same account stays.
    const named =
      enriched.label || before?.kind !== enriched.kind || before.email !== enriched.email
        ? enriched
        : { ...enriched, label: before.label }
    const same =
      before?.kind === named.kind && before.label === named.label && before.email === named.email
    slot.account =
      !agyPlanChanged && !options?.skipClaudeProfile && same && before.tier && !named.tier
        ? { ...named, tier: before.tier }
        : named
    if (slot.def.id === 'claude-code') {
      slot.claudeTokenIdentityAuthoritative =
        slot.account.kind === 'account' && slot.account.email !== null
      if (slot.account.kind !== 'account') {
        slot.claudeAuthStatusOAuthToken = false
      }
    }
    if (slot.def.id === 'antigravity' && slot.account.kind === 'account' && slot.account.label) {
      slot.agyPlanNeedsRefresh = false
    }
    // A gateway has no plan: windows kept from a sign-in before it would show as its limits.
    if (throughGateway(slot) || claudeWithoutSubscription(slot) || codexWithoutChatGptAuth(slot)) {
      slot.limits.clear()
      slot.balances = []
      this.parts.usageLimits.clearLimitsError(slot)
      if (slot.def.id === 'codex') {
        slot.resets = null
        slot.resetsError = null
        this.parts.limits.resetCodexCreditsTracking(slot)
      }
    }
    if (named.kind === 'none') {
      slot.balances = []
      slot.signIn = 'required'
    } else if (!slot.credentialExpired) {
      slot.signIn = 'signed-in'
    }
    if (slot.def.id === 'cursor' && before?.email && before.email !== slot.account.email) {
      this.parts.limits.resetCursorExtraUsage(slot)
      const own = endExtraUsage([...slot.limits.values()], Date.now())
      slot.limits = new Map(own.map((limit) => [limit.window, limit]))
    }
    const identityChanged = accountIdentityChanged(beforeSnapshot, accountSnapshot(slot))
    const modelsMayHaveChanged = accountModelsMayHaveChanged(slot, before, slot.account)
    const codexWorkspaceChanged =
      slot.def.id === 'codex' &&
      before !== null &&
      (identityChanged ||
        (before.kind === 'account' &&
          slot.account.kind === 'account' &&
          before.label !== 'ChatGPT' &&
          slot.account.label !== 'ChatGPT' &&
          before.label !== slot.account.label))
    if (before?.kind !== slot.account?.kind || identityChanged) {
      this.parts.usageLimits.resetLimitsBackoff(slot)
    }
    // Limits are the account's: another one starts without them, whichever agent it is.
    const moved = settleLimitsOwner(slot)
    if (moved) processMoved(slot, this.core.hooks)
    if (codexWorkspaceChanged) {
      slot.limits.clear()
      slot.limitsReadAt = 0
      slot.balances = []
      slot.resets = null
      slot.resetsError = null
      slot.resetsReadAt = 0
      this.parts.limits.resetCodexCreditsTracking(slot)
    }
    this.parts.status.emit(slot)
    if (moved) this.parts.usageLimits.refreshLimits(slot.id).catch(() => {})
    if (identityChanged) {
      void this.core.hooks.accountChanged(slot.id)
    }
    if (wasRequired && slot.signIn === 'signed-in') this.core.hooks.signedIn(slot.id)
    if (modelsMayHaveChanged && !(slot.def.id === 'antigravity' && slot.agyProbingOptions)) {
      this.parts.options.scheduleOptionsRefresh(slot)
    }
    if (
      slot.def.id === 'claude-code' &&
      account.kind === 'account' &&
      !options?.skipClaudeProfile
    ) {
      void this.readTier(slot, slot.account)
    }
    if (agyWithoutAuthStatus && account.kind === 'account') {
      void this.parts.usageLimits.readSignInMethod(slot)
    }
  }

  private claudeHome(env: Env): string {
    const { platform } = this.deps
    const homeVar = platform === 'win32' ? 'USERPROFILE' : 'HOME'
    return getEnv(env, homeVar, platform)?.trim() || this.deps.homeDir || os.homedir()
  }

  /** Adds the subscription's tier, which only Claude Code's own `.claude.json` holds. */
  private async readTier(slot: Slot, account: AgentAccount): Promise<void> {
    const { platform } = this.deps
    const env = this.parts.launch.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    if (slot.account !== account) return
    // CLAUDE_CODE_OAUTH_TOKEN authenticates independently of `.claude.json`'s cached oauthAccount;
    // never fall back to that file's email, plan, or tier for token-authenticated agents.
    if (hasClaudeOAuthToken(env, settings, platform) || slot.claudeAuthStatusOAuthToken) {
      if (account.tier) {
        slot.account = { kind: account.kind, label: account.label, email: account.email }
        this.parts.status.emit(slot)
      }
      return
    }
    const home = this.claudeHome(env)
    const folder = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      home,
      platform,
      this.core.chosenFolder(slot),
    ).find((location) => location.id === 'folder')
    if (!folder) return
    const file = claudeJsonPath(folder, home, platform)
    const profile = await readClaudeProfile(file, (level, message) =>
      this.deps.diagnostics.log(level, message),
    )
    // The account may have changed, or the agent been stopped and its account forgotten, meanwhile.
    if (!profile || slot.account !== account) return
    // Do not apply cached `.claude.json` plan/tier metadata when its email belongs to another account.
    if (
      account.email !== null &&
      profile.email !== null &&
      account.email.trim().toLowerCase() !== profile.email.trim().toLowerCase()
    ) {
      return
    }
    const email = account.email ?? profile.email
    // `auth status` has no plan name; the file's display name is the one Settings shows.
    const label =
      account.label === OAUTH_ACCOUNT_LABEL && profile.plan ? profile.plan : account.label
    const tier = profile.tier
    if (account.label === label && account.email === email && (account.tier ?? null) === tier)
      return
    const before = slot.account
    slot.account = { kind: account.kind, label, email }
    if (tier) slot.account.tier = tier
    this.parts.status.emit(slot)
    if (accountModelsMayHaveChanged(slot, before, slot.account)) {
      this.parts.options.scheduleOptionsRefresh(slot)
    }
  }

  private claudeSettingsPath(slot: Slot, env: Env): string {
    const { platform } = this.deps
    const home = this.claudeHome(env)
    return (
      configLocations(
        slot.def.id,
        (name) => getEnv(env, name, platform),
        home,
        platform,
        this.core.chosenFolder(slot),
      ).find((location) => location.id === 'settings')?.candidates[0] ??
      this.parts.harnessSettings.settingsFile(slot)
    )
  }

  async readClaudeUserSettings(slot: Slot, env: Env): Promise<Record<string, unknown>> {
    const settingsFile = this.claudeSettingsPath(slot, env)
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    const localFile = paths.join(paths.dirname(settingsFile), 'settings.local.json')
    const [base, local] = await Promise.all([
      readSettings(settingsFile).catch(() => ({})),
      readSettings(localFile).catch(() => ({})),
    ])
    return mergeClaudeSettings(base, local)
  }

  /**
   * Detects a Claude Code account configured directly via env or user `settings.json` /
   * `settings.local.json` (such as a custom model gateway using `ANTHROPIC_AUTH_TOKEN`, an API
   * key, or a cloud provider) without requiring the SDK package to be installed or launching a
   * Claude Code subprocess.
   */
  async syncClaudeConfiguredAccount(
    slot: Slot,
    options?: { liftExpired?: boolean },
  ): Promise<AgentAccount | null> {
    if (slot.def.id !== 'claude-code' || slot.h.detection?.state !== 'available') return null
    const env = this.parts.launch.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    const configured = configuredClaudeAccount(env, settings, this.deps.platform)
    if (!configured) {
      // Clear unverified cached email/tier (for example restored from disk or kept before
      // CLAUDE_CODE_OAUTH_TOKEN was set) so token-auth agents do not merge under a stale email.
      if (
        hasClaudeOAuthToken(env, settings, this.deps.platform) &&
        !slot.claudeTokenIdentityAuthoritative &&
        slot.account?.kind === 'account' &&
        (slot.account.email !== null || slot.account.tier !== undefined)
      ) {
        this.setAccount(
          slot,
          { kind: 'account', label: OAUTH_ACCOUNT_LABEL, email: null },
          { skipClaudeProfile: true },
        )
      }
      return null
    }
    const current = slot.account
    const withoutPlan = throughGateway(slot) || claudeWithoutSubscription(slot)
    const unchanged =
      current?.kind === configured.kind &&
      current.label === configured.label &&
      current.email === configured.email &&
      slot.signIn === 'signed-in' &&
      (!withoutPlan || (slot.limits.size === 0 && slot.limitsError === null))
    if (options?.liftExpired) slot.credentialExpired = false
    if (!unchanged) this.setAccount(slot, configured)
    return configured
  }

  /**
   * Re-evaluates a Codex slot's account from its effective `config.toml` (e.g. a custom provider
   * section with `requires_openai_auth = false`) without spawning `codex app-server`.
   */
  async syncCodexConfiguredAccount(
    slot: Slot,
    options?: { clearWhenRemoved?: boolean },
  ): Promise<AgentAccount | null> {
    if (slot.def.id !== 'codex') return null
    if (slot.h.detection !== null && slot.h.detection.state !== 'available') return null
    if (this.deps.settings().agents.codex?.uninstalled === true) return null
    const env = this.parts.launch.startEnv(slot)
    const home = this.parts.configWatch.openCodeHome(env)
    const chosen = this.core.chosenFolder(slot)
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    const codexHome = chosen
      ? p.resolve(home, chosen)
      : resolveCodexHome(env, this.deps.platform, home)
    const config = await readCodexConfig(p.join(codexHome, 'config.toml'))
    const configured = configuredCodexAccount(config)
    if (!configured) {
      if (options?.clearWhenRemoved && slot.account?.kind === 'gateway') {
        slot.account = null
        slot.signIn = 'unknown'
        this.parts.status.emit(slot)
      }
      return null
    }
    const current = slot.account
    const unchanged =
      current?.kind === configured.kind &&
      current.label === configured.label &&
      current.email === configured.email &&
      slot.signIn === 'signed-in' &&
      slot.limits.size === 0 &&
      slot.limitsError === null
    if (!unchanged) {
      slot.credentialExpired = false
      this.setAccount(slot, configured)
    }
    return configured
  }

  /**
   * Re-evaluates sign-in state and runtime freshness after Kettu writes or clears an agent's
   * managed terminal configuration file (`config.toml` or `settings.json`).
   */
  async terminalConfigChanged(agentId: AgentId, cleared = false): Promise<void> {
    const slot = this.core.slots.get(agentId)
    if (!slot || !this.core.has(agentId)) return
    if (slot.def.id === 'claude-code') {
      slot.claudeTokenIdentityAuthoritative = false
      slot.claudeAuthStatusOAuthToken = false
      await this.syncClaudeConfiguredAccount(slot)
      return
    }
    if (slot.def.id !== 'codex') return
    const configured = await this.syncCodexConfiguredAccount(slot, {
      clearWhenRemoved: cleared,
    })
    if (slot.runtime) {
      const check = await this.parts.configWatch.inspectCodexConfig(slot)
      if (check.runtimeStale || (cleared && configured === null)) {
        await this.parts.configWatch.reconcileCodexRuntime(slot, {
          ...check,
          runtimeStale: true,
          stale: true,
        })
      }
    }
  }

  /**
   * Asks Claude Code's own `auth status` for its account, at most once a minute unless forced.
   * Non-subscription sign-ins (gateway, API key, external provider) update the slot whenever they
   * differ; signed-out (`none`) is only applied when `reportSignedOut` is set (e.g. from Settings
   * refreshAccount) so silent probes never prompt sign-in for unused agents. Never rejects.
   */
  readClaudeAuthStatus(
    slot: Slot,
    options?: { force?: boolean; reportSignedOut?: boolean },
  ): Promise<void> {
    if (slot.def.id !== 'claude-code' || !this.core.has(slot.id) || this.core.isDisabled(slot.id)) {
      return Promise.resolve()
    }
    const force = options?.force === true
    if (options?.reportSignedOut) slot.claudeAuthStatusReportSignedOut = true
    if (slot.claudeAuthStatusRun) return slot.claudeAuthStatusRun
    if (!force && Date.now() - slot.claudeAuthStatusReadAt < this.core.timings.limitsMs) {
      slot.claudeAuthStatusReportSignedOut = false
      return Promise.resolve()
    }
    slot.claudeAuthStatusRun = this.claudeAuthStatusRead(slot)
      .catch((error: unknown) => {
        const message = (error as Error).message
        this.deps.diagnostics.log('warn', `${slot.name}: its auth status was not read: ${message}`)
      })
      .finally(() => {
        slot.claudeAuthStatusRun = null
        slot.claudeAuthStatusReportSignedOut = false
      })
    return slot.claudeAuthStatusRun
  }

  private async claudeAuthStatusRead(slot: Slot): Promise<void> {
    const env = this.parts.launch.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    const configured = configuredClaudeAccount(env, settings, this.deps.platform)
    if (configured) {
      // 生效配置已明确指向第三方 API / API Key / 云厂商，直接应用，避免 CLI 漏读 settings.local.json 误报未登录。
      slot.claudeAuthStatusReadAt = Date.now()
      const account = slot.account
      if (
        account === null ||
        account.kind !== configured.kind ||
        slot.signIn !== 'signed-in' ||
        (configured.kind === 'external' && account.label !== configured.label)
      ) {
        this.setAccount(slot, configured)
      }
      return
    }
    const found = await this.parts.roster.harnessProgram(slot.id)
    if (!found) return
    const run = await (this.deps.runProgram ?? runProgram)({
      program: found.program,
      args: ['auth', 'status', '--json'],
      cwd: os.homedir(),
      env,
      platform: this.deps.platform,
      timeoutMs: CLAUDE_AUTH_STATUS_MS,
    })
    slot.claudeAuthStatusReadAt = Date.now()
    if (run.error || run.timedOut || run.aborted) {
      throw new Error(run.error ?? `claude auth status ${run.timedOut ? 'timed out' : 'stopped'}`)
    }
    // Signed out, it exits with 1 and still writes its status.
    const status = mapAuthStatus(run.stdout, {
      authToken: hasClaudeAuthToken(env, settings, this.deps.platform),
      customBaseUrl: hasCustomClaudeBaseUrl(env, settings, this.deps.platform),
    })
    if (!status) return
    const usesOAuthToken =
      hasClaudeOAuthToken(env, settings, this.deps.platform) || isOAuthTokenAuthStatus(run.stdout)
    slot.claudeAuthStatusOAuthToken = status.kind === 'account' && usesOAuthToken
    const account = slot.account
    // An asked-for read that finds a sign-in takes the refused one's mark off; the next request the
    // service refuses puts it back.
    if (status.kind !== 'none' && slot.claudeAuthStatusReportSignedOut) {
      slot.credentialExpired = false
    }
    if (status.kind === 'none') {
      if (isTransientOrProxyNetworkError(run.output.toString())) {
        slot.proxySuppressedAuth = true
        this.parts.providers.noteNetworkError(slot.id, run.output.toString())
        return
      }
      if (slot.claudeAuthStatusReportSignedOut) this.setAccount(slot, status)
      return
    }
    if (status.kind !== 'account') {
      if (
        account === null ||
        account.kind !== status.kind ||
        slot.signIn !== 'signed-in' ||
        (status.kind === 'external' && account.label !== status.label)
      ) {
        this.setAccount(slot, status)
      }
      return
    }
    // 显式账号刷新或登录后回调（claudeAuthStatusReportSignedOut）测得有效订阅时，必须把此前卡在 required 的状态恢复为 signed-in；
    // 静默探测保持谨慎，避免用本地未失效缓存覆盖刚被服务端拒绝的会话状态。
    const recoverRequired = slot.signIn === 'required' && slot.claudeAuthStatusReportSignedOut
    const staleTokenIdentity =
      usesOAuthToken &&
      account?.kind === 'account' &&
      ((status.email === null && account.email !== null) || Boolean(account.tier))
    const accountUpdated =
      account?.kind === 'account' &&
      ((status.email !== null && account.email !== status.email) ||
        (account.label === OAUTH_ACCOUNT_LABEL && status.label !== OAUTH_ACCOUNT_LABEL))
    if (
      recoverRequired ||
      staleTokenIdentity ||
      (account === null && slot.signIn !== 'required') ||
      (account !== null && account.kind !== 'account') ||
      accountUpdated
    ) {
      // No account was reported yet, the auth kind changed, or the stored sign-in is another one.
      this.setAccount(slot, status, usesOAuthToken ? { skipClaudeProfile: true } : undefined)
    }
  }
}
