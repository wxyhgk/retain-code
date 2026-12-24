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
} from '../claude/reports'
import { configuredCodexAccount } from '../codex/account'
import { readCodexConfig, resolveCodexHome } from '../codex/originator'
import type { ConnectionHooks } from '../connection'
import { protocolFor } from '../drivers'
import { claudeJsonPath, readClaudeProfile } from '../agent-config/plan-tier'
import { readSettings } from '../agent-config/settings-file'
import { antigravityLimitsRead } from '../vendor-usage/antigravity'
import {
  accountIdentityChanged,
  accountModelsMayHaveChanged,
  accountSnapshot,
} from './account-changes'
import type { AgentManagerDeps } from './deps'
import { claudeWithoutSubscription, codexWithoutChatGptAuth, throughGateway } from './limits'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

/** How long `claude auth status` may take; it answers from the stored sign-in, without a request. */
const CLAUDE_AUTH_STATUS_MS = 10_000

export class AgentAccounts {
  constructor(
    private readonly deps: AgentManagerDeps,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'antigravity'
      | 'externalConfig'
      | 'harnessSettings'
      | 'launch'
      | 'limits'
      | 'options'
      | 'processes'
      | 'roster'
      | 'signIn'
      | 'status'
    >,
  ) {}

  connectionHooks(slot: Slot): ConnectionHooks {
    const { diagnostics, acpMessages } = this.deps
    const agentId = slot.id
    const protocol = protocolFor(slot.def, this.deps, slot.protocol)
    const acp = protocol === 'acp' || protocol === 'acp-folders'
    return {
      traffic: (direction, message) => {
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
        const decided = this.parts.signIn.decideSignIn(slot)
        if (antigravityLimitsRead(decided) === 'read') {
          if (slot.limitsUnsupported) {
            slot.limitsUnsupported = false
            slot.limitsReadAt = 0
          }
        } else if (this.parts.antigravity.antigravityHasNoPlan(slot, decided)) {
          this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
        }
        // No ACP session reports Google Antigravity's limits, so read them once a Google plan
        // sign-in is observed.
        if (
          !this.parts.limits.hasLimits(slot.id) ||
          antigravityLimitsRead(decided) !== 'read' ||
          slot.limits.size > 0 ||
          slot.balances.length > 0
        ) {
          return
        }
        this.parts.limits.refreshLimits(slot.id).catch((error: unknown) => {
          const message = (error as Error).message
          this.deps.diagnostics.log('warn', `${slot.name}: the plan limits read failed: ${message}`)
        })
      },
      authState: (state) => {
        const before = accountSnapshot(slot)
        if (state === 'authenticated') {
          slot.signIn = 'signed-in'
          slot.credentialExpired = false
        } else if (state === 'not_required') {
          slot.signIn = 'signed-in'
          slot.credentialExpired = false
        } else if (state === 'unauthenticated') {
          slot.signIn = 'required'
          slot.account = null
        }
        this.parts.status.emit(slot)
        if (accountIdentityChanged(before, accountSnapshot(slot))) {
          this.parts.limits.resetLimitsBackoff(slot)
          void this.core.hooks.accountChanged(slot.id)
        }
      },
      ignored: (sessionId, what) => diagnostics.ignored(agentId, sessionId, what),
      log: (level, message, data) => diagnostics.log(level, `${slot.name}: ${message}`, data),
      accountRefused: () => {
        if (slot.accountRefused) return
        slot.accountRefused = true
        this.parts.status.emit(slot)
      },
      ...(slot.def.id === 'antigravity'
        ? {
            isBusy: () => this.parts.antigravity.antigravityBusy(slot),
            limitsObserved: (limits: PlanLimit[], now: number) => {
              if (
                limits.length === 0 ||
                throughGateway(slot) ||
                this.parts.limits.isOfficialDisabled(agentId)
              ) {
                return
              }
              const merged = limits.map((limit) => {
                if (limit.models && limit.models.length > 0) return limit
                const existing = slot.limits.get(limit.window)
                const models = existing?.models
                const existingReset =
                  existing?.resetsAt !== null && existing?.resetsAt !== undefined
                    ? existing.resetsAt
                    : null
                const keepExistingReset =
                  limit.resetsAt !== null &&
                  existingReset !== null &&
                  (Math.abs(existingReset - limit.resetsAt) < 60_000 ||
                    (limit.window.startsWith('five_hour_') &&
                      existingReset > now &&
                      existingReset <= now + 6 * 60 * 60 * 1_000 &&
                      limit.resetsAt > now + 6 * 60 * 60 * 1_000))
                const resetsAt = keepExistingReset ? existingReset : limit.resetsAt
                return {
                  ...limit,
                  resetsAt,
                  ...(models && models.length > 0 ? { models: [...models] } : {}),
                }
              })
              this.parts.limits.applyVendorUsage(
                slot,
                { limits: merged, balances: slot.balances },
                now,
              )
              this.parts.limits.resetLimitsBackoff(slot)
              this.parts.limits.limitsReadEnded(slot, null)
            },
          }
        : {}),
    }
  }

  setAccount(slot: Slot, account: AgentAccount): void {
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
      (before.label !== account.label || (before.tier ?? null) !== (account.tier ?? null))
    if (agyPlanChanged) {
      slot.agyStateEpoch++
      slot.agyEmail = null
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    }
    const enriched =
      agyWithoutAuthStatus && slot.agyEmail ? { ...account, email: slot.agyEmail } : account
    // Grok's sign-in names no plan: the one its billing gave the same account stays.
    const named =
      enriched.label || before?.kind !== enriched.kind || before.email !== enriched.email
        ? enriched
        : { ...enriched, label: before.label }
    const same =
      before?.kind === named.kind && before.label === named.label && before.email === named.email
    slot.account =
      !agyPlanChanged && same && before.tier && !named.tier
        ? { ...named, tier: before.tier }
        : named
    if (slot.def.id === 'antigravity' && slot.account.kind === 'account' && slot.account.label) {
      slot.agyPlanNeedsRefresh = false
    }
    // A gateway has no plan: windows kept from a sign-in before it would show as its limits.
    if (throughGateway(slot) || claudeWithoutSubscription(slot) || codexWithoutChatGptAuth(slot)) {
      slot.limits.clear()
      slot.balances = []
      this.parts.limits.clearLimitsError(slot)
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
      this.parts.limits.resetLimitsBackoff(slot)
    }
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
    if (identityChanged) {
      void this.core.hooks.accountChanged(slot.id)
    }
    if (wasRequired && slot.signIn === 'signed-in') this.core.hooks.signedIn(slot.id)
    if (modelsMayHaveChanged && !(slot.def.id === 'antigravity' && slot.agyProbingOptions)) {
      this.parts.options.scheduleOptionsRefresh(slot)
    }
    if (slot.def.id === 'claude-code' && account.kind === 'account') {
      void this.readTier(slot, slot.account)
    }
    if (agyWithoutAuthStatus && account.kind === 'account') {
      void this.parts.antigravity.readSignInMethod(slot)
    }
  }

  /** Adds the subscription's tier, which only Claude Code's own `.claude.json` holds. */
  private async readTier(slot: Slot, account: AgentAccount): Promise<void> {
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(slot.id)
    const folder = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
      this.core.chosenFolder(slot),
    ).find((location) => location.id === 'folder')
    if (!folder) return
    const file = claudeJsonPath(folder, os.homedir(), platform)
    const profile = await readClaudeProfile(file, (level, message) =>
      this.deps.diagnostics.log(level, message),
    )
    // The account may have changed, or the agent been stopped and its account forgotten, meanwhile.
    if (!profile || slot.account !== account) return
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
    const home =
      getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform)?.trim() || os.homedir()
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
  async syncClaudeConfiguredAccount(slot: Slot): Promise<AgentAccount | null> {
    if (slot.def.id !== 'claude-code' || slot.h.detection?.state !== 'available') return null
    const env = this.parts.launch.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    const configured = configuredClaudeAccount(env, settings, this.deps.platform)
    if (!configured) return null
    const current = slot.account
    const withoutPlan = throughGateway(slot) || claudeWithoutSubscription(slot)
    const unchanged =
      current?.kind === configured.kind &&
      current.label === configured.label &&
      current.email === configured.email &&
      slot.signIn === 'signed-in' &&
      (!withoutPlan || (slot.limits.size === 0 && slot.limitsError === null))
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
    const home = this.parts.externalConfig.openCodeHome(env)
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
      await this.syncClaudeConfiguredAccount(slot)
      return
    }
    if (slot.def.id !== 'codex') return
    const configured = await this.syncCodexConfiguredAccount(slot, {
      clearWhenRemoved: cleared,
    })
    if (slot.runtime) {
      const check = await this.parts.externalConfig.inspectCodexConfig(slot)
      if (check.runtimeStale || (cleared && configured === null)) {
        await this.parts.externalConfig.reconcileCodexRuntime(slot, {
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
    const account = slot.account
    if (status.kind === 'none') {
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
    if (
      recoverRequired ||
      (account === null && slot.signIn !== 'required') ||
      (account !== null && account.kind !== 'account') ||
      (account?.kind === 'account' &&
        account.email !== null &&
        status.email !== null &&
        account.email !== status.email)
    ) {
      // No account was reported yet, the auth kind changed, or the stored sign-in is another one.
      this.setAccount(slot, status)
    }
  }
}
