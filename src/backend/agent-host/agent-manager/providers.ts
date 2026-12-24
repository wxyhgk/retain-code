// The model providers of OpenCode-like agents and the balances of the providers that report one.

import type { AgentProviderAction } from '@shared/agent-host'
import { type AgentId, harnessOf } from '@shared/thread'
import type { Env } from '../../../common/node/find-command'
import { formatCommand } from '../../../common/node/quote'
import { type AccountBalance, readAccountBalance } from '../dsh/balance'
import {
  readAccountToken as readDshAccountToken,
  readApiKey as readDshKey,
  readProvider as readDshProvider,
  routeAccount,
} from '../dsh/credentials'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import type { OpenCodeSessions } from '../model-requests/opencode'
import { OpenCodeClient } from '../opencode/client'
import { OpenCodeFolders } from '../opencode/folders'
import { readProviderUsage } from '../opencode/provider-usage'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { accountIdentityChanged, accountSnapshot, sameOpenCodeAccounts } from './account-values'
import { isTransientOrProxyNetworkError } from '../proxy-health'
import { isAgentAffectedByProxyOutage } from '@shared/proxy-health'

export class AgentProviders {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'env' | 'platform' | 'proxyHealth' | 'runProgram' | 'settings'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'apiKeys'
      | 'configWatch'
      | 'detection'
      | 'harnessSettings'
      | 'installs'
      | 'limits'
      | 'options'
      | 'roster'
      | 'signIn'
      | 'status'
      | 'usageLimits'
    >,
  ) {}

  /**
   * What reads an OpenCode agent's stored sessions; null for another agent. The server that runs
   * its sessions reads them while it runs, else OpenCode's own client does.
   */
  openCode(agentId: AgentId): OpenCodeSessions | null {
    const slot = this.core.slots.get(agentId)
    if (!slot || harnessOf(agentId) !== 'opencode') return null
    const connection = slot.stopping ? null : slot.runtime?.connection
    return connection instanceof OpenCodeFolders && !connection.isClosed
      ? connection.stored
      : this.openCodeClient(slot)
  }

  private openCodeProgram(slot: Slot): { command: string; env?: Env } {
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const running = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
      const spec = running ?? detection.spec
      if (spec) return { command: spec.command, env: spec.env }
      if (detection.cli?.path) return { command: detection.cli.path }
    }
    return { command: this.parts.roster.display(slot).command }
  }

  private openCodeClient(slot: Slot): OpenCodeClient {
    const { command, env } = this.openCodeProgram(slot)
    return new OpenCodeClient({
      program: command,
      env: { ...this.deps.env.agentEnv(slot.id), ...env },
      platform: this.deps.platform,
      fetch: this.parts.installs.network.fetchFor(slot.id),
      ...(this.deps.runProgram ? { runProgram: this.deps.runProgram } : {}),
    })
  }

  async refreshProviders(slot: Slot, force: boolean): Promise<void> {
    await this.parts.detection.detectAll()
    if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return
    if (slot.providersRun) return slot.providersRun
    if (!force && Date.now() < slot.providersNextReadAt) {
      if (await this.parts.configWatch.hasStaleConfigOptions(slot.id))
        await this.parts.options.readOptions(slot.id)
      return
    }
    slot.providersRun = this.parts.usageLimits
      .limitedRead(slot, this.readProviders(slot))
      .finally(() => {
        slot.providersRun = null
      })
    await slot.providersRun
    if (await this.parts.configWatch.hasStaleConfigOptions(slot.id))
      await this.parts.options.readOptions(slot.id)
  }

  private async readProviders(slot: Slot): Promise<void> {
    const before = accountSnapshot(slot)
    try {
      const display = this.parts.roster.display(slot)
      const coldStart = slot.providersReadAt === 0
      const providers = (await this.openCodeClient(slot).providers()).map((provider) => {
        const previous = slot.providers.find((p) => p.id === provider.id)
        const sameAccounts = previous
          ? sameOpenCodeAccounts(previous.accounts, provider.accounts)
          : false
        // 当新快照未查凭证表而省略 `active` 时，只要凭证列表一致就延续上次已知的 `active`，避免在 true/undefined 间反复抖动。
        const accounts =
          sameAccounts && previous
            ? provider.accounts.map((account, index) =>
                account.active === undefined && previous.accounts[index]?.active !== undefined
                  ? { ...account, active: previous.accounts[index]!.active }
                  : account,
              )
            : provider.accounts
        if (provider.usage?.state === 'error' && previous?.usage && sameAccounts) {
          return {
            ...provider,
            accounts,
            // The numbers stay with what they are of and when they were read.
            usage: { ...previous.usage, state: 'error' as const, error: provider.usage.error },
          }
        }
        // On cold start, `slot.providers` is empty while persisted limits are already restored in
        // `slot.limits`; preserve matching historical limits on a transient usage read error.
        if (
          provider.usage?.state === 'error' &&
          !previous &&
          coldStart &&
          accounts.some((account) => !account.needsAuth)
        ) {
          const prefix = `${provider.id}:`
          const labelPrefix = `${provider.name} · `
          const restoredLimits = [...slot.limits.values()]
            .filter((limit) => limit.window.startsWith(prefix))
            .map((limit) => ({
              ...limit,
              window: limit.window.slice(prefix.length),
              label: limit.label.startsWith(labelPrefix)
                ? limit.label.slice(labelPrefix.length)
                : limit.label,
            }))
          if (restoredLimits.length > 0) {
            return {
              ...provider,
              accounts,
              usage: {
                ...provider.usage,
                limits: restoredLimits,
                observedAt: Math.max(...restoredLimits.map((limit) => limit.observedAt)),
              },
            }
          }
        }
        return accounts === provider.accounts ? provider : { ...provider, accounts }
      })
      const officialDisabled = this.parts.limits.isOfficialDisabled(slot.id)
      slot.providers = providers.map((provider) => ({
        ...provider,
        ...(officialDisabled ? { usage: null } : {}),
        loginCommand: formatCommand(
          {
            command: display.command,
            args: ['auth', 'login', provider.id],
            env: display.env,
          },
          this.deps.platform,
          this.parts.signIn.terminalShellKind(),
        ),
      }))
      slot.providersError = null
      const now = Date.now()
      slot.providersReadAt = now
      const hasUsageError =
        !officialDisabled && providers.some((provider) => provider.usage?.state === 'error')
      slot.providersNextReadAt = hasUsageError ? 0 : now + this.core.timings.limitsMs
      slot.limits.clear()
      if (!officialDisabled) {
        for (const provider of providers) {
          for (const limit of provider.usage?.limits ?? []) {
            const window = `${provider.id}:${limit.window}`
            slot.limits.set(window, {
              ...limit,
              window,
              label: `${provider.name} · ${limit.label}`,
            })
          }
        }
      }
      const connected = providers
        .filter((provider) => provider.accounts.some((a) => !a.needsAuth))
        .sort((a, b) => a.id.localeCompare(b.id))
      slot.account =
        connected.length > 0
          ? { kind: 'external', label: connected.map((p) => p.name).join(', '), email: null }
          : null
      const wasRequired = slot.signIn === 'required'
      // Free and local models work without a connected account.
      slot.signIn = connected.length > 0 ? 'signed-in' : 'unknown'
      if (accountIdentityChanged(before, accountSnapshot(slot))) {
        await this.core.hooks.accountChanged(slot.id)
      }
      if (wasRequired && connected.length > 0) this.core.hooks.signedIn(slot.id)
    } catch {
      slot.providersError = t('agent.providersFailed')
      throw new HostError('agent_unavailable', slot.providersError)
    } finally {
      this.parts.status.emit(slot)
    }
  }

  async refreshBalance(slot: Slot, force: boolean): Promise<void> {
    if (slot.balanceRun) return slot.balanceRun
    if (!force && Date.now() - slot.balanceReadAt < this.core.timings.limitsMs) return
    slot.balanceRun = this.parts.usageLimits
      .limitedRead(slot, this.readBalance(slot))
      .finally(() => {
        slot.balanceRun = null
      })
    return slot.balanceRun
  }

  /**
   * Asks DeepSeek for the balance of the sign-in the agent's dsh home holds: an API key's at its
   * API, an account's at its platform. The credential is read for this one request and never kept.
   * The route is read again here too, since dsh tells Kettu nothing when the user signs in in its
   * own page or a terminal.
   */
  private async readBalance(slot: Slot): Promise<void> {
    if (this.parts.limits.isOfficialDisabled(slot.id)) return
    await this.parts.detection.detectAll()
    if (this.parts.limits.isOfficialDisabled(slot.id)) return
    const env = {
      ...this.deps.env.agentEnv(slot.id),
      DSH_HOME: this.parts.harnessSettings.dshFolder(slot),
    }
    const route = await readDshProvider(env)
    // A route that is gone is left to the next session: only dsh's model list tells whether
    // another one still works.
    if (route && (slot.account?.kind !== routeAccount(route).kind || slot.signIn !== 'signed-in')) {
      this.parts.accounts.setAccount(slot, routeAccount(route))
    }
    const now = Date.now()
    const agentNet = this.parts.installs.network.fetchFor(slot.id)
    let read: AccountBalance | null = null
    if (route === 'deepseek-official') {
      const key = await readDshKey(env)
      if (key) {
        read = {
          usage: await readProviderUsage({ providerId: 'deepseek', key, now, fetch: agentNet }),
          expired: false,
        }
      }
    } else if (route === 'deepseek-account') {
      const token = await readDshAccountToken(env)
      if (token) read = await readAccountBalance({ token, now, fetch: agentNet })
    }
    if (this.parts.limits.isOfficialDisabled(slot.id)) return
    const previous = slot.balanceRoute === route ? slot.balance : null
    // A failed read keeps the last balance of the same route, marked as old by its time; an
    // expired sign-in keeps none, since only signing in again shows it.
    slot.balance =
      read?.usage.state === 'error' && !read.expired && previous && previous.balances.length > 0
        ? { ...read.usage, balances: previous.balances, observedAt: previous.observedAt }
        : (read?.usage ?? null)
    slot.balanceRoute = route
    slot.balanceReadAt = now
    this.parts.status.emit(slot)
  }

  async providerAction(input: AgentProviderAction): Promise<void> {
    const slot = this.core.registeredSlot(input.agentId)
    if (slot.def.id !== 'opencode') throw invalidParams(t('agent.noProviders'))
    if (slot.providerActionRun) throw new HostError('busy', t('agent.providerBusy'))
    const run = async (): Promise<void> => {
      await this.parts.detection.detectAll()
      const detection = slot.h.detection
      if (detection?.state !== 'available' || !detection.spec) {
        throw new HostError(
          'agent_unavailable',
          detection && detection.state !== 'available'
            ? detection.detail
            : t('agent.notAvailable', { agent: slot.def.name }),
        )
      }
      await slot.providersRun
      await this.openCodeClient(slot).action(input)
      slot.openCodeOptionsDirty = true
      await this.parts.apiKeys.credentialsChanged(slot)
      await this.refreshProviders(slot, true)
    }
    slot.providerActionRun = run().finally(() => {
      slot.providerActionRun = null
    })
    return slot.providerActionRun
  }

  /** Synchronous check for whether `agentId` is currently behind a known-unreachable proxy. */
  isProxyUnreachable(agentId: AgentId): boolean {
    return this.deps.proxyHealth?.isKnownUnreachableFor(agentId) === true
  }

  /**
   * Triggers a coalesced lightweight proxy TCP probe when a transient/proxy network error is
   * observed so unreachable proxy notices surface promptly even on non-auth failures.
   */
  noteNetworkError(agentId: AgentId, error: unknown): void {
    const monitor = this.deps.proxyHealth
    if (!monitor || !monitor.mightHaveActiveProxy(agentId)) return
    if (!isTransientOrProxyNetworkError(error)) return
    void monitor.checkForAgent(agentId).catch(() => {})
  }

  /**
   * Async proxy/transient disconnect guard: returns true when `error` is a transient/proxy
   * network error or a lightweight TCP probe confirms the agent's active proxy is unreachable.
   */
  async checkProxyUnreachable(agentId: AgentId, error?: unknown): Promise<boolean> {
    const monitor = this.deps.proxyHealth
    if (error !== undefined && isTransientOrProxyNetworkError(error)) {
      if (monitor?.mightHaveActiveProxy(agentId)) {
        await monitor.checkForAgent(agentId).catch(() => {})
      }
      return true
    }
    if (!monitor) return false
    if (monitor.isKnownUnreachableFor(agentId)) return true
    if (!monitor.mightHaveActiveProxy(agentId)) return false
    const check = await monitor.checkForAgent(agentId).catch(() => null)
    return check?.unreachable === true
  }

  /**
   * Guards non-explicit transitions into `signIn = 'required'` against transient/proxy failures.
   * Runs synchronously when no proxy is configured; probes via TCP before flipping otherwise.
   */
  guardAuthFlip(
    slot: Slot,
    apply: () => void,
    options?: { error?: unknown; localOnly?: boolean },
  ): void {
    if (options?.localOnly) {
      slot.proxyAuthGuardSeq++
      apply()
      return
    }
    if (options?.error !== undefined && isTransientOrProxyNetworkError(options.error)) {
      slot.proxySuppressedAuth = true
      this.noteNetworkError(slot.id, options.error)
      return
    }
    const monitor = this.deps.proxyHealth
    if (monitor?.isKnownUnreachableFor(slot.id)) {
      slot.proxySuppressedAuth = true
      return
    }
    if (monitor?.mightHaveActiveProxy(slot.id)) {
      const seq = ++slot.proxyAuthGuardSeq
      void monitor.checkForAgent(slot.id).then(
        (check) => {
          if (this.core.stopped || slot.proxyAuthGuardSeq !== seq) return
          if (check.unreachable) {
            slot.proxySuppressedAuth = true
            return
          }
          apply()
        },
        () => {
          if (this.core.stopped || slot.proxyAuthGuardSeq !== seq) return
          apply()
        },
      )
      return
    }
    slot.proxyAuthGuardSeq++
    apply()
  }

  /**
   * Silently refreshes affected running or previously erroring agents after a proxy outage
   * recovers so limits and auth states converge without starting unused agents.
   */
  onProxyRecovered(info: { scope: 'global' | 'agent'; affectedAgents: AgentId[] }): void {
    if (this.core.stopped) return
    const settings = this.deps.settings()
    const recoveredAgents = new Set(info.affectedAgents)
    const syntheticOutage = {
      state: 'unreachable' as const,
      proxyUrl: null,
      source: null,
      scope: info.scope,
      affectedAgents: info.affectedAgents,
      errorCode: null,
      checkedAt: Date.now(),
    }
    for (const slot of this.core.slots.values()) {
      if (!this.core.has(slot.id) || this.core.isDisabled(slot.id)) continue
      if (this.parts.limits.isOfficialDisabled(slot.id)) continue
      if (this.isProxyUnreachable(slot.id)) continue
      const agentProxyMode = settings.agentProxies?.[slot.id]?.mode ?? 'follow'
      const affected =
        recoveredAgents.has(slot.id) ||
        isAgentAffectedByProxyOutage(slot.id, syntheticOutage, settings) ||
        (info.scope === 'global' && agentProxyMode === 'follow' && settings.proxy.mode === 'off')
      if (!affected) continue
      const shouldRefresh =
        slot.proxySuppressedAuth ||
        slot.limitsError !== null ||
        slot.runtime !== null ||
        slot.limits.size > 0
      slot.proxySuppressedAuth = false
      if (!shouldRefresh) continue
      this.parts.usageLimits.resetLimitsBackoff(slot)
      if (
        slot.runtime &&
        !slot.runtime.connection.isClosed &&
        slot.runtime.init.capabilities.authStatus &&
        slot.runtime.connection.readAuthStatus
      ) {
        void slot.runtime.connection.readAuthStatus().catch(() => {})
      } else if (slot.def.id === 'claude-code') {
        void this.parts.accounts.readClaudeAuthStatus(slot, { force: true, reportSignedOut: false })
      }
      if (this.parts.usageLimits.hasLimits(slot.id) && slot.signIn !== 'required') {
        void this.parts.usageLimits.refreshLimits(slot.id, { skipCooldown: true }).catch(() => {})
      }
    }
  }
}
