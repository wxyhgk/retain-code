// Grok's sign-in, account and usage, from its ACP connection and its CLI.

import os from 'node:os'
import type { AgentAccount } from '@shared/agent-host'
import { versionAtLeast } from '../../../common/node/versions'
import { type ProgramRun, runProgram } from '../install/adapter-install'
import { type AgentConnection, type AgentInit, AgentRequestError } from '../connection'
import { t } from '../i18n'
import type { VendorUsage } from '../vendor-usage/common'
import {
  formatGrokAccount,
  GROK_CACHED_SIGN_IN,
  GROK_READS_VERSION,
  type GrokCliIdentity,
  type GrokCliUsageResult,
  type GrokSignIn,
  grokSignInProvider,
  parseGrokAuthInfo,
  parseGrokBilling,
  parseGrokCliIdentity,
  parseGrokCliUsage,
} from '../vendor-usage/grok'
import type { AgentManagerDeps, AgentRuntime } from './deps'
import { runningVersion } from './launch'
import { throughGateway } from './limits'
import type { Slot } from './slot'
import type { AgentParts } from './parts'

export class GrokAccounts {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'diagnostics' | 'env' | 'platform' | 'runProgram'
    >,
    private readonly parts: Pick<
      AgentParts,
      'accounts' | 'limits' | 'roster' | 'signIn' | 'status'
    >,
  ) {}

  /**
   * Queries Grok's `x.ai/auth/info` without mutating the slot. A running Grok never sees a
   * sign-in made in a terminal, so `reload` has it load the cached token first; null when the
   * reply cannot be read.
   */
  private async queryGrokSignIn(
    slot: Slot,
    connection: AgentConnection,
    reload: boolean,
  ): Promise<GrokSignIn | null> {
    const request = connection.request?.bind(connection)
    if (!request || !versionAtLeast(runningVersion(slot), GROK_READS_VERSION)) return null
    const ask = async () => parseGrokAuthInfo(await request<unknown>('_x.ai/auth/info', {}))
    let signIn = await ask()
    if (reload && signIn?.state === 'unauthenticated') {
      // Without a cached token it ends within seconds and opens no browser (1.0.88).
      await connection.authenticate(GROK_CACHED_SIGN_IN).catch(() => {})
      signIn = await ask()
    }
    if (!signIn)
      this.deps.diagnostics.ignored(slot.id, null, 'x.ai/auth/info with an unknown shape')
    return signIn
  }

  /** Reads Grok's sign-in from `x.ai/auth/info` and applies it to `slot`. */
  async readGrokSignIn(
    slot: Slot,
    connection: AgentConnection,
    init: AgentInit,
    reload: boolean,
  ): Promise<GrokSignIn | null> {
    const signIn = await this.queryGrokSignIn(slot, connection, reload)
    if (signIn?.account) {
      if (signIn.account.kind === 'api_key') {
        slot.limits.clear()
        slot.balances = []
      }
      const enriched = await this.enrichGrokAccount(slot, init, signIn.account)
      this.parts.accounts.setAccount(slot, enriched)
    } else if (signIn) {
      this.parts.signIn.signedOut(slot)
    }
    return signIn
  }

  /** 结合 `initialize.authMethods` 与已知套餐名补全 Grok 账号展示信息。 */
  private grokAccountFor(
    slot: Slot,
    init: AgentInit,
    account: AgentAccount,
    tier?: string | null,
  ): AgentAccount {
    if (account.kind !== 'account') return account
    const provider = grokSignInProvider(init.authMethods)
    const previousLabel = slot.account?.kind === 'account' ? slot.account.label : null
    return formatGrokAccount(account, {
      provider,
      tier: tier && !throughGateway(slot) ? tier : null,
      previousLabel: throughGateway(slot) ? null : previousLabel,
    })
  }

  /**
   * 当 `_x.ai/auth/info` 返回已登录但缺少真实邮箱（如 Sign in with Cursor）时，
   * 回退调用带缓存与超时保护的 `grok whoami` / `grok about` 补全邮箱与套餐等级。
   */
  private async enrichGrokAccount(
    slot: Slot,
    init: AgentInit,
    account: AgentAccount,
    tier?: string | null,
    options: { force?: boolean } = {},
  ): Promise<AgentAccount> {
    if (account.kind !== 'account' || account.email || throughGateway(slot)) {
      return this.grokAccountFor(slot, init, account, tier)
    }
    const identity = await this.readGrokCliIdentity(slot, options)
    const email = identity?.email ?? account.email
    const mergedTier = tier ?? identity?.tier ?? null
    return this.grokAccountFor(slot, init, { ...account, email }, mergedTier)
  }

  /** 解析当前 Grok CLI 去掉 ACP 启动参数后的命令、基础参数与环境变量。 */
  private grokCliBase(slot: Slot): {
    command: string
    baseArgs: string[]
    env: Record<string, string | undefined>
  } {
    const display = this.parts.roster.display(slot)
    const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
    const baseArgs =
      launched.length > 0 &&
      display.args.length >= launched.length &&
      launched.every(
        (arg, index) => display.args[display.args.length - launched.length + index] === arg,
      )
        ? display.args.slice(0, display.args.length - launched.length)
        : display.args
    const env = { ...this.deps.env.agentEnv(slot.id), ...display.env }
    return { command: display.command, baseArgs, env }
  }

  /**
   * 带缓存、在途去重与超时保护地调用 `grok whoami`（缺邮箱或套餐时回退 `grok about`），
   * 用于在 `_x.ai/auth/info` 缺少邮箱时补全真实邮箱与订阅等级。
   */
  private async readGrokCliIdentity(
    slot: Slot,
    options: { force?: boolean } = {},
  ): Promise<GrokCliIdentity | null> {
    const CACHE_TTL_MS = 5 * 60_000
    const RETRY_TTL_MS = 60_000
    const RECENT_DEBOUNCE_MS = 5_000
    const TIMEOUT_MS = 8_000

    const cached = slot.grokIdentityCache
    if (cached) {
      const age = Date.now() - cached.at
      if (options.force) {
        if (age < RECENT_DEBOUNCE_MS) return cached.identity
      } else if (age < (cached.failed ? RETRY_TTL_MS : CACHE_TTL_MS)) {
        return cached.identity
      }
    }
    if (slot.grokIdentityRun) return slot.grokIdentityRun

    const run = (async (): Promise<GrokCliIdentity | null> => {
      const { command, baseArgs, env } = this.grokCliBase(slot)
      const exec = this.deps.runProgram ?? runProgram
      const runSubcommand = async (
        subcommand: 'whoami' | 'about',
      ): Promise<GrokCliIdentity | null> => {
        try {
          const result = await exec({
            program: command,
            args: [...baseArgs, subcommand],
            cwd: os.homedir(),
            env,
            platform: this.deps.platform,
            timeoutMs: TIMEOUT_MS,
          })
          return parseGrokCliIdentity({
            code: result.code,
            stdout: result.stdout,
            stderr: result.output.toString(),
          })
        } catch (error) {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: grok ${subcommand} failed: ${(error as Error).message}`,
          )
          return null
        }
      }

      const whoami = await runSubcommand('whoami')
      if (whoami?.email && whoami.tier) {
        slot.grokIdentityCache = { at: Date.now(), identity: whoami, failed: false }
        return whoami
      }

      const about = await runSubcommand('about')
      const mergedEmail = whoami?.email ?? about?.email ?? null
      const mergedTier = whoami?.tier ?? about?.tier ?? null
      const identity = mergedEmail || mergedTier ? { email: mergedEmail, tier: mergedTier } : null
      slot.grokIdentityCache = {
        at: Date.now(),
        identity,
        failed: !identity?.email,
      }
      return identity
    })().finally(() => {
      if (slot.grokIdentityRun === run) slot.grokIdentityRun = null
    })

    slot.grokIdentityRun = run
    return run
  }

  /** 判断 ACP RPC 错误是否为 JSON-RPC Method not found（-32601）。 */
  isMethodNotFoundError(error: unknown): boolean {
    if (!(error instanceof AgentRequestError)) return false
    return error.code === -32601 || /\bmethod not found\b/i.test(error.message)
  }

  /**
   * 当新版 Grok（如 2.0 / 1.0.104 Cursor 统一构建）移除 `_x.ai/billing` 时，回退调用
   * `grok usage --json`（并在必要时再试纯文本 `grok usage`）读取套餐与用量。
   */
  private async readGrokCliUsage(slot: Slot, now: number): Promise<GrokCliUsageResult> {
    const { command, baseArgs, env } = this.grokCliBase(slot)
    const exec = this.deps.runProgram ?? runProgram
    const runUsage = async (extraArgs: string[]): Promise<ProgramRun | null> => {
      try {
        return await exec({
          program: command,
          args: [...baseArgs, 'usage', ...extraArgs],
          cwd: os.homedir(),
          env,
          platform: this.deps.platform,
          timeoutMs: 15_000,
        })
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: grok usage ${extraArgs.join(' ')} failed: ${(error as Error).message}`,
        )
        return null
      }
    }

    const toUsageInput = (run: ProgramRun) => ({
      code: run.code,
      stdout: run.stdout,
      stderr: run.output.toString(),
    })

    const jsonRun = await runUsage(['--json'])
    if (jsonRun) {
      const input = toUsageInput(jsonRun)
      const parsed = parseGrokCliUsage(input, now)
      if (parsed.kind !== 'unavailable') return parsed
      // 若命令明确说明当前路由/后台不支持 `grok usage`，无需重复再跑一次纯文本命令。
      if (
        /can't show your plan's usage|can't report usage yet/i.test(
          `${input.stdout}\n${input.stderr}`,
        )
      ) {
        return parsed
      }
    }
    const plainRun = await runUsage([])
    return plainRun ? parseGrokCliUsage(toUsageInput(plainRun), now) : { kind: 'unavailable' }
  }

  /** Grok's plan from `x.ai/billing`, with CLI `grok usage` fallback when billing RPC is absent. */
  async readGrokLimits(slot: Slot, runtime: AgentRuntime, force: boolean): Promise<void> {
    const { connection, init } = runtime
    if (!connection.request || !versionAtLeast(runningVersion(slot), GROK_READS_VERSION)) return
    const signIn = await this.queryGrokSignIn(slot, connection, force)
    if (signIn?.state === 'unauthenticated') {
      this.parts.signIn.signedOut(slot)
      return
    }
    // API key sign-ins have no subscription plan, and Grok rejects `_x.ai/billing` with
    // auth_required (-32000) for them; calling it would falsely sign the agent out.
    if (signIn?.account?.kind === 'api_key' || (!signIn && slot.account?.kind === 'api_key')) {
      const hadUsage = slot.limits.size > 0 || slot.balances.length > 0
      slot.limits.clear()
      slot.balances = []
      slot.limitsReadAt = Date.now()
      this.parts.limits.clearLimitsError(slot)
      if (signIn?.account) this.parts.accounts.setAccount(slot, signIn.account)
      else if (hadUsage) this.parts.status.emit(slot)
      if (slot.signIn !== 'signed-in') this.parts.signIn.signedIn(slot.id)
      return
    }
    const now = Date.now()
    let usage: VendorUsage | null
    try {
      const reply = await connection.request<unknown>('_x.ai/billing', {})
      usage = parseGrokBilling(reply, now)
      if (!usage) {
        if (signIn?.account) {
          this.parts.accounts.setAccount(
            slot,
            await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
          )
        }
        if (signIn && slot.signIn !== 'signed-in') this.parts.signIn.signedIn(slot.id)
        throw this.parts.limits.limitsError(slot, new Error(t('agent.unknownUsageReply')))
      }
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        this.parts.signIn.signedOut(slot)
        return
      }
      if (this.isMethodNotFoundError(error)) {
        const cli = await this.readGrokCliUsage(slot, now)
        if (cli.kind === 'unauthenticated') {
          this.parts.signIn.signedOut(slot)
          return
        }
        if (cli.kind === 'usage') {
          usage = cli.usage
        } else {
          // 团队托管或当前版本无用量接口：保留已确认的登录态与身份，仅在套餐限额区显示友好说明，不再向账号栏抛错。
          if (signIn?.account) {
            this.parts.accounts.setAccount(
              slot,
              await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
            )
          }
          if (cli.kind === 'team_managed') {
            slot.limits.clear()
            slot.balances = []
          }
          slot.limitsReadAt = now
          slot.limitsUnsupported = true
          this.parts.limits.limitsReadEnded(
            slot,
            t(
              cli.kind === 'team_managed'
                ? 'agent.grokTeamManagedUsage'
                : 'agent.grokUsageUnavailable',
            ),
          )
          if (signIn && slot.signIn !== 'signed-in') this.parts.signIn.signedIn(slot.id)
          return
        }
      } else {
        if (signIn?.account) {
          this.parts.accounts.setAccount(
            slot,
            await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
          )
        }
        throw error
      }
    }
    const baseAccount = signIn?.account ?? (slot.account?.kind === 'account' ? slot.account : null)
    const account = baseAccount
      ? await this.enrichGrokAccount(slot, init, baseAccount, usage.tier, { force })
      : null
    if (account) this.parts.accounts.setAccount(slot, account)
    const applied =
      account?.kind === 'account'
        ? { ...usage, ...(account.label ? { tier: account.label } : {}), account }
        : usage
    this.parts.limits.applyVendorUsage(slot, applied, now)
    if (slot.signIn !== 'signed-in') this.parts.signIn.signedIn(slot.id)
  }
}
