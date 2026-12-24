// One read of an agent's plan limits, and Codex's resets of them.

import os from 'node:os'
import type { PlanLimit, ResetsError, ResetSpendCode } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { compareVersions, versionAtLeast } from '../../../common/node/versions'
import { runProgram } from '../install/adapter-install'
import {
  chatGptPlanLabel,
  mergeCodexWhamSupplement,
  planName,
  pruneStaleCodexSpendLimits,
} from '../codex/account'
import { HostError } from '../errors'
import { t } from '../i18n'
import { limitsReport } from '../turns/reports'
import { mergeReadLimits } from '../session-updates'
import { readAuggieAccount } from '../vendor-usage/auggie'
import {
  CODEX_RESETS_VERSION,
  type CodexPlace,
  type CodexWhamUsage,
  readCodexResets,
  spendCodexReset,
} from '../vendor-usage/codex'
import type { VendorUsage } from '../vendor-usage/common'
import { readCopilotStatus, sanitizeCopilotStderr } from '../vendor-usage/copilot'
import { readKiloProfile } from '../vendor-usage/kilo'
import { parseMistralAccount } from '../vendor-usage/mistral-vibe'
import { readQoderStatus } from '../vendor-usage/qoder'
import { storedSignInReader } from '../vendor-usage/readers'
import { StdioRpcError } from '../vendor-usage/stdio-rpc'
import { UsageReadError } from '../vendor-usage/stored-sign-in'
import { accountModelsMayHaveChanged } from './account-changes'
import { agentError } from './agent-error'
import type { AgentManagerDeps } from './deps'
import { claudeWithoutSubscription, codexWithoutChatGptAuth, throughGateway } from './limits'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

/** The reset credits are not asked for twice within this, however a read was started. */
const RESETS_GAP_MS = 5_000

/** How soon a read that fell short of the credits' expiries is tried again. */
const RESETS_RETRY_MS = 20_000

export class LimitReads {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'appVersion' | 'diagnostics' | 'env' | 'platform' | 'runProgram'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'antigravity'
      | 'cursor'
      | 'grok'
      | 'launch'
      | 'limits'
      | 'options'
      | 'roster'
      | 'signIn'
      | 'status'
    >,
  ) {}

  /** Drops the reads of the reset credits that wait to be tried again, at quit. */
  shutdown(): void {
    for (const slot of this.core.slots.values()) {
      if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
  }

  /** The limits from the connection when it reads them, else from the agent's report. */
  async readLimits(slot: Slot, force = false, probePlan = false): Promise<void> {
    const stored = storedSignInReader(slot.def.id)
    if (stored) return this.parts.cursor.readWithStoredSignIn(slot, stored)
    if (slot.def.id === 'antigravity')
      return this.parts.antigravity.readAntigravityLimits(slot, force, probePlan)
    if (slot.def.id === 'claude-code') {
      const configured = await this.parts.accounts.syncClaudeConfiguredAccount(slot)
      if (configured) {
        // 自定义网关、API key 及第三方云厂商均无 Anthropic 订阅套餐配额，直接完成读取不拉起子进程。
        const now = Date.now()
        slot.limitsReadAt = now
        this.parts.limits.clearLimitsError(slot)
        slot.limits.clear()
        this.parts.status.emit(slot)
        return
      }
      const hadNonSubscription = claudeWithoutSubscription(slot)
      const neverSignedIn = slot.account === null && slot.signIn !== 'signed-in'
      if (force && hadNonSubscription) {
        await this.parts.accounts.readClaudeAuthStatus(slot, { force: true, reportSignedOut: true })
        if (slot.signIn === 'required' || claudeWithoutSubscription(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.parts.limits.clearLimitsError(slot)
          slot.limits.clear()
          this.parts.status.emit(slot)
          return
        }
      } else if (!force && hadNonSubscription) {
        const now = Date.now()
        slot.limitsReadAt = now
        this.parts.limits.clearLimitsError(slot)
        slot.limits.clear()
        this.parts.status.emit(slot)
        return
      } else if (!force && neverSignedIn) {
        // 后台或配额浮层刷新到从未登录的闲置实例时，先做无副作用 CLI 探测：
        // 已登录订阅或配了自定义网关则自动补齐；未登录则静默跳过，避免拉起 SDK 并误弹侧边栏「需要登录」。
        await this.parts.accounts.readClaudeAuthStatus(slot, {
          force: false,
          reportSignedOut: false,
        })
        if (claudeWithoutSubscription(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.parts.limits.clearLimitsError(slot)
          slot.limits.clear()
          this.parts.status.emit(slot)
          return
        }
        if (slot.account === null || slot.account.kind === 'none') {
          slot.limitsReadAt = Date.now()
          return
        }
      }
    }
    if (
      slot.def.id === 'codex' &&
      (!slot.runtime ||
        slot.signIn === 'required' ||
        slot.account === null ||
        slot.account.kind === 'none' ||
        slot.account.kind === 'gateway')
    ) {
      const configured = await this.parts.accounts.syncCodexConfiguredAccount(slot)
      if (configured) {
        slot.limitsReadAt = Date.now()
        this.parts.limits.clearLimitsError(slot)
        slot.limits.clear()
        slot.resets = null
        slot.resetsError = null
        this.parts.status.emit(slot)
        return
      }
    }
    const runtime = await this.parts.launch.ensureReady(slot.id)
    const { connection } = runtime
    if (slot.def.id === 'grok') return this.parts.grok.readGrokLimits(slot, runtime, force)
    if (connection.request && slot.def.id === 'mistral-vibe') {
      const now = Date.now()
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (!version || compareVersions(version, '3.1.0') < 0) return
      let hiddenSession: string | null = null
      let reply: unknown
      try {
        hiddenSession = (await connection.newSession(os.homedir(), { hidden: 'limits' })).sessionId
        reply = await connection.request<unknown>('_account/read', { sessionId: hiddenSession })
      } catch (error) {
        if (this.parts.grok.isMethodNotFoundError(error)) {
          slot.limitsUnsupported = true
          throw this.parts.limits.limitsError(
            slot,
            new Error(t('agent.limitsMethodUnsupported', { agent: slot.name })),
          )
        }
        throw this.parts.limits.limitsError(slot, error)
      } finally {
        if (hiddenSession) await connection.closeSession(hiddenSession).catch(() => {})
      }
      const usage = parseMistralAccount(reply, now)
      if (!usage) throw this.parts.limits.limitsError(slot, new Error(t('agent.unknownUsageReply')))
      this.parts.limits.applyVendorUsage(slot, usage, now)
      return
    }
    if (['copilot', 'qoder', 'qoder-cn', 'kilo', 'auggie'].includes(slot.def.id)) {
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (slot.def.id === 'copilot' && !versionAtLeast(version, '1.0.112')) return
      if (['qoder', 'qoder-cn'].includes(slot.def.id) && !versionAtLeast(version, '1.1.89')) return
      if (slot.def.id === 'auggie' && !versionAtLeast(version, '0.36.0')) return
      if (slot.def.id === 'kilo' && (!version || compareVersions(version, '7.8.28') < 0)) return
      const command = this.parts.roster.display(slot)
      const env = { ...this.deps.env.agentEnv(slot.id), ...command.env } as NodeJS.ProcessEnv
      const args = command.args.filter((arg) => arg !== '--acp')
      const now = Date.now()
      let usage: VendorUsage | null
      if (slot.def.id === 'copilot') {
        let status: Awaited<ReturnType<typeof readCopilotStatus>>
        try {
          status = await readCopilotStatus(command.command, args, env, now, {
            appVersion: this.deps.appVersion,
          })
        } catch (error) {
          if (error instanceof StdioRpcError && error.stderr) {
            this.deps.diagnostics.log(
              'warn',
              `${slot.name}: copilot RPC stderr: ${sanitizeCopilotStderr(error.stderr)}`,
            )
          }
          throw error
        }
        if (status.stderr) {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: copilot RPC stderr: ${sanitizeCopilotStderr(status.stderr)}`,
          )
        }
        if (status.signedOut && !status.usage) {
          this.parts.limits.clearLimitsError(slot)
          this.parts.signIn.signedOut(slot)
          return
        }
        // 先写入已读到的账号信息，即使后续配额接口失败也不至于账号区一直空白。
        if (status.account && !throughGateway(slot)) {
          this.parts.accounts.setAccount(slot, status.account)
        }
        if (status.usage) {
          this.parts.limits.applyVendorUsage(slot, status.usage, now)
          return
        }
        if (status.quotaError) {
          if (
            !status.account &&
            /\b(not authenticated|unauthenticated|not logged in|unauthorized|sign in)\b/i.test(
              status.quotaError,
            )
          ) {
            this.parts.limits.clearLimitsError(slot)
            this.parts.signIn.signedOut(slot)
            return
          }
          throw this.parts.limits.limitsError(slot, new Error(status.quotaError))
        }
        throw this.parts.limits.limitsError(
          slot,
          new Error(t('agent.unknownAccountReply', { agent: slot.name })),
        )
      } else if (slot.def.id === 'qoder' || slot.def.id === 'qoder-cn') {
        const exec = this.deps.runProgram ?? runProgram
        const status = await readQoderStatus(command.command, args, env, now, {
          runStatus: async (prog, statusArgs, statusEnv, timeoutMs) => {
            const run = await exec({
              program: prog,
              args: statusArgs,
              cwd: os.homedir(),
              env: statusEnv,
              platform: this.deps.platform,
              timeoutMs,
            })
            return { code: run.code, stdout: run.stdout, stderr: run.output.toString() }
          },
        })
        if (status.signedOut && !status.usage) {
          this.parts.limits.clearLimitsError(slot)
          this.parts.signIn.signedOut(slot)
          return
        }
        // 先写入已读到的账号身份，即使后续配额接口失败或套餐无正数额度也不拖垮已登录状态。
        if (status.account && !throughGateway(slot)) {
          this.parts.accounts.setAccount(slot, status.account)
        }
        if (status.usage) {
          this.parts.limits.applyVendorUsage(slot, status.usage, now)
          return
        }
        if (status.quotaError) {
          if (
            !status.account &&
            /\b(not authenticated|unauthenticated|not logged in|not signed in|unauthorized|sign in|no credentials)\b/i.test(
              status.quotaError,
            )
          ) {
            this.parts.limits.clearLimitsError(slot)
            this.parts.signIn.signedOut(slot)
            return
          }
          throw this.parts.limits.limitsError(slot, new Error(status.quotaError))
        }
        throw this.parts.limits.limitsError(
          slot,
          new Error(t('agent.unknownAccountReply', { agent: slot.name })),
        )
      } else if (slot.def.id === 'kilo') {
        usage = await readKiloProfile(command.command, args, env)
      } else {
        usage = await readAuggieAccount(command.command, args, env, os.homedir(), now)
      }
      if (!usage)
        throw this.parts.limits.limitsError(
          slot,
          new Error(t('agent.unknownAccountReply', { agent: slot.name })),
        )
      this.parts.limits.applyVendorUsage(slot, usage, now)
      return
    }
    const report = limitsReport(slot.def.id)
    if (!connection.readLimits && report) {
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (report.version !== undefined && !versionAtLeast(version, report.version)) return
      const read = await this.parts.limits.reportLimits(slot, runtime, report)
      if (read) this.parts.limits.applyVendorUsage(slot, read.usage, read.now)
      return
    }
    if (!connection.readLimits) return
    if (throughGateway(slot) || claudeWithoutSubscription(slot)) {
      const now = Date.now()
      slot.limitsReadAt = now
      this.parts.limits.clearLimitsError(slot)
      slot.limits.clear()
      slot.balances = []
      this.parts.status.emit(slot)
      return
    }
    if (slot.def.id === 'codex' && probePlan && connection.readAuthStatus) {
      // 强制刷新限额时顺带主动刷新 Codex 账号令牌，确保订阅套餐变更后名称立即更新。
      try {
        await connection.readAuthStatus({ force: true })
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      }
    }
    if (slot.def.id === 'codex' && slot.signIn === 'required') {
      // 已明确未登录时直接收敛限额状态，避免强行调 account/rateLimits/read 产生多余报错。
      const hadLimits =
        slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null
      slot.limits.clear()
      slot.balances = []
      this.parts.limits.resetCodexCreditsTracking(slot)
      this.parts.limits.clearLimitsError(slot)
      if (hadLimits) this.parts.status.emit(slot)
      return
    }
    if (codexWithoutChatGptAuth(slot)) {
      // API Key 认证的 Codex 没有 ChatGPT 套餐配额，无论是否强制刷新均直接收敛。
      const now = Date.now()
      slot.limitsReadAt = now
      slot.limitsUnsupported = true
      this.parts.limits.clearLimitsError(slot)
      slot.limits.clear()
      slot.balances = []
      this.parts.limits.resetCodexCreditsTracking(slot)
      this.parts.status.emit(slot)
      return
    }
    let limits: PlanLimit[]
    try {
      limits = await connection.readLimits()
    } catch (error) {
      throw this.parts.limits.limitsError(slot, error)
    }
    if (this.parts.limits.isOfficialDisabled(slot.id)) return
    const now = Date.now()
    slot.limitsReadAt = now
    this.parts.limits.clearLimitsError(slot)
    const mergedRaw = throughGateway(slot)
      ? []
      : mergeReadLimits([...slot.limits.values()], limits, now)
    const merged =
      slot.def.id === 'codex' && limits.length === 0
        ? pruneStaleCodexSpendLimits(mergedRaw)
        : mergedRaw
    slot.limits.clear()
    for (const limit of merged) slot.limits.set(limit.window, limit)
    this.parts.limits.syncCodexExhaustionReset(slot)
    this.parts.status.emit(slot)
    // The windows do not wait for the reset credits, which arrive in a status of their own.
    // 当 app-server 未返回任何窗口与余额（例如旧版 Codex CLI 企业版账号）时，等待一次 wham/usage 兜底。
    if (slot.def.id === 'codex') {
      if (slot.limits.size === 0 && slot.balances.length === 0) {
        await this.readResets(slot)
      } else {
        void this.readResets(slot)
      }
    }
  }

  /** Where Codex keeps its ChatGPT sign-in; null for another agent or an unchecked version. */
  private codexPlace(slot: Slot): CodexPlace | null {
    if (slot.def.id !== 'codex' || slot.account?.kind !== 'account') return null
    const version = slot.init?.version ?? slot.h.binaryVersion
    const folder = this.parts.roster.configFolder(slot.id)
    if (!folder || !version || !versionAtLeast(version, CODEX_RESETS_VERSION)) return null
    if (!/^[\w.+-]+$/.test(version)) return null
    return {
      env: this.deps.env.agentEnv(slot.id),
      home: os.homedir(),
      platform: this.deps.platform,
      now: Date.now(),
      folder,
      version,
    }
  }

  /**
   * Reads Codex's reset credits with the windows, never twice within `RESETS_GAP_MS` however
   * often a refresh is pressed. Never rejects: what fell short is kept for the status.
   */
  private readResets(slot: Slot, retried = false): Promise<void> {
    if (slot.resetsRun) return slot.resetsRun
    if (Date.now() - slot.resetsReadAt < RESETS_GAP_MS) return Promise.resolve()
    slot.resetsRun = this.resetsRead(slot, retried).finally(() => {
      slot.resetsRun = null
    })
    return slot.resetsRun
  }

  private async resetsRead(slot: Slot, retried: boolean): Promise<void> {
    if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
    slot.resetsRetry = null
    if (this.parts.limits.isOfficialDisabled(slot.id)) return
    const place = this.codexPlace(slot)
    let resets = place ? slot.resets : null
    let error: ResetsError | null = null
    let whamUsage: CodexWhamUsage | null = null
    if (place) {
      slot.resetsReadAt = place.now
      try {
        const read = await readCodexResets(place)
        resets = read?.resets && read.resets.count > 0 ? read.resets : null
        whamUsage = read?.usage ?? null
        if (read && read.details !== 'read') {
          error = read.details === 'failed' ? 'details' : read.details
        }
      } catch (failed) {
        const status = failed instanceof UsageReadError ? failed.status : undefined
        // A failed count read is told only where credits were shown, or the sign-in ran out.
        error = status === 401 ? 'sign-in-expired' : resets ? 'failed' : null
        const message = failed instanceof Error ? failed.message : String(failed)
        this.deps.diagnostics.log('warn', `${slot.name}: the reset credits read failed: ${message}`)
      }
    }
    if (this.parts.limits.isOfficialDisabled(slot.id)) return
    // The expiries are tried again sooner than the next regular read, once.
    if (!retried && !this.core.stopped && (error === 'details' || error === 'failed')) {
      slot.resetsRetry = setTimeout(() => {
        slot.resetsRetry = null
        void this.readResets(slot, true)
      }, RESETS_RETRY_MS)
      slot.resetsRetry.unref?.()
    }
    let usageChanged = false
    let planChanged = false
    if (
      whamUsage &&
      !throughGateway(slot) &&
      !codexWithoutChatGptAuth(slot) &&
      slot.account?.kind === 'account'
    ) {
      const observedAt = place?.now ?? Date.now()
      if (whamUsage.creditsUnavailable) {
        slot.codexCreditsState = 'unavailable'
        slot.codexCreditsObservedAt = observedAt
        slot.codexExtraUsageConfirmedByTurnAt = 0
      } else if (whamUsage.creditsAvailable) {
        slot.codexCreditsState = 'available'
        slot.codexCreditsObservedAt = observedAt
      }
      if (!whamUsage.planBlocked && whamUsage.limits.some((item) => item.extraUsage === true)) {
        slot.codexWhamAllowedObserved = true
      }
      const beforeLimits = [...slot.limits.values()]
      const beforeBalances = slot.balances
      const merged = mergeCodexWhamSupplement(beforeLimits, beforeBalances, whamUsage, {
        preserveExtraUsageWhenCreditsAvailable:
          !slot.codexWhamAllowedObserved || slot.codexExtraUsageConfirmedByTurnAt > observedAt,
      })
      if (JSON.stringify(beforeLimits) !== JSON.stringify(merged.limits)) {
        slot.limits.clear()
        for (const limit of merged.limits) slot.limits.set(limit.window, limit)
        usageChanged = true
      }
      this.parts.limits.syncCodexExhaustionReset(slot)
      if (JSON.stringify(beforeBalances) !== JSON.stringify(merged.balances)) {
        slot.balances = merged.balances
        usageChanged = true
      }
      if (
        whamUsage.planType &&
        planName(whamUsage.planType) !== null &&
        slot.account.label === 'ChatGPT'
      ) {
        const nextAccount = { ...slot.account, label: chatGptPlanLabel(whamUsage.planType) }
        planChanged = accountModelsMayHaveChanged(slot, slot.account, nextAccount)
        slot.account = nextAccount
        usageChanged = true
      }
    }
    const resetsChanged =
      JSON.stringify(slot.resets) !== JSON.stringify(resets) || slot.resetsError !== error
    if (!resetsChanged && !usageChanged) {
      return
    }
    slot.resets = resets
    slot.resetsError = error
    this.parts.status.emit(slot)
    if (planChanged) {
      this.parts.options.scheduleOptionsRefresh(slot)
    }
  }

  /**
   * Spends one of Codex's reset credits, which cannot be undone, then reads the windows and the
   * credits again: both changed with it, so neither is edited here.
   */
  async spendReset(
    agentId: AgentId,
    creditId: string,
    requestId: string,
  ): Promise<{ code: ResetSpendCode }> {
    const slot = this.core.registeredSlot(agentId)
    const place = this.codexPlace(slot)
    if (!place) throw new HostError('agent_error', t('agent.noResets', { agent: slot.name }))
    let code: ResetSpendCode
    try {
      code = await spendCodexReset(place, creditId, requestId)
    } catch (error) {
      if (error instanceof UsageReadError && error.status === 401) {
        throw new HostError('agent_error', t('agent.resetSignInExpired', { agent: slot.name }))
      }
      throw agentError(error)
    }
    await slot.resetsRun?.catch(() => {})
    slot.resetsReadAt = 0
    await this.parts.limits.refreshLimits(agentId, { force: true }).catch(() => {})
    await this.readResets(slot)
    return { code }
  }
}
