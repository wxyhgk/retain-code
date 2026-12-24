// The refresh of an agent's account the user asks for: its sign-in, options, providers, balance
// and limits read again.

import { signsInWithKeyOnly } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { antigravityLimitsRead } from '../vendor-usage/antigravity'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { isAgyTransientNetworkError } from '../antigravity/antigravity-token'
import {
  accountIdentityChanged,
  accountSnapshot,
  claudeWithoutSubscription,
  codexWithoutChatGptAuth,
  throughGateway,
} from './account-values'
import { agentError } from './errors'

export class AccountRefresh {
  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'diagnostics'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'apiKeys'
      | 'configWatch'
      | 'detection'
      | 'launch'
      | 'options'
      | 'processes'
      | 'providers'
      | 'status'
      | 'usageLimits'
    >,
  ) {}

  /**
   * Brings an agent's account and plan limits up to date for Settings › Agents, starting an agent
   * that reports them. Never installs: an agent that would need an install first is left alone.
   */
  async refreshAccount(
    agentId: AgentId,
    options?: { force?: boolean; afterSignIn?: boolean },
  ): Promise<void> {
    const slot = this.core.registeredSlot(agentId)
    if (this.core.isDisabled(agentId)) return
    const before = accountSnapshot(slot)
    const afterSignIn = options?.afterSignIn === true
    let failed: unknown
    let hasError = false
    try {
      await this.runRefreshAccount(slot, options?.force === true, afterSignIn)
    } catch (error) {
      failed = error
      hasError = true
    }
    if (afterSignIn) {
      this.parts.usageLimits.acceptSharedAccount(slot)
      this.parts.status.emit(slot)
    }
    if (afterSignIn || accountIdentityChanged(before, accountSnapshot(slot))) {
      await this.core.hooks.accountChanged(slot.id)
    }
    if (hasError) throw failed
  }

  /** 判断终端登录结束后是否应先停掉无活跃会话的空转进程，避免旧进程缓存登录前的未登录态。 */
  private shouldRestartIdleAfterSignIn(slot: Slot): boolean {
    if (!slot.runtime || this.core.hooks.liveSessions(slot.id) > 0) return false
    return ![
      'codex',
      'claude-code',
      'opencode',
      'deepseek',
      'glm',
      'zcode',
      'antigravity',
      'grok',
    ].includes(slot.def.id)
  }

  /** 将无法直接探测的 required 状态在终端登录完成后温和复位为 unknown，避免永久卡在需登录横幅。 */
  private clearUnverifiableRequiredAfterSignIn(slot: Slot): void {
    if (slot.signIn !== 'required' || slot.storedSignInMissing) return
    slot.signIn = 'unknown'
    slot.accountRefused = false
    if (slot.account?.kind === 'none') slot.account = null
    this.parts.status.emit(slot)
  }

  private async runRefreshAccount(slot: Slot, force: boolean, afterSignIn: boolean): Promise<void> {
    const agentId = slot.id
    if (slot.def.id === 'opencode') return this.parts.providers.refreshProviders(slot, force)
    if (slot.def.id === 'deepseek') {
      // A model route set up in dsh's own pages tells Kettu nothing.
      if (force && slot.signIn === 'required') await this.checkSignIn(slot)
      return this.parts.providers.refreshBalance(slot, force)
    }
    if (slot.def.id === 'glm') {
      await this.parts.detection.detectAll()
      await this.parts.apiKeys.readGlmSignIn(slot, { afterSignIn })
      return
    }
    if (slot.def.id === 'zcode') {
      await this.parts.detection.detectAll()
      await this.parts.apiKeys.readZCodeSignIn(slot)
      if (
        slot.signIn !== 'required' &&
        (await this.parts.configWatch.hasStaleConfigOptions(agentId))
      ) {
        void this.parts.options.readOptions(agentId)
      }
      return
    }
    const wasRequired = slot.signIn === 'required'
    const hadAuthStatus = slot.runtime?.init.capabilities.authStatus === true
    if (afterSignIn && this.shouldRestartIdleAfterSignIn(slot)) {
      await this.parts.processes.stopProcess(slot)
    } else if (afterSignIn && slot.def.id === 'codex' && slot.runtime) {
      // app-server reads auth.json only as it starts, so a running one keeps the old credentials.
      const check = await this.parts.configWatch.inspectCodexConfig(slot)
      await this.parts.configWatch.reconcileCodexRuntime(slot, {
        ...check,
        runtimeStale: true,
        stale: true,
      })
    }
    let authStatusRead = false
    if (
      slot.runtime &&
      !slot.runtime.connection.isClosed &&
      slot.runtime.init.capabilities.authStatus &&
      slot.runtime.connection.readAuthStatus
    ) {
      try {
        await slot.runtime.connection.readAuthStatus(force ? { force: true } : undefined)
        if (!slot.runtime.connection.isClosed) authStatusRead = true
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      }
    }
    if (!slot.def.reportsAccount) {
      if (slot.def.id === 'antigravity') {
        const sync = await this.parts.usageLimits.syncAntigravityIdentity(slot)
        let planProbed = false
        if (sync.accountSwitched || slot.agyPlanNeedsRefresh) {
          await this.parts.usageLimits.releaseAfterAntigravitySwitch(slot)
          await this.parts.usageLimits.probeAntigravityPlan(slot, {
            allowShrink: sync.accountSwitched,
          })
          planProbed = true
        }
        if (force && wasRequired && slot.signIn === 'required') {
          await this.checkSignIn(slot)
          await this.parts.usageLimits.syncAntigravityIdentity(slot)
          planProbed = true
        }
        const ownHome = this.core.ownHome(slot)
        const canReadLimits =
          this.parts.usageLimits.hasLimits(agentId) &&
          (afterSignIn || slot.signIn !== 'required') &&
          (ownHome ? slot.agyTokenPresent : antigravityLimitsRead(slot.signInMethod) === 'read')
        if (canReadLimits) {
          if (afterSignIn) slot.limitsReadAt = 0
          const shouldProbe = (force || afterSignIn) && !planProbed
          let limitsFailed = false
          let limitsTransientNetworkFailure = false
          await this.parts.usageLimits
            .refreshLimits(agentId, {
              force: force || afterSignIn,
              probePlan: shouldProbe,
            })
            .catch((error: unknown) => {
              limitsFailed = true
              const message = agentError(error).message
              const rawMessage = error instanceof Error ? error.message : ''
              limitsTransientNetworkFailure =
                isAgyTransientNetworkError(message) ||
                (rawMessage !== '' && isAgyTransientNetworkError(rawMessage))
              this.deps.diagnostics.log(
                'warn',
                `${slot.name}: the plan limits read failed: ${message}`,
              )
            })
          // If `/usage` failed before `readAntigravityLimits` could probe the plan tier, still
          // refresh the plan badge and model catalog on an explicit forced account refresh, unless
          // the failure was a transient network error where probing would hit the same outage window.
          if (
            limitsFailed &&
            !limitsTransientNetworkFailure &&
            shouldProbe &&
            slot.signIn !== 'required'
          ) {
            await this.parts.usageLimits.probeAntigravityPlan(slot, {
              restartIdle: true,
              allowShrink: afterSignIn || sync.accountSwitched,
            })
          }
        } else if (
          (force || afterSignIn) &&
          !planProbed &&
          slot.signIn !== 'required' &&
          antigravityLimitsRead(slot.signInMethod) !== 'none'
        ) {
          await this.parts.usageLimits.probeAntigravityPlan(slot, {
            restartIdle: true,
            allowShrink: afterSignIn || sync.accountSwitched,
          })
        }
        if (
          (force || afterSignIn) &&
          slot.runtime?.init.capabilities.authStatus &&
          slot.signIn !== 'required' &&
          this.parts.usageLimits.isAntigravityCatalogStaleForLimits(slot)
        ) {
          this.parts.options.scheduleOptionsRefresh(slot)
        }
        return
      }
      if (slot.def.id === 'pi') {
        if (force && wasRequired && slot.signIn === 'required') await this.checkSignIn(slot)
        else if (afterSignIn || force || slot.modelProviders === null) {
          await this.readModelProviders(slot)
        }
        return
      }
      let signInVerified = authStatusRead
      if (afterSignIn && hadAuthStatus && !slot.runtime) {
        await this.parts.detection.detectAll()
        if (slot.h.detection?.state === 'available' && slot.h.detection.spec) {
          const restarted = await this.parts.launch.ensureReady(agentId).catch(() => null)
          if (restarted?.init.capabilities.authStatus) signInVerified = true
        }
      }
      if (force && wasRequired && slot.signIn === 'required') {
        if ((await this.checkSignIn(slot)) === 'verified') signInVerified = true
      }
      // A stored sign-in that was missing may be there now, which only reading it again shows.
      const readAgain = afterSignIn || (force && slot.storedSignInMissing)
      if (this.parts.usageLimits.hasLimits(agentId) && (readAgain || slot.signIn !== 'required')) {
        if (afterSignIn) slot.limitsReadAt = 0
        await this.parts.usageLimits
          .refreshLimits(agentId, { force: force || afterSignIn })
          .catch((error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
            )
          })
      }
      if (afterSignIn && wasRequired && slot.signIn === 'required' && !signInVerified) {
        this.clearUnverifiableRequiredAfterSignIn(slot)
      }
      if (afterSignIn || (slot.def.id === 'devin' && force)) {
        this.parts.configWatch.forgetOptionsFailures(slot)
      }
      if (
        this.parts.options.usesGenericOptionsFreshness(slot) &&
        slot.signIn !== 'required' &&
        (await this.parts.configWatch.hasStaleConfigOptions(agentId))
      ) {
        void this.parts.options.readOptions(agentId)
      }
      return
    }
    await this.parts.detection.detectAll()
    if (
      slot.def.id === 'codex' &&
      (!authStatusRead ||
        slot.signIn === 'required' ||
        slot.account === null ||
        slot.account.kind === 'none')
    ) {
      const configured = await this.parts.accounts.syncCodexConfiguredAccount(slot)
      if (configured) {
        if (slot.runtime) {
          const check = await this.parts.configWatch.inspectCodexConfig(slot)
          if (check.runtimeStale) await this.parts.configWatch.reconcileCodexRuntime(slot, check)
        }
        this.parts.usageLimits.limitsReadEnded(slot, null)
        return
      }
    }
    if (slot.def.id === 'claude-code') {
      const configured = await this.parts.accounts.syncClaudeConfiguredAccount(slot, {
        liftExpired: true,
      })
      if (configured) {
        this.parts.usageLimits.limitsReadEnded(slot, null)
        return
      }
      const wasNonSubscription = slot.account !== null && slot.account.kind !== 'account'
      const probeAuth =
        force || slot.account === null || wasNonSubscription || slot.signIn === 'required'
      const beforeReadAt = slot.claudeAuthStatusReadAt
      const probe = this.parts.accounts.readClaudeAuthStatus(slot, {
        force: probeAuth,
        reportSignedOut: true,
      })
      // 先等待轻量 CLI 状态解析完成：若是已确认未登录或第三方自定义网关（如仅配置 ANTHROPIC_BASE_URL），
      // 无需再启动 SDK 子进程查询不存在的套餐配额；若 CLI 探测失败且为 force，仍允许走后续回退。
      await probe
      const authProbed = slot.claudeAuthStatusReadAt > beforeReadAt
      if (claudeWithoutSubscription(slot)) {
        this.parts.usageLimits.limitsReadEnded(slot, null)
        return
      }
      try {
        if ((!force || authProbed) && slot.signIn === 'required') return
        if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec))
          return
        if (afterSignIn || (wasRequired && slot.signIn === 'signed-in')) slot.limitsReadAt = 0
        if (this.parts.usageLimits.hasLimits(agentId)) {
          await this.parts.usageLimits.refreshLimits(agentId, { force: force || afterSignIn })
        } else {
          await this.parts.launch.ensureReady(agentId)
        }
      } catch (error) {
        // Still signed out: the notice stays, and opening the page is not an error.
        if (force && error instanceof HostError && error.code === 'auth_required') return
        throw error
      }
      return
    }
    try {
      const canStart =
        !!slot.runtime || (slot.h.detection?.state === 'available' && !!slot.h.detection.spec)
      if (
        (!slot.runtime || slot.runtime.connection.isClosed) &&
        !authStatusRead &&
        canStart &&
        ((afterSignIn && hadAuthStatus) ||
          (slot.def.id === 'cline' && (force || afterSignIn || slot.account === null)))
      ) {
        const started = await this.parts.launch.ensureReady(agentId)
        if (started.init.capabilities.authStatus) authStatusRead = true
      }
      if ((!force || authStatusRead) && slot.signIn === 'required') {
        if (slot.limits.size > 0 || slot.limitsError !== null) {
          slot.limits.clear()
          this.parts.usageLimits.clearLimitsError(slot)
          this.parts.status.emit(slot)
        }
        return
      }
      if (
        codexWithoutChatGptAuth(slot) ||
        (slot.def.id === 'cline' && slot.account?.kind === 'api_key')
      ) {
        if (slot.def.id === 'codex') slot.limitsUnsupported = true
        if (slot.limits.size > 0 || slot.limitsError !== null) {
          slot.limits.clear()
          this.parts.usageLimits.clearLimitsError(slot)
          this.parts.status.emit(slot)
        }
        return
      }
      if (!canStart) return
      if (afterSignIn || (wasRequired && slot.signIn === 'signed-in')) slot.limitsReadAt = 0
      const beforeLimitsReadAt = slot.limitsReadAt
      if (slot.def.id === 'codebuddy') {
        const wasRunning = !!slot.runtime
        const runtime = await this.parts.launch.ensureReady(agentId)
        // A freshly started process already ran readCodebuddySignIn in startProcess; only re-read
        // when reusing an existing process.
        if (wasRunning && !signsInWithKeyOnly(agentId)) {
          await this.parts.usageLimits
            .readCodebuddySignIn(slot, runtime.connection)
            .catch((error: unknown) => {
              this.deps.diagnostics.log(
                'warn',
                `${slot.name}: its user info read failed: ${(error as Error).message}`,
              )
            })
        }
        if (slot.signIn === 'required' || slot.apiKey || throughGateway(slot)) {
          if (slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null) {
            slot.limits.clear()
            slot.balances = []
            this.parts.usageLimits.clearLimitsError(slot)
            this.parts.status.emit(slot)
          }
        } else if (!slot.credentialExpired && this.parts.usageLimits.hasLimits(agentId)) {
          await this.parts.usageLimits
            .refreshLimits(agentId, { force: force || afterSignIn })
            .catch((error: unknown) => {
              this.deps.diagnostics.log(
                'warn',
                `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
              )
            })
        }
        if (
          slot.signIn !== 'required' &&
          !slot.optionsRun &&
          runtime.connection.unpromptedSessions &&
          (afterSignIn ||
            !this.core.hooks.optionsKnown(agentId) ||
            (await this.parts.configWatch.hasStaleConfigOptions(agentId)))
        ) {
          this.parts.options.scheduleOptionsRefresh(slot)
        }
      } else if (this.parts.usageLimits.hasLimits(agentId)) {
        const forceLimits = force || afterSignIn
        await this.parts.usageLimits.refreshLimits(agentId, {
          force: forceLimits,
          ...(slot.def.id === 'codex' ? { probePlan: forceLimits && !authStatusRead } : {}),
        })
        if (
          afterSignIn &&
          wasRequired &&
          slot.signIn === 'required' &&
          !authStatusRead &&
          slot.limitsReadAt === beforeLimitsReadAt
        ) {
          // CLI 版本低于用量读取门槛等原因未执行实际探测时，避免卡死在需登录状态。
          this.clearUnverifiableRequiredAfterSignIn(slot)
        }
      } else {
        await this.parts.launch.ensureReady(agentId)
      }
    } catch (error) {
      // Still signed out: the notice stays, and opening the page is not an error.
      if (force && error instanceof HostError && error.code === 'auth_required') return
      throw error
    }
  }

  /**
   * Pi names no account, only the providers its models come from, which it lists when a session
   * starts: before any did, a hidden session reads them, once for all who ask meanwhile.
   */
  private async readModelProviders(slot: Slot): Promise<void> {
    await this.parts.detection.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) return
    if (slot.providersRun) return slot.providersRun
    slot.providersRun = this.parts.options.readFirstOptions(slot.id).finally(() => {
      slot.providersRun = null
    })
    return slot.providersRun
  }

  /**
   * Asks a signed-out agent that reports no account whether it still is, in a hidden session: a
   * sign-in made in its terminal or files, such as Pi's providers, tells Kettu nothing otherwise.
   */
  private async checkSignIn(slot: Slot): Promise<'verified' | 'unsupported'> {
    await this.parts.detection.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) {
      return 'unsupported'
    }
    await slot.optionsRun?.catch(() => {})
    await slot.firstOptionsRun?.catch(() => {})
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    try {
      const runtime = await this.parts.launch.ensureReady(slot.id)
      if (!runtime.connection.unpromptedSessions) return 'unsupported'
      await this.parts.options.readInHiddenSession(slot, runtime, log, undefined)
    } catch (error) {
      // Still signed out: the notice stays, and opening the page is not an error.
      if (error instanceof AgentRequestError && error.kind === 'auth_required') return 'verified'
      if (error instanceof HostError && error.code === 'auth_required') return 'verified'
      throw agentError(error)
    }
    if (slot.signIn === 'signed-in') {
      await this.core.hooks.accountChanged(slot.id)
      this.core.hooks.signedIn(slot.id)
    }
    return 'verified'
  }
}
