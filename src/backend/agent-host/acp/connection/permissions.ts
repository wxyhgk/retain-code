// The agent's permission requests: decided by Kettu for hidden sessions and the managed modes of
// agy, Grok and OMP, asked of the user otherwise, with the grants that last a session.

import type {
  ClientRequestContext,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable'
import { mcpCallOf } from '@shared/mcp-call'
import type { Platform } from '@shared/platform'
import { readWindowsEnv, shellKindForPath } from '@shared/windows-shell'
import { optionAnswer, type PermissionAnswer, type SessionOptions } from '../../connection'
import { t } from '../../i18n'
import { AUTO_MODE, FULL_ACCESS } from '../agy-access'
import {
  AgySessionGrants,
  AgyUserAskRules,
  buildSessionGrantOption,
  evaluateAgyPermission,
  SESSION_ALLOW_OPTION_ID,
} from '../agy-auto-policy'
import {
  forbidsAutoReviewSessionGrant,
  isHardAutoReviewEscalation,
  readPermissionAutoReview,
} from '../agy-auto-review'
import {
  type AgyAutoAllow,
  agyAutoAllowed,
  agyMcpOrigin,
  fromAgy,
  inWholeFile,
  unwrapAgyMcpTool,
} from '../agy-tools'
import { GROK_FULL_ACCESS_MODE } from '../grok-access'
import { describeHiddenDeniedTool, resolveHiddenPermission } from '../hidden-permission'
import { askedCall } from '../kettu-calls'
import { mapPermissionOptions, mapPermissionToolCall } from '../mapper'
import {
  evaluateOmpPermission,
  OMP_SESSION_ALLOW_OPTION_ID,
  ompPermissionOptions,
  type OmpPolicyDecision,
} from '../omp-access'
import type { OmpAccess } from './omp'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

export class AcpPermissions {
  /** agy 会话各权限模式下自动放行的 MCP 工具集合。 */
  private readonly autoAllowed = new Map<string, AgyAutoAllow>()
  /** agy 根会话（及其子智能体共享）的「本会话总是允许」授权记忆。 */
  private readonly agySessionGrants = new Map<string, AgySessionGrants>()
  /** agy 用户 settings.json 中 permissions.ask 规则缓存（按文件 mtime 自动刷新）。 */
  private readonly agyUserAskRules = new AgyUserAskRules()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      'access' | 'grok' | 'hidden' | 'omp' | 'sessions' | 'stores' | 'subagents' | 'waits'
    >,
  ) {}

  allowWithoutAsking(sessionId: string, options: SessionOptions): void {
    if (this.core.agy) this.autoAllowed.set(sessionId, agyAutoAllowed(options.mcpServers))
  }

  /** 获取或创建 agy 根会话共享的「本会话总是允许」记忆对象。 */
  private agyGrantsOf(rootId: string): AgySessionGrants {
    let grants = this.agySessionGrants.get(rootId)
    if (!grants) {
      grants = new AgySessionGrants(process.platform as Platform)
      this.agySessionGrants.set(rootId, grants)
    }
    return grants
  }

  /** Answers `session/request_permission`. */
  async requestPermission(
    ctx: ClientRequestContext<RequestPermissionRequest>,
  ): Promise<RequestPermissionResponse> {
    const hooks = this.deps.hooks
    const target = this.core.targets.get(ctx.params.sessionId)
    if (!target) {
      // 隐藏收集会话（侧聊 fork/hidden、后台标题/摘要等）不在 targets 中，按只读策略静默裁决：
      // 安全只读工具放行，写/执行/危险/未知工具返回 reject_once 而非 cancelled，避免整轮中止。
      const collector = this.parts.hidden.collectorOf(ctx.params.sessionId)
      if (collector) {
        const asked = this.core.agy ? unwrapAgyMcpTool(ctx.params.toolCall) : ctx.params.toolCall
        const userAskRules = this.core.agy
          ? await this.agyUserAskRules.read(this.deps.hooks.home)
          : undefined
        const resolved = resolveHiddenPermission(asked, ctx.params.options, {
          cwd: this.parts.hidden.hiddenCwdOf(ctx.params.sessionId) ?? null,
          agy: this.core.agy,
          platform: this.deps.hooks.platform,
          homeDir: this.deps.hooks.home,
          userAskRules,
        })
        if (resolved.decision !== 'allow_once') {
          collector.hadDenial = true
          const deniedName = describeHiddenDeniedTool(asked)
          if (deniedName) collector.deniedTools.add(deniedName)
        }
        if (resolved.decision === 'cancelled') {
          hooks.log(
            'warn',
            `Hidden session ${ctx.params.sessionId} permission request lacked reject_once option`,
          )
        }
        return resolved.response
      }
      // Never approve without the user: a request for an unknown session is declined.
      hooks.log('warn', `Permission request for unknown session ${ctx.params.sessionId}`)
      return { outcome: { outcome: 'cancelled' } }
    }
    // 解包 agy 懒加载 MCP 包装层（call_mcp_tool）与 Kettu 网关（call_kettu_tool），还原为真实工具再做权限判定。
    const asked = this.core.agy
      ? unwrapAgyMcpTool(ctx.params.toolCall, target.context().scope)
      : ctx.params.toolCall
    const autoReview = this.core.agy ? readPermissionAutoReview(ctx.params) : null
    const hardAutoReviewEscalation = isHardAutoReviewEscalation(autoReview)
    const allowOnceId =
      ctx.params.options.find((option) => option.kind === 'allow_once')?.optionId ?? null
    let agyDecision: ReturnType<typeof evaluateAgyPermission> | null = null
    let agyGrants: AgySessionGrants | undefined

    if (this.core.agy) {
      const rootId = this.parts.subagents.agyRootOf(ctx.params.sessionId)
      const access = this.parts.access.agyAccessOf(rootId)
      const cwd = this.parts.sessions.agyOpenedOf(rootId)?.cwd ?? null
      // 用户已切到完全访问（含回合运行中挂起或后台重启切换中）时，自动放行工具权限请求，
      // 避免本轮或子代理结束前仍反复弹窗（仍遵守下方 PLUG-7 插件预检）。
      const fullAccess =
        access?.full === true ||
        access?.pending === FULL_ACCESS ||
        access?.switching === FULL_ACCESS
      const autoMode = !fullAccess && this.parts.access.agyMode(ctx.params.sessionId) === AUTO_MODE
      agyGrants = this.agyGrantsOf(rootId)
      const userAskRules = autoMode
        ? await this.agyUserAskRules.read(this.deps.hooks.home)
        : undefined
      const evalPlatform = this.deps.hooks.platform ?? (process.platform as Platform)
      const evalShell: 'posix' | 'powershell' =
        evalPlatform === 'win32'
          ? shellKindForPath(readWindowsEnv(this.deps.hooks.env ?? {}, 'SHELL'), 'win32') ===
            'posix'
            ? 'posix'
            : 'powershell'
          : 'posix'
      agyDecision = fullAccess
        ? { action: 'allow', source: 'always' }
        : evaluateAgyPermission(asked, {
            cwd,
            autoMode,
            allowed: this.autoAllowed.get(ctx.params.sessionId),
            sessionGrants: agyGrants,
            userAskRules,
            platform: evalPlatform,
            shell: evalShell,
            agentHome: this.deps.hooks.home,
            agyAppDataDir: this.parts.stores.storedAgyAppDataDir(rootId),
          })
      // Never let managed Auto or a session grant silently bypass a hard upstream escalation
      // (e.g. PreToolUse force_ask_hook, secure_mode, cross_project_isolation, effective_grant).
      if (
        hardAutoReviewEscalation &&
        !fullAccess &&
        agyDecision.action === 'allow' &&
        agyDecision.source !== 'always'
      ) {
        const meta = evaluateAgyPermission(asked, {
          cwd,
          autoMode: false,
          allowed: this.autoAllowed.get(ctx.params.sessionId),
          platform: evalPlatform,
          shell: evalShell,
          agentHome: this.deps.hooks.home,
          agyAppDataDir: this.parts.stores.storedAgyAppDataDir(rootId),
        })
        agyDecision = {
          action: 'ask',
          risk: meta.action === 'ask' && meta.risk === 'destructive' ? 'destructive' : 'risky',
          ...(meta.action === 'ask' && meta.reason ? { reason: meta.reason } : {}),
          sessionGrant:
            forbidsAutoReviewSessionGrant(autoReview) || meta.action !== 'ask'
              ? null
              : meta.sessionGrant,
        }
      } else if (hardAutoReviewEscalation && agyDecision.action === 'ask') {
        const redundantUserRule =
          autoReview?.trigger?.type === 'effective_grant' &&
          agyDecision.reason === t('antigravity.auto.reason.userRule')
        agyDecision = {
          ...agyDecision,
          risk: agyDecision.risk === 'safe' ? 'risky' : agyDecision.risk,
          ...(redundantUserRule ? { reason: undefined } : {}),
          ...(forbidsAutoReviewSessionGrant(autoReview) ? { sessionGrant: null } : {}),
        }
      }
      if (agyDecision.action === 'allow' && allowOnceId !== null) {
        // 遵守 PLUG-7：即便命中自动放行，也必须先经过已安装插件的权限预检（插件可拒绝、不能批准）。
        if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
          const shaped = fromAgy(asked)
          const context = this.core.withPlatform(target.context())
          const toolCall = askedCall(shaped, this.core.naming, context)
          const { entryId, output } = mapPermissionToolCall(toolCall, context)
          const denied = await target.checkPermissionPlugin(
            {
              toolCallId: ctx.params.toolCall.toolCallId,
              toolEntryId: entryId,
              output,
              options: mapPermissionOptions(ctx.params.options),
            },
            ctx.signal,
          )
          if (denied !== null) {
            const picked = optionAnswer(denied)
            return picked === 'cancelled'
              ? { outcome: { outcome: 'cancelled' } }
              : { outcome: { outcome: 'selected', optionId: picked.optionId } }
          }
        }
        return { outcome: { outcome: 'selected', optionId: allowOnceId } }
      }
    }

    // Grok 完全访问模式兜底：主路径已通过 `_x.ai/yolo_mode_changed` 在服务端关闭确认弹窗；
    // 若旧版 Grok CLI 忽略扩展通知或出现切换竞态仍发来权限请求，遵守 PLUG-7 插件预检后自动放行。
    if (this.core.grok && allowOnceId !== null) {
      const access = this.parts.grok.grokAccessOf(ctx.params.sessionId)
      const grokFullAccess =
        access !== undefined &&
        !access.nativeMode &&
        (access.mode === GROK_FULL_ACCESS_MODE || access.switchingTo === GROK_FULL_ACCESS_MODE)
      if (grokFullAccess) {
        if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
          const context = this.core.withPlatform(target.context())
          const toolCall = askedCall(ctx.params.toolCall, this.core.naming, context)
          const { entryId, output } = mapPermissionToolCall(toolCall, context)
          const denied = await target.checkPermissionPlugin(
            {
              toolCallId: ctx.params.toolCall.toolCallId,
              toolEntryId: entryId,
              output,
              options: mapPermissionOptions(ctx.params.options),
            },
            ctx.signal,
          )
          if (denied !== null) {
            const picked = optionAnswer(denied)
            return picked === 'cancelled'
              ? { outcome: { outcome: 'cancelled' } }
              : { outcome: { outcome: 'selected', optionId: picked.optionId } }
          }
        }
        return { outcome: { outcome: 'selected', optionId: allowOnceId } }
      }
    }

    let ompDecision: OmpPolicyDecision | null = null
    let ompState: OmpAccess | undefined
    if (this.core.omp) {
      ompState = this.parts.omp.ompAccessOf(ctx.params.sessionId)
      if (ompState && !ompState.nativeMode) {
        ompDecision = evaluateOmpPermission(ctx.params.toolCall, {
          mode: ompState.switchingTo ?? ompState.mode,
          cwd: ompState.cwd,
          enforced: ompState.enforced,
          grants: ompState.grants,
          platform: this.deps.hooks.platform,
          homeDir: this.deps.hooks.home,
        })
        if (ompDecision.action === 'allow' && allowOnceId !== null) {
          // Respect PLUG-7: even auto-allowed calls run installed permission plugin preflight.
          if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
            const context = this.core.withPlatform(target.context())
            const toolCall = askedCall(ctx.params.toolCall, this.core.naming, context)
            const { entryId, output } = mapPermissionToolCall(toolCall, context)
            const denied = await target.checkPermissionPlugin(
              {
                toolCallId: ctx.params.toolCall.toolCallId,
                toolEntryId: entryId,
                output,
                options: ompPermissionOptions(ctx.params.options, ompDecision),
              },
              ctx.signal,
            )
            if (denied !== null) {
              const picked = optionAnswer(denied)
              return picked === 'cancelled'
                ? { outcome: { outcome: 'cancelled' } }
                : { outcome: { outcome: 'selected', optionId: picked.optionId } }
            }
          }
          return { outcome: { outcome: 'selected', optionId: allowOnceId } }
        }
      }
    }

    const shaped = this.core.agy
      ? await inWholeFile(
          fromAgy(asked),
          (file) => target.readProjectFile?.(file) ?? Promise.resolve(null),
        )
      : ctx.params.toolCall
    const context = this.core.withPlatform(target.context())
    const toolCall = askedCall(shaped, this.core.naming, context)
    const { entryId, output } = mapPermissionToolCall(toolCall, context)
    const options =
      this.core.omp && ompDecision !== null
        ? ompPermissionOptions(ctx.params.options, ompDecision)
        : mapPermissionOptions(ctx.params.options)
    // agy ACP 仅提供 allow_once / reject_once；对非高危拦截补齐「本会话总是允许」选项。
    if (
      this.core.agy &&
      agyDecision?.action === 'ask' &&
      agyDecision.sessionGrant &&
      allowOnceId !== null &&
      !options.some((option) => option.kind === 'allow_always')
    ) {
      const insertAt = options.findIndex((option) => option.kind === 'allow_once')
      const sessionOption = buildSessionGrantOption(agyDecision.sessionGrant)
      if (insertAt >= 0) options.splice(insertAt + 1, 0, sessionOption)
      else options.unshift(sessionOption)
    }
    const resolvedMcpTool = (():
      { server: string; tool: string; rawInput?: unknown } | undefined => {
      const origin = agyMcpOrigin(asked)
      if (origin) {
        return {
          server: origin.server,
          tool: origin.tool,
          ...(asked.rawInput !== undefined ? { rawInput: asked.rawInput } : {}),
        }
      }
      const rawName = (asked as { name?: unknown }).name
      const name = typeof rawName === 'string' ? rawName.trim() : ''
      const claudeCall =
        mcpCallOf(name) ?? (typeof toolCall.title === 'string' ? mcpCallOf(toolCall.title) : null)
      if (claudeCall && claudeCall.direct) {
        return {
          server: claudeCall.server,
          tool: claudeCall.tool,
          ...(asked.rawInput !== undefined ? { rawInput: asked.rawInput } : {}),
        }
      }
      if (this.core.agy && name.startsWith('mcp_')) {
        const rest = name.slice(4)
        const knownServers = [
          ...(this.autoAllowed.get(ctx.params.sessionId)?.byServer.keys() ?? []),
        ].sort((a, b) => b.length - a.length)
        for (const server of knownServers) {
          if (rest.startsWith(`${server}_`) && rest.length > server.length + 1) {
            return {
              server,
              tool: rest.slice(server.length + 1),
              ...(asked.rawInput !== undefined ? { rawInput: asked.rawInput } : {}),
            }
          }
        }
        const split = rest.indexOf('_')
        if (split > 0 && split < rest.length - 1) {
          return {
            server: rest.slice(0, split),
            tool: rest.slice(split + 1),
            ...(asked.rawInput !== undefined ? { rawInput: asked.rawInput } : {}),
          }
        }
      }
      return undefined
    })()
    this.parts.waits.onCardStart(ctx.params.sessionId)
    let answer: PermissionAnswer
    try {
      const riskDecision =
        agyDecision?.action === 'ask'
          ? agyDecision
          : ompDecision?.action === 'ask'
            ? ompDecision
            : null
      answer = await target.requestPermission(
        {
          toolCallId: ctx.params.toolCall.toolCallId,
          toolEntryId: entryId,
          output,
          options,
          ...(resolvedMcpTool ? { mcpTool: resolvedMcpTool } : {}),
          ...(riskDecision
            ? {
                risk: riskDecision.risk,
                ...(riskDecision.reason ? { reason: riskDecision.reason } : {}),
              }
            : {}),
          ...(autoReview ? { autoReview } : {}),
        },
        ctx.signal,
      )
    } finally {
      this.parts.waits.onCardEnd(ctx.params.sessionId)
    }
    const picked = optionAnswer(answer)
    if (picked === 'cancelled') return { outcome: { outcome: 'cancelled' } }
    // 用户点击 Kettu 合成的「本会话总是允许」时记住授权，并把原 allow_once ID 回传给 agy。
    if (
      this.core.agy &&
      picked.optionId === SESSION_ALLOW_OPTION_ID &&
      agyDecision?.action === 'ask' &&
      agyDecision.sessionGrant &&
      allowOnceId !== null
    ) {
      agyGrants?.add(agyDecision.sessionGrant)
      return { outcome: { outcome: 'selected', optionId: allowOnceId } }
    }
    // Record fine-grained OMP session grant and return allow_once so OMP stays reversible.
    if (
      this.core.omp &&
      picked.optionId === OMP_SESSION_ALLOW_OPTION_ID &&
      ompDecision?.action === 'ask' &&
      ompDecision.sessionGrant &&
      allowOnceId !== null
    ) {
      ompState?.grants.add(ompDecision.sessionGrant)
      return { outcome: { outcome: 'selected', optionId: allowOnceId } }
    }
    return { outcome: { outcome: 'selected', optionId: picked.optionId } }
  }

  /** Lets sub-agent `childId` run without asking what session `rootId` does. */
  inheritAllowed(childId: string, rootId: string): void {
    const allowed = this.autoAllowed.get(rootId)
    if (allowed) this.autoAllowed.set(childId, allowed)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.autoAllowed.delete(sessionId)
    this.agySessionGrants.delete(sessionId)
  }
}
