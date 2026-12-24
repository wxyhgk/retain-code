// The state every part of an ACP connection shares: the SDK connection, the sessions' targets, the
// turns in flight and what the agent said of itself, with the requests and errors every part makes.

import { type ClientConnection, RequestError } from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
import { harnessOf } from '@shared/thread'
import { getEnv } from '../../../../common/node/find-command'
import {
  AGY_FILE_TOKEN_ENV,
  detectAgyRecentAcpTransientNetworkError,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
} from '../../antigravity/antigravity-token'
import { AgentRequestError, type SessionOptions, type SessionTarget } from '../../connection'
import { t } from '../../i18n'
import type { MapperContext } from '../../session-updates'
import { sessionMeta } from '../hidden-sessions'
import type { McpNaming } from '../kettu-calls'
import { formatRpcErrorMessage } from '../rpc-error'
import type { AcpDeps } from './deps'
import type { AcpParts } from './parts'
import { agyInlineMediaBudgetErrorText } from '../agy-media-budget'
import { runWithCursorWorkspaceTrust } from '../cursor-trust'
import type { ModelRetryEffect } from '../agy-stream-retry'
import { resolveCrowMcpSessionError } from '../crow-mcp'
import { isTransientOrProxyNetworkError } from '../../proxy-health'

/** The words for what the session router reports with a `data.reason`; the agent's own otherwise. */
function routerText(error: RequestError): string {
  const data = error.data as { reason?: unknown; folder?: unknown } | null
  if (data?.reason === 'folder_missing') {
    return t('agent.sessionFolderMissing', { folder: String(data.folder ?? '(none)') })
  }
  if (data?.reason === 'no_session_flag') return t('agent.noSessionFlag')
  return formatRpcErrorMessage(error)
}

const GLM_MISSING_KEY = /no api key found.*Z_AI_API_KEY/i

/** Extracts `glm-acp-agent`'s missing-key message when it surfaces as an uncoded JSON-RPC error. */
function glmMissingKeyText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  if (typeof details === 'string' && GLM_MISSING_KEY.test(details)) return details
  if (GLM_MISSING_KEY.test(error.message)) return error.message
  return null
}

/** Extracts an Antigravity OAuth refresh-token rejection message from a JSON-RPC error. */
function agyRefreshFailureText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  if (typeof details === 'string' && isAgyTokenRefreshFailure(details)) return details
  const routed = routerText(error)
  if (isAgyTokenRefreshFailure(routed)) return routed
  if (isAgyTokenRefreshFailure(error.message)) return error.message
  return null
}

/** Extracts an Antigravity transient network error from a JSON-RPC error, excluding explicit auth rejections. */
function agyTransientNetworkText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  const formatted = formatRpcErrorMessage(error)
  const routed = routerText(error)
  const candidates = [
    ...(typeof details === 'string' ? [details] : []),
    formatted,
    routed,
    error.message,
  ]
  if (candidates.some((text) => isAgyExplicitAuthRejection(text))) return null
  for (const text of candidates) {
    if (isAgyTransientNetworkError(text)) return text
  }
  return null
}

export const AUTH_REQUIRED = -32000

export class AcpCore {
  connection!: ClientConnection
  readonly targets = new Map<string, SessionTarget>()
  /** Active prompt token per session, so a late exit of a closed session's prompt never clears or blocks a reopened session. */
  readonly prompting = new Map<string, symbol>()
  /** The version the agent named in `initialize`. */
  version: string | null = null
  /** How the agent names the MCP tools it calls, once `initialize` has answered. */
  naming: McpNaming | null = null

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks' | 'transport'>,
    private readonly parts: Pick<
      AcpParts,
      'commands' | 'replies' | 'stores' | 'subagents' | 'waits'
    >,
  ) {}

  /** 判断当前连接是否属于 Antigravity（含多账号实例），其工具调用与能力探测有专属适配。 */
  get agy(): boolean {
    return (
      this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'antigravity'
    )
  }

  get goose(): boolean {
    return this.deps.hooks.agentId === 'goose'
  }

  get codebuddy(): boolean {
    return (
      this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'codebuddy'
    )
  }

  get omp(): boolean {
    return this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'omp'
  }

  /** Whether this connection belongs to Factory Droid, including its added agents. */
  get droid(): boolean {
    return this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'droid'
  }

  get grok(): boolean {
    return this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'grok'
  }

  get cursor(): boolean {
    return this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'cursor'
  }

  get devin(): boolean {
    return this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'devin'
  }

  get gemini(): boolean {
    return this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'gemini'
  }

  get hermes(): boolean {
    return this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'hermes'
  }

  private get crow(): boolean {
    return (
      this.deps.hooks.agentId !== undefined && harnessOf(this.deps.hooks.agentId) === 'crow-cli'
    )
  }

  withPlatform(ctx: MapperContext): MapperContext {
    if (ctx.platform !== undefined || this.deps.hooks.platform === undefined) return ctx
    return { ...ctx, platform: this.deps.hooks.platform }
  }

  get closed(): Promise<void> {
    return this.connection.closed
  }

  get isClosed(): boolean {
    return this.connection.signal.aborted
  }

  get reportsBack(): boolean {
    return this.agy
  }

  /** agy asks for every MCP tool, and Kettu answers for those it allows; other agents ask the user. */
  get allowsKettuTools(): boolean {
    return this.agy
  }

  async call<T>(run: () => Promise<T>): Promise<T> {
    const startedAt = Date.now()
    try {
      return await run()
    } catch (error) {
      throw await this.toAsyncError(error, startedAt)
    }
  }

  withCursorWorkspaceTrust<T>(
    cwd: string,
    options: SessionOptions,
    run: () => Promise<T>,
  ): Promise<T> {
    return runWithCursorWorkspaceTrust(
      {
        isCursor: this.cursor,
        cwd,
        hidden: options.hidden,
        env: this.deps.hooks.env,
        home: this.deps.hooks.home,
        platform: this.deps.hooks.platform,
        log: (level, message) => this.deps.hooks.log(level, message),
      },
      run,
    )
  }

  async withCrowMcpDiagnostic<T>(run: () => Promise<T>): Promise<T> {
    if (!this.crow) return run()
    const stderrMark = this.parts.replies.hasAttemptedCrowSession
      ? (this.deps.hooks.stderr?.mark() ?? 0)
      : 0
    this.parts.replies.hasAttemptedCrowSession = true
    try {
      return await run()
    } catch (error) {
      if (!(error instanceof AgentRequestError)) throw error
      throw await resolveCrowMcpSessionError(error, {
        agentId: this.deps.hooks.agentId,
        agentName: this.deps.hooks.name,
        platform: this.deps.hooks.platform,
        stderr: this.deps.hooks.stderr,
        stderrMark,
        ...(this.deps.hooks.crowMcpStderrSettleMs !== undefined
          ? { settleMs: this.deps.hooks.crowMcpStderrSettleMs }
          : {}),
      })
    }
  }

  async toAsyncError(error: unknown, sinceMs: number): Promise<AgentRequestError> {
    return this.verifyAgyAuthError(this.toError(error), sinceMs)
  }

  agyHomeDir(): string | null {
    const platform = this.deps.hooks.platform ?? (process.platform as Platform)
    const explicit = this.deps.hooks.home?.trim()
    if (explicit) return explicit
    if (!this.deps.hooks.env) return null
    if (platform === 'win32') {
      const profile = getEnv(this.deps.hooks.env, 'USERPROFILE', platform)?.trim()
      if (profile) return profile
    }
    const envHome = getEnv(this.deps.hooks.env, 'HOME', platform)?.trim()
    return envHome || null
  }

  hasConcurrentAgySession(sessionId: string, pid: number): boolean {
    if (this.parts.subagents.hasRunning(sessionId)) return true
    for (const otherId of this.prompting.keys()) {
      if (otherId === sessionId) continue
      if (this.parts.waits.agyWaiting(otherId)) continue
      if (this.parts.commands.sessionProcessRoot(otherId)?.pid === pid) return true
    }
    return false
  }

  deliverModelRetry(sessionId: string, effect: ModelRetryEffect): void {
    if (this.parts.subagents.isMuted(sessionId) || this.isClosed) return
    const target = this.targets.get(sessionId)
    if (!target || target.context().replaying) return
    target.apply({ patches: [], effects: [effect] })
  }

  private async verifyAgyAuthError(
    mapped: AgentRequestError,
    sinceMs: number,
  ): Promise<AgentRequestError> {
    if (!this.agy || mapped.kind !== 'auth_required' || mapped.code !== AUTH_REQUIRED) {
      return mapped
    }
    if (isAgyExplicitAuthRejection(mapped.message)) return mapped
    const platform = this.deps.hooks.platform ?? (process.platform as Platform)
    const home =
      this.deps.hooks.home ??
      (this.deps.hooks.env
        ? (getEnv(this.deps.hooks.env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ??
          null)
        : null)
    if (!home) return mapped
    const fileTokenRequired =
      this.deps.hooks.home !== undefined ||
      (this.deps.hooks.env !== undefined &&
        getEnv(this.deps.hooks.env, AGY_FILE_TOKEN_ENV, platform) === '1')
    const pids: number[] = []
    if (this.deps.hooks.process?.pid) pids.push(this.deps.hooks.process.pid)
    for (const pid of this.parts.commands.processPids()) pids.push(pid)
    const transient = await detectAgyRecentAcpTransientNetworkError({
      home,
      platform,
      sinceMs,
      fileTokenRequired,
      pids,
      appDataDirs: this.parts.stores.knownAgyAppDataDirs(),
    })
    if (transient === null) return mapped
    this.deps.hooks.log(
      'warn',
      `agy returned bare -32000 while recent acp-server log recorded a transient network error; keeping signed-in state: ${transient}`,
    )
    return new AgentRequestError('agent_error', transient, mapped.code, mapped.data)
  }

  private toError(error: unknown): AgentRequestError {
    if (error instanceof AgentRequestError) return error
    if (error instanceof RequestError) {
      const moved = this.deps.hooks.movedAccounts
      if (moved?.refusal.test(error.message)) {
        this.deps.hooks.accountRefused?.()
        return new AgentRequestError('agent_error', t(moved.refused), error.code, {
          movedTo: moved.to,
          refusal: error.message,
        })
      }
      if (this.deps.hooks.agentId && harnessOf(this.deps.hooks.agentId) === 'antigravity') {
        const refreshError = agyRefreshFailureText(error)
        if (refreshError !== null) {
          return new AgentRequestError(
            'auth_required',
            t('agent.antigravityTokenRefreshFailed', {
              agent: this.deps.hooks.name ?? 'Google Antigravity',
              detail: refreshError.slice(0, 180),
            }),
            error.code,
            error.data,
          )
        }
        const mediaBudgetError = agyInlineMediaBudgetErrorText(error, {
          agent: this.deps.hooks.name,
          version: this.version,
        })
        if (mediaBudgetError !== null) {
          return new AgentRequestError('agent_error', mediaBudgetError, error.code, error.data)
        }
        const transientError = agyTransientNetworkText(error)
        if (transientError !== null) {
          return new AgentRequestError('agent_error', transientError, error.code, error.data)
        }
      }
      if (error.code === AUTH_REQUIRED) {
        const formatted = formatRpcErrorMessage(error)
        if (isTransientOrProxyNetworkError(error) || isTransientOrProxyNetworkError(formatted)) {
          return new AgentRequestError('agent_error', formatted, error.code, error.data)
        }
        return new AgentRequestError('auth_required', formatted, error.code, error.data)
      }
      // glm-acp-agent throws an uncoded Error when Z_AI_API_KEY and credentials.json are both absent.
      if (this.deps.hooks.agentId && harnessOf(this.deps.hooks.agentId) === 'glm') {
        const missingKey = glmMissingKeyText(error)
        if (missingKey !== null) {
          return new AgentRequestError('auth_required', missingKey, error.code, error.data)
        }
      }
      return new AgentRequestError('agent_error', routerText(error), error.code, error.data)
    }
    if (this.connection.signal.aborted) {
      return new AgentRequestError('closed', 'The agent connection closed')
    }
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }

  meta(options: SessionOptions): Record<string, unknown> | undefined {
    return sessionMeta(this.deps.hooks.agentId, options)
  }

  mergeMeta(
    ...parts: readonly (Record<string, unknown> | undefined)[]
  ): Record<string, unknown> | undefined {
    let out: Record<string, unknown> | undefined
    for (const part of parts) {
      if (!part) continue
      out = out ? { ...out, ...part } : { ...part }
    }
    return out && Object.keys(out).length > 0 ? out : undefined
  }

  /** Sends a vendor-specific ACP extension request on this connection. */
  async request<T>(method: string, params?: unknown): Promise<T> {
    return this.call(() => this.connection.agent.request(method, params ?? {})) as Promise<T>
  }

  /** Ends every turn's mark; on close this comes before the parts stop, as it always did. */
  clearPrompting(): void {
    this.prompting.clear()
  }

  /** Closes the connection and the agent's transport. */
  close(): void {
    this.connection.close()
    this.deps.transport.close()
  }
}
